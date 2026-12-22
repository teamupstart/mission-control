import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { recoveryChoicesFor } from "../../src/shared/workflow-recovery-moves.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { configureFixtureGitHubOrigin, writeGhPullRequests } from "../fixtures/fake-agents.ts";

const EVIDENCE = artifactsDir("workflow-round-limit-grant");

/**
 * Photograph a state this spec has already asserted on.
 *
 * The assertions prove the button is there and the sentence reads right; neither shows a
 * reader that the header now leads with a primary where it used to lead with a paragraph.
 * Behind `MC_E2E_EVIDENCE` like every other capture in the suite.
 */
async function shoot(target: Page | Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/workflow-round-limit-grant/${name}.png`);
}

/**
 * The dead end a round-limited run used to be, and the two things that now end it.
 *
 * Reported from a No-Mistakes Review that exhausted its repair budget: the run stopped at
 * `blocked`/`round_limit`, its Inspector gate went on vetoing the pull request forever, and
 * NOTHING on the dashboard could clear it. The escapes were all off-surface - SQL, or an
 * HTTP call nobody surfaces - and the merge block said "an active workflow still owns the
 * Inspector final gate", which reads as "wait" for something that was never coming.
 *
 * Worse, the one remedy the page did name was the one guaranteed not to work: it sent the
 * operator to the binding's repair budget, and a run compares against the `maxRepairRounds`
 * it snapshotted when its row was inserted, which no binding edit rewrites.
 *
 * The veto itself is correct and stays - a gate that gave up did not pass, and auto-merging
 * it is the bypass the veto exists to stop. What changed is that the daemon now says WHICH
 * veto it is, and the run carries a control that lifts it.
 *
 * Only a browser proves this. The unit tables asserts the predicate and the merge verdict,
 * and the SSR render test asserts markup for a detail handed to it; neither one drives a run
 * into `round_limit` through the operator's own button and clicks the way out.
 */

async function api<T>(
  daemon: DaemonHandle,
  path: string,
  body?: unknown,
  method?: string,
): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as T;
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
  let code = "";
  try {
    code = (JSON.parse(text) as { code?: string }).code ?? "";
  } catch {
    code = text.slice(0, 120);
  }
  return { status: response.status, code };
}

async function dispatch(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog
    .getByPlaceholder("What should this agent do?")
    .fill("hold a session for the round-limit spec");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
}

const statusOf = async (daemon: DaemonHandle, runId: string): Promise<string> =>
  (await api<{ run: { status: string } }>(daemon, `/api/workflow-runs/${runId}`)).run.status;

/** A real Persona failure parks round one with exactly one full repair available. */
async function seedParkedRun(page: Page, daemon: DaemonHandle, inspector = false) {
  await dispatch(page, daemon);
  let sessionId = "";
  await expect
    .poll(async () => {
      const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
      const live = sessions.find((session) => session.state !== "exited");
      sessionId = live?.id ?? "";
      return live?.state ?? "";
    }, { message: "the dispatched session should settle to idle before evidence capture" })
    .toBe("idle");

  const reviewer = await api<{ id: string }>(daemon, "/api/personas", {
    name: "Never satisfied",
    guidanceMarkdown: "# Never satisfied\n\nE2E_FAIL_VERDICT",
  });
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "E2E round limit",
    ...(inspector ? { completionPolicy: { kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait" } } : {}),
    draft: {
      nodes: [
        { id: "session-node", kind: "session", position: { x: 0, y: 0 } },
        { id: "reviewer", kind: "persona", personaId: reviewer.id, position: { x: 220, y: 0 } },
        { id: "end-node", kind: "end", outcome: "Approved", position: { x: 440, y: 0 } },
      ],
      edges: [
        { id: "e-submit", source: "session-node", sourcePort: "submitted", target: "reviewer", targetPort: "activate" },
        { id: "e-pass", source: "reviewer", sourcePort: "pass", target: "end-node", targetPort: "terminal" },
        { id: "e-fail", source: "reviewer", sourcePort: "fail", target: "session-node", targetPort: "return_for_changes" },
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
    deliveryMode: "preview",
    maxRepairRounds: 1,
  });
  const submitted = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${binding.id}/submit`,
    { requestId: "e2e-round-limit-submit" },
  );
  const runId = submitted.run.id;

  const parked = async (why: string): Promise<void> => {
    try {
      await expect
        .poll(async () => statusOf(daemon, runId), { message: why, timeout: 40_000 })
        .toBe("waiting_for_session");
    } catch (caught) {
      console.log(`DAEMON LOG TAIL:\n${daemon.readLog().split("\n").slice(-60).join("\n")}`);
      throw caught;
    }
  };

  await parked("round 1 should park on the scripted fail verdict");
  return { runId, sessionId, parked };
}

async function seedRoundLimitedRun(page: Page, daemon: DaemonHandle): Promise<string> {
  const { runId, parked } = await seedParkedRun(page, daemon);
  // Round 2 is the last one a budget of 1 affords: `round > maxRepairRounds` is what the
  // guard tests, so the round EQUAL to the budget is still spendable.
  // `resubmitUnchanged`, because the scripted reviewer fails without the session changing a
  // byte and an ordinary resubmission refuses on the identical evidence snapshot. The round
  // budget is what this spec is about, so the evidence gate is stepped over deliberately.
  await api(daemon, `/api/workflow-runs/${runId}/resubmit`, {
    requestId: "e2e-round-limit-2",
    resubmitUnchanged: true,
  });
  await parked("round 2 should park on the scripted fail verdict");

  // And this is the refusal that blocks the run.
  const refused = await post(daemon, `/api/workflow-runs/${runId}/resubmit`, {
    requestId: "e2e-round-limit-3",
    resubmitUnchanged: true,
  });
  expect(refused.status).toBe(409);
  expect(refused.code).toBe("workflow_round_limit");
  await expect
    .poll(async () => statusOf(daemon, runId), { message: "the refusal should block the run" })
    .toBe("blocked");
  return runId;
}

test.describe("first Inspector repair", () => {
  test.use({ daemonEnv: { MISSION_INSPECTOR_POLL_MS: "1500" } });

  test("ordinary Resubmit passes the Persona and a grant resumes its exhausted Inspector gate", async ({ dashboard, daemon }) => {
    test.setTimeout(180_000);
    await api(daemon, "/api/inspector/config", {
      enabled: true, mode: "live", runner: "claude", repoAllowlist: [daemon.repo],
    }, "PUT");
    const { runId, sessionId } = await seedParkedRun(dashboard, daemon, true);
    const runPath = `/api/workflow-runs/${runId}`;
    const detail = () => api<WorkflowRunDetail>(daemon, runPath);
    const session = (await api<Array<{ id: string; agent: string; agentSessionId: string; cwd: string }>>(
      daemon, "/api/sessions")).find(item => item.id === sessionId)!;
    const git = (...args: string[]) => execFileSync("git", args, { cwd: session.cwd, encoding: "utf8" }).trim();
    const base = git("rev-parse", "HEAD");
    const change = (line: string) => {
      writeFileSync(join(session.cwd, "review.txt"), line + "\n");
      git("add", "review.txt");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", line);
      return git("rev-parse", "HEAD");
    };
    const failed = change("E2E_INSPECTOR_GRANT_FINDING");
    await api(daemon, runPath + "/set-persona-directive", {
      requestId: "pass-review", nodeId: "reviewer", feedback: "E2E_DIRECTIVE_PASS_VERDICT",
    });
    await api(daemon, runPath + "/resubmit", { requestId: "resubmit-changed-checkout" });
    await expect.poll(async () => (await detail()).run.status, { timeout: 45_000 }).toBe("waiting_for_pr");
    const parent = (await detail()).submissions.find(s => s.round === 2)!;
    expect(parent).toMatchObject({ mode: "full_workflow", status: "completed" });

    const number = 613;
    const url = `https://github.com/owner/repo/pull/${number}`;
    const createdAt = new Date().toISOString();
    const publish = (headRefOid: string) => writeGhPullRequests(daemon.home, [{
      cwd: session.cwd, number, url, state: "OPEN", mergedAt: null, createdAt,
      headRefOid, headRefName: git("branch", "--show-current"), diff: git("diff", base, headRefOid),
    }]);
    publish(failed);
    const hook = await dashboard.request.post(daemon.baseURL + "/hooks/Stop", {
      headers: { "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
      data: { agent: session.agent, sessionId: session.agentSessionId ?? session.id,
        cwd: session.cwd, prCreated: true, prUrl: url },
    });
    expect(hook.ok()).toBe(true);
    await expect.poll(async () => (await detail()).run.status, { timeout: 45_000 }).toBe("waiting_for_new_head");
    const repaired = change("E2E_INSPECTOR_GRANT_FIXED");
    publish(repaired);
    await expect.poll(async () => (await detail()).run.currentPhase, { timeout: 45_000 }).toBe("round_limit");
    expect((await detail()).submissions).toHaveLength(2);
    await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
    const header = dashboard.locator("header.wf-run-head");
    await expect(header).toBeVisible();
    const request = { requestId: "grant-first-inspector-repair", rounds: 2 };
    await api(daemon, runPath + "/grant-rounds", request);
    await api(daemon, runPath + "/grant-rounds", request);
    await expect.poll(async () => (await detail()).run.status, { timeout: 45_000 }).toBe("completed");
    const result = await detail();
    expect(result.inspectorGate?.inspection).toMatchObject({ headSha: repaired, cleanReviewHeadSha: repaired, reviewPosture: "live" });
    expect(result.inspectorGate?.findings).toEqual([expect.objectContaining({ status: "resolved", path: "review.txt" })]);
    expect(result.submissions.find(s => s.round === 3)).toMatchObject({ mode: "inspector_only", prHeadSha: repaired,
      context: { failedHeadSha: failed, priorFindingFingerprints: [expect.any(String)] } });
    expect(result.submissions.find(s => s.round === 2)).toEqual(parent);
    expect(result.events.filter(e => e.kind === "repair_rounds_granted")).toHaveLength(1);
    await expect(header.getByText("Completed", { exact: true }).first()).toBeVisible();
    await shoot(dashboard, "first-inspector-repair-completed");
  });
});

test("a run out of repair rounds offers the grant, and the grant revives it", async ({
  dashboard,
  daemon,
}) => {
  const runId = await seedRoundLimitedRun(dashboard, daemon);

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const header = dashboard.locator("header.wf-run-head");
  const primary = header.locator("button.btn-primary");

  /*
   * The headline. This used to be a paragraph and no button at all - the page's one true
   * dead end, on the one run whose pull request could not merge until somebody acted.
   */
  const grant = header.getByRole("button", { name: /Grant \d+ more rounds/ });
  await expect(grant).toBeVisible({ timeout: 40_000 });
  await expect(grant).toBeEnabled();
  await expect(primary).toHaveCount(1);

  /*
   * And no dead-end paragraph beside it. Asserted as the ABSENCE OF THE ELEMENT the header
   * uses for "there is no move here" - not as the absence of the old copy, which would be a
   * vacuous assertion the moment that string left the bundle, and it has.
   */
  await expect(header.locator("p.wf-run-why")).toHaveCount(0);
  // Off every control first: `Tooltip` portals a bubble under a resting pointer.
  await dashboard.mouse.move(0, 0);
  await shoot(header, "01-out-of-rounds-offers-the-grant");

  await grant.click();
  const confirm = dashboard.getByRole("dialog");
  await expect(confirm).toBeVisible();
  // The one move on this page that changes what a pull request is waiting for, so it says so
  // before it is taken rather than after.
  await expect(confirm).toContainText("pull request cannot merge");
  await confirm.getByRole("button", { name: "Grant the rounds" }).click();
  await expect(confirm).toBeHidden();

  // The daemon moved the number the guards actually read - the run's own snapshot, not the
  // binding's default.
  await expect
    .poll(
      async () =>
        (await api<{ run: { maxRepairRounds: number } }>(daemon, `/api/workflow-runs/${runId}`))
          .run.maxRepairRounds,
      { message: "the grant should raise the run's own repair budget", timeout: 20_000 },
    )
    .toBe(3);

  /*
   * And the dead end is gone from the page: the grant retires itself and hands the run back
   * to the ordinary resume move, which is the whole reason the grant moves one number rather
   * than opening a round of its own.
   */
  await expect(grant).toHaveCount(0, { timeout: 20_000 });
  await expect(primary).toHaveCount(1);
  await expect(primary).toBeEnabled();

  await dashboard.mouse.move(0, 0);
  await shoot(header, "02-granted-hands-back-the-resume");
});

/**
 * First answer wins, with the preview enabled and the real session question.
 *
 * The session's question is filed on the channel `request_input` uses (`POST /mcp/reviews`, the
 * recovery marker in its context) and must appear in the attention inbox. A dashboard grant then
 * moves the run, and the daemon withdraws the question: the inbox no longer lists it.
 */
test("a session recovery question appears in the inbox and is withdrawn when the dashboard answers first", async ({
  dashboard,
  daemon,
}) => {
  const flag = await fetch(daemon.baseURL + "/api/feature-flags", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "workflow-session-recovery", enabled: true }),
  });
  expect(flag.ok, await flag.clone().text()).toBe(true);

  const runId = await seedRoundLimitedRun(dashboard, daemon);
  const sessions = await api<Array<{ id: string; cwd?: string; state: string }>>(daemon, "/api/sessions");
  const cwd = sessions.find((session) => session.state !== "exited")?.cwd ?? daemon.repo;

  const detail = await api<WorkflowRunDetail>(daemon, "/api/workflow-runs/" + runId);
  const offered = recoveryChoicesFor(detail);
  expect(offered, "a spent run offers its session a choice").not.toBeNull();
  const choices = offered!;
  if (!choices.ask) throw new Error("A grant must offer an actionable question");
  const label = choices.choices[0]!.label;
  expect(choices.choices[0]!.mode).toBe("session");

  const filed = await fetch(daemon.baseURL + "/mcp/reviews", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim(),
    },
    body: JSON.stringify({
      env: {},
      cwd,
      asyncCapable: true,
      // `request_input` files a message-mode question only when it is snoozable; a call-mode one
      // cannot be withdrawn by contract.
      snoozable: true,
      kind: "input",
      title: choices.ask.question,
      body: choices.ask.context,
      decisions: [{
        id: "q",
        question: choices.ask.question,
        allowOther: false,
        options: choices.ask.options.map((option, index) => ({ id: "o" + index, label: option.label })),
      }],
    }),
  });
  expect(filed.status, await filed.clone().text()).toBe(200);

  await dashboard.goto(daemon.baseURL + "/#/runs/" + runId);
  const inbox = await openInbox(dashboard);
  await expect(inbox.getByText(choices.ask.question).first()).toBeVisible({ timeout: 20_000 });
  await shoot(dashboard, "08-session-recovery-question-in-inbox");
  await dashboard.keyboard.press("Escape");

  // The dashboard answers first: the same move the session was offered, taken from the run page.
  const header = dashboard.locator("header.wf-run-head");
  await header.getByRole("button", { name: label, exact: true }).click();
  const confirm = dashboard.getByRole("dialog");
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Grant the rounds" }).click();
  await expect(confirm).toBeHidden();

  // The session's question is withdrawn rather than left to answer a stale offer.
  // It was the only open question, so the `to answer` count leaves the pulse with it, and there
  // is no inbox to open. If anything else were still pending, the question must be gone from it.
  const toAnswer = dashboard.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if ((await toAnswer.count()) === 0) return;
    await toAnswer.click({ timeout: 3000 });
    await expect(inbox.getByText(choices.ask.question)).toHaveCount(0, { timeout: 3000 });
  }).toPass({ timeout: 30_000 });
});

/**
 * Pin an Inspector gate onto a run, standing in for the adoption this fixture cannot do.
 *
 * Reaching a gate for real needs a passing reviewer, an adopted pull request and an
 * Inspector poll that shells out to `gh` - none of which exists here. This writes the one
 * column the operator-visible consequence reads (`gate_state_json.prKey`, which the run
 * summary turns into `gatePrNumber`), the same single sanctioned fabrication
 * `workflow-pull-request-mismatch.spec.ts` makes when it writes an observed head.
 */
function pinGate(daemon: DaemonHandle, runId: string, prNumber: number): void {
  withDaemonDb(daemon, (db) => {
    db.prepare("UPDATE workflow_runs SET gate_state_json = ? WHERE id = ?").run(
      JSON.stringify({
        prKey: `owner/repo#${prNumber}`,
        prUrl: `https://github.example/owner/repo/pull/${prNumber}`,
        targetHeadSha: "sha1",
        failedHeadSha: "sha1",
        enteredAt: 1_700_000_000_000,
        lastObservedAt: null,
        observedHeadSha: null,
        reviewPosture: null,
        waitReason: "findings",
        findingFingerprints: [],
      }),
      runId,
    );
  });
}

interface SpentInspectorFixture {
  currentHead: string;
  failedHead: string;
  prKey: string;
  prNumber: number;
}

/**
 * Add only the GitHub facts this offline suite cannot produce to a real spent run.
 *
 * `seedRoundLimitedRun` owns the run, immutable budget snapshot, and actual grant route.
 * The direct writes stand in for an adopted pull request and a completed Inspector review,
 * both of which otherwise require GitHub and a model. Everything after them is production:
 * detail decoration, current-condition derivation, the confirmation, the grant POST, the
 * evaluator's immutable Inspector-only submission, and completion.
 */
async function seedCleanSpentInspectorGate(
  daemon: DaemonHandle,
  runId: string,
): Promise<SpentInspectorFixture> {
  const fixture = {
    currentHead: "c".repeat(40),
    failedHead: "f".repeat(40),
    prKey: "owner/repo#612",
    prNumber: 612,
  };
  await api(
    daemon,
    "/api/inspector/config",
    { enabled: true, mode: "live", repoAllowlist: [daemon.repo] },
    "PUT",
  );
  const now = Date.now();
  withDaemonDb(daemon, (db) => {
    const run = db.prepare(
      "SELECT workflow_version_id FROM workflow_runs WHERE id = ?",
    ).get(runId) as { workflow_version_id: string } | undefined;
    if (!run) throw new Error(`missing spent run ${runId}`);
    db.prepare(
      "UPDATE workflow_versions SET completion_policy_json = ? WHERE id = ?",
    ).run(
      JSON.stringify({
        kind: "inspector",
        onFindings: "inspector_only",
        missingPrAction: "offer_prepare_pr",
      }),
      run.workflow_version_id,
    );
    // Restore the source branch the original review would have captured before publication.
    db.prepare(`UPDATE workflow_submissions
      SET context_json = json_set(context_json, '$.session.branch', 'feat/spent-inspector-gate')
      WHERE run_id = ? AND mode = 'full_workflow'`).run(runId);
    db.prepare(
      `UPDATE workflow_submissions
          SET mode = 'inspector_only', pr_head_sha = ?, status = 'completed',
              context_json = ?, evidence_json = ?, completed_at = ?, updated_at = ?
        WHERE id = (
          SELECT id FROM workflow_submissions
           WHERE run_id = ? ORDER BY round DESC, segment DESC LIMIT 1
        )`,
    ).run(
      fixture.failedHead,
      JSON.stringify({
        bypassReason: "Published GitHub Inspector-only findings policy",
        failedHeadSha: "e".repeat(40),
        newHeadSha: fixture.failedHead,
        priorFindingFingerprints: ["historical-spent-finding"],
      }),
      JSON.stringify({
        prHeadSha: fixture.failedHead,
        priorFindingFingerprints: ["historical-spent-finding"],
      }),
      now,
      now,
      runId,
    );
    db.prepare(
      `UPDATE workflow_runs
          SET inspector_pr_key = ?, inspector_head_sha = ?, gate_state_json = ?, updated_at = ?
        WHERE id = ?`,
    ).run(
      fixture.prKey,
      fixture.failedHead,
      JSON.stringify({
        prKey: fixture.prKey,
        prUrl: `https://github.com/owner/repo/pull/${fixture.prNumber}`,
        targetHeadSha: fixture.failedHead,
        failedHeadSha: fixture.failedHead,
        enteredAt: now - 10_000,
        lastObservedAt: now - 8_000,
        observedHeadSha: fixture.failedHead,
        reviewPosture: "live",
        waitReason: "findings",
        findingFingerprints: ["historical-spent-finding"],
      }),
      now,
      runId,
    );
    db.prepare(
      `INSERT INTO inspector_prs
         (key, url, owner, repo, number, repo_root, cwd, session_id, source, state,
          head_sha, review_posture, review_complete, clean_review_head_sha, round, last_reviewed_at, last_error, fail_count,
          last_fail_kind, next_attempt_at, last_attempt_sha, merged_at, merge_block,
          observed_head_sha, observed_state, observed_at, head_ref_name, title,
          adopted_at, updated_at)
       VALUES (?, ?, 'owner', 'repo', ?, ?, ?, NULL, 'hook', 'open',
               ?, 'live', 1, ?, 5, ?, NULL, 0, NULL, NULL, ?, NULL, 'workflow-gate-spent',
               ?, 'OPEN', ?, 'feat/spent-inspector-gate', 'Spent Inspector gate', ?, ?)`,
    ).run(
      fixture.prKey,
      `https://github.com/owner/repo/pull/${fixture.prNumber}`,
      fixture.prNumber,
      daemon.repo,
      daemon.repo,
      fixture.currentHead,
      fixture.currentHead,
      now,
      fixture.currentHead,
      fixture.currentHead,
      now,
      now - 20_000,
      now,
    );
    db.prepare(
      `INSERT INTO inspector_comments
         (id, pr_key, fingerprint, path, line, title, body, severity, round, status,
          replies, answered_comment_id, created_at, updated_at)
       VALUES ('historical-spent-finding', ?, 'historical-spent-finding',
               'src/workflows.ts', 612, 'Historical finding',
               'This finding stopped the workflow and is resolved in the current ledger.',
               'major', 4, 'resolved', 0, NULL, ?, ?)`,
    ).run(fixture.prKey, now - 9_000, now);
  });
  return fixture;
}

test("a clean current Inspector head is adopted through the audited grant evaluator", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(180_000);
  const runId = await seedRoundLimitedRun(dashboard, daemon);
  const fixture = await seedCleanSpentInspectorGate(daemon, runId);
  const cwd = withDaemonDb(daemon, db => {
    const binding = db.prepare(`SELECT b.session_cwd FROM workflow_bindings b
      JOIN workflow_runs r ON r.binding_id = b.id WHERE r.id = ?`).get(runId) as { session_cwd: string };
    db.prepare("UPDATE inspector_prs SET cwd = ? WHERE key = ?").run(binding.session_cwd, fixture.prKey);
    return binding.session_cwd;
  });
  configureFixtureGitHubOrigin(daemon.repo, cwd, "owner/repo");

  await dashboard.setViewportSize({ width: 1280, height: 1_000 });
  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const header = dashboard.locator("header.wf-run-head");
  /*
   * The gate is a PANE now, and its two ledgers are inside one disclosure within it.
   *
   * Both regions survive with the accessible names this spec already reached them by; what
   * changed is the route to them. A spent gate is blocking, so the container opens on
   * Completion by itself - the tab is clicked anyway rather than relied on, because a spec
   * about the adoption path should fail on the adoption path rather than on a selection rule
   * that has its own coverage in `workflow-completion-pane.spec.ts`.
   */
  const completion = dashboard.getByRole("tab", { name: /^Completion/ });
  await expect(completion).toBeVisible({ timeout: 40_000 });
  await completion.click();
  const pane = dashboard.getByRole("tabpanel", { name: /^Completion/ });
  await pane.locator("details.wf-run-disclosure").filter({ hasText: "Gate ledgers" }).first()
    .locator("> summary")
    .click();
  const historical = dashboard.getByRole("region", { name: "Last workflow observation" });
  const current = dashboard.getByRole("region", { name: "Current Inspector", exact: true });
  await expect(historical).toBeVisible({ timeout: 40_000 });
  await expect(current).toBeVisible();
  await expect(historical).toContainText("Failed head");
  await expect(historical).toContainText(fixture.failedHead.slice(0, 12));
  await expect(historical).toContainText("Historical finding");
  await expect(current).toContainText(fixture.currentHead.slice(0, 12));
  await expect(current.locator("dt", { hasText: "Open findings" }).locator("..")).toContainText("0");
  await expect(current.locator("dt", { hasText: "Resolved findings" }).locator("..")).toContainText("1");
  await expect(dashboard.getByText("Clean head ready", { exact: true }).first()).toBeVisible();
  await expect(header.getByRole("button", { name: "Recheck GitHub Inspector" })).toHaveCount(0);

  const adopt = header.getByRole("button", { name: "Adopt clean Inspector head" });
  await expect(adopt).toBeVisible();
  await expect(adopt).toBeEnabled();
  await dashboard.mouse.move(0, 0);
  await shoot(header, "06-clean-head-offers-audited-adoption");
  await shoot(pane, "07-history-and-current-ledger");

  await adopt.click();
  const confirm = dashboard.getByRole("dialog", { name: "Adopt the clean Inspector head" });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText("existing audited path");
  await expect(confirm).toContainText("browser does not pass the gate");
  await expect(confirm).toContainText("immutable Inspector-only submission");
  writeGhPullRequests(daemon.home, [{
    cwd, number: fixture.prNumber, url: `https://github.com/owner/repo/pull/${fixture.prNumber}`,
    state: "OPEN", createdAt: new Date().toISOString(), mergedAt: null,
    headRepository: "owner/repo", headRefName: "feat/spent-inspector-gate", headRefOid: fixture.currentHead,
  }]);
  const responsePromise = dashboard.waitForResponse((response) =>
    response.request().method() === "POST"
    && response.url().endsWith(`/api/workflow-runs/${runId}/grant-rounds`));
  await confirm.getByRole("button", { name: "Adopt clean head" }).click();
  const response = await responsePromise;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({ rounds: 2 });
  // The mutation response records the restored wait even if a daemon event advances the
  // evaluator before the browser can poll that transient state.
  expect((await response.json()).run.status).toBe("waiting_for_new_head");
  await expect(confirm).toBeHidden();

  try {
    await expect
      .poll(async () => statusOf(daemon, runId), {
        message: "the ordinary evaluator should complete only after exact-head proof",
        timeout: 20_000,
      })
      .toBe("completed");
  } catch (caught) {
    const detail = await api<{
      summary: { status: string; phase: string };
      run: { status: string; currentPhase: string; gateState: unknown };
      events: Array<{ kind: string; payload: unknown }>;
    }>(daemon, `/api/workflow-runs/${runId}`);
    console.log(`FAILED ADOPTION DETAIL:\n${JSON.stringify({
      summary: detail.summary,
      run: detail.run,
      events: detail.events.slice(-8),
    }, null, 2)}`);
    console.log(`DAEMON LOG TAIL:\n${daemon.readLog().split("\n").slice(-80).join("\n")}`);
    throw caught;
  }
  await expect(header).toContainText("Completed");
  await expect(adopt).toHaveCount(0);

  const audit = withDaemonDb(daemon, (db) => ({
    submission: db.prepare(
      `SELECT mode, pr_head_sha, context_json FROM workflow_submissions
        WHERE run_id = ? ORDER BY round DESC, segment DESC LIMIT 1`,
    ).get(runId) as { mode: string; pr_head_sha: string; context_json: string },
    grants: (db.prepare(
      "SELECT COUNT(*) AS count FROM workflow_events WHERE run_id = ? AND event_kind = 'repair_rounds_granted'",
    ).get(runId) as { count: number }).count,
    clean: (db.prepare(
      "SELECT COUNT(*) AS count FROM workflow_events WHERE run_id = ? AND event_kind = 'inspector_gate_clean'",
    ).get(runId) as { count: number }).count,
  }));
  expect(audit.submission.mode).toBe("inspector_only");
  expect(audit.submission.pr_head_sha).toBe(fixture.currentHead);
  expect(JSON.parse(audit.submission.context_json)).toMatchObject({
    priorFindingFingerprints: ["historical-spent-finding"],
  });
  expect(audit.grants).toBe(1);
  expect(audit.clean).toBe(1);
});

/**
 * The RETIRE half of the two controls that clear a spent gate.
 *
 * The Merge queue sends an operator here in as many words - "open the run to grant more
 * rounds or retire it" - and retiring is the destructive one: it does not just tidy a queue,
 * it releases the Shipping veto this run holds over somebody's pull request. A confirmation
 * that stayed silent about that would be a trap, so the sentence is asserted where a person
 * reads it, in the dialog, rather than only in a render test.
 */
test("retiring a round-limited gate says what it unblocks, then releases it", async ({
  dashboard,
  daemon,
}) => {
  const runId = await seedRoundLimitedRun(dashboard, daemon);
  pinGate(daemon, runId, 486);

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const header = dashboard.locator("header.wf-run-head");
  // Both controls stand together on a spent run: grant to carry on, retire to let the pull
  // request go. Asserting the pair is the point - the reported dead end had neither.
  await expect(header.getByRole("button", { name: /Grant .* rounds?/ })).toBeVisible({ timeout: 40_000 });
  const retire = header.getByRole("button", { name: "Cancel run" });
  await expect(retire).toBeVisible();
  await dashboard.mouse.move(0, 0);
  await shoot(header, "04-grant-and-retire-stand-together");

  await retire.click();
  const confirm = dashboard.getByRole("dialog");
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText("It will not resume");
  // The half that was silent. Naming the number matters: an operator retiring one run of
  // several needs to know WHICH pull request they just let through.
  await expect(confirm).toContainText("lifts the merge block this run holds on #486");
  // Off the control before the capture: `Tooltip` portals a bubble under a resting pointer,
  // and the pointer is still on the button that opened this dialog.
  await dashboard.mouse.move(0, 0);
  await shoot(dashboard, "05-retire-names-what-it-unblocks");
  await confirm.getByRole("button", { name: "Cancel run" }).click();
  await expect(confirm).toBeHidden();

  /*
   * And the veto is genuinely gone, not merely described as gone. `mergeGate` walks active
   * bindings and takes `activeRunForBinding`, which excludes exactly the three terminal
   * statuses in SQL - so a cancelled run is one no gate can veto from, and the next
   * Inspector sweep recomputes the block without it.
   */
  await expect
    .poll(async () => statusOf(daemon, runId), {
      message: "retiring the gate should end the run that holds the veto",
      timeout: 20_000,
    })
    .toBe("cancelled");

  // The binding keeps the run in history and stops offering it as the active one, which is
  // the whole mechanism: no active run, no veto, and the row is still there to read.
  const runs = await api<{ items: Array<{ id: string; status: string }> }>(
    daemon,
    "/api/workflow-runs",
  );
  const row = runs.items.find((item) => item.id === runId);
  expect(row?.status, "the retired run vanished from history instead of ending").toBe("cancelled");
});

/**
 * The other half, on the surface where an operator actually hits the wall.
 *
 * Somebody looking at a stuck pull request reads the Merge queue, not the run page, and what
 * it told them was "an active workflow still owns the Inspector final gate" - the same
 * sentence a healthy, mid-review gate produces. Seeded as a stored block code because that
 * is exactly what the column renders: `recordBlock` writes the code on the Inspector's own
 * sweep, and the panel expands it through `MERGE_BLOCK_LABEL`.
 */
test("the merge queue tells a spent gate apart from a working one", async ({
  dashboard,
  daemon,
}) => {
  withDaemonDb(daemon, (db) => {
    const insert = db.prepare(
      `INSERT INTO inspector_prs
         (key, url, owner, repo, number, repo_root, cwd, session_id, source, state,
          head_sha, round, last_reviewed_at, merge_block, adopted_at, updated_at)
       VALUES (?, ?, 'owner', 'repo', ?, '/repo', '/repo', NULL, 'hook', 'open',
               'sha1', 1, ?, ?, ?, ?)`,
    );
    const at = 1_700_000_000_000;
    insert.run("owner/repo#486", "https://github.example/owner/repo/pull/486", 486, at, "workflow-gate-spent", at, at);
    insert.run("owner/repo#487", "https://github.example/owner/repo/pull/487", 487, at - 1000, "workflow-gate-pending", at - 1000, at - 1000);
  });

  await dashboard.goto(`${daemon.baseURL}/#/settings/shipping`);
  const ledger = dashboard.locator(".sc-ledger");
  await expect(ledger.locator(".sc-scroll .sc-row").first()).toBeVisible({ timeout: 20_000 });

  const spent = ledger.locator(".sc-scroll .sc-row").filter({ hasText: "#486" });
  const working = ledger.locator(".sc-scroll .sc-row").filter({ hasText: "#487" });

  // The gate that is still reviewing keeps the sentence it always had: waiting is correct.
  await expect(working).toContainText("an active workflow still owns the GitHub Inspector final gate");

  /*
   * The gate that gave up does not, and that difference is the fix. It has to say the stop
   * is permanent - no further push clears it, because the gate re-tests the budget on every
   * new head - and it has to name the way out, because there is no other one.
   */
  await expect(spent).not.toContainText("an active workflow still owns the GitHub Inspector final gate");
  await expect(spent).toContainText("gave up");
  await expect(spent).toContainText(/grant|retire/i);

  /*
   * And it says the distinguishing part where a person can SEE it. This column is one
   * ellipsized line, so `toContainText` alone is not enough - it reads `textContent`, which
   * carries the whole label however much of it CSS has clipped away. The first draft of this
   * label passed a text assertion while rendering "a workflow gate ran out of repair rou…",
   * with the entire remedy hidden. So the rendered width is measured too.
   */
  const clipped = await spent.locator(".sc-standing").evaluate(
    (el) => el.scrollWidth > el.clientWidth + 1,
  );
  if (clipped) {
    const visible = await spent.locator(".sc-standing").evaluate((el) => {
      const ratio = el.clientWidth / el.scrollWidth;
      return (el.textContent ?? "").slice(0, Math.floor((el.textContent ?? "").length * ratio));
    });
    expect(visible, "the clipped label hides what makes it different from a working gate")
      .toContain("gave up");
  }

  await dashboard.mouse.move(0, 0);
  await shoot(ledger, "03-merge-queue-tells-them-apart");
});

/** Open the attention inbox from `to answer`, retried as a whole because SSE re-renders the pulse. */
async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const toAnswer = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await toAnswer.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}
