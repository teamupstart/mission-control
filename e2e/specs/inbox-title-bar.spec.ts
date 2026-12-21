import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { connect, dispatch } from "../fixtures/session-control.ts";
import type { ReportItem } from "../../src/shared/reports.ts";
import type { ResidentProfile } from "../../src/shared/residents.ts";
import type { Session, Task } from "../../src/shared/types.ts";
import { DASHBOARD_REQUEST_HEADERS } from "../fixtures/dashboard-request.ts";

/**
 * What is at stake: with the `inbox-title-bar` flag on, the title bar ends in one Inbox mark
 * that counts every ask the operator owes, and every way into an ask lands in that Inbox, on it.
 *
 * - The mark replaces `to answer`, `snoozed` and `to read`: an amber badge for the asks, a neutral
 *   one for unread reports, and an accessible name that spells the split and the full total, which
 *   equals the Inbox's To answer tab. While the dismissals cannot be read it draws a dashed track.
 * - `need you` and `working` are the Board's own columns over the whole fleet, so a Board search
 *   never lowers them, and the Needs you header draws one dot per ask.
 * - `i` toggles the Inbox, stands down while typing and under another overlay, and in a
 *   conversation opens on that session's first pending item, falling back to the top row.
 * - Focus lands on the selected row at full width, on the pane when it fills a narrow Inbox, and on
 *   the list when nothing is selectable; closing returns it to the opener. An open made while the
 *   Inbox is held is decided again once it can be read, unless a row or tab was picked meanwhile.
 * - The conversation's Answer, its question badge and the Residents drawer's ask row open Inbox on
 *   their item, and questions and plan forms from a session and a resident are answered there.
 *
 * Real daemon, real routes, real SSE and the built dashboard. Questions are filed, plan forms
 * filed and reports posted on the exact channels the MCP tools use; the agents are the suite's
 * fakes, and a session's control request goes through its own MCP client.
 */

const EVIDENCE = artifactsDir("inbox-title-bar");

async function capture(target: Locator | Page, name: string, page: Page): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 3000 }).catch(() => undefined);
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/inbox-title-bar/${name}.png`);
}

const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json", ...DASHBOARD_REQUEST_HEADERS },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

/** Start one SDK session on a task, wait for its driver to bind it, and give it a known name. */
async function startSession(daemon: DaemonHandle, name: string): Promise<Session> {
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: name, intent: name.toLowerCase(), kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
  });
  let session: Session | undefined;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id);
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  await api(daemon, `/api/sessions/${encodeURIComponent(session!.id)}/rename`, { name });
  return { ...session!, name };
}

/** File a question the way the MCP `request_input` tool does: snoozable, from a child that takes a receipt. */
async function ask(daemon: DaemonHandle, cwd: string, question: string): Promise<string> {
  const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({ env: {}, cwd, asyncCapable: true, kind: "input", title: question, body: question, snoozable: true }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json() as { id: string }).id;
}

/** File a plan-decisions form the way the MCP `request_plan_decisions` tool does: a filed gate with two decisions. */
async function askForm(daemon: DaemonHandle, cwd: string, title: string, [first, second]: [string, string]): Promise<string> {
  const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      kind: "plan-decisions", env: {}, cwd, asyncCapable: true, title, body: `Choose the ${title.toLowerCase()} settings.`,
      decisions: [
        { id: "d0", question: `Which ${first}?`, options: [{ id: "a", label: `${first} A` }, { id: "b", label: `${first} B` }] },
        { id: "d1", question: `Which ${second}?`, options: [{ id: "a", label: `${second} A` }, { id: "b", label: `${second} B` }] },
      ],
    }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json() as { id: string }).id;
}

/** Post a report the way the MCP `post_report` tool does. */
async function postReport(daemon: DaemonHandle, cwd: string, title: string): Promise<ReportItem> {
  const res = await fetch(`${daemon.baseURL}/mcp/reports`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({ env: {}, cwd, title, body: "What I found." }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json() as { report: ReportItem }).report;
}

/**
 * Turn the flag on the way an operator does, from Settings > Feature flags, and go back to the fleet.
 * The suite's dashboard stores an off for it (`legacyInbox`), as an operator who had switched it off.
 */
async function enablePreview(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  // Default-on, so its row is under Advanced, which starts collapsed.
  await page.getByRole("button", { name: /Advanced/, expanded: false }).click();
  await page.getByRole("button", { name: "Inbox in the title bar: off" }).click();
  await expect(page.getByRole("button", { name: "Inbox in the title bar: on" })).toBeVisible();
  await expect.poll(async () => (await api<{ config: { overrides: Record<string, boolean> } }>(daemon, "/api/feature-flags"))
    .config.overrides["inbox-title-bar"]).toBe(true);
  await page.evaluate(() => { window.location.hash = "#/fleet"; });
  await expect(inboxMark(page)).toBeVisible();
}

/** Put the dashboard on one layout and resident placement, the way Settings stores them. */
async function useLayout(page: Page, daemon: DaemonHandle, settings: { layout?: "board" | "console"; residentPlacement?: "drawer" | "fleet" }): Promise<void> {
  await api(daemon, "/api/ui/config", settings, "PUT");
  await page.evaluate((next) => {
    const raw = JSON.parse(window.localStorage.getItem("mission-control.ui") ?? "{}") as Record<string, unknown>;
    window.localStorage.setItem("mission-control.ui", JSON.stringify({ ...raw, ...next }));
  }, settings);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.reload();
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
}

const inboxMark = (page: Page) => page.getByRole("button", { name: /^Inbox, / });
const inboxDialog = (page: Page) => page.getByRole("dialog", { name: "Attention inbox" });
const itemList = (inbox: Locator) => inbox.getByRole("listbox", { name: "Inbox items" });
const rows = (inbox: Locator) => itemList(inbox).getByRole("option");
const row = (inbox: Locator, text: string | RegExp) => rows(inbox).filter({ hasText: text });
const paneOf = (inbox: Locator) => inbox.getByRole("region", { name: "Selected item" });
const toAnswerCount = (inbox: Locator) =>
  inbox.getByRole("tab", { name: /^To answer/ }).locator(".inbox-split-count");
const needYouSeg = (page: Page) => page.locator(".pulse-seg", { hasText: "need you" });
const amberBadge = (page: Page) => inboxMark(page).locator(".inbox-mark-badge");
const neutralBadge = (page: Page) => inboxMark(page).locator(".inbox-mark-reports");

/** The mark's action total, read from its accessible name, which always spells it in full. */
async function markTotal(page: Page): Promise<number> {
  const name = await inboxMark(page).getAttribute("aria-label");
  const total = /(\d+) to answer/.exec(name ?? "")?.[1];
  if (total === undefined) throw new Error(`the Inbox mark's name carries no total: ${name}`);
  return Number(total);
}

/** What a session holds open on the operator: the reviews it waits on plus the questions it works past. */
async function asksOf(daemon: DaemonHandle, sessionId: string): Promise<number> {
  const session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.id === sessionId);
  return session ? session.pendingReviews + session.openQuestions : -1;
}

async function closeInbox(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(inboxDialog(page)).toBeHidden();
}

/** Focus a session's conversation from the Console rail. */
async function openConversation(page: Page, name: string): Promise<Locator> {
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: name }).first().click();
  const detail = page.locator(".console-detail");
  await expect(detail).toContainText(name);
  return detail;
}

type Run = { loop_state: string };
const liveResident = (daemon: DaemonHandle) =>
  withDaemonDb(daemon, (db) => db.prepare("SELECT * FROM resident_runs WHERE ended_at IS NULL AND launch_state = 'launched'").get() as Run | undefined);

/** Launch one resident on a long cadence, so it waits between steps instead of iterating under the spec. */
async function launchResident(daemon: DaemonHandle, name: string): Promise<{ profile: ResidentProfile; session: Session }> {
  const personas = await api<Array<{ id: string; name: string }>>(daemon, "/api/personas");
  const profile = await api<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name }, persona: { personaId: personas.find((p) => p.name === "Code Risk Reviewer")!.id },
    workspace: { defaultRepoRoot: daemon.repo },
    execution: { model: "claude-fable-5" },
    loop: { enabled: true, delaySeconds: 3600, minDelaySeconds: 60, maxDelaySeconds: 3600 },
  } });
  await api(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: `launch-${name.toLowerCase().replace(/\W+/g, "-")}` });
  await expect.poll(() => liveResident(daemon)?.loop_state, { timeout: 60_000 }).toBe("waiting");
  const session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.kind === "resident");
  expect(session?.cwd, "the resident session has a workspace to bind its asks to").toBeTruthy();
  return { profile, session: session! };
}

/** Open a resident's conversation from the Residents dock (Board and Console placement). */
async function openResident(page: Page, profile: ResidentProfile): Promise<Locator> {
  await page.getByRole("button", { name: /^Residents - 1 live/ }).click();
  const dock = page.getByRole("dialog", { name: "Residents", exact: true });
  await dock.getByRole("button", { name: `Open ${profile.name}` }).click();
  await expect(page.getByRole("group", { name: `Resident ${profile.name}` })).toBeVisible();
  return page.locator(".console-detail");
}

/** A desktop update bridge whose Alpha updates switch starts off and publishes each change. */
function fakeAlphaBridge(): void {
  let snapshot = { phase: "up-to-date", alpha: false, currentVersion: "1.2.3" };
  const listeners = new Set<(value: typeof snapshot) => void>();
  Object.defineProperty(window, "missionDesktop", { value: {
    isDesktop: true, version: async () => "1.2.3", onOpenSettings: () => () => {},
    updates: {
      getState: async () => snapshot,
      setAlpha: async (alpha: boolean) => {
        snapshot = { ...snapshot, alpha };
        for (const listener of listeners) listener(snapshot);
        return snapshot;
      },
      onState: (listener: (value: typeof snapshot) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    },
  } });
}

test.describe("the shipped default", () => {
  // No stored choice, as on an install that never chose: the fixture seeds nothing.
  test.use({ shippedFlagDefaults: true });

  test("an untouched install has the Inbox with no choice of its own, Alpha updates changes nothing, and a stored off still wins", async ({ dashboard: page, daemon }) => {
    type Flags = { config: { enableAll: boolean; overrides: Record<string, boolean> } };
    await page.addInitScript(fakeAlphaBridge);
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await page.reload();
    await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
    // Default-on: the title bar ends in the mark with nothing stored and Enable all off.
    await expect(inboxMark(page)).toBeVisible();
    await expect(page.locator("button.pulse-seg", { hasText: "to answer" })).toHaveCount(0);
    expect((await api<Flags>(daemon, "/api/feature-flags")).config).toEqual({ enableAll: false, overrides: {} });

    // The operator switches on Alpha updates, which switches on Enable all and nothing else.
    await page.goto(`${daemon.baseURL}/#/settings/setup`);
    const alpha = page.getByRole("checkbox", { name: "Alpha updates" });
    await alpha.check();
    await expect(alpha).toBeChecked();
    await expect.poll(async () => (await api<Flags>(daemon, "/api/feature-flags")).config.enableAll).toBe(true);
    expect(Object.hasOwn((await api<Flags>(daemon, "/api/feature-flags")).config.overrides, "inbox-title-bar"),
      "no per-flag choice was stored for the Inbox").toBe(false);

    // Settings > Feature flags lists it under Advanced, on, and never calls it opt-in.
    await page.getByRole("link", { name: "Feature flags" }).click();
    const flags = page.getByRole("region", { name: "Feature flags", exact: true });
    await flags.getByRole("button", { name: /Advanced/ }).click();
    const inboxRow = flags.locator("#feature-flags-advanced .feature-flag-row").filter({ hasText: "Inbox in the title bar" });
    await expect(inboxRow).toHaveCount(1);
    const row = inboxRow.getByRole("button", { name: /^Inbox in the title bar:/ });
    await expect(row).toHaveAccessibleName("Inbox in the title bar: on");
    await expect(inboxRow.getByText("Opt-in: Enable all leaves this off. Turn it on here.")).toHaveCount(0);
    await capture(inboxRow, "default-on-flag-row", page);

    // An explicit off wins over the default and over Enable all: the segments come back.
    await row.click();
    await expect(row).toHaveAccessibleName("Inbox in the title bar: off");
    // The row shows the choice before the daemon has stored it, so wait for the write to land.
    await expect.poll(async () => (await api<Flags>(daemon, "/api/feature-flags")).config.overrides["inbox-title-bar"]).toBe(false);
    const stored = (await api<Flags>(daemon, "/api/feature-flags")).config;
    expect(stored.enableAll).toBe(true);
    expect(stored.overrides["inbox-title-bar"]).toBe(false);
    await page.evaluate(() => { window.location.hash = "#/fleet"; });
    await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
    await expect(inboxMark(page)).toHaveCount(0);
  });
});

test("the mark replaces the three segments, counts what To answer counts, and opens with a click or i", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const linter = await startSession(daemon, "Pick the Linter");
  const cache = await startSession(daemon, "Tune the Cache");
  await ask(daemon, linter.cwd!, "Which linter should this repo use?");
  await ask(daemon, cache.cwd!, "How long should cache entries live?");
  await askForm(daemon, cache.cwd!, "Cache layer plan", ["store", "invalidation"]);

  // Flag off: today's title bar, `to answer` and no mark; Settings > Keyboard lists no Inbox
  // key, and `i` opens nothing.
  await page.goto(`${daemon.baseURL}/#/settings/keyboard`);
  // The panel has drawn its rows (the `e` key's is always there) before the absence is read.
  await expect(page.getByText("Open attention inbox", { exact: true })).toBeVisible();
  await expect(page.getByText("Open Inbox", { exact: true })).toHaveCount(0);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await expect(page.locator(".pulse-seg", { hasText: "to answer" }).locator(".pulse-n")).toHaveText("3");
  await expect(inboxMark(page)).toHaveCount(0);
  await page.locator("body").focus();
  await page.keyboard.press("i");
  await expect(inboxDialog(page)).toHaveCount(0);
  await expect(page).toHaveURL(/#\/fleet$/);

  await enablePreview(page, daemon);
  // On: Settings > Keyboard lists the Inbox key, bound to `i`.
  await page.goto(`${daemon.baseURL}/#/settings/keyboard`);
  await expect(page.getByText("Open Inbox", { exact: true })).toBeVisible();
  await useLayout(page, daemon, { layout: "board" });
  const mark = inboxMark(page);
  await expect(mark).toHaveAccessibleName("Inbox, 3 to answer, 3 blocking, 0 still working");
  await expect(amberBadge(page)).toHaveText("3");
  await expect(neutralBadge(page)).toHaveCount(0);
  await expect(page.locator(".pulse-seg", { hasText: /to answer|snoozed|to read|inbox unavailable/ })).toHaveCount(0);
  // The mark is the bar's last control, after the tools group.
  expect(await page.locator(".topbar-actions").evaluate((actions) => actions.lastElementChild?.classList.contains("inbox-mark"))).toBe(true);
  await expect(mark).toHaveAccessibleDescription(/^Inbox \(i\) - 3 to answer: 3 where the agent has stopped, 0 where it is still working/);

  // `need you` is the Needs you column's own count, and with no search and no drawer residents
  // it equals the header pill. One dot per ask beside it.
  const needsHead = page.locator(".board-col.tone-attention .board-col-head");
  await expect(needYouSeg(page).locator(".pulse-n")).toHaveText("2");
  await expect(needsHead.locator(".board-col-n").last()).toHaveText("2");
  await expect(needYouSeg(page)).toHaveAccessibleDescription("2 sessions in Needs you across the whole fleet. Open the inbox");
  await expect(needsHead.locator(".board-ask-dot")).toHaveCount(3);
  await expect(needsHead).toContainText("3 asks");
  await capture(page.locator(".topbar"), "01-mark-and-bubbles", page);
  await capture(page.locator(".board-col.tone-attention"), "02-needs-you-dots", page);

  // A click opens the Inbox; its To answer tab holds the mark's total, and focus is on the
  // selected row, which an untargeted open takes from the top.
  await mark.click();
  const inbox = inboxDialog(page);
  await expect(inbox).toBeVisible();
  await expect(toAnswerCount(inbox)).toHaveText(String(await markTotal(page)));
  await expect(rows(inbox).first()).toHaveAttribute("aria-selected", "true");
  await expect(rows(inbox).first()).toBeFocused();
  await capture(inbox, "03-inbox-from-mark", page);
  await closeInbox(page);
  await expect(mark).toBeFocused();

  // `i` opens it and `i` closes it, and focus goes back to where it was.
  await page.keyboard.press("i");
  await expect(inbox).toBeVisible();
  await expect(rows(inbox).first()).toBeFocused();
  await page.keyboard.press("i");
  await expect(inbox).toBeHidden();
  await expect(mark).toBeFocused();

  // A Board search that hides a Needs you session lowers the header pill, never `need you`.
  await page.keyboard.press("/");
  await page.getByRole("textbox", { name: "Filter sessions and resident cards" }).fill("Linter");
  await expect(needsHead.locator(".board-col-n").last()).toHaveText("1");
  await expect(needYouSeg(page).locator(".pulse-n")).toHaveText("2");
  await expect(needYouSeg(page)).toHaveAccessibleDescription("2 sessions in Needs you across the whole fleet (the Board is filtered). Open the inbox");
  // Restricted to the column the Board draws: the one question left on it.
  await expect(needsHead.locator(".board-ask-dot")).toHaveCount(1);
});

test("i stands down while typing and under another overlay, and selects the session's first pending item", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const asker = await dispatch(daemon, "Asker");
  const controller = await dispatch(daemon, "Controller");
  await ask(daemon, asker.cwd!, "Which linter should this repo use?");
  const client = await connect(daemon, controller);
  // Pending until the operator answers it; the spec leaves it open and closes the client.
  const asked = client.callTool({ name: "request_session_control", arguments: { reason: "Restart the stuck build" } }, undefined, { timeout: 120_000 })
    .catch(() => undefined);
  try {
    await expect.poll(async () => (await api<Session[]>(daemon, "/api/sessions"))
      .find((s) => s.id === controller.id)?.sessionControlRequest?.id ?? null).not.toBeNull();
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await enablePreview(page, daemon);
    await expect(inboxMark(page)).toHaveAccessibleName(/^Inbox, 2 to answer/);

    // In the conversation composer, `i` is a letter.
    const detail = await openConversation(page, "Asker");
    const composer = detail.getByPlaceholder(/^Reply to this session/);
    await composer.click();
    await page.keyboard.type("i");
    await expect(composer).toHaveValue("i");
    await expect(inboxDialog(page)).toHaveCount(0);
    await composer.fill("");

    // In an Inbox answer field it is a letter too, and the Inbox stays open on the same row.
    await inboxMark(page).click();
    const inbox = inboxDialog(page);
    const question = row(inbox, "Which linter should this repo use?");
    await expect(question).toHaveAttribute("aria-selected", "true");
    const answer = paneOf(inbox).getByPlaceholder("Your answer…");
    await answer.click();
    await page.keyboard.type("i");
    await expect(answer).toHaveValue("i");
    await expect(inbox).toBeVisible();
    await expect(question).toHaveAttribute("aria-selected", "true");
    await answer.fill("");
    await closeInbox(page);

    // Under another overlay it stands down: the dialog stays topmost with focus where it was,
    // and nothing is dispatched.
    const tasksBefore = (await api<Task[]>(daemon, "/api/tasks")).length;
    await page.getByRole("button", { name: "Dispatch", exact: true }).click();
    const dispatchDialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await dispatchDialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
    await page.keyboard.press("Escape");
    await dispatchDialog.getByPlaceholder("What should this agent do?").fill("exercise the inbox key's stand-down");
    await dispatchDialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
    const dispatchNow = dispatchDialog.getByRole("button", { name: "Dispatch now" });
    await expect(dispatchNow).toBeEnabled();
    await dispatchNow.focus();
    await page.keyboard.press("i");
    await expect(dispatchDialog).toBeVisible();
    await expect(dispatchNow).toBeFocused();
    await expect(inboxDialog(page)).toHaveCount(0);
    expect((await api<Task[]>(daemon, "/api/tasks")).length).toBe(tasksBefore);
    await page.keyboard.press("Escape");
    await expect(dispatchDialog).toBeHidden();

    // In the controller's conversation, `i` opens on its only ask, the control request listed
    // below the other session's question, selected and focused.
    const rail = await openConversation(page, "Controller");
    await expect(rail).toBeVisible();
    await page.keyboard.press("i");
    await expect(inbox).toBeVisible();
    const controlRow = rows(inbox).filter({ hasText: "Asks to control your other sessions" });
    await expect(rows(inbox).first()).toContainText("Which linter should this repo use?");
    await expect(controlRow).toHaveAttribute("aria-selected", "true");
    await expect(controlRow).toBeFocused();
    await capture(inbox, "04-i-selects-control-request", page);
    await page.keyboard.press("i");
    await expect(inbox).toBeHidden();
  } finally {
    await client.close();
    await asked;
  }
});

test("with nothing to select focus is on the list at both widths; zero asks with a report shows only the neutral badge", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await enablePreview(page, daemon);
  const mark = inboxMark(page);
  await expect(mark).toHaveAccessibleName("Inbox, 0 to answer");
  await expect(amberBadge(page)).toHaveCount(0);
  await expect(neutralBadge(page)).toHaveCount(0);

  // Full width: the click opens an Inbox with nothing listed, and the list holds focus.
  await mark.click();
  const inbox = inboxDialog(page);
  await expect(itemList(inbox)).toBeFocused();
  await expect(itemList(inbox)).toContainText("You are all clear");
  await closeInbox(page);
  await expect(mark).toBeFocused();

  // Narrow: the same, from `i`, and Escape returns focus to the element focused before.
  await page.setViewportSize({ width: 700, height: 900 });
  const dispatchButton = page.getByRole("button", { name: "Dispatch", exact: true });
  await dispatchButton.focus();
  await page.keyboard.press("i");
  await expect(itemList(inbox)).toBeFocused();
  await expect(itemList(inbox)).toContainText("You are all clear");
  await capture(page, "05-narrow-nothing-to-select", page);
  await closeInbox(page);
  await expect(dispatchButton).toBeFocused();

  // Zero asks and one unread report: an all-track ring, no amber badge, a neutral 1.
  await page.setViewportSize({ width: 1400, height: 900 });
  const session = await startSession(daemon, "Audit the Deps");
  await postReport(daemon, session.cwd!, "Dependency audit done");
  await expect(mark).toHaveAccessibleName("Inbox, 0 to answer, 1 unread report");
  await expect(amberBadge(page)).toHaveCount(0);
  await expect(neutralBadge(page)).toHaveText("1");
  await expect(mark.locator(".inbox-mark-track")).toHaveCount(1);
  await expect(mark.locator(".inbox-mark-arc")).toHaveCount(0);
  await capture(page.locator(".topbar"), "06-zero-asks-one-report", page);
});

test("held: while the dismissals or the snoozes cannot be read the mark is dashed and counts no question, then returns", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const session = await startSession(daemon, "Pick the Linter");
  await ask(daemon, session.cwd!, "Which linter should this repo use?");
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await enablePreview(page, daemon);

  let failing = true;
  await page.route("**/api/attention/dismissals", async (route) => {
    if (route.request().method() !== "GET" || !failing) return route.continue();
    await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"not yet"}' });
  });
  await page.reload();
  const mark = inboxMark(page);
  await expect(mark).toHaveAccessibleName("Inbox, held until your dismissals and snoozes can be read, 0 to answer");
  await expect(mark.locator(".inbox-mark-held")).toHaveCount(1);
  await expect(amberBadge(page)).toHaveCount(0);
  await expect(needYouSeg(page)).toHaveAccessibleDescription(
    "1 session in Needs you across the whole fleet. Your Inbox is held until your dismissals and snoozes can be read, so its asks are not counted yet. Open the inbox",
  );
  await capture(page.locator(".topbar"), "07-held", page);

  // The first read that succeeds brings back the full rule.
  failing = false;
  await expect(mark).toHaveAccessibleName("Inbox, 1 to answer, 1 blocking, 0 still working", { timeout: 30_000 });
  await expect(mark.locator(".inbox-mark-held")).toHaveCount(0);
  await expect(amberBadge(page)).toHaveText("1");
  await expect(needYouSeg(page)).toHaveAccessibleDescription("1 session in Needs you across the whole fleet. Open the inbox");
  await page.unroute("**/api/attention/dismissals");

  // Under the preview the snoozes hold the fold too: while they cannot be read the mark is held
  // with the dismissals readable, and agrees with the `need you` tooltip and the Inbox it opens.
  let snoozesFailing = true;
  await page.route("**/api/attention/snoozes", async (route) => {
    if (route.request().method() !== "GET" || !snoozesFailing) return route.continue();
    await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"not yet"}' });
  });
  await page.reload();
  await expect(mark).toHaveAccessibleName("Inbox, held until your dismissals and snoozes can be read, 0 to answer");
  await expect(mark.locator(".inbox-mark-held")).toHaveCount(1);
  await expect(amberBadge(page)).toHaveCount(0);
  await expect(needYouSeg(page)).toHaveAccessibleDescription(
    "1 session in Needs you across the whole fleet. Your Inbox is held until your dismissals and snoozes can be read, so its asks are not counted yet. Open the inbox",
  );
  await mark.click();
  await expect(inboxDialog(page)).toContainText("Answers held");
  await closeInbox(page);

  snoozesFailing = false;
  await expect(mark).toHaveAccessibleName("Inbox, 1 to answer, 1 blocking, 0 still working", { timeout: 30_000 });
  await expect(mark.locator(".inbox-mark-held")).toHaveCount(0);
  await expect(amberBadge(page)).toHaveText("1");
  await page.unroute("**/api/attention/snoozes");
});

test("in a conversation with nothing pending, i falls back to the top row at full width and the pane when narrow", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const { profile, session: resident } = await launchResident(daemon, "Migration watcher");
  const task = await startSession(daemon, "Pick the Linter");
  const residentQuestion = await ask(daemon, resident.cwd!, "Which rollout should the resident take?");
  await ask(daemon, task.cwd!, "Which linter should this repo use?");
  const audit = await postReport(daemon, resident.cwd!, "Rollout risks audited");
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await enablePreview(page, daemon);

  // The resident's conversation, with its report expanded there, so it is the report open on screen.
  const detail = await openResident(page, profile);
  const toggle = detail.getByRole("note", { name: `Report: ${audit.title}` }).getByRole("button", { name: audit.title });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  // The resident's question is answered on its review route: it has nothing left pending.
  await api(daemon, `/api/reviews/${residentQuestion}/resolve`, { action: "answer", response: "Run it tonight" });
  await expect.poll(() => asksOf(daemon, resident.id)).toBe(0);
  await expect(detail.getByRole("note", { name: "Asked: Which rollout should the resident take?" }).getByRole("button", { name: "Answer" }))
    .toHaveCount(0);

  // Full width: the top row, the task's question, selected and focused; never the open report.
  await toggle.focus();
  await page.keyboard.press("i");
  const inbox = inboxDialog(page);
  await expect(inbox).toBeVisible();
  const top = rows(inbox).first();
  await expect(top).toContainText("Which linter should this repo use?");
  await expect(top).toHaveAttribute("aria-selected", "true");
  await expect(top).toBeFocused();
  await expect(row(inbox, audit.title)).toHaveAttribute("aria-selected", "false");
  await expect(inbox.locator(":focus").locator("xpath=self::h1|self::h2|self::h3|self::h4|self::h5")).toHaveCount(0);
  await capture(inbox, "08-fallback-full-width", page);
  await closeInbox(page);

  // Narrow: the pane fills the Inbox with the same question and holds focus.
  await page.setViewportSize({ width: 700, height: 900 });
  await page.keyboard.press("i");
  await expect(inbox).toBeVisible();
  const pane = paneOf(inbox);
  await expect(pane).toBeFocused();
  await expect(pane.locator(".inbox-split-toolbar .inbox-split-kind")).toHaveText("Question");
  await expect(pane).toContainText("Which linter should this repo use?");
  await expect(itemList(inbox)).toBeHidden();
  await capture(inbox, "09-fallback-narrow-pane", page);
  await pane.getByRole("button", { name: "‹ Inbox" }).click();
  await expect(itemList(inbox)).toBeVisible();
  await expect(rows(inbox).first()).toContainText("Which linter should this repo use?");
  await expect(rows(inbox).first()).toHaveAttribute("aria-selected", "true");
});

test("questions and plan forms from a session and a resident each open in Inbox on their own row and are answered there", async ({ dashboard: page, daemon }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const { profile, session: resident } = await launchResident(daemon, "Migration watcher");
  const task = await startSession(daemon, "Pick the Linter");
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await enablePreview(page, daemon);
  const before = await markTotal(page);

  // Each origin files a question and then a plan form, so each session holds two asks.
  await ask(daemon, task.cwd!, "Which linter should this repo use?");
  await askForm(daemon, task.cwd!, "Lint rollout plan", ["ruleset", "gate"]);
  await ask(daemon, resident.cwd!, "Which rollout should the resident take?");
  await askForm(daemon, resident.cwd!, "Migration plan", ["window", "batch"]);
  await expect.poll(() => markTotal(page)).toBe(before + 4);
  await expect.poll(() => asksOf(daemon, task.id)).toBe(2);
  await expect.poll(() => asksOf(daemon, resident.id)).toBe(2);

  await inboxMark(page).click();
  const inbox = inboxDialog(page);
  await inbox.getByRole("tab", { name: /^To answer/ }).click();
  await expect(toAnswerCount(inbox)).toHaveText(String(before + 4));
  for (const [title, position] of [
    ["Which linter should this repo use?", "1 of 2"],
    ["Lint rollout plan", "2 of 2"],
    ["Which rollout should the resident take?", "1 of 2"],
    ["Migration plan", "2 of 2"],
  ] as const) {
    await expect(row(inbox, title)).toHaveCount(1);
    await expect(row(inbox, title)).toContainText(position);
  }
  await capture(inbox, "10-four-asks", page);
  await closeInbox(page);

  // Exact selection: the resident's filed form's own Open opens on the form, not its question.
  const detail = await openResident(page, profile);
  await detail.getByRole("note", { name: "Plan filed: Migration plan" }).getByRole("button", { name: "Open" }).click();
  await expect(inbox).toBeVisible();
  const form = row(inbox, "Migration plan");
  await expect(form).toHaveAttribute("aria-selected", "true");
  await expect(form).toContainText("2 of 2");
  await expect(form).toBeFocused();
  const pane = paneOf(inbox);
  await expect(pane.getByRole("radio", { name: /window A/ })).toBeVisible();
  await expect(pane).not.toContainText("Which rollout should the resident take?");
  await capture(inbox, "11-answer-opens-the-form", page);
  await pane.getByRole("radio", { name: /window A/ }).check();
  await pane.getByRole("radio", { name: /batch B/ }).check();
  await pane.getByRole("button", { name: /^Submit/ }).click();
  await expect(form).toHaveCount(0);
  await expect(row(inbox, "Which rollout should the resident take?")).toHaveCount(1);
  await expect(row(inbox, "Which linter should this repo use?")).toHaveCount(1);
  await expect(row(inbox, "Lint rollout plan")).toHaveCount(1);
  await expect.poll(() => markTotal(page)).toBe(before + 3);
  await expect(toAnswerCount(inbox)).toHaveText(String(before + 3));
  await expect.poll(() => asksOf(daemon, resident.id)).toBe(1);
  await closeInbox(page);

  // The conversation's question badge stands for the session: Inbox opens on its first pending item.
  await detail.locator(".detail-head .badge-btn").click();
  await expect(inbox).toBeVisible();
  const residentQuestion = row(inbox, "Which rollout should the resident take?");
  await expect(residentQuestion).toHaveAttribute("aria-selected", "true");
  await closeInbox(page);

  // So does the Residents drawer's ask row.
  await useLayout(page, daemon, { residentPlacement: "drawer" });
  await page.getByRole("button", { name: /^Open the Residents drawer - / }).click();
  const drawer = page.getByRole("complementary", { name: "Residents", exact: true });
  await drawer.getByRole("list", { name: `${profile.name} is asking` }).getByRole("button").first().click();
  await expect(inbox).toBeVisible();
  await expect(residentQuestion).toHaveAttribute("aria-selected", "true");
  await expect(residentQuestion).toBeFocused();
  await capture(page, "12-drawer-ask-row", page);

  // Answered from the pane by typing a reply: only its row leaves.
  await paneOf(inbox).getByPlaceholder("Your answer…").fill("Run it tonight");
  await paneOf(inbox).getByRole("button", { name: "Send answer" }).click();
  await expect(residentQuestion).toHaveCount(0);
  await expect(row(inbox, "Which linter should this repo use?")).toHaveCount(1);
  await expect(row(inbox, "Lint rollout plan")).toHaveCount(1);
  await expect.poll(() => markTotal(page)).toBe(before + 2);
  await expect(toAnswerCount(inbox)).toHaveText(String(before + 2));
  await expect.poll(() => asksOf(daemon, resident.id)).toBe(0);
  await closeInbox(page);

  // The task session's question, from its own Answer, then its form from the pane.
  await useLayout(page, daemon, { residentPlacement: "fleet" });
  const taskDetail = await openConversation(page, task.name);
  await taskDetail.getByRole("note", { name: "Asked: Which linter should this repo use?" }).getByRole("button", { name: "Answer" }).click();
  await expect(inbox).toBeVisible();
  const linterQuestion = row(inbox, "Which linter should this repo use?");
  await expect(linterQuestion).toHaveAttribute("aria-selected", "true");
  await paneOf(inbox).getByPlaceholder("Your answer…").fill("eslint");
  await paneOf(inbox).getByRole("button", { name: "Send answer" }).click();
  await expect(linterQuestion).toHaveCount(0);
  await expect(row(inbox, "Lint rollout plan")).toHaveCount(1);
  await expect.poll(() => markTotal(page)).toBe(before + 1);
  await expect(toAnswerCount(inbox)).toHaveText(String(before + 1));
  await expect.poll(() => asksOf(daemon, task.id)).toBe(1);

  const lintPlan = row(inbox, "Lint rollout plan");
  await lintPlan.click();
  await paneOf(inbox).getByRole("radio", { name: /ruleset B/ }).check();
  await paneOf(inbox).getByRole("radio", { name: /gate A/ }).check();
  await paneOf(inbox).getByRole("button", { name: /^Submit/ }).click();
  // Submitting the last plan closes the inbox. Reopen it to compare both counts.
  await expect(inbox).toBeHidden();
  await expect.poll(() => markTotal(page)).toBe(before);
  await inboxMark(page).click();
  await expect(toAnswerCount(inbox)).toHaveText(String(before));
  await expect(lintPlan).toHaveCount(0);
  await expect.poll(() => asksOf(daemon, task.id)).toBe(0);
});

test("a Board card's ask flag opens the review queue with the flag off, and the Inbox on that session's first pending item with it on", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const linter = await startSession(daemon, "Pick the Linter");
  const cache = await startSession(daemon, "Tune the Cache");
  // Filed first, so the Linter question is the Inbox's top row: a targeted open must skip it.
  await ask(daemon, linter.cwd!, "Which linter should this repo use?");
  await ask(daemon, cache.cwd!, "How long should cache entries live?");
  await askForm(daemon, cache.cwd!, "Cache layer plan", ["store", "invalidation"]);
  await expect.poll(() => asksOf(daemon, cache.id)).toBe(2);

  const tile = (name: string) => page.locator("section.board-col .tile").filter({ hasText: name });
  // `review` stands for the reviews a session waits on (its filed plan); `N questions open` for
  // the questions it works past. Both are the card's ask flags.
  const reviewFlag = tile("Tune the Cache").getByRole("button", { name: "review", exact: true });
  const questionFlag = tile("Pick the Linter").getByRole("button", { name: "1 question open", exact: true });

  // Flag off: the card's flag opens that session's review queue, and no Inbox.
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await useLayout(page, daemon, { layout: "board" });
  await expect(inboxMark(page)).toHaveCount(0);
  await reviewFlag.click();
  const queue = page.getByRole("dialog", { name: "Review request" });
  await expect(queue).toBeVisible();
  await expect(queue).toContainText("Cache layer plan");
  await expect(inboxDialog(page)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(queue).toBeHidden();
  // The click stayed on the flag: the card behind it did not also open the session.
  await expect(page.locator(".console-detail")).toHaveCount(0);

  // Flag on: the same flag opens the Inbox on that session's first pending item, not the top row.
  await enablePreview(page, daemon);
  await useLayout(page, daemon, { layout: "board" });
  await capture(tile("Tune the Cache"), "13-card-ask-flags", page);
  await reviewFlag.click();
  const inbox = inboxDialog(page);
  await expect(inbox).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Review request" })).toHaveCount(0);
  await expect(rows(inbox).first()).toContainText("Which linter should this repo use?");
  const cacheQuestion = row(inbox, "How long should cache entries live?");
  await expect(cacheQuestion).toHaveAttribute("aria-selected", "true");
  await expect(cacheQuestion).toBeFocused();
  await expect(rows(inbox).first()).toHaveAttribute("aria-selected", "false");
  await capture(inbox, "14-card-flag-opens-its-session", page);
  await closeInbox(page);
  await expect(reviewFlag).toBeFocused();
  await expect(page.locator(".console-detail")).toHaveCount(0);

  // The other ask flag does the same for its own session.
  await questionFlag.click();
  await expect(inbox).toBeVisible();
  const linterQuestion = row(inbox, "Which linter should this repo use?");
  await expect(linterQuestion).toHaveAttribute("aria-selected", "true");
  await expect(linterQuestion).toBeFocused();
  await closeInbox(page);
  await expect(questionFlag).toBeFocused();
});

test("a Board card's ask flag pressed while the Inbox is held opens on that session's first pending item once it can be read, unless a tab was picked", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const linter = await startSession(daemon, "Pick the Linter");
  const cache = await startSession(daemon, "Tune the Cache");
  await ask(daemon, linter.cwd!, "Which linter should this repo use?");
  await ask(daemon, cache.cwd!, "How long should cache entries live?");
  await askForm(daemon, cache.cwd!, "Cache layer plan", ["store", "invalidation"]);
  await expect.poll(() => asksOf(daemon, cache.id)).toBe(2);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await enablePreview(page, daemon);

  // Every snoozes read waits for the gate, so the Inbox opens over a held fold.
  let release = () => {};
  let gate = Promise.resolve();
  const hold = () => { gate = new Promise((resolve) => { release = resolve; }); };
  hold();
  await page.route("**/api/attention/snoozes", async (route) => {
    if (route.request().method() === "GET") await gate;
    // A read a reload abandoned has no request left to continue.
    await route.continue().catch(() => undefined);
  });
  const reviewFlag = page.locator("section.board-col .tile").filter({ hasText: "Tune the Cache" })
    .getByRole("button", { name: "review", exact: true });
  const inbox = inboxDialog(page);
  const cacheQuestion = row(inbox, "How long should cache entries live?");
  const linterQuestion = row(inbox, "Which linter should this repo use?");

  await useLayout(page, daemon, { layout: "board" });
  await expect(inboxMark(page)).toHaveAccessibleName("Inbox, held until your dismissals and snoozes can be read, 0 to answer");
  await reviewFlag.click();
  await expect(inbox).toContainText("Answers held");
  await expect(rows(inbox)).toHaveCount(0);
  release();
  // The open's own target wins over the top row once the fold is read, and takes focus.
  await expect(cacheQuestion).toHaveAttribute("aria-selected", "true");
  await expect(cacheQuestion).toBeFocused();
  await expect(rows(inbox).first()).toContainText("Which linter should this repo use?");
  await expect(linterQuestion).toHaveAttribute("aria-selected", "false");
  await closeInbox(page);

  // A tab picked while held is the operator's choice: the list keeps it and its top row.
  hold();
  await page.reload();
  await expect(inboxMark(page)).toHaveAccessibleName("Inbox, held until your dismissals and snoozes can be read, 0 to answer");
  await reviewFlag.click();
  await expect(inbox).toContainText("Answers held");
  await inbox.getByRole("tab", { name: /^To answer/ }).click();
  release();
  await expect(linterQuestion).toHaveAttribute("aria-selected", "true");
  await expect(cacheQuestion).toHaveAttribute("aria-selected", "false");
  await expect(inbox.getByRole("tab", { name: /^To answer/ })).toHaveAttribute("aria-selected", "true");
  await closeInbox(page);
  await page.unroute("**/api/attention/snoozes");
});

test("clicking or activating the topbar need you indicator opens the same Inbox as the Inbox control", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const linter = await startSession(daemon, "Pick the Linter");
  const cache = await startSession(daemon, "Tune the Cache");
  await ask(daemon, linter.cwd!, "Which linter should this repo use?");
  await ask(daemon, cache.cwd!, "How long should cache entries live?");

  // Legacy title bar (flag off): clicking `need you` opens the same Inbox, and it is a real
  // button alongside `to answer`. Click the visible segment first so a regression back to a
  // non-interactive readout reproduces the exact user-facing click failure before role checks.
  await page.goto(`${daemon.baseURL}/#/fleet`);
  const topbar = page.getByRole("banner");
  const needYou = needYouSeg(page);
  await expect(needYou).toBeVisible();
  const inbox = inboxDialog(page);
  await needYou.click();
  await expect(inbox).toBeVisible();
  await expect(inbox).toContainText("2 to answer");
  await expect(row(inbox, "Which linter should this repo use?")).toBeVisible();
  await expect(row(inbox, "How long should cache entries live?")).toBeVisible();
  const needYouBtn = topbar.getByRole("button", { name: "2 need you" });
  await expect(needYouBtn).toBeVisible();
  await expect(needYouBtn).toHaveAccessibleDescription("2 sessions are waiting on you. Open the inbox");
  await closeInbox(page);
  await expect(needYouBtn).toBeFocused();

  // Default title bar (`inbox-title-bar` on): `need you` opens the exact same Inbox destination
  // as the Inbox mark, via pointer click, Enter, and Space, from Fleet and from other pages.
  await enablePreview(page, daemon);
  await expect(needYouBtn).toBeVisible();
  await expect(needYouBtn).toHaveAccessibleDescription("2 sessions in Needs you across the whole fleet. Open the inbox");
  // Sessions stays a plain readout, not a button.
  await expect(topbar.getByRole("button", { name: /sessions/ })).toHaveCount(0);

  // Tabbing from the leading live/Keep-awake button skips plain readouts (`sessions`) and
  // lands directly on `need you` with keyboard focus and its tooltip.
  await topbar.locator(".pulse-link").focus();
  await page.keyboard.press("Tab");
  await expect(needYouBtn).toBeFocused();
  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await expect(page.locator(".tooltip")).toBeVisible();
    await page.screenshot({ path: join(EVIDENCE, "15-need-you-topbar-focus.png"), clip: { x: 0, y: 0, width: 1400, height: 110 } });
    console.log("CAPTURED e2e/.artifacts/inbox-title-bar/15-need-you-topbar-focus.png");
  }

  // Keyboard activation via Enter opens the Inbox on the same top row, and Escape returns focus.
  await page.keyboard.press("Enter");
  await expect(inbox).toBeVisible();
  await expect(toAnswerCount(inbox)).toHaveText("2");
  await expect(rows(inbox).first()).toHaveAttribute("aria-selected", "true");
  await expect(rows(inbox).first()).toBeFocused();
  await closeInbox(page);
  await expect(needYouBtn).toBeFocused();

  // Keyboard activation via Space opens the same Inbox, and Escape returns focus.
  await page.keyboard.press("Space");
  await expect(inbox).toBeVisible();
  await expect(toAnswerCount(inbox)).toHaveText("2");
  await expect(rows(inbox).first()).toHaveAttribute("aria-selected", "true");
  await expect(rows(inbox).first()).toBeFocused();
  await closeInbox(page);
  await expect(needYouBtn).toBeFocused();

  // Pointer click opens the exact same Inbox destination as the Inbox mark.
  await needYouBtn.click();
  await expect(inbox).toBeVisible();
  await expect(toAnswerCount(inbox)).toHaveText(String(await markTotal(page)));
  await expect(rows(inbox).first()).toContainText("Which linter should this repo use?");
  await expect(rows(inbox).first()).toHaveAttribute("aria-selected", "true");
  await expect(rows(inbox).first()).toBeFocused();
  await capture(page, "16-need-you-opens-inbox", page);
  await closeInbox(page);
  await expect(needYouBtn).toBeFocused();

  // From another page (Library), clicking `need you` opens the same Inbox over Library.
  await topbar.getByRole("navigation", { name: "Pages" }).getByRole("button", { name: /Library/ }).click();
  await expect(page).toHaveURL(/#\/library/);
  await needYouBtn.click();
  await expect(inbox).toBeVisible();
  await expect(toAnswerCount(inbox)).toHaveText("2");
  await expect(page).toHaveURL(/#\/library/);
  await closeInbox(page);
  await expect(needYouBtn).toBeFocused();
});
