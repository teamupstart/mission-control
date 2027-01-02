import type { AttentionRequest, RecoveryChoices, WorkflowAttentionMove } from "../../src/shared/workflow-recovery-moves.ts";
import type { Session } from "../../src/shared/types.ts";
import { connect } from "../fixtures/session-control.ts";
import type { HomeDispatchInbox } from "../../src/shared/home-dispatch.ts";
import { WORKFLOW_LIMITS, type WorkflowRunDetail, type WorkflowSummary } from "../../src/shared/workflow.ts";
import { WORKFLOW_INSPECTOR_ENTRY_PHASE } from "../../src/shared/workflow-lifecycle.ts";
import { WorkflowInspectorGateStateSchema } from "../../src/shared/protocol.ts";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { LlmRunnerId } from "../../src/shared/llm.ts";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { tempDir } from "../../test/temp-root.mjs";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api, seedOwedRun, seedRoundLimitedRun, seedScopedCommandStop } from "../fixtures/round-limited-run.ts";
import { configureFixtureGitHubOrigin, writeGhPullRequests } from "../fixtures/fake-agents.ts";

test.use({ legacyInbox: false });
test.beforeEach(() => test.setTimeout(180_000));

const mark = (page: Page, count: number) => page.getByRole("button", { name: new RegExp(`^Inbox, ${count} to answer`) });
const card = (page: Page) => page.getByRole("region", { name: "Workflow run: E2E workflow fixes" });
const preview = (daemon: DaemonHandle, enabled = true) => api(daemon, "/api/feature-flags",
  { kind: "flag", id: "workflow-inbox-cards", enabled }, "PUT");

async function capture(page: Page, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  await page.mouse.move(0, 0);
  await page.screenshot({ path: artifactsDir("workflow-inbox") + name + ".png" });
}

async function changeCheckout(daemon: DaemonHandle, sessionId: string) {
  const sessions = await api<Array<{ id: string; cwd: string }>>(daemon, "/api/sessions");
  writeFileSync(join(sessions.find(session => session.id === sessionId)!.cwd, "review.txt"), "New evidence\n");
}

// Republish SQL-seeded state through the same manager path the Runs page uses.
async function publish(daemon: DaemonHandle, runId: string, requestId = "inbox-review", feedback = "E2E_DIRECTIVE_PASS_VERDICT") {
  await api(daemon, `/api/workflow-runs/${runId}/set-persona-directive`, {
    nodeId: "reviewer", requestId, feedback,
  });
}

test("Grant on an automatic run withdraws its only card and counts without confirmation", async ({ dashboard: page, daemon }) => {
  const { runId, bindingId } = await seedRoundLimitedRun(page, daemon);
  await expect(mark(page, 0)).toBeVisible();
  await preview(daemon);
  // Preview delivery stays blocked after a grant. Live automatic delivery resumes the observer.
  withDaemonDb(daemon, db => db.prepare("UPDATE workflow_bindings SET delivery_mode = 'live' WHERE id = ?").run(bindingId));
  await publish(daemon, runId);
  await expect(page.getByRole("button", { name: "1 need you", exact: true })).toBeVisible();
  await mark(page, 1).click();
  await expect(card(page)).toContainText("out of rounds");
  await expect(card(page)).toContainText("1 of 1 repair used");
  await expect(card(page).getByRole("button", { name: /^Grant/ })).toHaveAccessibleDescription("Add the selected number of repair rounds");
  await expect(page.getByRole("option").filter({ hasText: "E2E workflow fixes" })).toHaveCount(1);
  await card(page).getByRole("spinbutton").fill("2");
  await capture(page, "grant");
  await page.route("**/grant-rounds", route => route.fulfill({
    status: 409, json: { error: "Grant unavailable" },
  }), { times: 1 });
  await card(page).getByRole("button", { name: /^Grant/ }).click();
  await expect(card(page).getByRole("alert")).toHaveText("Grant unavailable");
  await card(page).getByRole("button", { name: /^Grant/ }).click();
  await expect(card(page)).toBeHidden();
  await expect(mark(page, 0)).toBeVisible();
  const detail = await api<{ run: { maxRepairRounds: number }; events: Array<{kind: string; payload: unknown}> }>(
    daemon, `/api/workflow-runs/${runId}`);
  expect(detail.run.maxRepairRounds).toBe(3);
  expect(detail.events).toContainEqual(expect.objectContaining({ kind: "recovery_move",
    payload: expect.objectContaining({ surface: "inbox", move: "grant-rounds" }) }));
});

const timeoutFailure = { nodeId: "reviewer", error: "codex exec timed out", transport: "timeout" };

async function seedCoolingRun(page: Page, daemon: DaemonHandle, reviewerRunner?: LlmRunnerId) {
  const { runId } = await seedRoundLimitedRun(page, daemon, reviewerRunner);
  await preview(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "workflow-infrastructure-auto-retry", enabled: true }, "PUT");
  const failedAttemptId = withDaemonDb(daemon, db => {
    const row = db.prepare(`SELECT a.id, s.id AS submissionId FROM workflow_node_attempts a
      JOIN workflow_submissions s ON s.id = a.submission_id WHERE s.run_id = ? AND a.node_id = 'reviewer'
      ORDER BY s.round DESC LIMIT 1`).get(runId)!;
    db.prepare("DELETE FROM workflow_edge_receipts WHERE source_attempt_id = ?").run(row.id);
    db.prepare("UPDATE workflow_node_attempts SET state = 'error', verdict_json = NULL, error = ? WHERE id = ?").run(timeoutFailure.error, row.id);
    db.prepare("UPDATE workflow_submissions SET status = 'failed' WHERE id = ?").run(row.submissionId);
    db.prepare("UPDATE workflow_runs SET current_phase = 'infrastructure_error', gate_state_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify({ ...timeoutFailure, failedAttemptId: row.id, retryAt: Date.now() + 300_000 }), Date.now(), runId);
    return String(row.id);
  });
  await publish(daemon, runId);
  await expect(mark(page, 0)).toBeVisible();
  return { runId, failedAttemptId };
}

test("the Runs timeline shows both automatic Persona retries", async ({ dashboard: page, daemon }) => {
  const { runId } = await seedCoolingRun(page, daemon, "codex");
  await publish(daemon, runId, "timeline-provider-disconnect", "E2E_PERSONA_CONNECTION_LOST");
  const detail = () => api<{
    run: { status: string };
    summary: { infrastructureFailure?: { cause: string; retryAt: number | null } };
    events: Array<{ kind: string; payload: { retry?: number; reason?: string } }>;
  }>(daemon, `/api/workflow-runs/${runId}`);
  // Move each deadline into the past. The real daemon sweep dispatches the calls and records their events.
  const expireCoolOff = () => withDaemonDb(daemon, db => {
    db.prepare("UPDATE workflow_runs SET gate_state_json = json_set(gate_state_json, '$.retryAt', ?) WHERE id = ?")
      .run(Date.now() - 1, runId);
  });
  expireCoolOff();
  await expect.poll(async () => (await detail()).summary.infrastructureFailure, { timeout: 45_000 })
    .toMatchObject({ cause: "Never satisfied lost its connection", retryAt: expect.any(Number) });
  expireCoolOff();
  await expect.poll(async () => (await detail()).summary.infrastructureFailure, { timeout: 45_000 })
    .toEqual({ cause: "Never satisfied lost its connection", retryAt: null });
  const exhausted = await detail();
  expect(exhausted.run.status).toBe("blocked");
  expect(exhausted.events.filter(event => event.kind === "infrastructure_auto_retry")
    .map(event => ({ retry: event.payload.retry, reason: event.payload.reason }))).toEqual([
    { retry: 1, reason: "timeout" }, { retry: 2, reason: "connection" },
  ]);

  await page.goto(daemon.baseURL + "/#/runs/" + runId);
  const timeline = page.locator(".wf-run-timeline");
  const retries = timeline.getByRole("listitem").filter({ has: page.getByText("Infrastructure auto retry", { exact: true }) });
  await expect(retries).toHaveCount(2);
  await expect(retries.nth(0)).toContainText(/Never satisfied.*retry 1 · reason timeout/);
  await expect(retries.nth(1)).toContainText(/Never satisfied.*retry 2 · reason connection/);
  await retries.last().scrollIntoViewIfNeeded();
  await expect(retries.nth(0)).toBeInViewport();
  await expect(retries.nth(1)).toBeInViewport();
  await capture(page, "infrastructure-auto-retry-timeline");
});

test("a cooling Persona stays out of the Inbox, then an exhausted retry offers recovery", async ({ dashboard: page, daemon }) => {
  const { runId, failedAttemptId } = await seedCoolingRun(page, daemon);
  await mark(page, 0).click();
  await expect(card(page)).toHaveCount(0);
  const runs = await page.context().newPage();
  await runs.goto(daemon.baseURL + "/#/runs/" + runId);
  await expect(runs.getByText(/Never satisfied timed out\. The Persona will retry on this submission after/).first()).toBeVisible();
  await capture(runs, "infrastructure-cool-off");
  await runs.close();

  withDaemonDb(daemon, db => db.prepare("UPDATE workflow_runs SET gate_state_json = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify({ ...timeoutFailure, failedAttemptId }), Date.now(), runId));
  await publish(daemon, runId, "inbox-infrastructure-exhausted");
  await expect(card(page)).toContainText("Never satisfied timed out");
  const retry = card(page).getByRole("button", { name: "Retry the failed call" });
  await expect(retry).toHaveClass(/btn-primary/);
  // The stage ledger preview is off here, and the solid button still says what it does.
  await expect(card(page).getByRole("group", { name: "Why this run stopped" })).toContainText("Retry the execution that failed.");
  await capture(page, "infrastructure-retry");
  const response = page.waitForResponse(r => r.url().endsWith(`/api/workflow-runs/${runId}/retry`));
  await retry.click();
  const accepted = await response;
  expect(accepted.ok()).toBe(true);
  expect(accepted.request().postDataJSON()).toMatchObject({ nodeAttemptId: failedAttemptId });
  await expect(card(page)).toBeHidden();
  await expect.poll(async () => (await api<{ run: { status: string } }>(daemon, `/api/workflow-runs/${runId}`)).run.status).toBe("completed");
  const detail = await api<{ events: Array<{ kind: string; payload: unknown }> }>(daemon, `/api/workflow-runs/${runId}`);
  expect(detail.events).toContainEqual(expect.objectContaining({ kind: "manual_infrastructure_retry",
    payload: expect.objectContaining({ nodeAttemptId: failedAttemptId }) }));
});

test("Inbox Retry targets the current failure after a scheduled Persona attempt is superseded", async ({ dashboard: page, daemon }) => {
  const { runId, failedAttemptId } = await seedCoolingRun(page, daemon);
  const currentAttemptId = randomUUID();
  withDaemonDb(daemon, db => {
    db.prepare(`INSERT INTO workflow_node_attempts (
        id, submission_id, node_id, attempt, state, persona_snapshot_json, review_input_json,
        input_fingerprint, error, created_at, updated_at
      ) SELECT ?, submission_id, node_id, attempt + 1, 'error', persona_snapshot_json, review_input_json,
        input_fingerprint, 'Provider configuration is missing', ?, ?
      FROM workflow_node_attempts WHERE id = ?`).run(currentAttemptId, Date.now(), Date.now(), failedAttemptId);
    db.prepare("UPDATE workflow_runs SET gate_state_json = json_set(gate_state_json, '$.retryAt', ?) WHERE id = ?")
      .run(Date.now() - 1, runId);
  });
  await mark(page, 1).click();
  await expect(card(page)).toContainText("Never satisfied could not finish. Provider configuration is missing");
  await capture(page, "infrastructure-retry-current-failure");
  const response = page.waitForResponse(r => r.url().endsWith(`/api/workflow-runs/${runId}/retry`));
  await card(page).getByRole("button", { name: "Retry the failed call" }).click();
  const accepted = await response;
  expect(accepted.ok()).toBe(true);
  expect(accepted.request().postDataJSON()).toMatchObject({ nodeAttemptId: currentAttemptId });
  await expect(card(page)).toBeHidden();
  await expect.poll(async () => (await api<{ run: { status: string } }>(daemon, `/api/workflow-runs/${runId}`)).run.status).toBe("completed");
});

test("Inbox Retry identifies a provider refusal from an automatic Persona retry", async ({ dashboard: page, daemon }) => {
  const { runId, failedAttemptId } = await seedCoolingRun(page, daemon);
  await publish(daemon, runId, "inbox-provider-refusal", "E2E_PERSONA_PROVIDER_REFUSAL");
  withDaemonDb(daemon, db => db.prepare("UPDATE workflow_runs SET gate_state_json = json_set(gate_state_json, '$.retryAt', ?) WHERE id = ?")
    .run(Date.now() - 1, runId));

  await mark(page, 1).click();
  await expect(card(page)).toContainText(/Never satisfied could not finish.*Provider configuration is missing/);
  await capture(page, "infrastructure-retry-provider-refusal");
  const detail = await api<{ events: Array<{ kind: string; payload: { attemptId: string } }> }>(daemon, `/api/workflow-runs/${runId}`);
  const automatic = detail.events.filter(event => event.kind === "infrastructure_auto_retry");
  expect(automatic).toHaveLength(1);
  const currentAttemptId = automatic[0]!.payload.attemptId;
  expect(currentAttemptId).not.toBe(failedAttemptId);

  await publish(daemon, runId, "inbox-provider-restored");
  const response = page.waitForResponse(r => r.url().endsWith(`/api/workflow-runs/${runId}/retry`));
  await card(page).getByRole("button", { name: "Retry the failed call" }).click();
  const accepted = await response;
  expect(accepted.ok()).toBe(true);
  expect(accepted.request().postDataJSON()).toMatchObject({ nodeAttemptId: currentAttemptId });
  await expect(card(page)).toBeHidden();
  await expect.poll(async () => (await api<{ run: { status: string } }>(daemon, `/api/workflow-runs/${runId}`)).run.status).toBe("completed");
});

test("the Inbox keeps a Persona authentication failure after daemon restart", async ({ dashboard: page, daemon }) => {
  const { runId, failedAttemptId } = await seedCoolingRun(page, daemon);
  await daemon.shutdown();
  // A stopped fixture lets us seed the committed provider result before the engine handled it.
  const automaticAttemptId = withDaemonDb(daemon, db => {
    const now = Date.now();
    const attemptId = randomUUID();
    const { submission_id: submissionId } = db.prepare("SELECT submission_id FROM workflow_node_attempts WHERE id = ?").get(failedAttemptId)!;
    db.prepare(`INSERT INTO workflow_node_attempts (
        id, submission_id, node_id, attempt, state, persona_snapshot_json, review_input_json,
        input_fingerprint, error, created_at, updated_at
      ) SELECT ?, submission_id, node_id, attempt + 1, 'running', persona_snapshot_json,
        json_set(review_input_json, '$.operationId', ?, '$.autoInfrastructureRetry', json('true')),
        input_fingerprint, 'Provider sign-in expired', ?, ?
      FROM workflow_node_attempts WHERE id = ?`).run(attemptId, randomUUID(), now, now, failedAttemptId);
    db.prepare(`INSERT INTO workflow_llm_calls (id, run_id, submission_id, node_attempt_id,
      purpose, runner_id, model_id, attempt, state, started_at, finished_at, duration_ms, error_code)
      VALUES (?, ?, ?, ?, 'persona_review', 'claude', 'fake', 1, 'failed', ?, ?, 1, 'provider_authentication_required')`)
      .run(randomUUID(), runId, submissionId, attemptId, now, now + 1);
    db.prepare("UPDATE workflow_submissions SET status = 'running', completed_at = NULL WHERE id = ?").run(submissionId);
    db.prepare("UPDATE workflow_runs SET status = 'running', current_phase = 'persona_review', gate_state_json = NULL WHERE id = ?").run(runId);
    return attemptId;
  });
  await daemon.restart();
  await page.reload();

  await mark(page, 1).click();
  await expect(card(page)).toContainText("Never satisfied could not finish. Provider sign-in expired");
  await expect(card(page).getByRole("button", { name: "Retry the failed call" })).toHaveCount(0);
  const detail = await api<{ attempts: Array<{ id: string; error: string }> }>(daemon, `/api/workflow-runs/${runId}`);
  expect(detail.attempts.find(attempt => attempt.id === automaticAttemptId)?.error).toBe("Provider sign-in expired");
  await capture(page, "infrastructure-retry-authentication-restart");
});

test("settings, snooze and dismissal follow one stop, then Runs resubmits the next", async ({ dashboard: page, daemon }) => {
  const { runId, sessionId } = await seedRoundLimitedRun(page, daemon);
  await page.goto(daemon.baseURL + "/#/settings/inbox");
  const sections = page.getByRole("region", { name: "Inbox sections" });
  const workflowCard = sections.getByRole("button", { name: "Workflow runs", exact: true });
  const category = page.getByRole("checkbox", { name: "Workflow runs", exact: true });
  const minutes = page.getByRole("spinbutton", { name: "Workflow stall threshold in minutes" });
  await expect(sections.getByRole("button", { name: "Rows to answer", exact: true })).toBeVisible();
  await expect(workflowCard).toHaveCount(0);
  await expect(category).toHaveCount(0);
  await expect(minutes).toHaveCount(0);
  await preview(daemon);
  await expect(workflowCard).toBeVisible();
  await workflowCard.click();
  await expect(category).toBeChecked();
  await expect(minutes).toHaveValue("30");
  await expect(mark(page, 1)).toBeVisible();
  await category.uncheck();
  await mark(page, 0).click();
  await expect(page.getByRole("dialog", { name: "Attention inbox" })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await category.check();
  await expect(mark(page, 1)).toBeVisible();
  const saved = page.waitForResponse(response => response.url().endsWith("/api/ui/config")
    && response.request().postData()?.includes("stallMinutes") === true);
  await minutes.fill("27");
  await minutes.press("Enter");
  expect((await saved).ok()).toBe(true);
  await page.reload();
  await workflowCard.click();
  await expect(minutes).toHaveValue("27");
  await minutes.scrollIntoViewIfNeeded();
  await capture(page, "settings");
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.reload();
  await mark(page, 1).click();
  await card(page).getByRole("button", { name: "Remind me later" }).click();
  await card(page).getByRole("group", { name: "Remind me later" }).getByRole("button").first().click();
  await expect(card(page)).toBeHidden();
  await page.getByRole("tab", { name: /^Snoozed/ }).click();
  await page.getByRole("button", { name: /Show now/i }).click();
  await page.getByRole("tab", { name: /^To answer/ }).click();
  await card(page).getByRole("button", { name: "Dismiss" }).click();
  await expect(card(page)).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(mark(page, 0)).toBeVisible();

  await api(daemon, `/api/workflow-runs/${runId}/grant-rounds`, { requestId: "raise", rounds: 2 });
  await expect(mark(page, 1)).toBeVisible();
  // A parked manual wait is owed immediately, including on Idle's Stalled tile.
  withDaemonDb(daemon, db => db.prepare(`UPDATE workflow_runs SET status = 'waiting_for_session',
    current_phase = 'persona_feedback', gate_state_json = NULL WHERE id = ?`).run(runId));
  await publish(daemon, runId);
  await changeCheckout(daemon, sessionId);
  const link = page.getByRole("button", { name: "In your Inbox", exact: true });
  await expect(link).toBeVisible();
  await expect(link).toHaveAccessibleDescription("Open this workflow’s recovery actions in the Inbox");
  await capture(page, "idle");
  const setVisible = (workflowRuns: boolean) =>
    api(daemon, "/api/ui/config", { inbox: { categories: { workflowRuns } } }, "PUT");
  await setVisible(false);
  await expect(mark(page, 0)).toBeVisible();
  await expect(link).toHaveCount(0);
  await expect(page.getByRole("group", { name: /^Why .* stalled$/ })).toHaveCount(0);
  await setVisible(true);
  await expect(mark(page, 1)).toBeVisible();
  await expect(link).toBeVisible();
  await link.click();
  await expect(card(page)).toContainText("waiting for resubmission");
  await expect(page.getByRole("option")).toHaveCount(1);
  await card(page).getByRole("button", { name: "Preview fresh evidence" }).click();
  const composer = card(page).getByRole("region", { name: "Fresh capture" });
  await expect(composer).toHaveCSS("border-left-width", "1px");
  await expectContentClearsBorder(composer);
  await capture(page, "evidence");
  const runs = await page.context().newPage();
  await runs.goto(daemon.baseURL + "/#/runs/" + runId);
  await runs.getByRole("button", { name: "Preview fresh evidence", exact: true }).first().click();
  await runs.getByRole("dialog").getByRole("button", { name: "Preview fresh evidence" }).click();
  await expect(card(page)).toBeHidden();
  await expect(mark(page, 0)).toBeVisible();
});

test("Cancel and open PR sends only requestId and archives this binding", async ({ dashboard: page, daemon }) => {
  const { runId, sessionId, bindingId } = await seedRoundLimitedRun(page, daemon);
  await changeCheckout(daemon, sessionId);
  await preview(daemon);
  await mark(page, 1).click();
  const cancel = card(page).getByRole("button", { name: "Cancel and open PR" });
  await expect(cancel).toBeVisible({ timeout: 45_000 });
  await expect(card(page).getByRole("group", { name: "Why this run stopped" }))
    .toContainText("Cancel and open PR: Ends workflow review and hands publication to the session.");
  await capture(page, "cancel");
  const response = page.waitForResponse(r => r.url().endsWith(`/api/workflow-runs/${runId}/cancel-and-publish`));
  await cancel.click();
  const result = await response;
  expect(result.request().postDataJSON()).toEqual({ requestId: expect.any(String) });
  expect(result.ok()).toBe(true);
  await expect(card(page)).toBeHidden();
  await expect(mark(page, 0)).toBeVisible();
  expect(withDaemonDb(daemon, db => db.prepare("SELECT state FROM workflow_bindings WHERE id = ?").get(bindingId)))
    .toMatchObject({ state: "archived" });
});

test.describe("overdue waits", () => {
  test.use({ daemonEnv: { MISSION_WORKFLOW_STALL_MS: "3000" } });
  function seedInspectorWait(daemon: DaemonHandle, runId: string, prUrl: string | null, prKey: string | null = null) {
    const now = Date.now();
    const waitReason = prKey ? "awaiting_fresh_observation" : prUrl ? "unadopted_pr" : "missing_pr";
    // The authored graph already passed when the Inspector gate opened.
    withDaemonDb(daemon, db => {
      const { id } = db.prepare("SELECT id FROM workflow_submissions WHERE run_id = ?").get(runId)!;
      db.prepare("UPDATE workflow_submissions SET status = 'completed', completed_at = ? WHERE id = ?").run(now, id);
      db.prepare(`UPDATE workflow_node_attempts SET verdict_json = json_set(verdict_json, '$.verdict', 'pass')
        WHERE submission_id = ? AND node_id = 'reviewer'`).run(id);
      db.prepare(`UPDATE workflow_runs SET status = ?,
        current_phase = ?, inspector_pr_key = ?, gate_state_json = ?, updated_at = ? WHERE id = ?`)
        .run(prKey ? "waiting_for_inspector" : "waiting_for_pr", WORKFLOW_INSPECTOR_ENTRY_PHASE[waitReason], prKey, JSON.stringify(WorkflowInspectorGateStateSchema.parse({
          prKey, prUrl, enteredAt: now,
          targetHeadSha: null, failedHeadSha: null, lastObservedAt: null, observedHeadSha: null,
          reviewPosture: null, waitReason, findingFingerprints: [],
        })), now, runId);
    });
  }

  test("an active report_awaiting holds a workflow run out of the stalled Inbox until expectedBy passes", async ({ dashboard: page, daemon }) => {
    const { runId, sessionId, bindingId } = await seedOwedRun(page, daemon);
    await preview(daemon);
    const liveSession = (await api<Session[]>(daemon, "/api/sessions")).find(item => item.id === sessionId)!;
    const client = await connect(daemon, liveSession);
    try {
      // Switch the binding to live auto-resumption so waiting_for_session uses the stall clock.
      withDaemonDb(daemon, db => {
        db.prepare("UPDATE workflow_bindings SET delivery_mode = 'live' WHERE id = ?").run(bindingId);
        // Mark the round-1 delivery delivered so live auto-resumption waits on the session rather than redelivering.
        db.prepare("UPDATE workflow_deliveries SET state = 'delivered' WHERE run_id = ?").run(runId);
      });
      const expectedBy = Date.now() + 12_000;
      const declared = await client.callTool({
        name: "report_awaiting",
        arguments: {
          what: "Long CI run for workflow repair",
          wakeSource: "monitor",
          expectedBy: new Date(expectedBy).toISOString(),
        },
      });
      expect(declared.isError).not.toBe(true);
      await expect.poll(async () =>
        (await api<Session[]>(daemon, "/api/sessions")).find(item => item.id === sessionId)?.awaiting?.what ?? "",
      ).toBe("Long CI run for workflow repair");

      // Publish the updated binding/run through the manager, then let the 3s stall threshold elapse
      // while the declared wait is still active.
      await publish(daemon, runId);
      const publishedAt = Date.now();
      await expect.poll(() => Date.now() - publishedAt, { timeout: 10_000 }).toBeGreaterThan(3_500);
      expect(Date.now()).toBeLessThan(expectedBy);

      // Force an immediate projector tick via UI config change while still inside expectedBy.
      await api(daemon, "/api/ui/config", { keybindingHints: false }, "PUT");
      const heldDetail = await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`);
      expect(heldDetail.summary.attention).toBeNull();
      await expect(mark(page, 0)).toBeVisible();
      await capture(page, "awaiting-holds-stall");

      // Once expectedBy passes, the wait stops counting and the daemon's stall clock surfaces the run in Inbox.
      const stalledButton = mark(page, 1);
      await expect(stalledButton).toBeVisible({ timeout: 45_000 });
      expect(Date.now()).toBeGreaterThanOrEqual(expectedBy);
      await stalledButton.click();
      const stop = card(page).getByRole("group", { name: "Why this run stopped" });
      await expect(stop).toContainText("waiting for the session");
      await expect(page.getByRole("group", { name: "Workflow runs · Stalled" }).getByRole("option")).toHaveCount(1);
      await capture(page, "awaiting-expired-stalled");

      // Declaring a new active wait withdraws the stalled card from the Inbox immediately.
      const redeclared = await client.callTool({
        name: "report_awaiting",
        arguments: {
          what: "Retrying CI checks",
          wakeSource: "monitor",
          expectedBy: new Date(Date.now() + 60_000).toISOString(),
        },
      });
      expect(redeclared.isError).not.toBe(true);
      await expect(card(page)).toBeHidden();
      await expect(mark(page, 0)).toBeVisible();
    } finally {
      await client.close();
    }
  });

  test("an idle wait for a PR reaches the Inbox on the daemon clock", async ({ dashboard: page, daemon }) => {
    const { runId } = await seedOwedRun(page, daemon);
    await preview(daemon);
    await ledgerPreview(daemon);
    seedInspectorWait(daemon, runId, null);
    await publish(daemon, runId);
    await expect(mark(page, 0)).toBeVisible();
    await mark(page, 1).click({ timeout: 45_000 });
    const stop = card(page).getByRole("group", { name: "Why this run stopped" });
    await expect(stop).toContainText("waiting for the pull request");
    await expect(stop).toContainText("Stalled for less than a minute");
    const progress = card(page).getByRole("region", { name: "Stage progress" });
    await expect(progress.getByRole("group", { name: "GitHub Inspector final gate" })).toContainText("Waiting for a PR");
    await expect(page.getByRole("group", { name: "Workflow runs · Stalled" }).getByRole("option")).toHaveCount(1);
    await capture(page, "stall");
    await card(page).getByRole("button", { name: "Open run" }).click();
    await expect(page).toHaveURL(daemon.baseURL + "/#/runs/" + runId);
  });

  test("an existing pull request awaiting adoption shows a separate final gate", async ({ dashboard: page, daemon }) => {
    const { runId } = await seedOwedRun(page, daemon);
    seedInspectorWait(daemon, runId, "https://github.com/owner/Repo/pull/123");
    await preview(daemon);
    await ledgerPreview(daemon);
    await publish(daemon, runId);
    await mark(page, 1).click({ timeout: 45_000 });
    const stop = card(page).getByRole("group", { name: "Why this run stopped" });
    await expect(stop).toContainText("waiting for GitHub Inspector to adopt the pull request");
    const progress = card(page).getByRole("region", { name: "Stage progress" });
    await expect(progress).toContainText("1 of 1 stages complete");
    await expect(progress.getByRole("group", { name: "GitHub Inspector final gate" })).toContainText("Awaiting PR adoption");
    await capture(page, "inspector-adoption");
  });

  test("an adopted pull request shows the final gate waiting for GitHub Inspector", async ({ dashboard: page, daemon }) => {
    const { runId } = await seedOwedRun(page, daemon);
    await preview(daemon);
    await ledgerPreview(daemon);
    seedInspectorWait(daemon, runId, "https://github.com/owner/repo/pull/123", "owner/repo#123");
    await publish(daemon, runId);
    await mark(page, 1).click({ timeout: 45_000 });
    const progress = card(page).getByRole("region", { name: "Stage progress" });
    await expect(progress).toContainText("1 of 1 stages complete");
    await expect(progress.getByRole("group", { name: "GitHub Inspector final gate" }))
      .toContainText("Waiting for GitHub Inspector");
    await capture(page, "inspector-review-pending");
  });

  test.describe("Inspector recovery", () => {
    test.use({ daemonEnv: {
      MISSION_WORKFLOW_STALL_MS: "3000", MISSION_INSPECTOR_POLL_MS: "1000", MISSION_PR_POLL_MS: "3600000",
    } });

    test("a recovered mixed-case PR run completes and leaves the stalled Inbox", async ({ dashboard: page, daemon }) => {
      const { runId, sessionId } = await seedOwedRun(page, daemon);
      const session = (await api<Session[]>(daemon, "/api/sessions")).find(item => item.id === sessionId)!;
      const { cwd } = session;
      const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
      const head = git("rev-parse", "HEAD");
      const branch = git("branch", "--show-current");
      const number = 123;
      const key = "owner/repo#123";
      const url = "https://github.com/owner/repo/pull/123";
      const hint = "https://github.com/Owner/Repo/pull/123";
      configureFixtureGitHubOrigin(daemon.repo, cwd, "owner/repo");
      // CodeRabbit can start a PR read with Inspector off. Hold both before adoption so
      // the first read starts after freshAfter, not just returns after it.
      await api(daemon, "/api/shipping/config", { codeRabbitAutoResolve: false }, "PUT");
      await api(daemon, "/api/inspector/config", { enabled: false, mode: "live", repoAllowlist: [daemon.repo] }, "PUT");
      const hook = await page.request.post(daemon.baseURL + "/hooks/Stop", {
        headers: { "x-harness-token": readFileSync(join(daemon.home, "token"), "utf8").trim() },
        data: { agent: session.agent, sessionId: session.agentSessionId ?? session.id, cwd, prCreated: true, prUrl: hint },
      });
      expect(hook.ok()).toBe(true);
      expect((await api<Session[]>(daemon, "/api/sessions")).find(item => item.id === sessionId)?.prUrl).toBe(hint);
      withDaemonDb(daemon, db => db.prepare("DELETE FROM inspector_prs WHERE key = ?").run("Owner/Repo#123"));
      await preview(daemon);
      await ledgerPreview(daemon);
      seedInspectorWait(daemon, runId, hint);
      await publish(daemon, runId);
      await mark(page, 1).click({ timeout: 45_000 });
      await expect(card(page)).toContainText("waiting for GitHub Inspector to adopt the pull request");
      await expect(page.getByRole("group", { name: "Workflow runs · Stalled" }).getByRole("option")).toHaveCount(1);

      const adoptedAt = Date.now();
      withDaemonDb(daemon, db => {
        db.prepare(`UPDATE workflow_versions SET completion_policy_json = ? WHERE id =
          (SELECT workflow_version_id FROM workflow_runs WHERE id = ?)`)
          .run(JSON.stringify({ kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait" }), runId);
        db.prepare("UPDATE workflow_submissions SET pr_head_sha = ? WHERE run_id = ?").run(head, runId);
        db.prepare(`INSERT INTO inspector_prs
          (key, url, owner, repo, number, repo_root, cwd, session_id, source, state, head_sha,
            review_posture, review_complete, clean_review_head_sha, round, last_reviewed_at, next_attempt_at,
            head_ref_name, adopted_at, updated_at)
          VALUES (?, ?, 'owner', 'repo', ?, ?, ?, ?, 'workflow', 'open', ?,
            'live', 1, ?, 1, ?, ?, ?, ?, ?)`)
          .run(key, url, number, daemon.repo, cwd, sessionId, head, head, adoptedAt, adoptedAt + 120_000,
            branch, adoptedAt, adoptedAt);
      });
      const detail = () => api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`);
      await card(page).getByRole("button", { name: "Check again" }).click();
      await expect.poll(async () => {
        const { run } = await detail();
        return { phase: run.currentPhase, key: run.inspectorPrKey };
      }, { timeout: 10_000 }).toEqual({ phase: "inspector_disabled", key });
      const freshAfter = Date.now();
      writeGhPullRequests(daemon.home, [{ cwd, number, url, state: "OPEN", createdAt: new Date(adoptedAt).toISOString(),
        mergedAt: null, headRefName: branch, headRefOid: head, headRepository: "owner/repo" }]);
      await api(daemon, "/api/inspector/config", { enabled: true }, "PUT");
      await expect.poll(async () => {
        const { run } = await detail();
        return { status: run.status, phase: run.currentPhase, key: run.inspectorPrKey, head: run.inspectorHeadSha };
      }, { timeout: 45_000 }).toEqual({ status: "completed", phase: "complete", key, head });
      const completed = await detail();
      expect((completed.run.gateState as { lastObservedAt: number }).lastObservedAt).toBeGreaterThanOrEqual(freshAfter);
      expect(completed.events.some(event => event.kind === "inspector_gate_clean")).toBe(true);
      await expect(card(page)).toBeHidden();
      await expect(page.getByRole("group", { name: "Workflow runs · Stalled" })).toHaveCount(0);
      await expect(mark(page, 0)).toBeVisible();
      await expect(page.getByRole("dialog", { name: "Attention inbox" })).toContainText("Nothing to answer");
      await capture(page, "inspector-recovered-inbox");
    });
  });

  test("a command still running past the threshold stays out of the Inbox until its work is lost", async ({ dashboard: page, daemon }) => {
    const scratch = tempDir("mc-e2e-live-command-");
    const gate = join(scratch, "release");
    try {
      await preview(daemon);
      const { runId } = await seedOwedRun(page, daemon, undefined, true);
      await api(daemon, "/api/workflows/config", {
        liveEnabled: true, checksEnabled: true, repoAllowlist: [daemon.repo], kindWorkflowDefaults: { ship: null },
        checkCommands: [{ repoRoot: daemon.repo, slot: "build",
          // Removing scratch also ends the loop, so a failed assertion cannot leave it running.
          command: ["sh", "-c", `while [ -d '${scratch}' ] && [ ! -f '${gate}' ]; do sleep 0.2; done`] }],
      }, "PUT");
      await api(daemon, `/api/workflow-runs/${runId}/resubmit`, { requestId: "held-command", resubmitUnchanged: true });
      const detail = () => api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`);
      const build = async () => (await detail()).attempts.filter(({ nodeId }) => nodeId === "build").at(-1)?.state;
      await expect.poll(build, { timeout: 40_000 }).toBe("running");
      await page.goto(daemon.baseURL + "/#/runs/" + runId);
      // Two 15-second sweeps, each far past the 3-second threshold.
      const until = Date.now() + 35_000;
      while (Date.now() < until) {
        expect((await detail()).summary.attention ?? null).toBeNull();
        await page.waitForTimeout(1_000);
      }
      expect(await build()).toBe("running");
      await expect(mark(page, 0)).toBeVisible();
      await capture(page, "live-command-quiet");

      writeFileSync(gate, "");
      await expect.poll(async () => (await detail()).run.status, { timeout: 40_000 }).toBe("waiting_for_session");
      // A run still marked running with no step behind it is what the card is for.
      withDaemonDb(daemon, db => db.prepare(`UPDATE workflow_runs SET status = 'running',
        current_phase = 'persona_review', gate_state_json = NULL WHERE id = ?`).run(runId));
      await publish(daemon, runId);
      await expect.poll(async () => (await detail()).summary.attention?.need, { timeout: 45_000 }).toBe("stall");
      await mark(page, 1).click();
      await expect(card(page)).toContainText(/waiting for review\s*Stalled for/);
      await capture(page, "lost-work-stall");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

async function ledgerPreview(daemon: DaemonHandle, enabled = true) {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "workflow-inbox-stage-ledger", enabled }, "PUT");
}

async function expectNoSessionSkip(
  daemon: DaemonHandle,
  sessionId: string,
  runId: string,
  previous?: Extract<AttentionRequest, { action: "set-nodes-disabled" }>,
) {
  const session = (await api<Session[]>(daemon, "/api/sessions")).find(candidate => candidate.id === sessionId)!;
  const client = await connect(daemon, session);
  try {
    const result = await client.callTool({ name: "get_workflow_run", arguments: { runId } });
    expect(result.isError).not.toBe(true);
    const content = result.content as Array<{ type: string; text: string }>;
    const detail = JSON.parse(content.find(part => part.type === "text")!.text) as WorkflowRunDetail & {
      attentionMoves?: WorkflowAttentionMove[]; recoveryChoices?: RecoveryChoices;
    };
    expect(detail.attentionMoves?.length).toBeGreaterThan(0);
    expect(detail.attentionMoves?.some(move => move.request?.action === "set-nodes-disabled")).toBe(false);
    expect(detail.recoveryChoices?.choices.some(choice => /Skip/.test(choice.label)) ?? false).toBe(false);
    if (previous) {
      const refusal = await client.callTool({ name: "trigger_workflow_action", arguments: { request: previous } });
      expect(refusal.isError).toBe(true);
      expect(refusal.content).toEqual(expect.arrayContaining([expect.objectContaining({
        type: "text", text: expect.stringContaining("Stage skips are unavailable in workflow Inbox recovery."),
      })]));
    }
  } finally {
    await client.close();
  }
}

async function headlessRun(daemon: DaemonHandle, runId: string) {
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const response = await fetch(`${daemon.baseURL}/dispatch/inbox?repo=${encodeURIComponent(daemon.repo)}`, {
    headers: { "x-harness-token": token, "x-harness-surface": "cli" },
  });
  expect(response.ok).toBe(true);
  const inbox = await response.json() as HomeDispatchInbox;
  return inbox.items.find(item => item.run?.runId === runId)?.run;
}

test("stage ledger shows redacted command timeout evidence, waiting work and headless parity", async ({ dashboard: page, daemon }) => {
  const { runId, sessionId } = await seedOwedRun(page, daemon, undefined, true);
  await preview(daemon);
  await ledgerPreview(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "headless-mode", enabled: true }, "PUT");
  const error = "the check command did not finish within 600000ms and its process group was terminated. "
    + "The build waited for its fixture server at /Users/operator/private/build. token=fixture-value."
    + "\rsystem prompt:\rfixture-prompt-body";
  withDaemonDb(daemon, db => {
    const { id } = db.prepare("SELECT id FROM workflow_submissions WHERE run_id = ?").get(runId)!;
    db.prepare("UPDATE workflow_submissions SET status = 'failed' WHERE id = ?").run(id);
    db.prepare("UPDATE workflow_node_attempts SET state = 'error', verdict_json = NULL, error = ?, output_json = ? WHERE submission_id = ? AND node_id = 'build'")
      .run(error, JSON.stringify({ commandTimeoutMs: 600000 }), id);
    db.prepare("UPDATE workflow_node_attempts SET state = 'queued', verdict_json = NULL WHERE submission_id = ? AND node_id = 'reviewer'").run(id);
    db.prepare("UPDATE workflow_runs SET status = 'blocked', current_phase = 'command_action_required', gate_state_json = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify({ nodeId: "build", attempts: 1, error }), Date.now(), runId);
  });
  await publish(daemon, runId);
  await mark(page, 1).click();
  const progress = card(page).getByRole("region", { name: "Stage progress" });
  await expect(progress).toContainText("0 of 2 stages complete");
  await expect(progress.getByRole("group", { name: "GitHub Inspector final gate" })).toHaveCount(0);
  await expect(progress).toContainText(/Command · build.*Timed out/s);
  await expect(progress).toContainText(/Never satisfied.*Queued/s);
  await expect(progress).toContainText("No verdict");
  await progress.getByText("Failure evidence", { exact: true }).click();
  await expect(progress).toContainText("Retained command output unavailable");
  await expect(progress).not.toContainText(/fixture-value|\/Users\/operator|fixture-prompt-body/);
  await expect(card(page).getByRole("button", { name: /Skip/i })).toHaveCount(0);
  await expect(card(page).getByRole("button", { name: "Retry the failed call" })).toBeVisible();
  await capture(page, "ledger-command-timeout");
  const headless = await headlessRun(daemon, runId);
  expect(headless?.stageLedger?.stages[0]?.members[0]?.failure).toMatchObject({
    reason: "timeout", attribution: "recorded", exitCode: null, verdict: null,
  });
  expect(headless?.stageLedger?.stages[0]?.members[0]?.failure?.evidence.excerpt).toMatch(/\n\[redacted\]$/);
  expect(headless?.fixes?.map(fix => fix.label)).toContain("Retry the failed call");
  expect(headless?.fixes?.some(fix => /Skip/.test(fix.label))).toBe(false);
  await expectNoSessionSkip(daemon, sessionId, runId);
  await ledgerPreview(daemon, false);
  await expect(progress).toHaveCount(0);
  expect((await headlessRun(daemon, runId))?.stageLedger).toBeUndefined();
});

test("stage ledger redacts a truncated multiline command using the retained prefix", async ({ dashboard: page, daemon }) => {
  const diagnostic = "Build assertion failed at /Users/operator/private/build";
  const fragments = ["fixture-sensitive-row-one", "fixture-sensitive-row-two"];
  await api(daemon, "/api/workflows/config", {
    liveEnabled: true, checksEnabled: true, repoAllowlist: [daemon.repo], kindWorkflowDefaults: { ship: null },
    checkCommands: [{
      repoRoot: daemon.repo, slot: "build",
      command: ["sh", "-c", 'printf "%s\\n" "$1" "Environment:"; printf "%05000d\\n" 0; shift; printf "%s\\n" "$@"; exit 1',
        "ledger-fixture", diagnostic, ...fragments],
    }],
  }, "PUT");
  const { runId } = await seedOwedRun(page, daemon, undefined, true);
  await preview(daemon);
  await ledgerPreview(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "headless-mode", enabled: true }, "PUT");
  const detail = await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`);
  const stored = detail.attempts.find(({ nodeId }) => nodeId === "build")?.output as
    { status: string; output: string; truncatedBytes: number } | undefined;
  expect(stored?.status).toBe("failed");
  expect(stored?.truncatedBytes).toBeGreaterThan(0);
  expect(stored?.output).not.toContain("Environment:");
  for (const fragment of fragments) expect(stored?.output).toContain(fragment);

  const progress = card(page).getByRole("region", { name: "Stage progress" });
  const openEvidence = async () => {
    await mark(page, 1).click();
    await progress.getByText("Failure evidence", { exact: true }).click();
    await expect(progress).toContainText("Excerpt truncated.");
    for (const fragment of fragments) await expect(progress).not.toContainText(fragment);
    const headless = await headlessRun(daemon, runId);
    for (const fragment of fragments) expect(JSON.stringify(headless)).not.toContain(fragment);
    return headless?.stageLedger?.stages[0]?.members[0]?.failure;
  };
  const excerpt = "Build assertion failed at [path]\n[redacted]";
  const failure = await openEvidence();
  await expect(progress).toContainText(excerpt);
  expect(failure).toMatchObject({
    reason: "command_failed", evidence: { state: "available", excerpt, truncated: true },
  });
  await capture(page, "ledger-multiline-command-redacted");

  // A historical attempt can still have its output tail after the full stream was pruned.
  withDaemonDb(daemon, db => {
    db.prepare("UPDATE workflow_command_artifacts SET availability = 'pruned', pruned_at = ? WHERE run_id = ? AND availability = 'retained'")
      .run(Date.now(), runId);
  });
  await page.reload();
  const historical = await openEvidence();
  await expect(progress).toContainText("Excerpt unavailable.");
  await expect(progress).not.toContainText("Build assertion failed");
  expect(historical).toMatchObject({
    reason: "command_failed", evidence: { state: "unavailable", excerpt: null, truncated: true },
  });
});

test("stage ledger keeps the adverse judge verdict and refuses a previously offered skip from dashboard and session recovery", async ({ dashboard: page, daemon }) => {
  const { runId, sessionId } = await seedOwedRun(page, daemon);
  await preview(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "headless-mode", enabled: true }, "PUT");
  withDaemonDb(daemon, db => db.prepare("UPDATE workflow_runs SET status = 'blocked', current_phase = 'judge_repair_limit', gate_state_json = ?, updated_at = ? WHERE id = ?")
    .run(JSON.stringify({ nodeId: "reviewer", persona: "Never satisfied", maxRounds: 1 }), Date.now(), runId));
  await publish(daemon, runId);
  await mark(page, 1).click();
  const skip = card(page).getByRole("button", { name: "Skip judge and continue" });
  await expect(skip).toBeVisible();
  const legacyFix = (await headlessRun(daemon, runId))?.fixes?.find(fix => fix.id === "skip-judge");
  expect(legacyFix?.runnable).toBe(true);
  expect(legacyFix?.requestId).toEqual(expect.any(String));
  const previous = { action: "set-nodes-disabled", runId, parameters: {
    requestId: legacyFix!.requestId!, nodeIds: ["reviewer"], disabled: true,
  } } satisfies AttentionRequest;
  await ledgerPreview(daemon);
  const progress = card(page).getByRole("region", { name: "Stage progress" });
  await expect(progress).toContainText(/Never satisfied.*Changes requested/s);
  await expect(card(page).getByRole("button", { name: /Skip|Start next round/ })).toHaveCount(0);
  await page.keyboard.press("Meta+Enter");
  await expect(card(page).getByRole("button", { name: "More", exact: true })).toHaveCount(0);
  await expect(card(page).getByRole("button", { name: "Remind me later" })).toBeVisible();
  await expect(card(page).getByRole("button", { name: /^Cancel/ })).toBeVisible();
  const headless = await headlessRun(daemon, runId);
  expect(headless?.stageLedger?.stages[0]?.members[0]?.failure?.reason).toBe("judge_finding");
  expect(headless?.fixes?.some(fix => /Skip/.test(fix.label))).toBe(false);
  const detailPath = `/api/workflow-runs/${runId}`;
  const skipPath = `${detailPath}/set-nodes-disabled`;
  const refused = await page.request.post(daemon.baseURL + skipPath, {
    data: previous.parameters, headers: { "x-mission-operation-surface": "inbox" },
  });
  expect(refused.status()).toBe(409);
  expect(await refused.json()).toMatchObject({ error: expect.stringContaining("Stage skips are unavailable") });
  const unchanged = async () => {
    const detail = await api<WorkflowRunDetail>(daemon, detailPath);
    expect(detail.run.disabledNodeIds ?? []).toEqual([]);
    expect(detail.submissions).toHaveLength(1);
  };
  await unchanged();
  await expectNoSessionSkip(daemon, sessionId, runId, previous);
  await unchanged();

  await capture(page, "ledger-judge-finding");

  await ledgerPreview(daemon, false);
  await expect(skip).toBeVisible();
  const accepted = page.waitForResponse(response => response.url().endsWith(skipPath));
  await skip.click();
  expect((await accepted).ok()).toBe(true);
  expect((await api<WorkflowRunDetail>(daemon, detailPath)).run.disabledNodeIds).toEqual(["reviewer"]);
});

test("stage ledger hides recovery and failure evidence until current detail is available", async ({ dashboard: page, daemon }) => {
  const { runId } = await seedOwedRun(page, daemon);
  await preview(daemon);
  await ledgerPreview(daemon);
  const detailPath = `/api/workflow-runs/${runId}`;
  const selected = card(page);
  const progress = selected.getByRole("region", { name: "Stage progress" });
  const start = selected.getByRole("button", { name: "Start next round", exact: true });
  const evidence = selected.getByText("Failure evidence", { exact: true });
  const loaded = page.waitForResponse(reply => reply.url().endsWith(`${detailPath}?inbox=stage-ledger`));
  await mark(page, 1).click();
  const current = await (await loaded).json() as WorkflowRunDetail;
  const ledger = current.stageLedger;
  expect(ledger).toBeTruthy();
  const cause = current.summary.attention?.cause;
  expect(cause).toBeTruthy();
  await expect(progress).toContainText("Changes requested");
  await expect(selected).toContainText(cause!);
  await expect(start).toBeEnabled();
  await expect(evidence).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(selected).toBeHidden();

  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let response: { status: number; json: object } = { status: 200, json: current };
  await page.route(url => url.pathname === detailPath && url.searchParams.get("inbox") === "stage-ledger", async route => {
    await hold;
    await route.fulfill(response);
  });
  const expectStatus = async (label: string) => {
    const status = selected.getByRole("status");
    await expect(status).toHaveCount(1);
    await expect(status).toHaveText(`Stage evidence · ${label}`);
    await expect(selected).toContainText(cause!);
    await expect(progress).toHaveCount(0);
    await expect(evidence).toHaveCount(0);
    await expect(start).toHaveCount(0);
    await expect(selected.getByRole("button", { name: /Preview fresh evidence|Continue|Tell it to push/ })).toHaveCount(0);
  };
  try {
    await mark(page, 1).click();
    await expectStatus("Loading");
  } finally {
    release();
  }
  await expect(progress).toContainText("Changes requested");
  await expect(start).toBeEnabled();
  await expect(evidence).toBeVisible();

  const cases = [
    { label: "Unavailable", status: 404, json: { error: "Workflow run unavailable" } },
    { label: "Unreadable", status: 500, json: { code: "workflow_run_corrupt", error: "Unreadable workflow run" } },
    { label: "Unavailable", status: 200, json: { ...current, stageLedger: undefined } },
    { label: "No longer current", status: 200, json: { ...current, stageLedger: { ...ledger, revision: ledger!.revision - 1 } } },
    { label: "No longer current", status: 200, json: { ...current, stageLedger: { ...ledger, stopKey: "previous-stop" } } },
  ];
  for (const { label, status, json } of cases) {
    await page.keyboard.press("Escape");
    await expect(selected).toBeHidden();
    response = { status, json };
    await mark(page, 1).click();
    await expectStatus(label);
  }
});

for (const width of [1152, 390]) {
  test(`stage ledger at ${width}px starts exactly one next round with current coverage`, async ({ dashboard: page, daemon }) => {
    const exclusions = width === 390 ? ["build"] : [];
    const { runId } = await seedOwedRun(page, daemon, undefined, exclusions.length > 0);
    await preview(daemon);
    await ledgerPreview(daemon);
    if (exclusions.length > 0) {
      await api(daemon, `/api/workflow-runs/${runId}/set-nodes-disabled`, {
        requestId: "existing-build-exclusion", nodeIds: exclusions, disabled: true,
      });
    }
    await page.setViewportSize({ width, height: 880 });
    await mark(page, 1).click();
    if (width === 390 && !await card(page).isVisible()) {
      await page.getByRole("option").filter({ hasText: "E2E workflow fixes" }).click();
    }
    const progress = card(page).getByRole("region", { name: "Stage progress" });
    await expect(progress).toContainText("Changes requested");
    const start = card(page).getByRole("button", { name: "Start next round", exact: true });
    const open = card(page).getByRole("button", { name: "Open run", exact: true });
    await expect(start).toHaveText(/^Start next round\s*⌘↵$/);
    await expect(start).toHaveAccessibleDescription("Submit the current checkout for the next review round");
    await expect(start).toHaveAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter");
    await expect(card(page).locator(".btn-primary")).toHaveCount(1);
    // Every action shares one area in the stop panel, the default first, with the stages below it.
    const stop = card(page).getByRole("group", { name: "Why this run stopped" });
    await expect(stop.getByRole("button", { name: "Start next round", exact: true })).toBeVisible();
    await expect(stop).toContainText("Your turn");
    const actions = stop.getByRole("group", { name: "Workflow actions" });
    await expect(actions.getByRole("button")).toHaveText([
      /^Start next round/, "Preview fresh evidence", "Continue", "Tell it to push", /^Cancel/,
      "Open run", /^Remind me later/, "Dismiss",
    ]);
    // The panel's eight actions, and Open session in the card's header.
    await expect(card(page).getByRole("button")).toHaveCount(9);
    const [stopBox, progressBox, ...buttonBoxes] = await Promise.all(
      [stop, progress, ...await actions.getByRole("button").all()].map(target => target.boundingBox()));
    expect(stopBox!.y + stopBox!.height).toBeLessThanOrEqual(progressBox!.y);
    for (const box of buttonBoxes) {
      expect(box!.x).toBeGreaterThanOrEqual(stopBox!.x);
      expect(box!.x + box!.width).toBeLessThanOrEqual(stopBox!.x + stopBox!.width);
      expect(box!.y + box!.height).toBeLessThanOrEqual(stopBox!.y + stopBox!.height);
    }
    await capture(page, width === 390 ? "ledger-390-existing-exclusion" : "ledger-1152");
    // Remind me later opens its times under the row, inside the same panel.
    const later = actions.getByRole("button", { name: "Remind me later" });
    await later.click();
    await expect(stop.getByRole("group", { name: "Remind me later" }).getByRole("button").first()).toBeVisible();
    await expect(later).toHaveAttribute("aria-expanded", "true");
    await later.click();
    await expect(stop.getByRole("group", { name: "Remind me later" })).toHaveCount(0);
    await expect(start).toBeInViewport();
    await expect(open).toBeInViewport();
    await expect(progress.getByRole("listitem").and(progress.locator('[aria-current="step"]'))).toHaveCount(1);
    await expect(progress).toContainText("0 of ");
    expect(await card(page).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await start.focus();
    await expect(start).toBeFocused();
    if (exclusions.length > 0) {
      await expect(card(page)).toContainText("Disabled for this run: Command · build.");
    }

    const path = `/api/workflow-runs/${runId}/resubmit`;
    const posts: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().includes(runId)) posts.push(new URL(request.url()).pathname);
    });
    if (width === 1152) {
      const alternative = card(page).getByRole("button", { name: "Preview fresh evidence", exact: true });
      await alternative.click();
      const composer = card(page).getByRole("region", { name: "Fresh capture" });
      const criterion = composer.getByPlaceholder("What must be true for this work to be accepted?");
      await criterion.fill("Keep the current checks enabled");
      await criterion.press("Meta+Enter");
      expect(posts).toEqual([]);

      await composer.getByLabel("Choose workflow evidence images").setInputFiles({
        name: "ledger-fixture.png", mimeType: "image/png",
        buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
      });
      await composer.getByRole("button", { name: "Preview ledger-fixture.png" }).press("Enter");
      const imagePreview = page.getByRole("dialog", { name: "Preview of ledger-fixture.png" });
      await expect(imagePreview).toBeVisible();
      await expectContentClearsBorder(imagePreview);
      await page.keyboard.press("Meta+Enter");
      await expect(imagePreview).toBeVisible();
      expect(posts).toEqual([]);
      await page.keyboard.press("Escape");
      await alternative.click();

      // Move the durable revision between selection and dispatch while the displayed stop
      // is still current in the browser. The daemon must refuse before reserving a round.
      await page.route(`**${path}`, async route => {
        const body = route.request().postDataJSON() as { expectedInboxRevision: number };
        withDaemonDb(daemon, db => db.prepare("UPDATE workflow_runs SET updated_at = max(updated_at, ?) + 1 WHERE id = ?")
          .run(body.expectedInboxRevision, runId));
        await route.continue();
      }, { times: 1 });
      const refused = page.waitForResponse(response => response.url().endsWith(path));
      await start.click();
      expect((await refused).status()).toBe(409);
      await expect(card(page).getByRole("alert")).toContainText("workflow moved");
      expect((await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`)).submissions).toHaveLength(1);
      posts.length = 0;
      const refreshed = page.waitForResponse(response => response.url().endsWith(
        `/api/workflow-runs/${runId}?inbox=stage-ledger`));
      await publish(daemon, runId, "ledger-new-revision");
      expect((await refreshed).ok()).toBe(true);
      await expect(start).toBeEnabled();
      await start.focus();
    }
    const accepted = page.waitForResponse(response => response.url().endsWith(path));
    if (width === 390) await start.click();
    else {
      await page.keyboard.down("Meta");
      await page.keyboard.down("Enter");
      await page.keyboard.down("Enter");
      await page.keyboard.up("Enter");
      await page.keyboard.up("Meta");
    }
    expect((await accepted).ok()).toBe(true);
    await expect(page.getByRole("status").filter({ hasText: "Round 2 submitted." })).toBeVisible();
    const after = await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`);
    expect(after.submissions.map(submission => submission.round)).toEqual([1, 2]);
    expect(after.run.disabledNodeIds ?? []).toEqual(exclusions);
    expect(posts).toEqual([path]);
  });
}

test("a workflow receipt follows its submission and clears when the next Inbox action settles", async ({ dashboard: page, daemon }) => {
  const { runId, sessionId } = await seedOwedRun(page, daemon);
  await publish(daemon, runId, "receipt-next-round-pass");
  await preview(daemon);
  await ledgerPreview(daemon);
  const sessions = await api<Session[]>(daemon, "/api/sessions");
  const cwd = sessions.find(session => session.id === sessionId)?.cwd;
  expect(cwd).toBeTruthy();
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const reports = new Map<string, string>();
  for (const title of ["Review context", "Follow-up report", "Final report"]) {
    const response = await fetch(`${daemon.baseURL}/mcp/reports`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-harness-token": token },
      body: JSON.stringify({ env: {}, cwd, title, body: `${title} is ready to read.` }),
    });
    expect(response.ok, await response.clone().text()).toBe(true);
    const { report } = await response.json() as { report: { id: string } };
    reports.set(title, report.id);
  }
  await page.setViewportSize({ width: 1152, height: 880 });
  await mark(page, 1).click();
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const receipt = inbox.getByRole("status").filter({ hasText: "Round 2 submitted." });
  const path = `/api/workflow-runs/${runId}/resubmit`;
  const { promise: releaseResponse, resolve: release } = Promise.withResolvers<void>();
  await page.route(`**${path}`, async route => {
    const response = await route.fetch();
    await releaseResponse;
    await route.fulfill({ response });
  }, { times: 1 });

  // The original stop can leave through SSE while the submission's HTTP response is pending.
  const accepted = page.waitForResponse(response => response.url().endsWith(path));
  try {
    await card(page).getByRole("button", { name: "Start next round", exact: true }).click();
    await expect(card(page)).toBeHidden();
    await expect(pane.getByRole("button", { name: "Mark read", exact: true })).toBeVisible();
    await expect(pane).toBeFocused();
    await expect(receipt).toHaveCount(0);
    await expect(pane.getByText("Done. Moved on to the next item.")).toHaveCount(0);
    // A second automatic advance must also leave the pending workflow receipt intact.
    await expect(pane).toContainText("Review context is ready to read.");
    await api(daemon, `/api/reports/${reports.get("Review context")!}/read`, {});
    await expect(pane).toContainText("Follow-up report is ready to read.");
    await expect(receipt).toHaveCount(0);
  } finally {
    release();
  }
  expect((await accepted).ok()).toBe(true);
  await expect(receipt).toHaveText("E2E workflow fixes · Round 2 submitted.");
  await capture(page, "round-submission-receipt");

  await pane.getByRole("button", { name: "Mark read", exact: true }).click();
  await expect(pane.getByRole("status")).toHaveText("Done. Moved on to the next item.");
  await expect(receipt).toHaveCount(0);
  await capture(page, "report-completion-after-round-receipt");
  await pane.getByRole("button", { name: "Mark read", exact: true }).click();
  await expect(inbox).toBeHidden();
});

test("one scoped exception grants the disclosed round, preserves the sibling and shows reduced coverage", async ({ dashboard: page, daemon }) => {
  await preview(daemon);
  await api(daemon, "/api/ui/config", {
    alerts: { notifications: true, sound: false }, inbox: { workflowRuns: { alerts: "hard" } },
  }, "PUT");
  await page.addInitScript(() => {
    const tags: string[] = [];
    Object.defineProperty(window, "workflowNotificationTags", { value: tags });
    window.Notification = class {
      static permission = "granted";
      static requestPermission = async () => "granted";
      constructor(_title: string, options: NotificationOptions = {}) { tags.push(options.tag ?? ""); }
      close(): void {}
    } as unknown as typeof Notification;
  });
  await page.reload();
  const { runId, bindingId, sessionId } = await seedScopedCommandStop(page, daemon, { requireGrant: true });
  const workflowAlerts = () => page.evaluate((id) =>
    (window as unknown as { workflowNotificationTags: string[] }).workflowNotificationTags.filter(tag => tag.includes(id)), runId);
  const path = `/api/workflow-runs/${runId}`;
  const detail = () => api<WorkflowRunDetail>(daemon, path);
  const stopTag = `workflow-attention:${(await detail()).summary.attention?.stopKey}`;
  await expect.poll(async () => (await workflowAlerts()).filter(tag => tag === stopTag)).toHaveLength(1);
  const alertBaseline = await workflowAlerts();
  await mark(page, 1).click();
  const ledger = card(page).getByRole("region", { name: "Stage progress" });
  const stop = card(page).getByRole("group", { name: "Why this run stopped" });
  const skip = stop.getByRole("button", { name: /^Skip .*build.* and rerun$/i });
  await expect(skip).toBeVisible();
  await expect(skip).toHaveAccessibleDescription("Queue the disclosed rerun and skip this member for the rest of the run");
  await expect(ledger.getByRole("button")).toHaveCount(0);
  await expect(stop).toContainText("Starts round 3 and grants one repair round");
  await expect(stop).toContainText("Reduced coverage");
  const session = (await api<Session[]>(daemon, "/api/sessions")).find(candidate => candidate.id === sessionId)!;
  const client = await connect(daemon, session);
  try {
    const reply = await client.callTool({ name: "get_workflow_run", arguments: { runId } });
    expect(reply.isError).not.toBe(true);
    const content = reply.content as Array<{ type: string; text: string }>;
    const read = JSON.parse(content.find(part => part.type === "text")!.text) as WorkflowRunDetail & {
      attentionMoves: WorkflowAttentionMove[];
    };
    const described = read.attentionMoves.find(move => move.id === "skip-stage:build")!;
    expect(described).toMatchObject({ label: await skip.textContent(), request: null, mode: "dashboard-only" });
    await expect(stop).toContainText(described.explanation!);
    const member = read.stageLedger?.stages.flatMap(stage => stage.members).find(row => row.nodeId === "build");
    expect(member?.failure?.reason).toBe("timeout");
    await expect(ledger).toContainText(member!.failure!.description);
  } finally {
    await client.close();
  }
  await capture(page, "stage-exception-offer");

  const forwarded = page.waitForResponse(response => response.url().endsWith(`${path}/skip-stage`));
  await skip.click();
  const reply = await forwarded;
  expect(reply.ok(), await reply.text()).toBe(true);
  const request = reply.request().postDataJSON();
  const receipt = page.getByRole("status").filter({ hasText: "Round 3 queued." });
  await expect(receipt).toBeVisible();
  await expect(receipt).toHaveCount(1);
  await capture(page, "stage-exception-receipt");
  expect(await api(daemon, `${path}/skip-stage`, request)).toMatchObject({ idempotent: true });
  await expect(receipt).toHaveCount(1);
  await expect(mark(page, 0)).toBeVisible();
  await expect.poll(async () => (await detail()).run.status).toBe("completed");
  expect(await workflowAlerts()).toEqual(alertBaseline);

  const finished = await detail();
  expect(finished.submissions.map(submission => submission.round)).toEqual([2, 3]);
  expect(finished.run.disabledNodeIds).toEqual(["build"]);
  expect(finished.run.maxRepairRounds).toBe(2);
  expect(finished.binding.id).toBe(bindingId);
  expect(finished.binding.maxRepairRounds).toBe(1);
  expect(finished.stageExceptions).toHaveLength(1);
  expect(finished.coverage).toMatchObject({ counts: { earned: 1, skipped: 1 },
    omitted: [{ nodeId: "build", failedRound: 2 }] });
  expect(finished.attempts.find(attempt => attempt.id === request.failedAttemptId)?.failureKind).toBe("command_timeout");
  expect(finished.attempts.find(attempt => attempt.submissionId === finished.submissions[1]?.id
    && attempt.nodeId === "reviewer")?.runner).not.toBeNull();
  await page.keyboard.press("Escape");
  await page.goto(daemon.baseURL + "/#/runs/" + runId);
  await expect(page.getByRole("region", { name: "Review coverage" })).toContainText("Completed with reduced coverage");
  await capture(page, "stage-exception-reduced-coverage");
});

test("stage exception refuses a stale checkout without spending a round", async ({ dashboard: page, daemon }) => {
  const { runId, sessionId } = await seedScopedCommandStop(page, daemon);
  // The longest name a workflow can have, as one unbroken word. Renamed through the daemon: the
  // seeded session is still taking a turn here, and a write of its own that meets a lock held by a
  // direct database write fails at once, which ends the session and takes its card off the inbox.
  const title = "ReleaseVerificationForTheServiceCatalogAndCustomerProvisioningIntegration".repeat(2)
    .slice(0, WORKFLOW_LIMITS.workflowName);
  const workflow = (await api<WorkflowSummary[]>(daemon, "/api/workflows")).find(w => w.name === "E2E workflow fixes")!;
  await api(daemon, `/api/workflows/${workflow.id}`, { name: title, expectedDraftRevision: workflow.draftRevision }, "PATCH");
  await publish(daemon, runId, "long-workflow-name");
  // Zoom the existing dashboard at a phone-width viewport to exercise wrapping and focus together.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => { document.body.style.zoom = "1.25"; });
  await mark(page, 1).click();
  const selected = page.getByRole("region", { name: `Workflow run: ${title}` });
  const skip = selected.getByRole("button", { name: /^Skip .*build.* and rerun$/i });
  await expect(skip).toBeVisible();
  await expect(selected).toContainText(title);
  expect(await selected.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await changeCheckout(daemon, sessionId);
  await skip.focus();
  await page.keyboard.press("Enter");
  const alert = selected.getByRole("alert");
  await expect(alert).toHaveCount(1);
  await expect(alert).toContainText("checkout or staged evidence changed");
  await expect(skip).toBeFocused();
  await capture(page, "stage-exception-stale-at-zoom");
  const detail = await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${runId}`);
  expect(detail.stageExceptions).toEqual([]);
  expect(detail.run.disabledNodeIds).toEqual([]);
  expect(detail.submissions).toHaveLength(1);
});

test("Library publishes optional recovery policy without changing the run's pinned version", async ({ dashboard: page, daemon }) => {
  const { runId } = await seedOwedRun(page, daemon, undefined, true);
  await preview(daemon);
  await ledgerPreview(daemon);
  const path = `/api/workflow-runs/${runId}`;
  const before = await api<WorkflowRunDetail>(daemon, path);
  await page.goto(`${daemon.baseURL}/#/library/workflows/${before.version!.workflowId}`);
  const optional = page.getByRole("checkbox", { name: /Optional after execution error for .*build/i });
  await expect(optional).toBeVisible();
  await expect(optional).toHaveAccessibleDescription("Let an operator skip this member after an eligible execution error");
  const description = page.getByText("Deterministic gate · passes when no command is configured here", { exact: true });
  const descriptionBox = await description.boundingBox();
  const optionBox = await optional.boundingBox();
  expect(optionBox!.y).toBeGreaterThanOrEqual(descriptionBox!.y + descriptionBox!.height);
  await expect(optional).not.toBeChecked();
  await optional.check();
  await expect(optional).toBeChecked();
  const publishButton = page.getByRole("button", { name: "Publish", exact: true });
  await expect(publishButton).toBeEnabled();
  const installed = page.waitForResponse(response =>
    response.request().method() === "POST" && response.url().endsWith(`/api/workflows/${before.version!.workflowId}/publish`));
  await publishButton.click();
  const published = await installed;
  expect(published.ok(), await published.text()).toBe(true);
  const { version } = await published.json() as { version: NonNullable<WorkflowRunDetail["version"]> };
  expect(version.graph.nodes.find(node => node.id === "build")).toMatchObject({ optionalForRecovery: true });
  const pinned = await api<WorkflowRunDetail>(daemon, path);
  expect(pinned.version?.id).toBe(before.version?.id);
  expect(pinned.version?.graph.nodes.find(node => node.id === "build")).not.toHaveProperty("optionalForRecovery");
  await capture(page, "stage-exception-authoring");
  await page.getByRole("button", { name: "Graph", exact: true }).click();
  await page.getByRole("article").filter({ hasText: /Command · build/i }).click();
  const graphOptional = page.getByRole("checkbox", { name: "Allow skipping this member after an execution error" });
  await expect(graphOptional).toBeChecked();
  await expect(graphOptional).toHaveAccessibleDescription("Let an operator skip this member after an eligible execution error");
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await page.getByRole("textbox", { name: "Filter feature flags" }).fill("Workflow Inbox stage ledger");
  await expect(page.getByText("Stage progress, redacted errors and scoped reruns. Needs Workflow attention.", { exact: true })).toBeVisible();
});

test("with the stage ledger, Cmd+Enter on Submit fresh capture does not submit the capture", async ({ dashboard: page, daemon }) => {
  const { runId } = await seedOwedRun(page, daemon);
  await preview(daemon);
  await ledgerPreview(daemon);
  await page.setViewportSize({ width: 1152, height: 880 });
  await mark(page, 1).click();
  const start = card(page).getByRole("button", { name: "Start next round", exact: true });
  await expect(start).toBeEnabled();
  await card(page).getByRole("button", { name: "Preview fresh evidence", exact: true }).click();
  const composer = card(page).getByRole("region", { name: "Fresh capture" });
  const submitCapture = composer.getByRole("button", { name: "Submit fresh capture" });
  await expect(submitCapture).toBeEnabled();
  // The ledger demotes the capture button: it is neither primary nor the card's Cmd+Enter default.
  await expect.soft(submitCapture).not.toHaveClass(/btn-primary/);
  await expect.soft(submitCapture).not.toHaveAttribute("data-dialog-default", /.*/);
  await expect.soft(submitCapture).not.toHaveAccessibleDescription(/Cmd\+Enter/);

  const path = `/api/workflow-runs/${runId}/resubmit`;
  const bodies: Array<Record<string, unknown>> = [];
  await page.route(`**${path}`, route => {
    bodies.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ status: 409, json: { error: "held by the test" } });
  });
  const requested = page.waitForRequest(request => request.url().endsWith(path));
  await submitCapture.focus();
  await page.keyboard.press("ControlOrMeta+Enter");
  // The chord presses the card's own default, Start next round, which never carries the packet.
  await requested;
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).not.toHaveProperty("evidence");
});
