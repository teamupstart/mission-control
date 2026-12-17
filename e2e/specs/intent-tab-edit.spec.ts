import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

// The session's Intent tab (docs/plans/editable-intent, phase 1), behind the `editable-intent`
// flag. By default, the tab sits second; the operator edits the intent and History tags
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

/** Dispatch one agent from the modal, and wait for its opening instruction to be classified. */
async function dispatch(page: Page, daemon: DaemonHandle, objective = OBJECTIVE): Promise<string> {
  const known = new Set((await api<Array<{ id: string }>>(daemon, "/api/sessions")).map((session) => session.id));
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(objective);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    const live = sessions.find((session) => session.state !== "exited" && !known.has(session.id));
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

/**
 * Walk the Intent pane with the keyboard alone: from the pane body, Tab until `name` has focus,
 * and return the names of the controls it passed on the way.
 */
async function tabTo(page: Page, name: string): Promise<string[]> {
  await page.locator(".cdetail .detail-body").focus();
  const passed: string[] = [];
  for (let step = 0; step < 20; step++) {
    await page.keyboard.press("Tab");
    const focused = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return el?.closest(".intent-view") ? (el.textContent ?? "").trim() : null;
    });
    if (focused === null) break;
    passed.push(focused);
    if (focused === name) return passed;
  }
  throw new Error(`Tab never reached ${name}; it passed ${JSON.stringify(passed)}`);
}

test("the Intent tab edits the intent, tags each change, notifies the session and reverts a change made with no click", async ({ dashboard, daemon }) => {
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
  // A keyboard reaches the contextual help trigger and Edit from the pane body in visual order.
  expect(await tabTo(dashboard, "Edit")).toEqual(["?", "Edit"]);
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

  // Edit, Diff and Revert are all on the keyboard's path through the pane; Enter reverts.
  const path = await tabTo(dashboard, "Revert");
  expect(path).toContain("Edit");
  expect(path).toContain("Diff");
  await expect(amended.getByRole("button", { name: "Revert" })).toBeFocused();
  await dashboard.keyboard.press("Enter");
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

test("a failed first read offers Retry, an edit opened on an older version is refused as stale, and a failed reread keeps the draft", async ({ dashboard, daemon }) => {
  const sessionId = await dispatch(dashboard, daemon);
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const detail = dashboard.locator(".console-detail");
  const intentPath = `**/api/sessions/${encodeURIComponent(sessionId)}/intent`;

  // A first read that fails is not "no intent yet": the tab says so and offers Retry.
  const unreachable = (route: import("@playwright/test").Route) => route.abort();
  await dashboard.route(intentPath, unreachable);
  await detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab").nth(1).click();
  await expect(detail.getByRole("alert")).toContainText("Could not load the intent.");
  await expect(detail.getByText(/has no intent yet/)).toHaveCount(0);
  await dashboard.unroute(intentPath, unreachable);
  await detail.getByRole("button", { name: "Retry" }).click();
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
  await dashboard.route(intentPath, failReads);
  await elsewhere("Ship the intent tab, changed elsewhere", 1);
  await expect.poll(() => refused, { message: "the tab should try to reread" }).toBeGreaterThan(0);
  await expect(editor).toHaveValue(DRAFT);
  await expect(detail.getByText(/has no intent yet/)).toHaveCount(0);
  await dashboard.unroute(intentPath, failReads);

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
  // A slow save keeps the box read-only, and a save whose reread fails still shows what was saved.
  const slowSaveNoReads = async (route: import("@playwright/test").Route) => {
    if (route.request().method() === "GET") return route.abort();
    await new Promise((resolve) => setTimeout(resolve, 800));
    return route.continue();
  };
  await dashboard.route(intentPath, slowSaveNoReads);
  await intent.getByRole("button", { name: "Save intent" }).click();
  await expect(editor).toHaveJSProperty("readOnly", true);
  await expect(intent.locator(".intent-version")).toHaveText("v4");
  await expect(intent.locator(".intent-doc-body")).toContainText(`${LATEST} and reviewed`);
  await expect(detail.getByRole("region", { name: "History" }).locator(".intent-change").first()).toContainText("Your edit");
  await dashboard.unroute(intentPath, slowSaveNoReads);
  const goal = await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`);
  expect(goal.objective).toBe(`${LATEST} and reviewed`);
  expect(goal.objectiveVersion).toBe(4);
});

test("a revert that would lift the handoff hold is not offered, and a save the session could not hear says so", async ({ dashboard, daemon }) => {
  const sessionId = await dispatch(dashboard, daemon);
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const detail = dashboard.locator(".console-detail");
  const tabs = detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab");

  // A steer that also says "Do not open a PR.": the refiner adds the operator's hold itself.
  const reply = detail.getByPlaceholder(/^Reply to this session/);
  await expect(reply).toBeEnabled();
  await reply.fill("E2E_STEER_KEEP keep going. Do not open a PR.");
  await reply.press("Enter");
  await settled(daemon, sessionId);
  await expect.poll(async () => (await api<Goal>(daemon, `/api/sessions/${sessionId}/goal`)).objective ?? "",
    { message: "the refiner should add the hold" }).toContain("Automatic handoff: operator only");

  await tabs.nth(1).click();
  const intent = detail.getByRole("region", { name: "Intent" });
  const history = detail.getByRole("region", { name: "History" });
  await expect(intent.locator(".intent-version")).toHaveText("v2");
  const held = history.locator(".intent-change").first();
  await expect(held).toContainText("no click");
  // The newest unclicked change, but reverting it would lift the hold: no Revert, and why.
  await expect(history.getByRole("button", { name: "Revert" })).toHaveCount(0);
  await expect(held).toContainText("reverting would lift your hold on automatic handoff");
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("intent-tab-edit");
    mkdirSync(dir, { recursive: true });
    await detail.screenshot({ path: `${dir}hold-not-revertable.png` });
  }

  // A save the session could not be told about: the response says `skipped`, and the tab says so.
  const intentPath = `**/api/sessions/${encodeURIComponent(sessionId)}/intent`;
  await dashboard.route(intentPath, async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    const response = await route.fetch();
    const body = (await response.json()) as Record<string, unknown>;
    return route.fulfill({ response, json: { ...body, notice: "skipped" } });
  });
  await intent.getByRole("button", { name: "Edit", exact: true }).click();
  const editor = intent.getByLabel("Intent", { exact: true });
  await editor.fill(`${OBJECTIVE} and its docs\nAutomatic handoff: operator only`);
  await intent.getByRole("button", { name: "Save intent" }).click();
  await expect(intent.locator(".intent-version")).toHaveText("v3");
  await expect(intent.getByRole("status")).toContainText(
    "Version 3 is saved, but the session was not sent an intent notice");
  await dashboard.unroute(intentPath);
  if (process.env.MC_E2E_EVIDENCE) {
    await detail.screenshot({ path: `${artifactsDir("intent-tab-edit")}notice-skipped.png` });
  }

  // A refused save leaves version 3 current, so its warning stays.
  const refuse = (route: import("@playwright/test").Route) =>
    route.request().method() === "PUT"
      ? route.fulfill({ status: 409, json: { error: "Refused for this test." } })
      : route.continue();
  await dashboard.route(intentPath, refuse);
  await intent.getByRole("button", { name: "Edit", exact: true }).click();
  await editor.fill(`${OBJECTIVE} and its tests\nAutomatic handoff: operator only`);
  await intent.getByRole("button", { name: "Save intent" }).click();
  await expect(intent.getByRole("alert")).toContainText("The intent was not changed: Refused for this test.");
  await expect(intent.getByRole("status").filter({ hasText: "Version 3 is saved" })).toBeVisible();
  await dashboard.unroute(intentPath, refuse);

  // A save that commits but whose answer never arrives is reported as unknown, not as refused.
  const dropAnswer = async (route: import("@playwright/test").Route) => {
    if (route.request().method() !== "PUT") return route.continue();
    await route.fetch();
    return route.abort();
  };
  await dashboard.route(intentPath, dropAnswer);
  await intent.getByRole("button", { name: "Save intent" }).click();
  await expect(intent.getByRole("alert")).toContainText("may or may not have been saved");
  await expect(intent.getByRole("alert")).not.toContainText("was not changed");
  await expect(intent.locator(".intent-version")).toHaveText("v4");
  await dashboard.unroute(intentPath, dropAnswer);
  await intent.getByRole("button", { name: "Cancel" }).click();

  // Accept: a definite refusal says so; an answer that never comes back is reported as unknown.
  const unclear = async (route: import("@playwright/test").Route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const body = (await response.json()) as { goal: Record<string, unknown> };
    return route.fulfill({ response, json: { ...body, goal: { ...body.goal, relationship: "unclear" } } });
  };
  await dashboard.route(intentPath, unclear);
  // Reopen the tab so it rereads through the route.
  await tabs.nth(0).click();
  await tabs.nth(1).click();
  const acceptButton = intent.getByRole("button", { name: "Accept intent as is" });
  await expect(acceptButton).toBeVisible();
  const acceptPath = `**/api/sessions/${encodeURIComponent(sessionId)}/goal/accept`;
  const refuseAccept = (route: import("@playwright/test").Route) =>
    route.fulfill({ status: 409, json: { error: "Refused for this test." } });
  await dashboard.route(acceptPath, refuseAccept);
  await acceptButton.click();
  await expect(intent.getByRole("alert")).toContainText("The intent was not accepted: Refused for this test.");
  await dashboard.unroute(acceptPath, refuseAccept);
  const dropAccept = async (route: import("@playwright/test").Route) => {
    await route.fetch();
    return route.abort();
  };
  await dashboard.route(acceptPath, dropAccept);
  await acceptButton.click();
  await expect(intent.getByRole("alert")).toContainText("may or may not have been accepted");
  await expect(intent.getByRole("alert")).not.toContainText("was not accepted");
  await expect(acceptButton).toBeEnabled();
  await dashboard.unroute(acceptPath, dropAccept);
  await dashboard.unroute(intentPath, unclear);
});

test("switching sessions shows the new session's intent and closes the other's Edit box", async ({ dashboard, daemon }) => {
  const OTHER = "Write the release notes";
  await dispatch(dashboard, daemon);
  await dispatch(dashboard, daemon, OTHER);
  const rail = dashboard.getByRole("navigation", { name: "Sessions" });
  const detail = dashboard.locator(".console-detail");
  const intent = detail.getByRole("region", { name: "Intent" });

  await rail.locator("button.rail-row", { hasText: "Ship the intent tab" }).first().click();
  await detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab").nth(1).click();
  await expect(intent.locator(".intent-doc-body")).toContainText(OBJECTIVE);
  await intent.getByRole("button", { name: "Edit", exact: true }).click();
  await intent.getByLabel("Intent", { exact: true }).fill("A draft for the first session");

  await rail.locator("button.rail-row", { hasText: OTHER }).first().click();
  await detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab").nth(1).click();
  await expect(intent.locator(".intent-doc-body")).toContainText(OTHER);
  await expect(intent.getByLabel("Intent", { exact: true })).toHaveCount(0);
  await expect(intent.getByRole("button", { name: "Save intent" })).toHaveCount(0);
});

test("Editable intent starts on under Advanced and an operator can disable and restore the tab live", async ({ dashboard, daemon, context }) => {
  await dispatch(dashboard, daemon);
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const detail = dashboard.locator(".console-detail");
  const tabs = detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab");
  await expect(tabs.nth(0)).toContainText("Conversation");
  await expect(tabs.nth(1)).toContainText("Intent");

  const settings = await context.newPage();
  await settings.goto(daemon.baseURL + "/#/settings/feature-flags");
  const advanced = settings.getByRole("button", { name: /Advanced/ });
  await expect(advanced).toHaveAttribute("aria-expanded", "false");
  const filter = settings.getByRole("textbox", { name: "Filter feature flags" });
  await filter.fill("Editable intent");
  await expect(advanced).toHaveAttribute("aria-expanded", "true");
  const on = settings.getByRole("button", { name: "Editable intent: on" });
  await expect(on).toHaveAttribute("aria-pressed", "true");
  const evidence = process.env.MC_E2E_EVIDENCE ? artifactsDir("intent-tab-edit") : null;
  const panel = settings.getByRole("region", { name: "Feature flags" });
  if (evidence) {
    mkdirSync(evidence, { recursive: true });
    await panel.screenshot({ path: `${evidence}default-on.png` });
  }
  await on.click();
  await expect(tabs.nth(1)).toContainText("Work queue");
  await expect(detail.getByRole("tab", { name: /Intent/ })).toHaveCount(0);
  // And the Goal line is not a way into a tab that is not there.
  await expect(detail.getByRole("button", { name: /^Open intent:/ })).toHaveCount(0);

  await settings.reload();
  await filter.fill("Editable intent");
  const off = settings.getByRole("button", { name: "Editable intent: off" });
  await expect(off).toHaveAttribute("aria-pressed", "false");
  if (evidence) await panel.screenshot({ path: `${evidence}persisted-off.png` });
  await off.click();
  await expect(tabs.nth(1)).toContainText("Intent");
});
