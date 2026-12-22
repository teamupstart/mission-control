import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { ReportItem } from "../../src/shared/reports.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: an open report's default action in the Attention inbox is Mark read, not Send
 * reply. Mark read leads the card's controls, and Cmd+Enter from anywhere in the inbox but the
 * reply box marks the selected report read, takes it out of the list and opens the next one.
 * Cmd+Enter typed in the reply box still sends the reply while the box holds words, so a
 * half-written reply is never thrown away by the shortcut; while the box is empty it names no
 * button, so the shortcut marks the report read like anywhere else in the card.
 *
 * Real daemon, routes and SSE, the built dashboard, and the suite's fake agent: reports are posted
 * on the channel the MCP `post_report` tool uses.
 */

const EVIDENCE = artifactsDir("inbox-report-mark-read-default");

async function capture(target: Locator, name: string, page: Page): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 3000 }).catch(() => undefined);
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/inbox-report-mark-read-default/${name}.png`);
}

const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();

async function report(daemon: DaemonHandle, cwd: string, title: string): Promise<ReportItem> {
  const res = await fetch(`${daemon.baseURL}/mcp/reports`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({ env: {}, cwd, title, body: `${title} in full.` }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json() as { report: ReportItem }).report;
}

async function idleSession(page: Page, daemon: DaemonHandle, title: string): Promise<Session> {
  const created = await page.request.post(`${daemon.baseURL}/api/tasks`, { data: {
    repoRoot: daemon.repo, title, intent: title.toLowerCase(), kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
  } });
  expect(created.ok(), await created.text()).toBe(true);
  const task = await created.json() as Task;
  let session!: Session;
  await expect.poll(async () => {
    const sessions = await (await page.request.get(`${daemon.baseURL}/api/sessions`)).json() as Session[];
    session = sessions.find((s) => s.task?.id === task.id)!;
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  return session;
}

/** How the report was read (`mark-read`, `reply`, ...), or null while it is still to read. */
async function readBy(daemon: DaemonHandle, sessionId: string, id: string): Promise<string | null> {
  const res = await fetch(`${daemon.baseURL}/api/sessions/${sessionId}/reports`);
  const { reports } = await res.json() as { reports: ReportItem[] };
  return reports.find((r) => r.id === id)?.readBy ?? null;
}

async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const toRead = page.locator("button.pulse-seg", { hasText: "to read" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await toRead.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

test("Cmd+Enter marks the open report read and opens the next one, while the reply box keeps Cmd+Enter for its reply", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const title = "Audit the dependencies";
  const session = await idleSession(page, daemon, title);
  const first = await report(daemon, session.cwd!, "Dependency audit done");
  const second = await report(daemon, session.cwd!, "Flake rate is up");
  const third = await report(daemon, session.cwd!, "Bundle size regressed");
  const fourth = await report(daemon, session.cwd!, "Lockfile drifted");

  const inbox = await openInbox(page);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const row = (name: string) => list.getByRole("option", { name: new RegExp(name) });
  await expect(list.getByRole("option")).toHaveCount(4);

  // Mark read is the card's lead control: its first button after the reply box is Mark read, and
  // Send reply follows it.
  await row(first.title).click();
  const card = pane.getByRole("article", { name: `Report: ${first.title}` });
  await expect(card.getByText(`${first.title} in full.`)).toBeVisible();
  const markRead = card.getByRole("button", { name: "Mark read" });
  const sendReply = card.getByRole("button", { name: "Send reply" });
  await expect(markRead).toBeVisible();
  await expect(sendReply).toBeVisible();
  const [markBox, sendBox] = [await markRead.boundingBox(), await sendReply.boundingBox()];
  expect(markBox!.x, "Mark read sits before Send reply").toBeLessThan(sendBox!.x);
  await capture(inbox, "01-report-open", page);

  // Cmd+Enter with focus on the list row marks the report read and opens the next one.
  await expect(row(first.title)).toBeFocused();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(row(first.title)).toHaveCount(0);
  await expect.poll(() => readBy(daemon, session.id, first.id)).toBe("mark-read");
  await expect(list.getByRole("option", { selected: true })).toContainText(second.title);
  await expect(pane.getByRole("status")).toHaveText("Done. Moved on to the next item.");
  await expect(pane.getByRole("button", { name: second.title })).toHaveAttribute("aria-expanded", "true");
  await expect(pane.getByText(`${second.title} in full.`)).toBeVisible();
  await capture(inbox, "02-marked-read-moved-on", page);

  // Cmd+Enter in the EMPTY reply box marks the report read: the box names no button yet, so the
  // card's default answers, and no reply is sent.
  const box = pane.getByRole("textbox", { name: `Reply to ${title}` });
  await box.click();
  await expect(box).toBeFocused();
  await expect(box).not.toHaveAttribute("data-dialog-default-button", /.+/);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(row(second.title)).toHaveCount(0);
  await expect.poll(() => readBy(daemon, session.id, second.id)).toBe("mark-read");
  await expect(list.getByRole("option", { selected: true })).toContainText(third.title);

  // Cmd+Enter with words in the reply box sends the reply, which also marks it read and moves on.
  await box.fill("Thanks, looking now.");
  await expect(box).toHaveAttribute("data-dialog-default-button", /.+/);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(row(third.title)).toHaveCount(0);
  await expect(list.getByRole("option", { selected: true })).toContainText(fourth.title);
  await expect.poll(() => readBy(daemon, session.id, third.id)).toBe("reply");

  // The last report, marked read with Cmd+Enter from the pane: nothing is left, so the inbox closes.
  await pane.focus();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(inbox).toBeHidden();
  await expect.poll(() => readBy(daemon, session.id, fourth.id)).toBe("mark-read");
});

test("once the session has ended, Cmd+Enter in the follow-up box starts the follow-up and moves on, and marks the report read while the box is empty", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const session = await idleSession(page, daemon, "Trace the flaky test");
  const first = await report(daemon, session.cwd!, "Flaky test traced");
  const second = await report(daemon, session.cwd!, "Retry loop audited");
  const third = await report(daemon, session.cwd!, "Timeouts reviewed");
  // The session ends. It is never resumed, so each card offers a follow-up task instead of a reply.
  const completed = await page.request.post(`${daemon.baseURL}/api/tasks/${session.task!.id}/complete`, { data: { outcome: "Traced" } });
  expect(completed.ok(), await completed.text()).toBe(true);
  await expect.poll(async () => {
    const sessions = await (await page.request.get(`${daemon.baseURL}/api/sessions`)).json() as Session[];
    return sessions.some((s) => s.id === session.id && s.state !== "exited");
  }, { timeout: 60_000 }).toBe(false);

  const inbox = await openInbox(page);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const row = (name: string) => list.getByRole("option", { name: new RegExp(name) });
  await row(first.title).click();
  const card = pane.getByRole("article", { name: `Report: ${first.title}` });
  await expect(card).toContainText("never resumed");
  // Pane-scoped: the box is the same control on whichever report is open.
  const box = pane.getByRole("textbox", { name: "Instructions for the follow-up task" });
  const start = card.getByRole("button", { name: "Start a follow-up task" });
  await expect(start).toBeDisabled();
  const markBox = await card.getByRole("button", { name: "Mark read" }).boundingBox();
  expect(markBox!.x, "Mark read sits before Start a follow-up task").toBeLessThan((await start.boundingBox())!.x);

  // Cmd+Enter in the empty box: no task is filed, the report is marked read, and the next one opens.
  await box.click();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(row(first.title)).toHaveCount(0);
  await expect.poll(() => readBy(daemon, session.id, first.id)).toBe("mark-read");
  const tasksBefore = await (await page.request.get(`${daemon.baseURL}/api/tasks`)).json() as Task[];
  expect(tasksBefore.some((t) => t.title === `Follow up: ${first.title}`)).toBe(false);
  await expect(list.getByRole("option", { selected: true })).toContainText(second.title);

  // With instructions, Cmd+Enter in the box starts the follow-up, and the next report opens.
  await box.fill("Fix the race in the retry loop.");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(row(second.title)).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(() => readBy(daemon, session.id, second.id), { timeout: 30_000 }).toBe("follow-up");
  const tasks = await (await page.request.get(`${daemon.baseURL}/api/tasks`)).json() as Task[];
  const followUp = tasks.find((t) => t.title === `Follow up: ${second.title}`);
  expect(followUp?.intent.startsWith("Fix the race in the retry loop.")).toBe(true);
  await expect(list.getByRole("option", { selected: true })).toContainText(third.title);
  await expect(pane.getByRole("status")).toHaveText("Done. Moved on to the next item.");
  await expect(pane.getByRole("textbox", { name: "Instructions for the follow-up task" })).toHaveValue("");
  await capture(inbox, "03-follow-up-started-moved-on", page);
});

test("with Mark read already on its way, a reply typed afterwards cannot be sent from a report: one action only", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const session = await idleSession(page, daemon, "Audit the dependencies");
  const first = await report(daemon, session.cwd!, "Dependency audit done");
  await report(daemon, session.cwd!, "Flake rate is up");
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/api\/reports\//.test(request.url())) posts.push(new URL(request.url()).pathname);
  });
  await page.route(`**/api/reports/${first.id}/read`, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await route.continue();
  });
  const inbox = await openInbox(page);
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const box = pane.getByRole("textbox", { name: "Reply to Audit the dependencies" });
  await expect(box).toBeVisible();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(pane.getByRole("button", { name: "Mark read" })).toBeDisabled();
  await box.fill("Thanks, looking now.");
  await expect(pane.getByRole("button", { name: "Send reply" })).toBeDisabled();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => readBy(daemon, session.id, first.id)).toBe("mark-read");
  expect(posts.filter((path) => path.endsWith(`/${first.id}/read`))).toHaveLength(1);
  expect(posts.filter((path) => path.endsWith("/reply"))).toEqual([]);
});

test("with a reply already on its way from a report, Mark read cannot start behind it: one action only", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const session = await idleSession(page, daemon, "Audit the dependencies");
  const first = await report(daemon, session.cwd!, "Dependency audit done");
  await report(daemon, session.cwd!, "Flake rate is up");
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/api\/reports\//.test(request.url())) posts.push(new URL(request.url()).pathname);
  });
  await page.route(`**/api/reports/${first.id}/reply`, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await route.continue();
  });
  const inbox = await openInbox(page);
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const box = pane.getByRole("textbox", { name: "Reply to Audit the dependencies" });
  await box.fill("Thanks, looking now.");
  // Send starts first and is held; the second press and a click on Mark read both meet a disabled button.
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(pane.getByRole("button", { name: "Mark read" })).toBeDisabled();
  await page.keyboard.press("ControlOrMeta+Enter");
  await pane.getByRole("button", { name: "Mark read" }).click({ force: true }).catch(() => undefined);
  await expect.poll(() => readBy(daemon, session.id, first.id), { timeout: 30_000 }).toBe("reply");
  expect(posts.filter((path) => path.endsWith(`/${first.id}/reply`))).toHaveLength(1);
  expect(posts.filter((path) => path.endsWith(`/${first.id}/read`))).toEqual([]);
});
