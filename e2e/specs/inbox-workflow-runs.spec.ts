import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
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
async function publish(daemon: DaemonHandle, runId: string) {
  await api(daemon, `/api/workflow-runs/${runId}/set-persona-directive`, {
    nodeId: "reviewer", requestId: "inbox-review", feedback: "E2E_DIRECTIVE_PASS_VERDICT",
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
