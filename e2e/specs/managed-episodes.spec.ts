import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { test, expect } from "../fixtures/test.ts";
import { api, dispatch } from "../fixtures/session-control.ts";
import { writeGhPullRequests } from "../fixtures/fake-agents.ts";
import { processBirth, processGone, psStartUpperBound } from "../../src/server/util/process-birth.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectEpisodeStatus } from "../fixtures/session-history.ts";
import { scopedProcessInventory } from "../fixtures/process-scope.ts";
import type { ManagedEpisodeView, Session, Task } from "../../src/shared/types.ts";
import { readResumeAgentLaunch, readResumeLease, resumeLeaseRoot, resumeLeaseStatus } from "../../src/server/terminal/resume-lease.ts";

test.use({ daemonEnv: { MC_E2E_TERMINAL_BOUNDARY: "1", MC_E2E_MIXED_EPISODE: "1" } });

test("checkout admission keeps the action row clear and preserves dirty work after exit", async ({ dashboard: page, daemon }) => {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  await api(daemon, "/api/tasks", {
    repoRoot: daemon.repo, extraRepoRoots: [daemon.secondRepo],
    intent: "Managed checkout admission fixture", title: "Checkout admission", agent: "claude", kind: "ship", workflowId: null
  });
  const sessions = async (): Promise<Session[]> => api(daemon, "/api/sessions");
  await expect.poll(async () => (await sessions()).find(s => s.state === "idle")?.managedEpisode?.refusal,
    { timeout: 60000 }).toContain("Guarded checkout recovery unavailable");
  const session = (await sessions()).find(s => s.managedEpisode?.refusal)!;
  const task: Task = (await api(daemon, "/api/tasks")).find((t: Task) => t.id === session.task?.id);
  const sentinel = join(task.worktreePath!, "unsaved.txt");
  writeFileSync(sentinel, "unsaved checkout data");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").filter({ hasText: task.title }).first().click();
  const footer = page.locator(".detail-foot");
  const actions = footer.locator(".actions");
  await expect(actions.getByRole("button", { name: /complete$/i })).toBeEnabled();
  await expect(actions.getByRole("button", { name: /kill$/i })).toBeVisible();
  await expect(page.getByText(session.managedEpisode!.refusal!, { exact: true })).toHaveCount(0);
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(artifactsDir("managed-episodes"), { recursive: true });
    await footer.screenshot({ path: join(artifactsDir("managed-episodes"), "admission.png") });
  }
  const actionError = "Could not open the session terminal.";
  await page.route(/\/api\/sessions\/[^/]+\/(?:focus|handoff)$/, route =>
    route.fulfill({ status: 409, json: { error: actionError } }));
  await actions.getByRole("button", { name: /(?:focus|terminal)$/i }).click();
  const notice = page.getByRole("status").filter({ hasText: actionError });
  await expect(notice).toBeVisible();
  await expect(footer.getByRole("status")).toHaveCount(0);
  if (process.env.MC_E2E_EVIDENCE) {
    await page.mouse.move(0, 0);
    await footer.locator("..").screenshot({
      path: join(artifactsDir("managed-episodes"), "action-feedback.png"),
    });
  }
  const dismiss = notice.getByRole("button", { name: "Dismiss" });
  await expect(dismiss).toHaveAccessibleDescription("Dismiss this action feedback");
  await dismiss.click();
  await expect(notice).toHaveCount(0);
  await api(daemon, `/api/sessions/${encodeURIComponent(session.id)}/kill`, {});
  await expect.poll(async () => (await sessions()).some(s => s.id === session.id)).toBe(false);
  await daemon.shutdown();
  await daemon.restart();
  expect(await api(daemon, "/api/managed-episodes")).toEqual([]);
  expect(withDaemonDb(daemon, db => db.prepare("SELECT COUNT(*) AS total FROM managed_episode_checkouts").get()?.total)).toBe(0);
  expect(readFileSync(sentinel, "utf8")).toBe("unsaved checkout data");
});

test.describe("delivery on the live Complete dialog", () => {
  test.use({daemonEnv: {MC_E2E_TERMINAL_BOUNDARY: "1", MC_E2E_MIXED_EPISODE: "1", MC_E2E_ADMIT_SECONDARY_CHECKOUT: "1", MISSION_PR_POLL_MS: "500"}});
  for (const [delivery, title] of [
    ["open", "End without shipping shows the observed open PR and keeps its dependent blocked"],
    ["merged", "End without shipping after an unverified merge keeps the original episode unshipped and its dependent blocked"],
    ["verified", "Complete refuses a stale unshipped confirmation after delivery verifies and preserves its outcome and time on retry"]
  ] as const) {
    test(title, async ({dashboard: page, daemon}) => {
      await api(daemon, "/api/feature-flags", {kind: "flag", id: "managed-session-completion", enabled: true}, "PUT");
      const verified = delivery === "verified";
      // A sole merged repository already satisfies a merge dependency. Keep a
      // changed second repository outstanding when ending after the primary merge.
      const session = await dispatch(daemon, verified ? "Verified delivery" : "Pending delivery",
        daemon.repo, delivery === "merged" ? [daemon.secondRepo] : []);
      const taskId = session.task!.id;
      const episodeId = session.managedEpisode!.id;
      const readTask = async (id: string) => (await api(daemon, "/api/tasks") as Task[]).find(t => t.id === id)!;
      const dependent: Task | null = verified ? null : await api(daemon, "/api/tasks", {
        repoRoot: daemon.repo, title: "Waiting for delivery", intent: "Wait for the source to ship", kind: "ship",
        agent: "claude", workflowId: null, backlog: true, dependencies: [{type: "task", taskId}]
      });
      await page.getByRole("navigation", {name: "Sessions"}).locator("button.rail-row").filter({hasText: session.task!.title}).click();
      const cwd = session.cwd!;
      const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], {encoding: "utf8"}).trim();
      git("switch", "-c", "feat/managed-delivery");
      writeFileSync(join(cwd, "delivery.txt"), "Fixture delivery\n");
      git("add", "delivery.txt");
      git("-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "Fixture delivery");
      if (delivery === "merged") {
        const secondary = (await readTask(taskId)).extraRepos[0]!.worktreePath!;
        writeFileSync(join(secondary, "outstanding.txt"), "Still awaiting delivery\n");
        execFileSync("git", ["-C", secondary, "add", "outstanding.txt"]);
        execFileSync("git", ["-C", secondary, "-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "Outstanding work"]);
      }
      const url = "https://github.com/acme/demo-repo/pull/1931";
      const pr = {cwd, number: 1931, url, headRefName: git("branch", "--show-current"),
        createdAt: new Date().toISOString(), headRefOid: git("rev-parse", "HEAD")};
      const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
      const hook = async (event: string, extra = {}) => {
        const response = await page.request.post(daemon.baseURL + "/hooks/" + event, {
          headers: {"x-harness-token": token},
          data: {agent: session.agent, sessionId: session.agentSessionId, cwd, env: {}, ...extra}
        });
        expect(response.status()).toBe(204);
      };
      const earlier = "https://github.com/acme/demo-repo/pull/1930";
      if (delivery === "merged") {
        await hook("PostToolUse", {toolName: "Bash", prCreated: true, prUrl: earlier, prUrls: [earlier]});
        expect(withDaemonDb(daemon, db => db.prepare("SELECT observed_pr_url FROM managed_episodes WHERE id=?").get(episodeId)?.observed_pr_url)).toBe(earlier);
      }
      writeGhPullRequests(daemon.home, [{...pr, state: "OPEN", mergedAt: null}]);
      await hook("PostToolUse", {toolName: "Bash", prCreated: true, prUrl: url, prUrls: [url]});
      const source = async () => (await api(daemon, "/api/sessions") as Session[]).find(s => s.id === session.id);
      await expect.poll(async () => (await source())?.prState).toBe("open");
      const dialog = page.getByRole("dialog", {name: "Complete task and close session"});
      if (delivery !== "open") {
        writeGhPullRequests(daemon.home, [{...pr, state: "MERGED", mergedAt: new Date().toISOString()}]);
        await expect.poll(async () => (await source())?.prState, {timeout: 30000}).toBe("merged");
        if (delivery === "merged") {
          await hook("PostToolUse", {toolName: "Bash", prCreated: true, prUrl: earlier, prUrls: [earlier]});
          expect(withDaemonDb(daemon, db => db.prepare("SELECT observed_pr_url,observed_pr_state FROM managed_episodes WHERE id=?").get(episodeId)))
            .toEqual({observed_pr_url: url, observed_pr_state: "merged"});
        }
        expect((await source())?.managedEpisode).toMatchObject({id: episodeId, deliveryOutcome: null, disposition: null});
        expect((await readTask(taskId)).outcome).toBeNull();
        if (dependent) expect((await readTask(dependent.id)).dependencies[0]).toMatchObject({taskId, episodeId, satisfiedAt: null});
      }
      let evidenceDir: string | undefined;
      if (process.env.MC_E2E_EVIDENCE) {
        const root = artifactsDir("managed-episodes/delivery");
        mkdirSync(root, {recursive: true});
        evidenceDir = mkdtempSync(join(root, delivery + "-"));
      }
      await page.locator(".act-complete").click();
      if (verified) {
        await expect(dialog).toContainText(" · Pull request merged.");
        await expect(dialog.getByRole("button", {name: "End without shipping", exact: true})).toBeEnabled();
        await expect(dialog.getByRole("button", {name: "Complete", exact: true})).toHaveCount(0);
        if (evidenceDir) await dialog.screenshot({path: join(evidenceDir, "merged-before-delivery.png")});
        const endUrl = daemon.baseURL + "/api/managed-episodes/" + encodeURIComponent(episodeId) + "/end";
        const submitted = Promise.withResolvers<void>();
        const forward = Promise.withResolvers<void>();
        await page.route(endUrl, async route => {
          submitted.resolve();
          await forward.promise;
          await route.continue();
        }, {times: 1});
        const rejected = page.waitForResponse(endUrl);
        let verifiedAt: number | null = null;
        try {
          await dialog.getByRole("button", {name: "End without shipping", exact: true}).click();
          await submitted.promise;
          await dialog.getByRole("heading").hover();
          await hook("Stop");
          await expect.poll(async () => (await readTask(taskId)).outcome, {timeout: 30000}).toBe("merged " + url);
          expect((await source())?.managedEpisode?.deliveryOutcome).toBeNull();
          await api(daemon, "/api/tasks/" + taskId + "/complete", {outcome: "merged " + url, outcomeUrl: url});
          verifiedAt = (await readTask(taskId)).completedAt;
          expect(verifiedAt).toEqual(expect.any(Number));
        } finally { forward.resolve(); }
        const stale = await rejected;
        expect(stale.request().postDataJSON()).toEqual({expectedSessionId: session.id, expectedTaskId: taskId, expectedDisposition: "Ended without shipping"});
        expect(stale.status()).toBe(409);
        await expect(dialog).toContainText("Delivery changed. Review the updated outcome before completing.");
        expect((await source())?.managedEpisode).toMatchObject({id: episodeId, state: "live", disposition: null, deliveryOutcome: "merged " + url});
        expect((await readTask(taskId)).completedAt).toBe(verifiedAt);
        expect(withDaemonDb(daemon, db => db.prepare("SELECT ended_at,shutdown_at FROM managed_episodes WHERE id=?").get(episodeId)))
          .toEqual({ended_at: null, shutdown_at: null});
      }
      const before = await readTask(taskId);
      if (verified) expect(before.completedAt).toEqual(expect.any(Number));
      await expectContentClearsBorder(dialog);
      await expect(dialog).toContainText(verified ? before.outcome! : `Pull request ${delivery}. 1 dependent tasks still waiting`);
      const action = verified ? "Complete" : "End without shipping";
      await expect(dialog.getByRole("button", {name: verified ? "End without shipping" : "Complete", exact: true})).toHaveCount(0);
      if (evidenceDir) {
        await dialog.getByRole("button", {name: action, exact: true}).hover();
        await dialog.getByRole("heading").hover();
        await dialog.screenshot({path: join(evidenceDir, "confirmation.png")});
      }
      const ended = page.waitForResponse(r => new URL(r.url()).pathname === `/api/managed-episodes/${episodeId}/end` && r.request().method() === "POST");
      await dialog.getByRole("button", {name: action, exact: true}).click();
      expect((await ended).status()).toBe(200);
      await expect(dialog).toBeHidden();
      const after = await readTask(taskId);
      expect(after.status).toBe("done");
      if (dependent) {
        expect(after.outcome).toBe("Ended without shipping");
        const waiting = await readTask(dependent.id);
        expect(waiting.status).toBe("backlog");
        expect(waiting.dependencies[0]).toMatchObject({taskId, episodeId, satisfiedAt: null});
      } else {
        expect(after.outcome).toBe(before.outcome);
        expect(after.completedAt).toBe(before.completedAt);
      }
      expect(withDaemonDb(daemon, db => db.prepare("SELECT disposition FROM managed_episodes WHERE id=?").get(episodeId)?.disposition))
        .toBe(verified ? "Completed" : "Ended without shipping");
    });
  }
});

import { handOver, hasTmux, paneSession, PANE_AGENT_DAEMON, startPaneAgent } from "../fixtures/pane-agent.ts";

test.describe("managed terminal", () => {
  test.use(PANE_AGENT_DAEMON);
  test("live Complete rejects a stale standalone confirmation when the same terminal gains a task after preview rollback", async ({dashboard: page, daemon}) => {
    test.skip(!hasTmux(), "requires tmux");
    test.setTimeout(120000);
    await api(daemon, "/api/feature-flags", {kind: "flag", id: "managed-session-completion", enabled: true}, "PUT");
    const pane = startPaneAgent(daemon, {turns: true});
    try {
      const id = await paneSession(daemon, pane);
      const original = async () => (await api(daemon, "/api/sessions") as Session[]).find(s => s.id === id);
      const standalone = (await original())!;
      // The tmux fixture is external. Supply the exact launch witness that a daemon-launched terminal has.
      withDaemonDb(daemon, db => db.prepare(`INSERT INTO managed_launches(home, session_id, pid, started_at, extra_dirs)
        VALUES(?,?,?,?,'[]')`).run(pane.name, id, standalone.pid, standalone.startedAt!));
      // The pane fixture announces its first native conversation on /clear.
      execFileSync("tmux", ["send-keys", "-t", pane.id, "/clear", "Enter"]);
      await expect.poll(async () => (await original())?.managedEpisode?.state).toBe("live");
      const episodeId = (await original())!.managedEpisode!.id;
      expect((await original())!.managedEpisode!.taskId).toBeNull();
      await api(daemon, "/api/feature-flags", {kind: "flag", id: "managed-session-completion", enabled: false}, "PUT");
      const task: Task = await api(daemon, "/api/tasks", {
        repoRoot: daemon.repo, title: "Complete live terminal", intent: "Inspect the fixture",
        agent: "claude", kind: "ship", workflowId: null, backlog: true
      });
      const nav = page.getByRole("navigation", {name: "Sessions"});
      await nav.locator("button.rail-row").filter({hasText: standalone.name}).click();
      await page.locator(".act-complete").click();
      const standaloneDialog = page.getByRole("dialog", {name: "Complete session", exact: true});
      const endUrl = daemon.baseURL + "/api/managed-episodes/" + encodeURIComponent(episodeId) + "/end";
      const submitted = Promise.withResolvers<void>();
      const forward = Promise.withResolvers<void>();
      await page.route(endUrl, async route => {
        submitted.resolve();
        await forward.promise;
        await route.continue();
      }, {times: 1});
      const rejected = page.waitForResponse(endUrl);
      await standaloneDialog.getByRole("button", {name: "End without shipping"}).click();
      await submitted.promise;
      // Restore an in-place binding to this conversation. A handover would clear
      // the conversation and start a different work episode.
      try {
        await daemon.shutdown();
        withDaemonDb(daemon, db => {
          db.prepare("UPDATE tasks SET session_id=?, status='running' WHERE id=?").run(id, task.id);
          db.prepare(`INSERT INTO task_work_episode_bindings(task_id,episode_id,session_id,agent_session_id,bound_at,updated_at)
            SELECT ?,episode_id,session_id,agent_session_id,?,? FROM session_work_episodes WHERE episode_id=?`)
            .run(task.id, Date.now(), Date.now(), episodeId);
        });
        await daemon.restart();
        execFileSync("tmux", ["send-keys", "-t", pane.id, "Continue this conversation", "Enter"]);
        await expect.poll(async () => (await original())?.managedEpisode?.taskId).toBe(task.id);
      } finally { forward.resolve(); }
      const stale = await rejected;
      expect(stale.request().postDataJSON()).toEqual({expectedSessionId: id, expectedTaskId: null, expectedDisposition: "Ended without shipping"});
      expect(stale.status()).toBe(409);
      expect((await stale.json()).error).toContain("task binding changed");
      expect((await original())?.managedEpisode?.disposition).toBeNull();
      expect((await api(daemon, "/api/tasks") as Task[]).find(t => t.id === task.id)).toMatchObject({status: "running", outcome: null});
      await page.reload();
      const session = (await original())!;
      expect(session.runtime).toBe("terminal");
      expect(session.managedEpisode?.state).toBe("live");
      expect(session.managedEpisode!.id).toBe(episodeId);
      const birth = processBirth(session.pid);
      const card = page.getByRole("navigation", {name: "Sessions"}).locator("button.rail-row").filter({hasText: session.name});
      await card.click();
      await page.locator(".act-complete").click();
      const dialog = page.getByRole("dialog", {name: "Complete task and close session"});
      await expectContentClearsBorder(dialog);
      await expect(dialog).toContainText(task.title);
      await expect(dialog).toContainText("No observed pull request");
      await expect(dialog).not.toContainText("leaves the files");
      if (process.env.MC_E2E_EVIDENCE) {
        const root = artifactsDir("managed-episodes");
        mkdirSync(root, {recursive: true});
        const dir = mkdtempSync(join(root, "rollback-complete-"));
        await dialog.screenshot({path: join(dir, "confirm.png")});
      }
      expect(processGone(session.pid, birth)).toBe(false);
      await dialog.getByRole("button", {name: "End without shipping", exact: true}).click();
      await expect(dialog).toBeHidden();
      await expect.poll(() => processGone(session.pid, birth), {timeout: 30000}).toBe(true);
      await expect.poll(original, {timeout: 30000}).toBeUndefined();
      await expect(card).toHaveCount(0);
      await expect.poll(() => withDaemonDb(daemon, db => db.prepare(
        "SELECT state,disposition,end_session_id,shutdown_session_id,shutdown_at FROM managed_episodes WHERE id=?"
      ).get(episodeId)), {timeout: 30000}).toEqual({
        state: "ended", disposition: "Ended without shipping", end_session_id: id, shutdown_session_id: id, shutdown_at: expect.any(Number)
      });
    } finally { pane.cleanup(); }
  });

  test("recent closed history keeps older Resume, Complete and Retry shutdown actions available after restart", async ({ dashboard: page, daemon }) => {
    test.skip(!hasTmux(), "requires tmux");
    test.setTimeout(120000);
    const pane = startPaneAgent(daemon, { turns: true });
    try {
      const id = await paneSession(daemon, pane);
      await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
      await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").filter({ hasText: (await api(daemon, "/api/sessions") as Session[]).find(s => s.id === id)!.name }).first().click();
      await expect(page.locator(".act-complete")).toHaveCount(0);
      await expect(page.locator(".act-danger", { hasText: "kill" })).toBeVisible();
      const task: Task = await api(daemon, "/api/tasks", {
        repoRoot: daemon.repo, title: "Preserve my conversation", intent: "Inspect the fixture",
        agent: "claude", kind: "ship", workflowId: null, backlog: true
      });
      await handOver(daemon, task.id, id);
      let session: Session | undefined;
      await expect.poll(async () => {
        session = (await api(daemon, "/api/sessions") as Session[]).find(s => s.id === id);
        return session?.managedEpisode?.taskId;
      }).toBe(task.id);
      await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").filter({ hasText: session!.name }).first().click();
      await expect(page.locator(".act-complete")).toBeEnabled();
      await expect(page.locator(".act-danger", { hasText: "kill" })).toHaveCount(0);
      await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: false }, "PUT");
      const observedUrl = "https://github.com/example/demo/pull/221";
      const observed = await page.request.post(daemon.baseURL + "/hooks/PostToolUse", {
        headers: {"x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim()},
        data: {agent: session!.agent, sessionId: session!.agentSessionId, cwd: session!.cwd,
          env: {tmuxPane: pane.id}, toolName: "Bash", prCreated: true, prUrl: observedUrl}
      });
      expect(observed.status()).toBe(204);
      await expect.poll(async () => (await api(daemon, "/api/sessions") as Session[]).find(s => s.id === id)?.managedEpisode?.observedPrState).toBe("open");
      pane.cleanup();
      await expect.poll(async () => (await api(daemon, "/api/managed-episodes")).some((row: { state: string }) => row.state === "recoverable")).toBe(true);
      // Close the old dashboard so returning to the fleet hash loads the restarted daemon's history.
      await page.goto("about:blank");
      await daemon.shutdown();
      // Seed retained history while the fixture daemon is stopped. Keep an older
      // ending session without departure proof so its Retry action remains available.
      const waitingId = "waiting-for-terminal-exit";
      withDaemonDb(daemon, db => {
        const insert = db.prepare(`INSERT INTO managed_episodes(id,session_id,name,source,grants,attachments,
          provenance,state,disposition,shutdown_at) VALUES(?,?,?,?,'[]','[]','task',?,'Ended without shipping',?)`);
        insert.run(waitingId, waitingId, "Earlier pending shutdown", JSON.stringify({runtime: "terminal"}), "ending", null);
        for (let i = 0; i <= 50; i++) {
          const name = "Retained closure " + i;
          insert.run(name, name, name, "{}", "ended", Date.now() - 60000 + i);
        }
      });
      await daemon.restart();
      await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
      await page.goto(daemon.baseURL + "/#/fleet");
      const history = page.getByRole("region", { name: "Managed session history" });
      await expect(history.getByRole("article")).toHaveCount(2);
      const pending = history.getByRole("article").filter({hasText: "Earlier pending shutdown"});
      const retained: ManagedEpisodeView[] = await api(daemon, "/api/managed-episodes");
      expect(retained.filter(row => row.name.startsWith("Retained closure"))).toHaveLength(50);
      await expect(history.getByText(/Retained closure/)).toHaveCount(0);
      const retried = page.waitForResponse(r => r.url().endsWith(`/api/managed-episodes/${waitingId}/end`) && r.request().method() === "POST");
      await pending.getByRole("button", {name: "Retry shutdown"}).click();
      expect((await retried).ok()).toBe(true);
      await expect(pending).toContainText("Waiting for shutdown");
      await expect(history.getByText(task.title)).toBeVisible();
      await expect(history.getByRole("button", { name: "Resume", exact: true })).toBeEnabled();
      await history.getByRole("button", { name: "Complete", exact: true }).click();
      const confirmation = history.getByRole("article").filter({hasText: task.title});
      await expect(confirmation).toContainText("Pull request open.");
      await expect(confirmation).toContainText("0 dependent tasks still waiting.");
      await expect(confirmation.getByRole("button", {name: "End without shipping"})).toBeEnabled();
      if (process.env.MC_E2E_EVIDENCE) {
        mkdirSync(artifactsDir("managed-episodes"), { recursive: true });
        const dir = mkdtempSync(join(artifactsDir("managed-episodes"), "bounded-history-"));
        await confirmation.screenshot({ path: join(dir, "confirmation.png") });
        await history.screenshot({ path: join(dir, "history.png") });
      }
      await history.getByRole("button", { name: "End without shipping", exact: true }).click();
      await expect(confirmation).toHaveCount(0);
      expect((await api(daemon, "/api/tasks") as Task[]).find(t => t.id === task.id)?.outcome).toBe("Ended without shipping");
    } finally { pane.cleanup(); }
  });
});

import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { randomUUID } from "node:crypto";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";

test("standalone SDK completion preserves its access grant files; a mixed attachment falls back to Kill", async ({ dashboard: page, daemon }) => {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  // A suspended standalone SDK launch is durable provenance. No task owns either conversation.
  await daemon.shutdown();
  const ids = [randomUUID(), randomUUID()];
  const accessSentinel = join(daemon.secondRepo, "access-only-data");
  writeFileSync(accessSentinel,"access-only bytes");
  const managedPath = join(daemon.repo, "guarded-slot");
  mkdirSync(managedPath);
  const sentinel = join(managedPath, "unsaved");
  writeFileSync(sentinel, "dirty standalone attachment");
  withDaemonDb(daemon, db => {
    db.prepare("INSERT INTO worktree_slots(id,pool_id,ordinal,path,state,version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
      .run("fixture-slot", "fixture-pool", 1, managedPath, "leased", 1, Date.now(), Date.now());
    ids.forEach((id, i) => db.prepare(`INSERT INTO sdk_sessions(id,agent,agent_session_id,cwd,extra_dirs_json,status,created_at,updated_at,display_name)
      VALUES(?,?,?,?,?,'suspended',?,?,?)`).run("sdk:" + id, "claude", id, daemon.secondRepo, JSON.stringify(i ? [daemon.repo, managedPath] : []),
      Date.now(), Date.now(), i ? "Mixed standalone" : "Access only"));
  });
  await daemon.restart();
  await page.reload();
  const sessions = async (): Promise<Session[]> => api(daemon, "/api/sessions");
  await expect.poll(async () => (await sessions()).find(s => s.id === "sdk:" + ids[1])?.managedEpisode?.refusal,
    { timeout: 45000 }).toContain("Guarded checkout recovery unavailable");
  const rail = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row");
  await rail.filter({ hasText: "Mixed standalone" }).click();
  await expect(page.locator(".act-complete")).toHaveCount(0);
  await expect(page.locator(".act-danger", { hasText: "kill" })).toBeVisible();
  await expect(page.getByText("Guarded checkout recovery unavailable for mission.", { exact: true })).toHaveCount(0);
  const killDialog = page.getByRole("dialog", {name: "Kill session"});
  // These fixture profiles use the default selection bindings. First prove the
  // Kill chord is active on the fallback session, then switch the selection.
  await page.keyboard.press("k");
  await expect(killDialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(killDialog).toBeHidden();
  await rail.filter({ hasText: "Access only" }).click();
  await expect(page.locator(".act-danger", { hasText: "kill" })).toHaveCount(0);
  await expect(page.locator(".act-complete")).toBeEnabled();
  await page.keyboard.press("k");
  await expect(killDialog).toBeHidden();
  const episode = (await sessions()).find(s => s.id === "sdk:" + ids[0])?.managedEpisode;
  expect(episode?.state).toBe("live");
  await page.keyboard.press("c");
  const dialog = page.getByRole("dialog", { name: "Complete session" });
  await expectContentClearsBorder(dialog);
  const confirm = dialog.getByRole("button", {name: "End without shipping", exact: true});
  await expect(confirm).toBeEnabled();
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(artifactsDir("managed-episodes/standalone-shortcuts"), { recursive: true });
    await dialog.screenshot({ path: join(artifactsDir("managed-episodes/standalone-shortcuts"), "complete.png") });
  }
  const endUrl = daemon.baseURL + "/api/managed-episodes/" + encodeURIComponent(episode!.id) + "/end";
  const conflict = "The session binding changed or is transferring";
  const release = Promise.withResolvers<void>();
  await page.route(endUrl, async route => {
    await release.promise;
    await route.fulfill({status: 409, json: {ok: false, error: conflict}});
  }, {times: 1});
  const rejected = page.waitForResponse(endUrl);
  try {
    await confirm.click();
    await expect(dialog.getByRole("button", {name: "Completing…"})).toBeDisabled();
  } finally {
    release.resolve();
  }
  expect((await rejected).status()).toBe(409);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(conflict, {exact: true})).toBeVisible();
  await expect(confirm).toBeEnabled();
  if (process.env.MC_E2E_EVIDENCE) {
    await dialog.screenshot({path: join(artifactsDir("managed-episodes/standalone-shortcuts"), "rejected.png")});
  }

  const retried = page.waitForResponse(endUrl);
  await confirm.click();
  expect((await retried).status()).toBe(200);
  await expect(dialog).toBeHidden();
  await api(daemon, `/api/sessions/${encodeURIComponent("sdk:" + ids[1])}/kill`, {});
  await expect.poll(async () => (await sessions()).some(s => s.id === "sdk:" + ids[1])).toBe(false);
  await daemon.shutdown();
  await daemon.restart();
  const history = await api(daemon, "/api/managed-episodes");
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ taskId: null, disposition: "Ended without shipping" });
  expect(withDaemonDb(daemon, db => db.prepare("SELECT COUNT(*) AS total FROM managed_episode_checkouts").get()?.total)).toBe(0);
  expect(readFileSync(accessSentinel, "utf8")).toBe("access-only bytes");
  expect(readFileSync(sentinel, "utf8")).toBe("dirty standalone attachment");
});

test.describe("guarded history resume", () => {
  test.use({ daemonEnv: { MC_E2E_TERMINAL_BOUNDARY: "1", MC_E2E_RESUME_TOOLS: "1", MISSION_POLL_MS: "100" } });
  test("history resumes after restart and rejects a delayed Complete for the original runtime after adoption", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120000);
    const nativeId = randomUUID();
    const id = "sdk:" + nativeId;
    await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
    await daemon.shutdown();
    withDaemonDb(daemon, db => {
      db.prepare(`INSERT INTO sdk_sessions(id,agent,agent_session_id,cwd,extra_dirs_json,status,created_at,updated_at,display_name)
        VALUES(?,?,?,?,?,'suspended',?,?,?)`).run(id, "claude", nativeId, daemon.repo, "[]", Date.now(), Date.now(), "Resume my conversation");
    });
    await daemon.restart();
    const sessions = async (): Promise<Session[]> => api(daemon, "/api/sessions");
    await expect.poll(async () => (await sessions()).find(s => s.id === id)?.managedEpisode?.id).toBeTruthy();
    const original = (await sessions()).find(s => s.id === id)!;
    await api(daemon, `/api/sessions/${encodeURIComponent(id)}/send`, { text: "Inspect the fixture", submit: true, origin: "human" });
    await expect.poll(async () => (await sessions()).find(s => s.id === id)?.state).toBe("idle");
    await api(daemon, `/api/sessions/${encodeURIComponent(id)}/send`, { text: "E2E_EXIT_SDK_PROCESS", submit: true, origin: "human" });
    await expect.poll(async () => (await api(daemon, "/api/managed-episodes")).find((e: { id: string }) => e.id === original.managedEpisode!.id)?.state).toBe("recoverable");
    await expect.poll(() => withDaemonDb(daemon, db =>
      db.prepare("SELECT runtime_closed_at FROM sdk_sessions WHERE id=?").get(id)?.runtime_closed_at)).toBeTruthy();
    expect(withDaemonDb(daemon, db =>
      db.prepare("SELECT recovery_process_json FROM sdk_sessions WHERE id=?").get(id)?.recovery_process_json)).toBeNull();
    await daemon.shutdown();
    await daemon.restart();
    await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
    await page.goto(daemon.baseURL + "/#/fleet");
    let failRead = true;
    await page.route("**/api/managed-episodes", route => failRead
      ? route.fulfill({status: 503, body: "unavailable"}) : route.continue());
    await page.reload();
    const history = page.getByRole("region", { name: "Managed session history" });
    const discoveryBlock = join(daemon.recordDir, "discovery-block");
    const forward = Promise.withResolvers<void>();
    try {
      await expect(history.getByRole("alert")).toContainText("Could not load session history");
      failRead = false;
      await expect(history.getByText("Resume my conversation")).toBeVisible();
      mkdirSync(daemon.recordDir, {recursive: true});
      writeFileSync(discoveryBlock, "hold successor discovery");
      await page.route("**/api/terminal-targets", route => route.fulfill({status: 503}));
      await history.getByRole("button", { name: "Resume", exact: true }).click();
      await expect(history.getByRole("alert")).toContainText("Retry Resume");
      await expect(history.getByRole("button", { name: /Ghostty/ })).toHaveCount(0);
      await page.unroute("**/api/terminal-targets");
      await history.getByRole("button", { name: "Resume", exact: true }).click();
      const launched = page.waitForResponse(r => r.url().endsWith("/resume") && r.request().method() === "POST");
      await history.getByRole("button", { name: /Ghostty/ }).click();
      const response = await launched;
      expect(response.ok(), await response.text()).toBe(true);
      await expect(history).toContainText("Waiting for resume launch confirmation");
      await history.getByRole("button", {name: "Complete", exact: true}).click();
      const confirm = history.getByRole("button", {name: "End without shipping", exact: true});
      await expect(confirm).toBeEnabled();
      if (process.env.MC_EVIDENCE_DIR || process.env.MC_E2E_EVIDENCE) {
        const root = process.env.MC_EVIDENCE_DIR || artifactsDir("managed-episodes");
        mkdirSync(root, {recursive: true});
        await history.screenshot({path: join(mkdtempSync(join(root, "pending-resume-")), "confirmation.png")});
      }
      const episodeId = original.managedEpisode!.id;
      const endUrl = daemon.baseURL + "/api/managed-episodes/" + encodeURIComponent(episodeId) + "/end";
      const submitted = Promise.withResolvers<void>();
      await page.route(endUrl, async route => {
        submitted.resolve();
        await forward.promise;
        await route.continue();
      }, {times: 1});
      const ended = page.waitForResponse(endUrl);
      await confirm.click();
      await submitted.promise;
      rmSync(discoveryBlock);
      const successor = async () => (await sessions()).find(s => s.runtime === "terminal" && s.managedEpisode?.id === episodeId);
      await expect.poll(async () => (await successor())?.agentSessionId, {timeout: 30000}).toBe(original.agentSessionId);
      const adoptedId = (await successor())!.id;
      expect(adoptedId).not.toBe(id);
      forward.resolve();
      const stale = await ended;
      expect(stale.request().postDataJSON()).toMatchObject({expectedSessionId: id});
      expect(stale.status()).toBe(409);
      expect((await stale.json()).error).toContain("session changed");
      await expect(history).toBeHidden();
      expect((await successor())?.managedEpisode).toMatchObject({id: episodeId, sessionId: adoptedId, state: "live", disposition: null});
      const modeChange = await page.request.post(daemon.baseURL + "/hooks/PostToolUse", {
        headers: {"x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim()},
        data: {agent: original.agent, sessionId: nativeId, cwd: original.cwd, env: {}, toolName: "Read", permissionMode: "plan"}
      });
      expect(modeChange.status()).toBe(204);
      await expect.poll(async () => (await successor())?.permissionMode).toBe("plan");
      expect(withDaemonDb(daemon, db => db.prepare(`SELECT session_id, json_extract(source,'$.permissionMode') AS mode,
        receipt IS NOT NULL AS pending FROM managed_episodes WHERE id=?`).get(episodeId)))
        .toEqual({session_id: adoptedId, mode: "plan", pending: 1});
      expect(withDaemonDb(daemon, db => db.prepare("SELECT ended_at, shutdown_at FROM managed_episodes WHERE id=?").get(episodeId)))
        .toEqual({ended_at: null, shutdown_at: null});
    } finally {
      forward.resolve();
      rmSync(discoveryBlock, {force: true});
      writeFileSync(join(daemon.recordDir, "resume-stop"), "stop");
    }
  });

  test("Retry shutdown ends a board-resumed session whose terminal closed before its guard completed the lease", async ({ dashboard: page, daemon }) => {
    // Two daemon restarts, a terminal resume and five waits of up to 30 s each: about 35 s on an
    // idle machine, and more than 120 s on a loaded one, so the budget covers its own waits.
    test.setTimeout(240_000);
    const nativeId = randomUUID();
    const id = "sdk:" + nativeId;
    const name = "Resident resumed in a closed terminal";
    await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
    await daemon.shutdown();
    withDaemonDb(daemon, db => {
      db.prepare(`INSERT INTO sdk_sessions(id,agent,agent_session_id,cwd,extra_dirs_json,status,created_at,updated_at,display_name)
        VALUES(?,?,?,?,?,'suspended',?,?,?)`).run(id, "claude", nativeId, daemon.repo, "[]", Date.now(), Date.now(), name);
    });
    await daemon.restart();
    const sessions = async (): Promise<Session[]> => api(daemon, "/api/sessions");
    await expect.poll(async () => (await sessions()).find(s => s.id === id)?.managedEpisode?.id).toBeTruthy();
    const episodeId = (await sessions()).find(s => s.id === id)!.managedEpisode!.id;
    await api(daemon, `/api/sessions/${encodeURIComponent(id)}/send`, { text: "Inspect the fixture", submit: true, origin: "human" });
    await expect.poll(async () => (await sessions()).find(s => s.id === id)?.state).toBe("idle");
    await api(daemon, `/api/sessions/${encodeURIComponent(id)}/send`, { text: "E2E_EXIT_SDK_PROCESS", submit: true, origin: "human" });
    const episode = async (): Promise<ManagedEpisodeView | undefined> =>
      (await api(daemon, "/api/managed-episodes") as ManagedEpisodeView[]).find(e => e.id === episodeId);
    await expect.poll(async () => (await episode())?.state).toBe("recoverable");
    await expect.poll(() => withDaemonDb(daemon, db =>
      db.prepare("SELECT runtime_closed_at FROM sdk_sessions WHERE id=?").get(id)?.runtime_closed_at)).toBeTruthy();
    await daemon.shutdown();
    await daemon.restart();

    // 1. Resume from the board. The terminal boundary runs the production wrapper and guard.
    await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
    await page.goto(daemon.baseURL + "/#/fleet");
    const region = page.getByRole("region", { name: "Managed session history" });
    const card = region.getByRole("article").filter({ hasText: name });
    let guardPid = 0;
    mkdirSync(daemon.recordDir, { recursive: true });
    try {
      await card.getByRole("button", { name: "Resume", exact: true }).click();
      const launched = page.waitForResponse(r => r.url().endsWith("/resume") && r.request().method() === "POST");
      await card.getByRole("button", { name: /Ghostty/ }).click();
      expect((await launched).ok()).toBe(true);
      const successor = async () => (await sessions()).find(s => s.runtime === "terminal" && s.managedEpisode?.id === episodeId);
      await expect.poll(async () => (await successor())?.agentSessionId, { timeout: 30000 }).toBe(nativeId);
      await expect(card).toBeHidden();
      const boundary = join(daemon.home, "terminal-boundary.json");
      const home = dirname(JSON.parse(readFileSync(boundary, "utf8")).argv[1]);
      const lease = readResumeLease(resumeLeaseRoot(daemon.home), basename(home));
      guardPid = (JSON.parse(readFileSync(join(home, "terminal-launch.json"), "utf8")) as { pid: number }).pid;
      expect(resumeLeaseStatus(lease)).toMatchObject({ state: "claimed", owner: { pid: guardPid } });
      // The guard recorded the agent it spawned, so its exit can be verified without adoption.
      await expect.poll(() => readResumeAgentLaunch(lease)?.pid ?? 0).toBeGreaterThan(0);
      expect(processGone(guardPid)).toBe(false);

      // 2. The guard can no longer finish its lease (held here so it cannot win a race to
      //    complete), the operator exits the agent, and the terminal window closes.
      process.kill(guardPid, "SIGSTOP");
      writeFileSync(join(daemon.recordDir, "resume-stop"), "stop");
      rmSync(boundary);
      await expect.poll(async () => (await successor()) === undefined, { timeout: 30000 }).toBe(true);
      await expect.poll(async () => (await episode())?.state, { timeout: 30000 }).toBe("recoverable");
      expect((await episode())?.receiptPending).toBe(true);

      // 3. End the card from history. Its guard still exists, so shutdown waits for it.
      await card.getByRole("button", { name: "Complete", exact: true }).click();
      await card.getByRole("button", { name: "End without shipping", exact: true }).click();
      await expectEpisodeStatus(card, "Ended without shipping", "Waiting for resume launch confirmation", { timeout: 30000 });
      await expect(card.getByRole("button", { name: "Retry shutdown" })).toBeVisible();
      // Soft, so a run without the fix still reaches the stuck shutdown below.
      await expect.soft(card.locator(".mh-hold")).toHaveText(`Waiting for the terminal guard (PID ${guardPid}) of the resumed session to exit. Close the resumed agent in its terminal, then retry shutdown.`);
      const evidenceDir = artifactsDir("managed-episodes/closed-terminal-guard");
      if (process.env.MC_E2E_EVIDENCE) {
        mkdirSync(evidenceDir, { recursive: true });
        await card.screenshot({ path: join(evidenceDir, "guard-running.png") });
      }

      // 4. The guard dies with its terminal before writing completed.json; nothing alive can finish the lease.
      process.kill(guardPid, "SIGKILL");
      await expect.poll(() => processGone(guardPid), { timeout: 30000 }).toBe(true);
      expect(resumeLeaseStatus(lease).state).toBe("claimed");
      expect(existsSync(join(lease.root, "leases", lease.id, "completed.json"))).toBe(false);
      const retried = page.waitForResponse(r => new URL(r.url()).pathname === `/api/managed-episodes/${episodeId}/end` && r.request().method() === "POST");
      await card.getByRole("button", { name: "Retry shutdown" }).click();
      expect((await retried).ok()).toBe(true);

      // 5. Shutdown completes and the card leaves Session history.
      await expect(card).toHaveCount(0, { timeout: 30000 });
      expect(withDaemonDb(daemon, db => db.prepare("SELECT state,receipt,shutdown_at FROM managed_episodes WHERE id=?").get(episodeId)))
        .toEqual({ state: "ended", receipt: null, shutdown_at: expect.any(Number) });
      // Only the receipt was released; the claimed lease is retained for inspection.
      expect(resumeLeaseStatus(lease).state).toBe("claimed");
      if (process.env.MC_E2E_EVIDENCE) await page.screenshot({ path: join(evidenceDir, "closed.png") });
    } finally {
      // After a timeout Playwright tears the daemon fixture down, state home included, while this
      // block is still unwinding. Writing the stop file then threw ENOENT and hid the timeout.
      if (existsSync(daemon.recordDir)) writeFileSync(join(daemon.recordDir, "resume-stop"), "stop");
      if (guardPid && !processGone(guardPid)) process.kill(guardPid, "SIGKILL");
    }
  });
});

test.describe("in-process Pi recovery", () => {
  test.use({daemonEnv: {MC_E2E_TERMINAL_BOUNDARY: "1", MC_E2E_MIXED_EPISODE: "1",
    MISSION_PI_EXTENSION: resolve("dist/pi-integration/extension.js")}});
  test("Board shows pending shutdown after live Complete while its fleet membership stays unchanged", async ({dashboard: page, daemon}) => {
    await api(daemon, "/api/feature-flags", {kind: "flag", id: "managed-session-completion", enabled: true}, "PUT");
    await api(daemon, "/api/setup/install", {id: "pi-integration"});
    await api(daemon, "/api/harnesses/config", {sessionRuntime: {pi: "sdk"}}, "PUT");
    const task: Task = await api(daemon, "/api/tasks", {repoRoot: daemon.repo, title: "Pending Pi shutdown",
      intent: "Inspect the fixture", kind: "chat", agent: "pi", model: "amazon-bedrock/deepseek.v3.2", workflowId: null});
    const source = async () => (await api(daemon, "/api/sessions") as Session[]).find(s => s.task?.id === task.id);
    await expect.poll(async () => (await source())?.managedEpisode?.state, {timeout: 45000}).toBe("live");
    await api(daemon, "/api/ui/config", {layout: "board"}, "PUT");
    const initial = page.waitForResponse(r => new URL(r.url()).pathname === "/api/managed-episodes");
    await page.reload();
    expect(await (await initial).json()).toEqual([]);
    await page.locator(".tile").filter({hasText: task.title}).first().click();
    await page.locator(".act-complete").click();
    const dialog = page.getByRole("dialog", {name: "Complete task and close session"});
    const hold = join(daemon.home, "hold-pi-disposal");
    writeFileSync(hold, "");
    const history = page.getByRole("region", {name: "Managed session history"}).getByRole("article").filter({hasText: task.title});
    try {
      await dialog.getByRole("button", {name: "End without shipping"}).click();
      await expect(dialog).toBeHidden();
      await expect(history).toContainText("Waiting for shutdown");
      await expect(history.getByRole("button", {name: "Retry shutdown"})).toBeEnabled();
      const pending = (await api(daemon, "/api/managed-episodes") as ManagedEpisodeView[]).find(e => e.taskId === task.id);
      expect(pending?.holdReason).toBeTruthy();
      await expect(history).toContainText(pending!.holdReason!);
      expect(await source()).toBeDefined();
      if (process.env.MC_E2E_EVIDENCE) {
        const root = artifactsDir("managed-episodes");
        mkdirSync(root, {recursive: true});
        await history.screenshot({path: join(mkdtempSync(join(root, "inspector-pending-")), "board.png")});
      }
      // Clear the fixture failure at the Retry request, so a scheduled sweep cannot
      // finish the episode between the operator seeing the button and clicking it.
      await page.route(daemon.baseURL + "/api/managed-episodes/" + encodeURIComponent(pending!.id) + "/end", async route => {
        rmSync(hold, {force: true});
        await route.continue();
      }, {times: 1});
      await history.getByRole("button", {name: "Retry shutdown"}).click();
      await expect(history).toContainText("Closed");
    } finally { rmSync(hold, {force: true}); }
  });

  test("a daemon crash without a saved PID leaves Pi history able to Resume and Complete", async ({dashboard: page, daemon}) => {
    test.setTimeout(120000);
    await api(daemon, "/api/feature-flags", {kind: "flag", id: "managed-session-completion", enabled: true}, "PUT");
    await api(daemon, "/api/setup/install", {id: "pi-integration"});
    await api(daemon, "/api/harnesses/config", {sessionRuntime: {pi: "sdk"}}, "PUT");
    const task: Task = await api(daemon, "/api/tasks", {repoRoot: daemon.repo, title: "Recover Pi after crash",
      intent: "Inspect the fixture", kind: "chat", agent: "pi", model: "amazon-bedrock/deepseek.v3.2", workflowId: null});
    let source!: Session;
    await expect.poll(async () => {
      source = (await api(daemon, "/api/sessions") as Session[]).find(s => s.task?.id === task.id)!;
      return source?.agentSessionId && source.managedEpisode && !source.managedEpisode.refusal && source.state;
    }, {timeout: 45000}).toBe("idle");
    expect(source.runtime).toBe("sdk");
    await daemon.crash();
    // Model a launch for which process inventory was unavailable. SIGKILL above
    // leaves Pi no chance to run its disposal callback.
    withDaemonDb(daemon, db => {
      expect(db.prepare("SELECT runtime_closed_at FROM sdk_sessions WHERE id=?").get(source.id)?.runtime_closed_at).toBeNull();
      db.prepare("UPDATE sdk_sessions SET recovery_process_json=NULL WHERE id=?").run(source.id);
    });
    await daemon.restart();
    await api(daemon, "/api/ui/config", {layout: "board"}, "PUT");
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.reload();
    const history = page.getByRole("region", {name: "Managed session history"}).getByRole("article").filter({hasText: task.title});
    await expectEpisodeStatus(history, "Unexpected exit", "Recoverable");
    expect(withDaemonDb(daemon, db => db.prepare("SELECT runtime_closed_at FROM sdk_sessions WHERE id=?").get(source.id)?.runtime_closed_at)).toBeTruthy();
    if (process.env.MC_E2E_EVIDENCE) {
      mkdirSync(artifactsDir("managed-episodes"), {recursive: true});
      await history.screenshot({path: join(artifactsDir("managed-episodes"), "pi-after-daemon-crash.png")});
    }
    await history.getByRole("button", {name: "Resume", exact: true}).click();
    const launched = page.waitForResponse(r => r.url().endsWith("/resume") && r.request().method() === "POST");
    await history.getByRole("button", {name: /Ghostty/}).click();
    const response = await launched;
    expect(response.ok(), await response.text()).toBe(true);
    // The terminal boundary accepts the guarded command and leaves it queued.
    // Complete must revoke it before confirming shutdown for the original Pi session.
    await expect(history.getByText(/Waiting for resume launch confirmation/)).toBeVisible();
    await history.getByRole("button", {name: "Complete", exact: true}).click();
    await history.getByRole("button", {name: "End without shipping", exact: true}).click();
    await expectEpisodeStatus(history, "Ended without shipping", "Closed");
    expect(withDaemonDb(daemon, db => db.prepare("SELECT shutdown_session_id FROM managed_episodes WHERE id=?")
      .get(source.managedEpisode!.id)?.shutdown_session_id)).toBe(source.id);
  });
});

/** A service survives the exit of its launcher. Only the fixture owner retires it. */
async function startRolloverService() {
  const server = `
    const http = require("node:http").createServer((_req, res) => res.end(String(process.pid)));
    http.listen(0, "127.0.0.1", () => process.send({pid: process.pid, port: http.address().port}));
    setTimeout(() => process.exit(0), 120000).unref();
  `;
  const launcher = spawn(process.execPath, ["-e", `
    const child = require("node:child_process").spawn(process.execPath, ["-e", process.argv[1]],
      {stdio: ["ignore", "ignore", "inherit", "ipc"]});
    process.once("disconnect", () => child.kill());
    child.once("error", () => process.exit(1));
    child.once("exit", code => process.exit(code || 1));
    child.once("message", ready => process.send(ready));
    process.once("message", () => process.exit(0));
  `, server], {stdio: ["ignore", "ignore", "inherit", "ipc"]});
  const exited = once(launcher, "exit");
  const controller = new AbortController();
  const ready = once(launcher, "message", {signal: controller.signal});
  const timeout = setTimeout(() => controller.abort(), 10_000);
  let message;
  try {
    [message] = await Promise.race([ready, exited.then(([code, signal]) => {
      throw new Error(`Rollover service exited before readiness (${signal ?? code})`);
    })]);
  } catch (error) {
    if (launcher.connected) launcher.disconnect();
    await exited;
    throw error;
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
  const {pid, port} = message as {pid: number; port: number};
  const birth = processBirth(pid);
  const retire = () => {
    if (launcher.connected) launcher.disconnect();
    if (!processGone(pid, birth)) process.kill(pid, "SIGTERM");
  };
  return {pid, birth, url: `http://127.0.0.1:${port}/`, retire,
    orphan: async () => { launcher.send("orphan"); await exited; }};
}

test.describe("child-process SDK recovery", () => {
  // Each crash leaves real orphan processes in the host-wide recovery inventory.
  // Finish reaping this fixture’s children before another one starts observing.
  test.describe.configure({mode: "default"});
  // Without a tracked lifetime, recovery must rule out every process born during the crashed
  // daemon's tenure. These tests assert which process is named and that the refusal clears, so
  // the daemon's inventory is scoped to this worker's own process tree plus the processes a test
  // deliberately orphans. Another worker's leftovers can then never be named or hold a refusal.
  const inventory = scopedProcessInventory();
  test.use({daemonEnv: {MC_E2E_TERMINAL_BOUNDARY: "1", MC_E2E_MIXED_EPISODE: "1", MISSION_PS_BIN: inventory.ps}});
  test.beforeEach(() => inventory.reset());
  for (const [agent, action, legacy] of [["claude", "Resume", false], ["codex", "Complete", false],
    ["claude", "Resume", true]] as const) {
    test(`${action} from history after daemon crash waits for the surviving ${legacy ? "pre-tracking " : ""}${agent} child to exit${legacy ? " while an independent service keeps running" : action === "Complete" ? " and Retry shutdown stays pending" : ""}`, async ({dashboard: page, daemon}) => {
      test.setTimeout(120000);
      const nativeId = randomUUID();
      let id = "sdk:" + nativeId;
      const name = "Recover " + (legacy ? "older " : "") + agent + " child";
      await api(daemon, "/api/feature-flags", {kind: "flag", id: "managed-session-completion", enabled: true}, "PUT");
      await daemon.shutdown();
      // This service belongs to a different launcher. Its parent predates the
      // SDK daemon and the service itself starts during that daemon's tenure.
      const launcher = legacy ? spawn(process.execPath, ["-e", `
        const {spawn} = require("node:child_process");
        let service;
        process.on("message", () => {
          service = spawn(process.execPath, ["-e", "process.stdin.resume()"], {stdio:["pipe", "ignore", "ignore"]});
          process.send(service.pid);
        });
        process.on("disconnect", () => { service?.stdin.end(); });
      `], {stdio:["ignore", "ignore", "ignore", "ipc"]}) : null;
      let servicePid = 0;
      let serviceBirth: string | undefined;
      let serviceRequestedAt = 0;
      let serviceReadyAt = 0;
      // An unrelated process orphaned inside the same tenure and alive for the whole test: on an
      // unscoped inventory it is as ambiguous as the fixture child and would hold every refusal.
      let foreignPid = 0;
      let foreignRequestedAt = 0;
      let foreignReadyAt = 0;
      try {
        if (launcher) {
          // Even the latest birth compatible with the launcher's whole-second ps
          // timestamp must predate the daemon whose children recovery will inspect.
          const start = execFileSync("ps", ["-p", String(launcher.pid), "-o", "lstart="], {
            encoding: "utf8", env: {...process.env, TZ: "UTC0", LC_ALL: "C"}
          });
          const latestBirth = psStartUpperBound(Date.parse(start.trim() + " UTC"));
          await expect.poll(Date.now).toBeGreaterThanOrEqual(latestBirth);
        } else {
          withDaemonDb(daemon, db => {
            db.prepare(`INSERT INTO sdk_sessions(id,agent,agent_session_id,cwd,extra_dirs_json,status,created_at,updated_at,display_name)
              VALUES(?,?,?,?,'[]','suspended',?,?,?)`).run(id, agent, nativeId, daemon.repo, Date.now(), Date.now(), name);
          });
        }
        await daemon.restart();
        let task: Task | undefined;
        if (launcher) {
          const started = once(launcher, "message");
          serviceRequestedAt = Date.now();
          launcher.send("start");
          [servicePid] = await started;
          serviceReadyAt = Date.now();
          expect(servicePid).toBeGreaterThan(1);
          serviceBirth = processBirth(servicePid);
          foreignRequestedAt = Date.now();
          foreignPid = Number(execFileSync("/bin/sh", ["-c", "/bin/sleep 600 >/dev/null 2>&1 & echo $!"], {encoding: "utf8"}).trim());
          foreignReadyAt = Date.now();
          expect(foreignPid).toBeGreaterThan(1);
          await api(daemon, "/api/harnesses/config", {sessionRuntime: {[agent]: "sdk"}}, "PUT");
          task = await api(daemon, "/api/tasks", {repoRoot: daemon.repo, title: name, intent: "Inspect the fixture",
            kind: "chat", agent, workflowId: null});
        }
        let episodeId!: string;
        await expect.poll(async () => {
          const source = (await api(daemon, "/api/sessions") as Session[]).find(s => task ? s.task?.id === task.id : s.id === id);
          if (source) id = source.id;
          episodeId = source?.managedEpisode?.id ?? "";
          return !!episodeId && !!source?.agentSessionId;
        }, {timeout: 45000}).toBe(true);
        const child = withDaemonDb(daemon, db => db.prepare(`SELECT pid FROM sdk_child_lifetimes c JOIN sdk_sessions s
          ON s.id=c.session_id AND s.driver_instance=c.driver_instance WHERE s.id=? AND c.closed=0`).get(id));
        expect(child).toBeTruthy();
        const pid = Number(child!.pid);
        // The crash reparents this child out of the worker's tree; it stays in the inventory.
        inventory.allow(pid);
        // Keep the known fixture child alive through stdin EOF until both history actions have been observed.
        process.kill(pid, "SIGSTOP");
        const history = page.getByRole("region", {name: "Managed session history"}).getByRole("article").filter({hasText: name});
        try {
          await daemon.crash();
          withDaemonDb(daemon, db => {
            expect(db.prepare("SELECT runtime_closed_at FROM sdk_sessions WHERE id=?").get(id)?.runtime_closed_at).toBeNull();
            db.prepare("UPDATE sdk_sessions SET recovery_process_json=NULL WHERE id=?").run(id);
            if (legacy) {
              db.prepare("UPDATE sdk_sessions SET tracked_child_daemon=NULL WHERE id=?").run(id);
              expect(db.prepare("DELETE FROM sdk_child_lifetimes WHERE session_id=?").run(id).changes).toBe(1);
            }
          });
          await daemon.restart();
          if (launcher) {
            const fence = withDaemonDb(daemon, db => db.prepare("SELECT retired_child_earliest,retired_child_latest FROM sdk_sessions WHERE id=?").get(id))!;
            // The launch request and the acknowledgement bracket the real fork on the
            // same wall clock as the fence, independently of ps timestamp precision.
            expect(serviceRequestedAt).toBeGreaterThanOrEqual(Number(fence.retired_child_earliest));
            expect(serviceReadyAt).toBeLessThanOrEqual(Number(fence.retired_child_latest));
            expect(foreignRequestedAt).toBeGreaterThanOrEqual(Number(fence.retired_child_earliest));
            expect(foreignReadyAt).toBeLessThanOrEqual(Number(fence.retired_child_latest));
          }
          await api(daemon, "/api/ui/config", {layout: "board"}, "PUT");
          await page.goto(daemon.baseURL + "/#/fleet");
          await page.reload();
          await expectEpisodeStatus(history, "Unexpected exit", "Recoverable");
          const resume = await page.request.post(daemon.baseURL + `/api/managed-episodes/${episodeId}/resume`,
            {data: {backend: "ghostty", payload: "agent"}});
          expect(resume.status()).toBe(409);
          expect((await resume.json()).error).toContain("Original runtime departure is unconfirmed");
          if (legacy) {
            await history.getByRole("button", {name: "Resume", exact: true}).click();
            await history.getByRole("button", {name: /Ghostty/}).click();
            const alert = page.getByRole("region", {name: "Managed session history"}).getByRole("alert");
            await expect(alert).toContainText(`PID ${pid} (started`);
            await expect(alert).toContainText("start a replacement and retire the old process");
            if (process.env.MC_E2E_EVIDENCE) {
              mkdirSync(artifactsDir("managed-episodes"), {recursive: true});
              await alert.screenshot({path: join(artifactsDir("managed-episodes"), "legacy-unresolved-process.png")});
            }
          }
          if (action === "Complete") {
            await history.getByRole("button", {name: "Complete", exact: true}).click();
            await history.getByRole("button", {name: "End without shipping", exact: true}).click();
            await expect(history.getByText(/Runtime departure has not been verified/)).toBeVisible();
            const retry = page.waitForResponse(response => new URL(response.url()).pathname ===
              `/api/managed-episodes/${episodeId}/end` && response.request().method() === "POST");
            await history.getByRole("button", {name: "Retry shutdown"}).click();
            expect((await retry).ok()).toBe(true);
            await expect(history.getByText(/Runtime departure has not been verified/)).toBeVisible();
            expect(withDaemonDb(daemon, db => db.prepare("SELECT state FROM managed_episodes WHERE id=?").get(episodeId)?.state)).toBe("ending");
            if (process.env.MC_E2E_EVIDENCE) {
              mkdirSync(artifactsDir("managed-episodes"), {recursive: true});
              await history.screenshot({path: join(artifactsDir("managed-episodes"), "codex-retry-pending.png")});
            }
          }
          expect(withDaemonDb(daemon, db => db.prepare("SELECT shutdown_at FROM managed_episodes WHERE id=?").get(episodeId)?.shutdown_at)).toBeNull();
        } finally {
          // The child stayed stopped at this PID and its daemon is gone. On continuation it consumes EOF and exits.
          process.kill(pid, "SIGCONT");
        }
        if (action === "Resume") {
          await expect.poll(() => processGone(pid)).toBe(true);
          // The foreign orphan is still running; only the scoped inventory keeps it out of the decision.
          if (foreignPid) expect(processGone(foreignPid)).toBe(false);
          await history.getByRole("button", {name: "Resume", exact: true}).click();
          const submitted = page.waitForResponse(r => r.url().endsWith("/resume") && r.request().method() === "POST");
          await history.getByRole("button", {name: /Ghostty/}).click();
          const response = await submitted;
          expect(response.ok(), await response.text()).toBe(true);
          await expect(history.getByText(/Waiting for resume launch confirmation/)).toBeVisible();
          if (process.env.MC_E2E_EVIDENCE) {
            mkdirSync(artifactsDir("managed-episodes"), {recursive: true});
            await history.screenshot({path: join(artifactsDir("managed-episodes"), legacy ? "legacy-resume-same-boot.png" : "claude-resume-after-crash.png")});
          }
          await history.getByRole("button", {name: "Complete", exact: true}).click();
          await history.getByRole("button", {name: "End without shipping", exact: true}).click();
        }
        if (legacy) await expectEpisodeStatus(history, "Ended without shipping", "Closed", {timeout: 30000});
        else await expect(history).toHaveCount(0, {timeout: 30000});
        expect(withDaemonDb(daemon, db => db.prepare("SELECT shutdown_session_id FROM managed_episodes WHERE id=?")
          .get(episodeId)?.shutdown_session_id)).toBe(id);
        if (process.env.MC_E2E_EVIDENCE) {
          mkdirSync(artifactsDir("managed-episodes"), {recursive: true});
          await page.screenshot({path: join(artifactsDir("managed-episodes"), (legacy ? "legacy-" : "") + agent + "-child-after-crash.png")});
        }
        if (launcher) expect(processBirth(servicePid)).toBe(serviceBirth);
      } finally {
        if (launcher?.connected) launcher.disconnect();
        if (foreignPid && !processGone(foreignPid)) process.kill(foreignPid, "SIGTERM");
      }
    });
  }

  test("Retry shutdown closes the recordless episode after verified service rollover", async ({dashboard: page, daemon}) => {
    test.setTimeout(120000);
    await api(daemon, "/api/feature-flags", {kind: "flag", id: "managed-session-completion", enabled: true}, "PUT");
    await api(daemon, "/api/harnesses/config", {sessionRuntime: {claude: "sdk"}}, "PUT");
    const old = await startRolloverService();
    let replacement: Awaited<ReturnType<typeof startRolloverService>> | undefined;
    try {
      const task: Task = await api(daemon, "/api/tasks", {repoRoot: daemon.repo, title: "Recordless rollover",
        intent: "Inspect the fixture", kind: "chat", agent: "claude", workflowId: null});
      const source = async () => (await api(daemon, "/api/sessions") as Session[]).find(s => s.task?.id === task.id);
      await expect.poll(async () => (await source())?.managedEpisode?.id, {timeout: 45000}).toBeTruthy();
      const session = (await source())!;
      const episodeId = session.managedEpisode!.id;
      await daemon.crash();
      // Orphaned on purpose: it leaves the worker's tree and must stay in the inventory.
      inventory.allow(old.pid);
      await old.orphan();
      withDaemonDb(daemon, db => {
        expect(db.prepare("DELETE FROM sdk_child_lifetimes WHERE session_id=?").run(session.id).changes).toBe(1);
        db.prepare("UPDATE sdk_sessions SET recovery_process_json=NULL, tracked_child_daemon=NULL WHERE id=?").run(session.id);
      });
      await daemon.restart({MC_E2E_MANUAL_CLOSURE_SWEEP: "1"});
      const fence = withDaemonDb(daemon, db => db.prepare("SELECT retired_child_latest,runtime_closed_at FROM sdk_sessions WHERE id=?").get(session.id))!;
      expect(fence.runtime_closed_at).toBeNull();
      const start = execFileSync("ps", ["-p", String(old.pid), "-o", "lstart="],
        {encoding: "utf8", env: {...process.env, TZ: "UTC0", LC_ALL: "C"}});
      const oldStart = new Date(start.trim() + " UTC").toISOString();
      await api(daemon, "/api/ui/config", {layout: "board"}, "PUT");
      await page.goto(daemon.baseURL + "/#/fleet");
      const history = page.getByRole("region", {name: "Managed session history"}).getByRole("article").filter({hasText: task.title});
      await history.getByRole("button", {name: "Complete", exact: true}).click();
      await history.getByRole("button", {name: "End without shipping", exact: true}).click();
      await expect(history).toContainText("Waiting for shutdown");
      await expect(history).toContainText(`PID ${old.pid} (started ${oldStart})`);
      await expect(history).toContainText("start a replacement and retire the old process");
      const shutdown = () => withDaemonDb(daemon, db => db.prepare(
        "SELECT state,shutdown_at,shutdown_session_id FROM managed_episodes WHERE id=?").get(episodeId));
      expect(shutdown()).toEqual({state: "ending", shutdown_at: null, shutdown_session_id: null});
      const evidenceDir = artifactsDir("managed-episodes/recordless-rollover");
      if (process.env.MC_E2E_EVIDENCE) {
        mkdirSync(evidenceDir, {recursive: true});
        await history.screenshot({path: join(evidenceDir, "pending.png")});
      }

      // Wait until a new process is observably beyond takeover in the inventory's clock.
      await expect.poll(() => Date.parse(execFileSync("sh", ["-c", 'exec ps -p "$$" -o lstart='], {
        encoding: "utf8", env: {...process.env, TZ: "UTC0", LC_ALL: "C"}
      }).trim() + " UTC")).toBeGreaterThan(Number(fence.retired_child_latest));
      replacement = await startRolloverService();
      expect(await (await page.request.get(old.url)).text()).toBe(String(old.pid));
      expect(await (await page.request.get(replacement.url)).text()).toBe(String(replacement.pid));
      old.retire();
      await expect.poll(() => processGone(old.pid, old.birth)).toBe(true);
      expect(shutdown()).toEqual({state: "ending", shutdown_at: null, shutdown_session_id: null});
      const retried = page.waitForResponse(r => new URL(r.url()).pathname === `/api/managed-episodes/${episodeId}/end` && r.request().method() === "POST");
      await history.getByRole("button", {name: "Retry shutdown"}).click();
      expect((await retried).ok()).toBe(true);
      expect(shutdown()).toEqual({state: "ended", shutdown_at: expect.any(Number), shutdown_session_id: session.id});
      await expectEpisodeStatus(history, "Ended without shipping", "Closed", {timeout: 30000});
      expect(await (await page.request.get(replacement.url)).text()).toBe(String(replacement.pid));
      if (process.env.MC_E2E_EVIDENCE) await history.screenshot({path: join(evidenceDir, "closed.png")});
    } finally {
      old.retire();
      replacement?.retire();
    }
  });
});
