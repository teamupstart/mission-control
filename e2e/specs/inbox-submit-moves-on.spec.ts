import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { Session, Task } from "../../src/shared/types.ts";
import { postCachePlan } from "../fixtures/voice-cards.ts";

/**
 * What is at stake: submitting the open row of the Attention inbox with Cmd+Enter (or Send reply)
 * never closes the inbox while anything is left in it, reports included. The selection moves to
 * the row below, wraps to the top after the last row, moves to All when the tab it was on empties,
 * and the inbox closes only once nothing at all is left.
 *
 * Real daemon, routes and SSE, the built dashboard, and the suite's fake agent: questions and
 * reports are filed on the channels the MCP tools use.
 */

const EVIDENCE = artifactsDir("inbox-submit-moves-on");

async function capture(target: Locator, name: string, page: Page): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/inbox-submit-moves-on/${name}.png`);
}

const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();

async function post(daemon: DaemonHandle, path: string, body: unknown): Promise<Response> {
  return await fetch(`${daemon.baseURL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify(body),
  });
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

async function ask(daemon: DaemonHandle, cwd: string, question: string): Promise<void> {
  const res = await post(daemon, "/mcp/reviews", { env: {}, cwd, kind: "input", title: question, body: question });
  expect(res.status, await res.clone().text()).toBe(200);
}

async function report(daemon: DaemonHandle, cwd: string, title: string): Promise<void> {
  const res = await post(daemon, "/mcp/reports", { env: {}, cwd, title, body: title + " in full." });
  expect(res.status, await res.clone().text()).toBe(200);
}

async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const toAnswer = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await toAnswer.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

const selectedRow = (list: Locator) => list.getByRole("option", { selected: true });

async function answerWithChord(page: Page, pane: Locator, text: string): Promise<void> {
  await pane.getByPlaceholder("Your answer…").fill(text);
  await page.keyboard.press("ControlOrMeta+Enter");
}

async function replyWithChord(page: Page, pane: Locator, text: string): Promise<void> {
  await pane.getByRole("textbox").first().fill(text);
  await page.keyboard.press("ControlOrMeta+Enter");
}

test("Cmd+Enter moves on to the row below, Send reply wraps to the top, and the inbox closes only when nothing is left", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const session = await idleSession(page, daemon, "Pick the linter");
  await ask(daemon, session.cwd!, "Which linter should this repo use?");
  await ask(daemon, session.cwd!, "Should CI fail on warnings?");
  await report(daemon, session.cwd!, "Dependency audit done");
  await report(daemon, session.cwd!, "Flake rate is up");

  const inbox = await openInbox(page);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const rows = list.getByRole("option");
  await expect(rows).toHaveCount(4);
  // Each row's item (the question, the report title) is its second line, under the session's name.
  const order = (await rows.locator(".inbox-split-row-item").allInnerTexts()).map((text) => text.trim());
  const [linter, warnings, firstReport, lastReport] = order as [string, string, string, string];
  expect([linter, warnings]).toEqual(["Which linter should this repo use?", "Should CI fail on warnings?"]);
  const row = (title: string) => list.getByRole("option", { name: new RegExp(title.replace(/[?.]/g, "\\$&")) });

  // The second question, answered with Cmd+Enter: the row below it opens, a report.
  await row(warnings).click();
  await answerWithChord(page, pane, "yes");
  await expect(row(warnings)).toHaveCount(0);
  await expect(inbox).toBeVisible();
  await expect(selectedRow(list)).toContainText(firstReport);
  await expect(pane.getByRole("status")).toHaveText("Done. Moved on to the next item.");
  await capture(inbox, "01-moved-on-to-report", page);

  // The last row, replied to with Send reply: the selection wraps to the top, not to the row before.
  await row(lastReport).click();
  await pane.getByRole("textbox").first().fill("thanks");
  await pane.getByRole("button", { name: "Send reply" }).click();
  await expect(row(lastReport)).toHaveCount(0);
  await expect(inbox).toBeVisible();
  await expect(selectedRow(list)).toContainText(linter);
  await capture(inbox, "02-wrapped-to-top", page);

  // The last question, with only a report left: the inbox moves on to the report.
  await answerWithChord(page, pane, "eslint");
  await expect(row(linter)).toHaveCount(0);
  await expect(inbox).toBeVisible();
  await expect(selectedRow(list)).toContainText(firstReport);
  await expect(pane.getByRole("status")).toHaveText("Done. Moved on to the next item.");

  // The last thing in the inbox, replied to with Cmd+Enter: nothing is left, so the inbox closes.
  await replyWithChord(page, pane, "noted");
  await expect(inbox).toBeHidden();
});

test("on a filtered tab in the single-column inbox, Cmd+Enter wraps within the tab, then moves to All for the report left", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 700, height: 900 });
  const session = await idleSession(page, daemon, "Pick the formatter");
  await ask(daemon, session.cwd!, "Which formatter should this repo use?");
  await ask(daemon, session.cwd!, "Should CI check formatting?");
  await report(daemon, session.cwd!, "Formatting audit done");

  const inbox = await openInbox(page);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const toAnswer = inbox.getByRole("tab", { name: /To answer/ });
  await toAnswer.click();
  await expect(toAnswer).toHaveAttribute("aria-selected", "true");
  // Stacked: the pane covers the list. Back to the list to choose the last question the tab lists.
  await pane.getByRole("button", { name: "‹ Inbox" }).click();
  await expect(list.getByRole("option")).toHaveCount(2);
  await list.getByRole("option", { name: /Should CI check formatting\?/ }).click();
  await expect(pane).toBeVisible();
  await expect(list).toBeHidden();

  // The last row on To answer wraps to that tab's top, not to the report the tab does not list.
  await answerWithChord(page, pane, "yes");
  await expect(inbox).toBeVisible();
  await expect(pane).toContainText("Which formatter should this repo use?");
  await expect(toAnswer).toHaveAttribute("aria-selected", "true");
  await expect(pane.getByRole("status")).toHaveText("Done. Moved on to the next item.");

  // The tab's last question, with a report left: the inbox switches to All and opens the report.
  await answerWithChord(page, pane, "prettier");
  await expect(inbox).toBeVisible();
  await expect(inbox.getByRole("tab", { name: /All/ })).toHaveAttribute("aria-selected", "true");
  await expect(pane).toContainText("Formatting audit done in full.");
  await expect(pane.getByRole("status")).toHaveText("Done. Moved on to the next item.");
  await capture(inbox, "03-narrow-moved-to-report", page);

  await replyWithChord(page, pane, "thanks");
  await expect(inbox).toBeHidden();
});

test("with the Inbox preview, a session-targeted open moves on from a plan submitted with Cmd+Enter to the report left, then closes", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  const flag = await page.request.put(`${daemon.baseURL}/api/feature-flags`, { data: { kind: "flag", id: "inbox-title-bar", enabled: true } });
  expect(flag.ok()).toBe(true);
  const session = await idleSession(page, daemon, "Plan the cache");
  await postCachePlan(daemon, session);
  await report(daemon, session.cwd!, "Cache benchmark done");

  // `i` in the conversation opens the Inbox on that session's pending plan.
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  await page.locator("body").click({ position: { x: 5, y: 300 } });
  await page.keyboard.press("i");
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expect(inbox).toBeVisible();
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  await expect(selectedRow(list)).toContainText("Cache layer plan");
  for (const option of ["SQLite", "TTL only", "Yes"]) await pane.getByRole("radio", { name: new RegExp(option) }).first().check();
  await page.keyboard.press("ControlOrMeta+Enter");

  await expect(list.getByRole("option", { name: /Cache layer plan/ })).toHaveCount(0);
  await expect(inbox).toBeVisible();
  await expect(selectedRow(list)).toContainText("Cache benchmark done");
  await expect(pane.getByRole("status")).toHaveText("Done. Moved on to the next item.");

  await replyWithChord(page, pane, "thanks");
  await expect(inbox).toBeHidden();
});
