import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

// Carry-over (docs/plans/editable-intent, phase 5), behind the `editable-intent` preview flag. The
// operator edits a session's intent; the task's next conversation starts from that edited text
// rather than from the task's saved prompt, its History opens on a "Carried over" row that nobody
// clicked, and the session is told in an Intent notice. With the flag off, the next conversation
// starts from the saved prompt as before.

const OBJECTIVE = "Ship the carry-over parser";
const EDITED = "Ship the carry-over parser with its error recovery";
test.use({ daemonEnv: { MISSION_GOAL_POLL_MS: "20", MISSION_GOAL_REFRESH_MS: "20" } });

interface Goal {
  objective: string | null;
  objectiveVersion: number;
  promptRevision: number;
  resolvedPromptRevision: number;
  relationship: string | null;
}

async function api<T>(daemon: DaemonHandle, path: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`);
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

async function setFlag(page: Page, daemon: DaemonHandle, enabled: boolean): Promise<void> {
  const response = await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: "editable-intent", enabled },
  });
  expect(response.ok()).toBe(true);
}

/** The newest live session that is not one of `known`, once it is idle. */
async function newSession(daemon: DaemonHandle, known: ReadonlySet<string>): Promise<string> {
  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    const live = sessions.find((session) => session.state !== "exited" && !known.has(session.id));
    sessionId = live?.id ?? "";
    return live?.state ?? "";
  }, { message: "the dispatched session should settle" }).toBe("idle");
  return sessionId;
}

async function knownSessions(daemon: DaemonHandle): Promise<Set<string>> {
  return new Set((await api<Array<{ id: string }>>(daemon, "/api/sessions")).map((session) => session.id));
}

/** Dispatch one agent from the modal, and wait for its opening instruction to resolve. */
async function dispatch(page: Page, daemon: DaemonHandle): Promise<{ sessionId: string; taskId: string }> {
  const known = await knownSessions(daemon);
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(OBJECTIVE);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  const sessionId = await newSession(daemon, known);
  await expect.poll(async () => (await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`)).resolvedPromptRevision,
    { message: "the opening instruction should become the objective" }).toBe(1);
  const task = (await api<Array<{ id: string; sessionId: string | null }>>(daemon, "/api/tasks"))
    .find((candidate) => candidate.sessionId === sessionId);
  expect(task, "the dispatch should have filed a task").toBeTruthy();
  return { sessionId, taskId: task!.id };
}

/** Wait for every queued turn to finish, so the next step starts from a quiet session. */
async function settled(daemon: DaemonHandle, sessionId: string): Promise<void> {
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string; pendingTurns: unknown[] }>>(daemon, "/api/sessions");
    const session = sessions.find((item) => item.id === sessionId)!;
    const row = withDaemonDb(daemon, (db) =>
      db.prepare("SELECT turn_in_progress FROM sdk_sessions WHERE id = ?").get(sessionId)) as { turn_in_progress: number };
    return session.state === "idle" && session.pendingTurns.length === 0 && row.turn_in_progress === 0;
  }, { message: "the session should finish its turns" }).toBe(true);
}

/** Send the task back to the backlog and dispatch it again: the task's second conversation. */
async function secondConversation(page: Page, daemon: DaemonHandle, taskId: string): Promise<string> {
  const known = await knownSessions(daemon);
  const requeued = await page.request.post(`${daemon.baseURL}/api/tasks/${taskId}/requeue`, { data: {} });
  expect(requeued.ok(), await requeued.text()).toBe(true);
  const dispatched = await page.request.post(`${daemon.baseURL}/api/tasks/${taskId}/dispatch`, { data: { overrideDisabled: true } });
  expect(dispatched.ok(), await dispatched.text()).toBe(true);
  return newSession(daemon, known);
}

test("a task's next conversation starts from the edited intent, says so in History, and gets an Intent notice", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon, true);
  // Each launch mints its own conversation id, as the real CLI does.
  writeFileSync(join(daemon.recordDir, "fresh-session-ids"), "");
  const { sessionId: first, taskId } = await dispatch(dashboard, daemon);
  const rail = dashboard.getByRole("navigation", { name: "Sessions" });
  const detail = dashboard.locator(".console-detail");
  const tabs = detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab");
  const intent = detail.getByRole("region", { name: "Intent" });
  const history = detail.getByRole("region", { name: "History" });

  // The operator edits the first conversation's intent.
  await rail.locator("button.rail-row").first().click();
  await tabs.nth(1).click();
  await intent.getByRole("button", { name: "Edit", exact: true }).click();
  await intent.getByLabel("Intent", { exact: true }).fill(EDITED);
  await intent.getByRole("button", { name: "Save intent" }).click();
  await expect(intent.locator(".intent-version")).toHaveText("v2");
  await settled(daemon, first);

  // The task's second conversation.
  const second = await secondConversation(dashboard, daemon, taskId);
  expect(second).not.toBe(first);
  await expect.poll(async () => (await api<Goal>(daemon, `/api/sessions/${second}/goal`)).objective,
    { message: "the second conversation should start from the edited intent" }).toBe(EDITED);
  const goal = await api<Goal & { openingPrompt: string | null }>(daemon, `/api/sessions/${second}/goal`);
  expect(goal.objectiveVersion).toBe(1);
  // The dispatched prompt was recorded as steering at once: nothing is left to reconcile.
  expect(goal.resolvedPromptRevision).toBe(goal.promptRevision);
  expect(goal.relationship).toBe("steer");
  // The saved prompt is never rewritten.
  const task = (await api<Array<{ id: string; intent: string }>>(daemon, "/api/tasks")).find((t) => t.id === taskId)!;
  expect(task.intent).toBe(OBJECTIVE);

  // The Intent tab opens on the carried text, and History's first row says it was carried over.
  // The first session was cancelled by the requeue, so the live row is the second conversation.
  const live = rail.locator("button.rail-row").filter({ hasNotText: /exited|cancelled/i });
  await expect(live).toHaveCount(1);
  await live.click();
  await tabs.nth(1).click();
  await expect(intent.locator(".intent-doc-body")).toContainText(EDITED);
  await expect(intent.locator(".intent-version")).toHaveText("v1");
  const carried = history.locator(".intent-change").first();
  await expect(carried).toContainText("Carried over");
  await expect(carried).toContainText("no click");
  await expect(carried).toContainText("Mission Control");
  await expect(history.getByRole("button", { name: "Revert" })).toHaveCount(0);
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("intent-carry-over");
    mkdirSync(dir, { recursive: true });
    await detail.screenshot({ path: `${dir}carried-history.png` });
  }

  // The session was told, in its conversation.
  await tabs.nth(0).click();
  const notice = detail.getByRole("article", { name: "Intent notice" });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("Intent notice from Mission Control");
  await expect(notice).toContainText(EDITED);
  if (process.env.MC_E2E_EVIDENCE) {
    await detail.screenshot({ path: `${artifactsDir("intent-carry-over")}notice.png` });
  }
});

test("with the flag off the task's next conversation starts from its saved prompt", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon, true);
  writeFileSync(join(daemon.recordDir, "fresh-session-ids"), "");
  const { sessionId: first, taskId } = await dispatch(dashboard, daemon);
  const edited = await dashboard.request.put(`${daemon.baseURL}/api/sessions/${first}/intent`, {
    data: { objective: EDITED, expectedObjectiveVersion: 1 },
  });
  expect(edited.ok()).toBe(true);
  await settled(daemon, first);

  await setFlag(dashboard, daemon, false);
  const second = await secondConversation(dashboard, daemon, taskId);
  await expect.poll(async () => (await api<Goal>(daemon, `/api/sessions/${second}/goal`)).resolvedPromptRevision,
    { message: "the second conversation's opening should resolve" }).toBe(1);
  const goal = await api<Goal>(daemon, `/api/sessions/${second}/goal`);
  expect(goal.objective).toBe(OBJECTIVE);
  expect(goal.relationship).toBe("initial");
});
