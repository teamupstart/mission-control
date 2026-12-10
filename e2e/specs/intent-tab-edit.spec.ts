import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

// The session's Intent tab (docs/plans/editable-intent, phase 1), behind the `editable-intent`
// preview flag. With it on, the tab sits second; the operator edits the intent and History tags
// the change "your click"; the session is sent an Intent notice; a change the classifier made on
// its own (the fake agent's E2E_AMEND_EXTEND marker) is tagged "no click" and can be reverted.
// With the flag off, the tab is absent.

const OBJECTIVE = "Ship the intent tab";
const EDITED = "Ship the intent tab with a visible change history";
const AMEND = "E2E_AMEND_EXTEND also write the changelog";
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

/** Dispatch one agent from the modal, and wait for its opening instruction to be classified. */
async function dispatch(page: Page, daemon: DaemonHandle): Promise<string> {
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(OBJECTIVE);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    const live = sessions.find((session) => session.state !== "exited");
    sessionId = live?.id ?? "";
    return live?.state ?? "";
  }, { message: "the dispatched session should settle" }).toBe("idle");
  await expect.poll(async () => (await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`)).resolvedPromptRevision,
    { message: "the opening instruction should become the objective" }).toBe(1);
  return sessionId;
}

/** Wait for every queued turn to finish, so the next capture starts from a quiet session. */
async function settled(daemon: DaemonHandle, sessionId: string): Promise<void> {
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string; pendingTurns: unknown[] }>>(daemon, "/api/sessions");
    const session = sessions.find((item) => item.id === sessionId)!;
    const row = withDaemonDb(daemon, (db) =>
      db.prepare("SELECT turn_in_progress FROM sdk_sessions WHERE id = ?").get(sessionId)) as { turn_in_progress: number };
    return session.state === "idle" && session.pendingTurns.length === 0 && row.turn_in_progress === 0;
  }, { message: "the session should finish its turns" }).toBe(true);
}

test("the Intent tab edits the intent, tags each change, notifies the session and reverts a change made with no click", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon, true);
  const sessionId = await dispatch(dashboard, daemon);
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const detail = dashboard.locator(".console-detail");

  // Second, right after Conversation.
  const tabs = detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab");
  await expect(tabs.nth(0)).toContainText("Conversation");
  await expect(tabs.nth(1)).toContainText("Intent");
  await tabs.nth(1).click();

  const intent = detail.getByRole("region", { name: "Intent" });
  await expect(intent).toContainText(OBJECTIVE);
  await expect(intent).toContainText("v1");
  const history = detail.getByRole("region", { name: "History" });
  await expect(history.locator(".intent-change").first()).toContainText("Opening request");
  await expect(history.locator(".intent-change").first()).toContainText("no click");

  // Edit and save.
  await intent.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = intent.getByLabel("Intent", { exact: true });
  await editor.fill(EDITED);
  await intent.getByRole("button", { name: "Save intent" }).click();
  await expect(intent.locator(".intent-doc-body")).toContainText(EDITED);
  await expect(intent.locator(".intent-version")).toHaveText("v2");
  const edited = history.locator(".intent-change").first();
  await expect(edited).toContainText("v2");
  await expect(edited).toContainText("Your edit");
  await expect(edited).toContainText("your click");
  // Diff shows what went and what came.
  await edited.getByRole("button", { name: "Diff" }).click();
  await expect(edited.locator(".intent-diff-removed")).toContainText(OBJECTIVE);
  await expect(edited.locator(".intent-diff-added")).toContainText(EDITED);
  // The operator's own change is never offered for revert.
  await expect(history.getByRole("button", { name: "Revert" })).toHaveCount(0);
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("intent-tab-edit");
    mkdirSync(dir, { recursive: true });
    await detail.screenshot({ path: `${dir}edited.png` });
  }

  // The session was told, in its conversation, by an Intent notice rather than as the operator.
  await tabs.nth(0).click();
  const notice = detail.getByRole("article", { name: "Intent notice" });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("Intent notice from Mission Control");
  await expect(notice).toContainText(EDITED);
  await settled(daemon, sessionId);
  const afterNotice = await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`);
  expect(afterNotice.objective).toBe(EDITED);
  expect(afterNotice.objectiveVersion).toBe(2);

  // A follow-up the classifier reads as an amendment: a change nobody clicked.
  const reply = detail.getByPlaceholder(/^Reply to this session/);
  await expect(reply).toBeEnabled();
  await reply.fill(AMEND);
  await reply.press("Enter");
  await settled(daemon, sessionId);
  await expect.poll(async () => (await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`)).objectiveVersion,
    { message: "the classifier's amendment should land as version 3" }).toBe(3);

  await tabs.nth(1).click();
  const amended = history.locator(".intent-change").first();
  await expect(amended).toContainText("v3");
  await expect(amended).toContainText("Amended by the classifier");
  await expect(amended).toContainText("no click");
  await expect(intent.locator(".intent-doc-body")).toContainText(`${EDITED} and its changelog`);
  if (process.env.MC_E2E_EVIDENCE) {
    await detail.screenshot({ path: `${artifactsDir("intent-tab-edit")}unclicked.png` });
  }

  await amended.getByRole("button", { name: "Revert" }).click();
  await expect(intent.locator(".intent-version")).toHaveText("v4");
  await expect(intent.locator(".intent-doc-body")).not.toContainText("its changelog");
  await expect(intent.locator(".intent-doc-body")).toContainText(EDITED);
  const reverted = history.locator(".intent-change").first();
  await expect(reverted).toContainText("Reverted");
  await expect(reverted).toContainText("your click");
  await expect(history.getByRole("button", { name: "Revert" })).toHaveCount(0);

  const goal = await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`);
  expect(goal.objective).toBe(EDITED);
  expect(goal.objectiveVersion).toBe(4);
});

test("an edit opened on an older version is refused as stale, and a failed reread keeps the draft", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon, true);
  const sessionId = await dispatch(dashboard, daemon);
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const detail = dashboard.locator(".console-detail");
  await detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab").nth(1).click();
  const intent = detail.getByRole("region", { name: "Intent" });
  await expect(intent.locator(".intent-version")).toHaveText("v1");

  await intent.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = intent.getByLabel("Intent", { exact: true });
  const DRAFT = "Ship the intent tab, drafted against version 1";
  await editor.fill(DRAFT);

  /** Another change to the intent, made outside this editor (as a classifier amendment would be). */
  const elsewhere = async (objective: string, expectedObjectiveVersion: number) => {
    const response = await dashboard.request.put(`${daemon.baseURL}/api/sessions/${sessionId}/intent`, {
      data: { objective, expectedObjectiveVersion },
    });
    expect(response.ok()).toBe(true);
  };

  // A reread that fails keeps what is on screen: the open draft, not "no intent yet".
  let refused = 0;
  const failReads = async (route: import("@playwright/test").Route) => {
    if (route.request().method() !== "GET") return route.continue();
    refused++;
    return route.abort();
  };
  await dashboard.route(`**/api/sessions/${encodeURIComponent(sessionId)}/intent`, failReads);
  await elsewhere("Ship the intent tab, changed elsewhere", 1);
  await expect.poll(() => refused, { message: "the tab should try to reread" }).toBeGreaterThan(0);
  await expect(editor).toHaveValue(DRAFT);
  await expect(detail.getByText(/has no intent yet/)).toHaveCount(0);
  await dashboard.unroute(`**/api/sessions/${encodeURIComponent(sessionId)}/intent`, failReads);

  // The next reread lands: the box says the intent moved on, and saving the older draft is refused.
  const LATEST = "Ship the intent tab, changed elsewhere again";
  await elsewhere(LATEST, 2);
  await expect(intent.locator(".intent-version")).toHaveText("v3");
  await expect(intent.getByRole("status")).toContainText("changed to version 3 while you were editing version 1");
  await expect(editor).toHaveValue(DRAFT);
  await intent.getByRole("button", { name: "Save intent" }).click();
  await expect(intent.getByRole("alert")).toContainText("changed since you opened it");
  expect((await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`)).objective).toBe(LATEST);

  // Starting again from the new version edits that text, and saves.
  await intent.getByRole("button", { name: "Start from version 3" }).click();
  await expect(editor).toHaveValue(LATEST);
  await editor.fill(`${LATEST} and reviewed`);
  await intent.getByRole("button", { name: "Save intent" }).click();
  await expect(intent.locator(".intent-version")).toHaveText("v4");
  await expect(intent.locator(".intent-doc-body")).toContainText(`${LATEST} and reviewed`);
  const goal = await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`);
  expect(goal.objective).toBe(`${LATEST} and reviewed`);
  expect(goal.objectiveVersion).toBe(4);
});

test("with the flag off there is no Intent tab", async ({ dashboard, daemon }) => {
  await setFlag(dashboard, daemon, false);
  await dispatch(dashboard, daemon);
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const detail = dashboard.locator(".console-detail");
  const tabs = detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab");
  await expect(tabs.nth(0)).toContainText("Conversation");
  await expect(tabs.nth(1)).toContainText("Work queue");
  await expect(detail.getByRole("tab", { name: /Intent/ })).toHaveCount(0);
  // And the Goal line is not a way into a tab that is not there.
  await expect(detail.getByRole("button", { name: /^Open intent:/ })).toHaveCount(0);
});
