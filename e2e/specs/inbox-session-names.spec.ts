import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { ReportItem } from "../../src/shared/reports.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: every row of the Attention inbox names the session it came from, so a Reply or
 * a Report says which piece of work it is about and not only which agent sent it. A list row leads
 * with the call sign chip and the session's name, with the item's own title on the line below; the
 * open item's header puts the session's name on line one and "call sign · time · kind" on line two.
 * A long name is cut short in the row, whole on hover, and wraps in full in the header. A session
 * with no name of its own shows its call sign alone. Rows that follow one from the same session
 * mute the repeated name. Voice off takes the call signs away and leaves the names. A Reply or a
 * Report is answered from a composer docked at the foot of the pane, where Mark read stays the
 * primary action until something is typed.
 *
 * Real daemon, routes and SSE, the built dashboard and the suite's fake agent. Reports are posted
 * on the channel the MCP `post_report` tool uses; a Reply is seeded as `ReplyManager` files it,
 * because filing one for real is a spoken round trip through the voice listener.
 */

const EVIDENCE = artifactsDir("inbox-session-names");
const SESSION_NAME = "Tidy the release notes";
const LONG_NAME = "Reconcile the nightly migration check with the staging schema snapshot before the quarterly release freeze begins";

async function capture(page: Page, target: Locator, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/inbox-session-names/${name}.png`);
}

async function setFlag(daemon: DaemonHandle, id: string, enabled: boolean): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "flag", id, enabled }),
  });
  expect(res.ok, `${id}: ${res.status}`).toBe(true);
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

/** A Claude session for a task with this title and call sign, idle and ready to be written to. */
async function idleSession(page: Page, daemon: DaemonHandle, title: string, callSign: string): Promise<Session> {
  const created = await page.request.post(`${daemon.baseURL}/api/tasks`, { data: {
    repoRoot: daemon.repo, title, intent: title.toLowerCase(), kind: "ship", agent: "claude", runtime: "sdk", workflowId: null, callSign,
  } });
  expect(created.ok(), await created.text()).toBe(true);
  const task = await created.json() as Task;
  let session!: Session;
  await expect.poll(async () => {
    const sessions = await (await page.request.get(`${daemon.baseURL}/api/sessions`)).json() as Session[];
    session = sessions.find((s) => s.task?.id === task.id)!;
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  expect(session.task?.callSign).toBe(callSign);
  return session;
}

/** A filed Reply, stored as `ReplyManager` stores one: the session's name and the call sign it was spoken under. */
function seedReply(daemon: DaemonHandle, row: { id: string; sessionId: string; taskId: string | null; name: string | null; callSign: string; text: string; at: number }) {
  withDaemonDb(daemon, db => db.prepare(`INSERT INTO voice_replies (request_id, session_id, speaker_key, voice_id, author_name,
      author_spoken_name, task_id, repository, channel, written_text, takeaway, state, staged_at, confirmed_at, filed_at)
    VALUES (?, ?, ?, 'supertonic-3/F1', ?, ?, ?, ?, 'voice', ?, ?, 'filed', ?, ?, ?)`)
    .run(row.id, row.sessionId, `session:${row.sessionId}`, row.name, row.callSign, row.taskId, daemon.repo, row.text, row.text, row.at, row.at, row.at));
}

async function openInbox(page: Page, daemon: DaemonHandle): Promise<Locator> {
  await page.goto(daemon.baseURL + "/#/fleet");
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const toRead = page.locator("button.pulse-seg", { hasText: "to read" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await toRead.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

const truncated = (el: Locator) => el.evaluate((node) => node.scrollWidth > node.clientWidth);

test("Replies and Reports name their session beside the call sign, in the row and in the open item's header", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await setFlag(daemon, "voice", true);
  await setFlag(daemon, "voice-spoken-replies", true);
  // Replies are on by default. They are switched off while rows are seeded below, so that turning
  // them on reads the seeded rows.
  await setFlag(daemon, "voice-inbox-replies", false);

  const session = await idleSession(page, daemon, SESSION_NAME, "Kestrel");
  await report(daemon, session.cwd!, "Release notes tidied");
  await report(daemon, session.cwd!, "Changelog links fixed");
  const at = Date.now();
  seedReply(daemon, { id: "reply-kestrel", sessionId: session.id, taskId: session.task!.id, name: SESSION_NAME, callSign: "Kestrel", text: "The release notes are tidy.", at });
  // A Reply from a session that has gone, filed with no name of its own: its call sign names it.
  seedReply(daemon, { id: "reply-untitled", sessionId: "sdk:gone-untitled", taskId: null, name: null, callSign: "Wren", text: "The cache is warm.", at: at + 1 });
  // Turning the Replies preview on reads the filed rows, as it does for ones `ReplyManager` filed.
  await setFlag(daemon, "voice-inbox-replies", true);

  const inbox = await openInbox(page, daemon);
  await expectContentClearsBorder(inbox);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });

  // The report rows: the call sign chip, then the session's name; the report's title on line two.
  const reportRow = list.getByRole("option").filter({ hasText: "Release notes tidied" });
  const subject = reportRow.locator(".inbox-split-row-subject");
  await expect(subject.locator(".cs-mark.cs-chip")).toHaveText('Call sign "Kestrel"');
  await expect(subject.locator(".inbox-subject-name")).toHaveText(SESSION_NAME);
  await expect(reportRow.locator(".inbox-split-row-title")).toContainText("Release notes tidied");
  // The second report from the same session follows the first, and mutes the repeated name.
  const rows = list.getByRole("option").filter({ hasText: /Release notes tidied|Changelog links fixed/ });
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toHaveClass(/is-follow-on/);
  await expect(rows.nth(0)).not.toHaveClass(/is-follow-on/);
  await capture(page, list, "rows-session-name-and-call-sign");

  // The open report: the session's name on line one, the call sign first on line two, and an
  // accessible name that carries both.
  await reportRow.click();
  const card = pane.getByRole("article", { name: `Report: Release notes tidied, from ${SESSION_NAME}, call sign Kestrel` });
  await expect(card).toBeVisible();
  const head = card.locator(".inbox-head");
  await expect(head.locator(".inbox-head-name")).toHaveText(SESSION_NAME);
  const inline = head.locator(".inbox-head-facts > .cs-mark.cs-inline");
  await expect(inline).toHaveText('Call sign "Kestrel"');
  expect(await inline.evaluate((el) => el.parentElement?.firstElementChild === el)).toBe(true);
  await expect(head.locator(".inbox-head-facts")).toContainText("Report");

  // The docked composer: Mark read leads until a reply is typed, then sending does.
  const markRead = card.getByRole("button", { name: "Mark read" });
  const sendReply = card.getByRole("button", { name: "Send reply" });
  await expect(markRead).toHaveClass(/btn-primary/);
  await expect(sendReply).not.toHaveClass(/btn-primary/);
  const box = card.getByRole("textbox", { name: /^Reply to / });
  await box.fill("Link the migration guide too.");
  await expect(sendReply).toHaveClass(/btn-primary/);
  await expect(markRead).not.toHaveClass(/btn-primary/);
  const composer = card.locator(".inbox-composer");
  const [composerBox, paneBox] = [await composer.boundingBox(), await pane.boundingBox()];
  expect(composerBox!.y + composerBox!.height).toBeLessThanOrEqual(paneBox!.y + paneBox!.height + 1);
  await capture(page, pane, "report-pane-header-and-composer");
  await box.fill("");
  await expect(markRead).toHaveClass(/btn-primary/);

  // The Reply from the same session reads the same way.
  const replies = list.getByRole("group", { name: "Replies" });
  const replyRow = replies.getByRole("option").filter({ hasText: SESSION_NAME });
  await expect(replyRow.locator(".inbox-split-row-subject .cs-mark.cs-chip")).toHaveText('Call sign "Kestrel"');
  await replyRow.click();
  const reply = pane.locator('article[data-voice-id="reply-kestrel"]');
  await expect(reply).toHaveAttribute("aria-label", new RegExp(`^Reply: .*, from ${SESSION_NAME}, call sign Kestrel$`));
  await expect(reply.locator(".inbox-head-name")).toHaveText(SESSION_NAME);
  await expect(reply.locator(".inbox-head-facts > .cs-mark.cs-inline")).toHaveText('Call sign "Kestrel"');
  // Replies reply the way Reports do: Mark read leads until a reply is typed, then sending does.
  const replyMarkRead = reply.getByRole("button", { name: "Mark read" });
  const replySend = reply.getByRole("button", { name: "Send reply" });
  await expect(replyMarkRead).toHaveClass(/btn-primary/);
  await expect(replySend).not.toHaveClass(/btn-primary/);
  const replyBox = reply.getByRole("textbox", { name: /^Reply to / });
  await replyBox.fill("Add the upgrade notes as well.");
  await expect(replySend).toHaveClass(/btn-primary/);
  await expect(replyMarkRead).not.toHaveClass(/btn-primary/);
  await capture(page, pane, "reply-composer-drafting");
  await replyBox.fill("");
  await expect(replyMarkRead).toHaveClass(/btn-primary/);
  await expect(replySend).not.toHaveClass(/btn-primary/);
  await capture(page, pane, "reply-pane-header");

  // The untitled Reply: the call sign alone, in the row and in the header.
  const untitledRow = replies.getByRole("option").filter({ hasText: "Wren" });
  await expect(untitledRow.locator(".cs-mark.cs-chip")).toHaveText('Call sign "Wren"');
  // Drawn whole, not only present: with no name beside it the chip once collapsed to its quote.
  expect(await truncated(untitledRow.locator(".cs-mark.cs-chip"))).toBe(false);
  expect((await untitledRow.locator(".cs-mark.cs-chip").boundingBox())!.width).toBeGreaterThan(40);
  await expect(untitledRow.locator(".inbox-subject-name")).toHaveCount(0);
  await untitledRow.click();
  const untitled = pane.locator('article[data-voice-id="reply-untitled"]');
  await expect(untitled).toHaveAttribute("aria-label", /, from call sign Wren$/);
  await expect(untitled.locator(".inbox-head-name.inbox-head-callsign")).toHaveText("Wren");
  await expect(untitled.locator(".inbox-head-facts .cs-mark")).toHaveCount(0);
  await capture(page, pane, "untitled-reply-header");

  // Voice off: Replies leave with voice, the report rows keep the session's name and lose the chip.
  await setFlag(daemon, "voice", false);
  await expect(replies).toHaveCount(0);
  await expect(subject.locator(".cs-mark")).toHaveCount(0);
  await expect(subject.locator(".inbox-subject-name")).toHaveText(SESSION_NAME);
  await reportRow.click();
  const quiet = pane.getByRole("article", { name: `Report: Release notes tidied, from ${SESSION_NAME}` });
  await expect(quiet.locator(".inbox-head-name")).toHaveText(SESSION_NAME);
  await expect(quiet.locator(".inbox-head-facts .cs-mark")).toHaveCount(0);
  await capture(page, inbox, "voice-off");
});

test("a long session name is cut short in the row with the whole name on hover, and wraps in full in the header, at wide and narrow widths", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await setFlag(daemon, "voice", true);
  const session = await idleSession(page, daemon, LONG_NAME, "Osprey");
  await report(daemon, session.cwd!, "Schema snapshot reconciled");

  const inbox = await openInbox(page, daemon);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const row = list.getByRole("option").filter({ hasText: "Schema snapshot reconciled" });
  const name = row.locator(".inbox-subject-name");
  expect(await truncated(name)).toBe(true);
  // Hovering the cut-short name shows the whole of it, in the shared tooltip.
  await name.hover();
  const whole = page.locator(".tooltip").filter({ hasText: LONG_NAME });
  await expect(whole).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(whole).toHaveCount(0);
  // Only the name gives way on the second line too: the report's kind stays whole after it.
  await expect(row.locator(".inbox-split-row-kind")).toHaveText(" · Report");
  expect(await truncated(row.locator(".inbox-split-row-kind"))).toBe(false);
  // The chip stays whole while the name gives way.
  const chip = row.locator(".cs-mark.cs-chip");
  await expect(chip).toHaveText('Call sign "Osprey"');
  expect(await truncated(chip)).toBe(false);

  await row.click();
  const head = pane.locator(".inbox-head").first();
  const full = head.locator(".inbox-head-name");
  await expect(full).toHaveText(LONG_NAME);
  expect(await truncated(full)).toBe(false);
  await capture(page, inbox, "long-name-wide");

  // Narrow: the list and the pane stack. The header still wraps the whole name inside the card,
  // with the call sign beneath it.
  await page.setViewportSize({ width: 480, height: 1000 });
  await expect(full).toBeVisible();
  expect(await truncated(full)).toBe(false);
  const [headBox, nameBox, signBox] = [await head.boundingBox(), await full.boundingBox(), await head.locator(".cs-mark.cs-inline").boundingBox()];
  expect(nameBox!.x + nameBox!.width).toBeLessThanOrEqual(headBox!.x + headBox!.width + 1);
  expect(signBox!.y).toBeGreaterThanOrEqual(nameBox!.y + nameBox!.height - 1);
  await capture(page, head, "long-name-narrow-header");
});
