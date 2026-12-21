import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { LlmRunnerId } from "../../src/shared/llm.ts";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api, seedRoundLimitedRun } from "../fixtures/round-limited-run.ts";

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
  await expect(card(page)).toContainText("Round 2 · 1 repair round allowed");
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
  await expect(retry).toBeVisible();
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
  const category = page.getByRole("checkbox", { name: "Workflow runs", exact: true });
  const minutes = page.getByRole("spinbutton", { name: "Workflow stall threshold in minutes" });
  await expect(page.getByRole("checkbox", { name: "Stuck sessions" })).toBeVisible();
  await expect(category).toHaveCount(0);
  await expect(minutes).toHaveCount(0);
  await preview(daemon);
  await expect(category).toBeChecked();
  await expect(minutes).toHaveValue("15");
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
  test("an idle wait for a PR reaches the Inbox on the daemon clock", async ({ dashboard: page, daemon }) => {
    await preview(daemon);
    const { runId } = await seedRoundLimitedRun(page, daemon);
    withDaemonDb(daemon, db => db.prepare(`UPDATE workflow_runs SET status = 'waiting_for_pr',
      current_phase = 'inspector_missing_pr', gate_state_json = NULL WHERE id = ?`).run(runId));
    await publish(daemon, runId);
    await expect(mark(page, 0)).toBeVisible();
    await mark(page, 1).click({ timeout: 45_000 });
    await expect(card(page)).toContainText("waiting for the pull request for");
    await capture(page, "stall");
    await card(page).getByRole("button", { name: "Open run" }).click();
    await expect(page).toHaveURL(daemon.baseURL + "/#/runs/" + runId);
  });
});
