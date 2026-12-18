import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectDashboardReady } from "../fixtures/dashboard-ready.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * The two silences a stuck repair round used to keep, and the sentences that end them.
 *
 * Reported together, because an operator hits them together: "Grant 2 more rounds does not
 * seem to work anymore - nothing happens, but the button changes to Resume review, which
 * appears to restart the prior round."
 *
 * Both halves of that report were true, and neither was a broken button.
 *
 * - The grant raised the run's own repair budget and left the run `blocked`. The resumption
 *   observer only ever looks at `waiting_for_session`, so on an `auto`/`live` workflow - the
 *   posture every built-in review ships with - the run it had just paid for could not be
 *   picked back up by anything except a human clicking the resume. Nothing on the page said
 *   the budget had moved either, so the click genuinely did look like a no-op.
 * - The resume then re-ran the graph from the Session node against a repository that had not
 *   moved a byte since the last round, spent a repair round doing it, and returned the same
 *   verdicts. It read as "restart the prior round" because that is materially what it was.
 *
 * Only a browser proves either fix. The unit tests assert the derivations given a detail, and
 * the SSR test asserts the markup given one - but neither can tell whether the DAEMON puts
 * `resumption` on the detail that reaches the browser, nor whether the grant route actually
 * hands an `auto`/`live` run back to the observer, which is the half of the fix that lives in
 * SQL and in a fifteen-second sweep.
 *
 * No model tokens: every verdict here comes from the scripted `E2E_FAIL_VERDICT` reviewer,
 * and the fake agents never write to the repository - which is precisely what makes the
 * unchanged-repository refusal deterministic rather than incidental.
 */

const EVIDENCE = artifactsDir("workflow-grant-and-parked-repair");

async function shoot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  // Off every control first: `Tooltip` portals a bubble under a resting pointer, and the
  // pointer is still on whichever primary the assertion above just clicked.
  await page.mouse.move(0, 0);
  await page.locator("header.wf-run-head").screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/workflow-grant-and-parked-repair/${name}.png`);
}

async function api<T>(
  daemon: DaemonHandle,
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${text}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    // A 200 of HTML is the SPA fallback answering for a path no route claimed.
    throw new Error(`${path} answered ${response.status} with non-JSON: ${text.slice(0, 160)}`);
  }
}

/** A POST whose refusal is the point - the round-limit 409 is how the run gets blocked. */
async function post(
  daemon: DaemonHandle,
  path: string,
  body: unknown,
): Promise<{ status: number; code: string }> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  try {
    return { status: response.status, code: (JSON.parse(text) as { code?: string }).code ?? "" };
  } catch {
    return { status: response.status, code: text.slice(0, 120) };
  }
}

const runState = async (
  daemon: DaemonHandle,
  runId: string,
): Promise<{ status: string; round: number; maxRepairRounds: number }> => {
  const detail = await api<{
    summary: { round: number };
    run: { status: string; maxRepairRounds: number };
  }>(daemon, `/api/workflow-runs/${runId}`);
  return {
    status: detail.run.status,
    round: detail.summary.round,
    maxRepairRounds: detail.run.maxRepairRounds,
  };
};

/**
 * A real run parked in `waiting_for_session` under the posture the built-in reviews ship with.
 *
 * `auto` and `live` are both stated rather than defaulted. They are what makes the grant's
 * restore reachable at all - a `manual` version or a `preview` binding has no observer to be
 * handed back to, and the grant correctly leaves those runs blocked for a human to resume.
 */
async function seedParkedRun(
  dashboard: Page,
  daemon: DaemonHandle,
  options: { name: string; maxRepairRounds?: number; captureRepository?: boolean },
): Promise<{ runId: string; sessionId: string }> {
  // Live delivery is refused outright without both of these, so a spec that wants the
  // self-resuming posture grants it the same way an operator does.
  await api(
    daemon,
    "/api/workflows/config",
    { liveEnabled: true, repoAllowlist: [daemon.repo] },
    "PUT",
  );

  const before = new Set(
    (await api<Array<{ id: string }>>(daemon, "/api/sessions")).map((session) => session.id),
  );
  await dashboard.getByRole("button", { name: "Dispatch" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await dashboard.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(`hold a ${options.name} run`);
  await dialog.locator("select")
    .filter({ hasText: "finish without a Workflow" })
    .selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  // The daemon's own word for "the launch turn is over", which no DOM poll substitutes for.
  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    const live = sessions.find((session) => !before.has(session.id) && session.state !== "exited");
    sessionId = live?.id ?? "";
    return live?.state ?? "";
  }, { message: "the dispatched session should settle to idle", timeout: 60_000 }).toBe("idle");

  const persona = await api<{ id: string }>(daemon, "/api/personas", {
    name: `Never satisfied ${options.name}`,
    guidanceMarkdown: `# Never satisfied ${options.name}\n\nE2E_FAIL_VERDICT`,
  });
  // A downstream reader requires a snapshot even when the first reviewer returns for changes.
  const reader = options.captureRepository ? await api<{ id: string }>(daemon, "/api/personas", {
    name: "Source reviewer", guidanceMarkdown: "Review the submitted sources.", repositoryAccess: "read",
  }) : null;
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: options.name,
    resumptionPolicy: "auto",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "reviewer", kind: "persona", personaId: persona.id, position: { x: 220, y: 0 } },
        ...(reader ? [{ id: "reader", kind: "persona", personaId: reader.id, position: { x: 330, y: 0 } }] : []),
        { id: "end", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
      ],
      edges: [
        { id: "submit", source: "session", sourcePort: "submitted", target: "reviewer", targetPort: "activate" },
        { id: "pass", source: "reviewer", sourcePort: "pass", target: reader ? "reader" : "end", targetPort: reader ? "activate" : "terminal" },
        ...(reader ? [
          { id: "read-pass", source: "reader", sourcePort: "pass", target: "end", targetPort: "terminal" },
          { id: "read-fail", source: "reader", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
        ] : []),
        { id: "fail", source: "reviewer", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  });
  const published = await api<{ version: { id: string } }>(
    daemon,
    `/api/workflows/${workflow.workflow.id}/publish`,
    { expectedDraftRevision: 1 },
  );
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: published.version.id,
    sessionId,
    deliveryMode: "live",
    ...(options.maxRepairRounds === undefined ? {} : { maxRepairRounds: options.maxRepairRounds }),
  });
  const submitted = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${binding.id}/submit`,
    { requestId: `e2e-parked-${options.name}` },
  );
  await expect.poll(async () => (await runState(daemon, submitted.run.id)).status, {
    message: "round 1 should park on the scripted fail verdict",
    timeout: 60_000,
  }).toBe("waiting_for_session");
  return { runId: submitted.run.id, sessionId };
}

/**
 * The half of the report that read as "it restarts the prior round", because it did.
 *
 * The fake agent never touches the repository, so the tree behind this run is byte-identical
 * to the one round 1 already reviewed - which is the exact condition the daemon now checks
 * BEFORE it captures anything. The refusal has to cost nothing: no submission, no round, and
 * a durable phase the page can offer a way out of after a reload.
 */
test("a repair round on unmoved work is refused before it costs one, and offers the override", async ({
  dashboard,
  daemon,
}) => {
  const { runId } = await seedParkedRun(dashboard, daemon, { name: "E2E unchanged repair" });

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const header = dashboard.locator("header.wf-run-head");
  const primary = header.locator("button.btn-primary");

  /*
   * The label is asserted because the old one was a promise the server never made. It read
   * "Resume review" over a tooltip that said "resume this run where it stalled", while
   * `manager.resubmit` computes `latest.round + 1` and re-runs every reviewer from the top.
   */
  await expect(primary).toHaveText("Start repair round 2", { timeout: 40_000 });
  await primary.click();

  const confirm = dashboard.getByRole("dialog", { name: "Start repair round 2" });
  await expect(confirm).toBeVisible();
  // The cost, and the refusal, stated before the click rather than discovered after it.
  await expect(confirm).toContainText("It spends one repair round.");
  await expect(confirm).toContainText("If the repository has not moved since the last round");
  await confirm.getByRole("button", { name: "Start round 2" }).click();
  await expect(confirm).toBeHidden();

  /*
   * And the refusal lands where a person can act on it. Not a toast: `manager.resubmit`
   * writes the refusal as a run phase, so this affordance survives the reload an operator
   * reaches for when a click appears to have done nothing.
   */
  const anyway = header.getByRole("button", { name: "Review it anyway" });
  await expect(anyway).toBeVisible({ timeout: 20_000 });
  /*
   * And it says WHY it repainted. The header's older sentence explains an empty action row,
   * so a refusal that leaves a different button standing used to draw nothing - which is the
   * same "I clicked and something unexplained happened" the grant produced one screen along.
   */
  await expect(header.locator("p.wf-run-refused"))
    .toContainText("The repository has not changed since round 1");
  await expect(header.locator("p.wf-run-refused")).toContainText("nothing was spent");
  await shoot(dashboard, "01-unmoved-work-is-refused");

  // Nothing was spent. This is the whole point of probing before capturing rather than
  // comparing after: round 1 is still the run's last round, and no submission was written.
  const refused = await runState(daemon, runId);
  expect(refused.round, "the refused round must not have been spent").toBe(1);
  expect(refused.status).toBe("waiting_for_session");
  const submissionsAfterRefusal = await api<{ submissions: unknown[] }>(
    daemon,
    `/api/workflow-runs/${runId}`,
  );
  expect(submissionsAfterRefusal.submissions.length).toBe(1);

  await dashboard.reload();
  await expect(header.getByRole("button", { name: "Review it anyway" })).toBeVisible({ timeout: 40_000 });

  /*
   * The override is a real way through, not a dead end dressed as one. It exists for the
   * operator whose evidence IS the transcript - a manual verification with no diff - and it
   * says so, and then it works.
   */
  await header.getByRole("button", { name: "Review it anyway" }).click();
  const override = dashboard.getByRole("dialog", { name: "Review unchanged work" });
  await expect(override).toBeVisible();
  await expect(override).toContainText("has not changed since round 1");
  await expect(override).toContainText("spends one repair round");
  await expect(override).toContainText("transcript itself is the evidence");
  await override.getByRole("button", { name: "Review it anyway" }).click();
  await expect(override).toBeHidden();

  await expect.poll(async () => (await runState(daemon, runId)).round, {
    message: "the override should actually open the round the refusal withheld",
    timeout: 60_000,
  }).toBe(2);
});

/**
 * The other half: the grant that "did nothing".
 *
 * Two separate silences, asserted separately because they had separate causes. The page said
 * nothing about the budget it had just raised, and the daemon left an `auto`/`live` run in a
 * status its own resumption observer does not look at.
 */
test("the grant says what it bought and hands a self-resuming run back to its observer", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(180_000);
  const { runId } = await seedParkedRun(dashboard, daemon, {
    name: "E2E grant restore",
    maxRepairRounds: 1,
  });

  /*
   * Spend the budget the way production spends it, through the manager. `resubmitUnchanged`
   * steps over the repository guard the first test is about: this test is about the ROUND
   * budget, and the scripted reviewer objects without the session changing a byte.
   */
  await api(daemon, `/api/workflow-runs/${runId}/resubmit`, {
    requestId: "e2e-grant-restore-2",
    resubmitUnchanged: true,
  });
  await expect.poll(async () => (await runState(daemon, runId)).status, {
    message: "round 2 should park on the scripted fail verdict",
    timeout: 60_000,
  }).toBe("waiting_for_session");
  const refused = await post(daemon, `/api/workflow-runs/${runId}/resubmit`, {
    requestId: "e2e-grant-restore-3",
    resubmitUnchanged: true,
  });
  expect(refused.status).toBe(409);
  expect(refused.code).toBe("workflow_round_limit");
  await expect.poll(async () => (await runState(daemon, runId)).status, {
    message: "the round-limit refusal should block the run",
    timeout: 20_000,
  }).toBe("blocked");

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const header = dashboard.locator("header.wf-run-head");
  const grant = header.getByRole("button", { name: /Grant \d+ more rounds/ });
  await expect(grant).toBeVisible({ timeout: 40_000 });
  await grant.click();
  const confirm = dashboard.getByRole("dialog");
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Grant the rounds" }).click();
  await expect(confirm).toBeHidden();

  /*
   * The first silence. The grant's only visible consequence used to be the disappearance of
   * the button that caused it, which is indistinguishable from a button that crashed.
   */
  await expect(header.locator("p.wf-run-granted")).toHaveText(
    "Repair budget raised. Round 4 is now the last this run can reach.",
    { timeout: 20_000 },
  );
  // The same number the eyebrow prints, in the same units. The budget it raised is 3, the
  // round it reaches is 4, and two correct numbers three lines apart read as one wrong one.
  await expect(header.locator(".workflow-eyebrow")).toContainText("round 2 of 4");

  /*
   * The second, and the one that made the report say "nothing happens". A blocked run is
   * invisible to `sweepResumptions`, so before the fix the grant bought rounds that only a
   * human could spend - on the exact workflow posture that is supposed to spend them itself.
   */
  await expect.poll(async () => (await runState(daemon, runId)).status, {
    message: "the grant should hand a self-resuming run back to its resumption observer",
    timeout: 30_000,
  }).toBe("waiting_for_session");
  const granted = await runState(daemon, runId);
  expect(granted.maxRepairRounds, "the grant moves the run's own snapshot, not the binding's default")
    .toBe(3);
  expect(granted.round, "restoring the wait must not spend one of the rounds it just bought")
    .toBe(2);

  /*
   * And now that it IS being watched, the page says what the watcher is waiting on. This is
   * the sentence that turns "nothing happens" into a state: the observer looked, found the
   * repository exactly as round 2 left it, and declined to spend a round on it.
   */
  await expect(header.locator(".wf-run-posture"))
    .toContainText("the repository has not changed since round 2", { timeout: 60_000 });
  await expect(header.locator(".wf-run-posture")).toContainText("no round has been spent");
  // A settled session with unmoved work is the operator's decision, and the banner says so.
  await expect(header.locator(".wf-run-posture")).toContainText("Your move");
  await shoot(dashboard, "02-grant-restores-the-watch");

  // The dead end is gone rather than merely annotated: the grant retires itself, and the run
  // carries an ordinary next round again.
  await expect(grant).toHaveCount(0);
  await expect(header.locator("button.btn-primary")).toHaveText("Start repair round 3");
});

// The incident requested one round over HTTP. The dashboard offers two at that budget and one near the cap.
for (const { limit, rounds, grantLabel } of [
  { limit: 11, rounds: 1, grantLabel: null },
  { limit: 11, rounds: 2, grantLabel: "Grant 2 more rounds" },
  { limit: 39, rounds: 1, grantLabel: "Grant one more round" },
]) {
  test(`a ${grantLabel ? "dashboard" : "direct HTTP"} grant of ${rounds} at limit ${limit} after failed snapshot capture preserves the review and permits a fresh capture`, async ({
    dashboard, daemon,
  }) => {
    test.setTimeout(180_000);
    const failedRound = limit + 1;
    const freshRound = failedRound + 1;
    await api(daemon, "/api/feature-flags", { kind: "flag", id: "persona-repository-access", enabled: true }, "PUT");
    const { runId, sessionId } = await seedParkedRun(dashboard, daemon, {
      name: "Snapshot recovery", maxRepairRounds: limit, captureRepository: true,
    });
    const path = `/api/workflow-runs/${runId}`;
    const detail = () => api<WorkflowRunDetail>(daemon, path);
    const session = (await api<Array<{ id: string; cwd: string }>>(daemon, "/api/sessions")).find(s => s.id === sessionId)!;
    const file = join(session.cwd, "work-in-progress.txt");
    // Position the existing reviewed submission at the budget boundary without replaying earlier reviews.
    withDaemonDb(daemon, db => db.prepare("UPDATE workflow_submissions SET round = ? WHERE run_id = ?").run(limit, runId));
    const pending = join(daemon.home, "workflow-repositories", "pending");
    renameSync(pending, pending + ".saved");
    try {
      writeFileSync(pending, "snapshot staging unavailable");
      writeFileSync(file, "staged work\n");
      execFileSync("git", ["add", "work-in-progress.txt"], { cwd: session.cwd });
      writeFileSync(file, "unstaged work\n");
      expect((await post(daemon, path + "/resubmit", { requestId: "capture-fails" })).status).toBe(409);
    } finally {
      unlinkSync(pending);
      renameSync(pending + ".saved", pending);
    }
    const failed = await detail();
    expect(failed.run).toMatchObject({ status: "blocked", currentPhase: "capture_error",
      gateState: { code: "repository_capture_unavailable" } });
    expect(failed.submissions).toContainEqual(expect.objectContaining({ round: failedRound, status: "failed" }));
    expect((await post(daemon, path + "/resubmit", { requestId: "over-budget" })).code).toBe("workflow_round_limit");
    const spent = await detail();
    expect(spent.run.gateState).toMatchObject({ parkedPhase: "capture_error" });
    // The incident's grant landed while the page's first read of the run was still in flight.
    // Hold that read until the grant's live update has reached the page, so it can only commit
    // the pre-grant detail after the update, and the page must still catch up.
    let release = (): void => {};
    if (!grantLabel) {
      await dashboard.addInitScript(() => {
        const seen = window as unknown as { __streamOpen?: boolean; __runRounds?: number[] };
        seen.__runRounds = [];
        const Native = window.EventSource;
        window.EventSource = class extends Native {
          constructor(url: string | URL, options?: EventSourceInit) {
            super(url, options);
            if (String(url) !== "/events") return;
            this.addEventListener("open", () => { seen.__streamOpen = true; });
            // Recorded after the dispatch, so the dashboard's own listener has handled it.
            this.addEventListener("message", event => setTimeout(() => {
              const msg = JSON.parse(event.data);
              if (msg.type === "workflow_run_upsert") seen.__runRounds!.push(msg.run.maxRepairRounds);
            }));
          }
        };
      });
      // Reopen the stream through the recording wrapper, then open the run as the incident did:
      // a hash change on a dashboard already running, so its first read is the only one.
      await dashboard.reload();
      await expectDashboardReady(dashboard);
      await dashboard.waitForFunction(() => (window as unknown as { __streamOpen?: boolean }).__streamOpen === true);
      const held = new Promise<void>(resolve => { release = resolve; });
      let served = (): void => {};
      const read = new Promise<void>(resolve => { served = resolve; });
      await dashboard.route(url => url.pathname === path, async route => {
        const response = await route.fetch();
        served();
        await held;
        await route.fulfill({ response });
      }, { times: 1 });
      const listed = dashboard.waitForResponse(response => new URL(response.url()).pathname === "/api/workflow-runs");
      await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
      await read;
      // The run list has answered, as it had in the incident, so the grant's update is the only
      // news about the run while its first read is still out.
      await (await listed).finished();
      await expect(dashboard.locator(".wf-run-row.active")).toBeVisible();
    } else {
      await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
    }
    const header = dashboard.locator("header.wf-run-head");
    let request: { requestId: string; rounds: number };
    if (grantLabel) {
      await header.getByRole("button", { name: grantLabel, exact: true }).click();
      const responsePromise = dashboard.waitForResponse(response =>
        response.url() === daemon.baseURL + path + "/grant-rounds" && response.request().method() === "POST");
      await dashboard.getByRole("dialog").getByRole("button", { name: "Grant the rounds" }).click();
      const response = await responsePromise;
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({ idempotent: false });
      request = response.request().postDataJSON();
      expect(request).toMatchObject({ requestId: expect.any(String), rounds });
    } else {
      request = { requestId: "incident-grant", rounds };
      const response = await dashboard.request.post(daemon.baseURL + path + "/grant-rounds", { data: request });
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({ idempotent: false });
      await dashboard.waitForFunction(granted => (window as unknown as { __runRounds: number[] }).__runRounds.includes(granted),
        limit + rounds);
      release();
    }
    const replay = await api<{ idempotent: boolean }>(daemon, path + "/grant-rounds", request);
    expect(replay.idempotent).toBe(true);
    const granted = await detail();
    expect(granted.run).toMatchObject({ id: runId, status: "blocked", currentPhase: "round_limit",
      gateState: spent.run.gateState, maxRepairRounds: limit + rounds, checkBudgetEpochRound: freshRound });
    expect(granted.submissions).toEqual(spent.submissions);
    expect(granted.attempts).toEqual(spent.attempts);
    expect(granted.receipts).toEqual(spent.receipts);
    expect(granted.events.filter(e => e.kind === "repair_rounds_granted")).toHaveLength(1);
    await expect(header.locator("p.wf-run-granted")).toContainText(`Round ${limit + rounds + 1}`);
    const start = header.getByRole("button", { name: `Start repair round ${freshRound}` });
    await expect(start).toBeEnabled();
    await shoot(dashboard, `capture-error-granted-${rounds}-at-${limit}`);
    await start.click();
    // Starting the round captures a fresh repository snapshot before it answers. Read the phase
    // once that capture has finished rather than while it is still running.
    const resubmitted = dashboard.waitForResponse(response =>
      response.url() === daemon.baseURL + path + "/resubmit" && response.request().method() === "POST");
    await dashboard.getByRole("dialog").getByRole("button", { name: `Start round ${freshRound}` }).click();
    expect((await resubmitted).status()).toBe(200);
    await expect.poll(async () => (await detail()).run.currentPhase).toBe("persona_feedback");
    const fresh = await detail();
    expect(fresh.submissions).toEqual(expect.arrayContaining(spent.submissions));
    expect(fresh.attempts).toEqual(expect.arrayContaining(spent.attempts));
    expect(fresh.submissions).toContainEqual(expect.objectContaining({ round: freshRound, mode: "full_workflow" }));
    expect(fresh.run.status).toBe("waiting_for_session");
    const captured = fresh.submissions.find(s => s.round === freshRound)!;
    expect(captured.repositoryFingerprint).toBeTruthy();
    expect(captured.repositoryFingerprint).not.toBe(spent.submissions.find(s => s.round === limit)!.repositoryFingerprint);
    expect(captured.evidence).toMatchObject({ workingTreeDirty: true, diff: expect.stringContaining("unstaged work") });
    expect(readFileSync(file, "utf8")).toBe("unstaged work\n");
    expect(execFileSync("git", ["show", ":work-in-progress.txt"], { cwd: session.cwd, encoding: "utf8" })).toBe("staged work\n");
  });
}
