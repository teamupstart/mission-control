import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: with a Reply selected in the Attention inbox, Cmd+Enter (and Ctrl+Enter) presses
 * the card's default, Mark read, exactly as the button does, and the next entry opens with focus
 * ready for the next press, so a run of Replies clears with the shortcut alone. The shortcut
 * reaches Mark read from the list row, the pane and the buttons, and from the reply box while the
 * box is empty; with words in the box it sends the reply instead. A press while a Mark read is
 * already on its way is refused, never doubled. A refused Mark read stays on the Reply and says why.
 * Under Focused Inbox a conversation of several unread Replies is one card whose default is Mark N
 * read; once one original is selected, the shortcut belongs to that original alone.
 *
 * Real daemon, routes and SSE, the built dashboard and the suite's fake agent. A Reply is seeded as
 * `ReplyManager` files it, because filing one for real is a spoken round trip through the voice
 * listener.
 */

const EVIDENCE = artifactsDir("inbox-reply-cmd-enter");

async function capture(page: Page, target: Locator, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/inbox-reply-cmd-enter/${name}.png`);
}

async function setFlag(daemon: DaemonHandle, id: string, enabled: boolean): Promise<void> {
  const res = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "flag", id, enabled }),
  });
  expect(res.ok, `${id}: ${res.status}`).toBe(true);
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

/** A filed Reply, stored as `ReplyManager` stores one; `conversationKey` groups it under Focused Inbox. */
function seedReply(daemon: DaemonHandle, session: Session, name: string, at: number, conversationKey: string | null = null): void {
  withDaemonDb(daemon, db => db.prepare(`INSERT INTO voice_replies (request_id, session_id, speaker_key, voice_id, author_name,
      author_spoken_name, task_id, repository, channel, written_text, takeaway, state, staged_at, confirmed_at, filed_at, conversation_key)
    VALUES (?, ?, ?, 'supertonic-3/F1', 'Probe session', 'Finch', ?, ?, 'voice', ?, ?, 'filed', ?, ?, ?, ?)`)
    .run(`r-${name}`, session.id, `session:${session.id}`, session.task!.id, daemon.repo, `Reply ${name} text.`, `Reply ${name} text.`, at, at, at, conversationKey));
}

const stateOf = (daemon: DaemonHandle, name: string): string | undefined => withDaemonDb(daemon, db =>
  (db.prepare("SELECT state FROM voice_replies WHERE request_id = ?").get(`r-${name}`) as { state: string } | undefined)?.state);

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

async function seeded(page: Page, daemon: DaemonHandle, names: readonly string[], conversationKey: (name: string) => string | null = () => null): Promise<Session> {
  await setFlag(daemon, "voice", true);
  await setFlag(daemon, "voice-spoken-replies", true);
  // Replies are switched off while rows are seeded, so that turning them on reads the seeded rows.
  await setFlag(daemon, "voice-inbox-replies", false);
  const session = await idleSession(page, daemon, "Probe session");
  const at = Date.now();
  names.forEach((name, index) => seedReply(daemon, session, name, at + index, conversationKey(name)));
  await setFlag(daemon, "voice-inbox-replies", true);
  return session;
}

test("Cmd+Enter and Ctrl+Enter clear a run of Replies: from the row, the pane and the empty box, never doubled, refused ones stay", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await seeded(page, daemon, ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"]);
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/api\/voice\/replies\//.test(request.url())) posts.push(new URL(request.url()).pathname.split("/replies/")[1]!);
  });

  const inbox = await openInbox(page, daemon);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const selected = list.getByRole("option", { selected: true });
  const card = (name: string) => pane.getByRole("article", { name: new RegExp(`^Reply: Reply ${name} text\\.`) });
  await expect(list.getByRole("option")).toHaveCount(6);
  await expect(selected).toContainText("Reply alpha text.");
  await expect(card("alpha").getByRole("button", { name: "Mark read" })).toHaveAttribute("data-dialog-default", "true");
  await capture(page, inbox, "01-reply-open");
  // The dashboard's to read figure counts every unread Reply: each keyboard Mark read takes one off it.
  const toReadFigure = page.locator("button.pulse-seg", { hasText: "to read" }).locator(".pulse-n");
  await expect(toReadFigure).toHaveText("6");

  // Right after opening, the shortcut marks the open Reply read and the next one opens.
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => stateOf(daemon, "alpha")).toBe("handled");
  await expect(toReadFigure).toHaveText("5");
  await expect(selected).toContainText("Reply bravo text.");
  await expect(pane.getByRole("status")).toHaveText("Done. Moved on to the next item.");
  await expect(card("bravo")).toBeVisible();
  await capture(page, inbox, "02-moved-on");

  // Ctrl+Enter is the same press, and the focus left on the pane is ready for the next one.
  await expect(pane).toBeFocused();
  await page.keyboard.press("Control+Enter");
  await expect.poll(() => stateOf(daemon, "bravo")).toBe("handled");
  await expect(selected).toContainText("Reply charlie text.");
  await expect(toReadFigure).toHaveText("4");

  // From the empty reply box: the box names no button, so the card's default answers.
  const box = card("charlie").getByRole("textbox", { name: "Reply to Finch" });
  await box.click();
  await expect(box).toBeFocused();
  // The observable symptom first: the chord marks the Reply read and the next one opens. On the
  // original build the empty box named its disabled Send reply, and nothing happened.
  await page.keyboard.press("Meta+Enter");
  await expect.poll(() => stateOf(daemon, "charlie")).toBe("handled");
  await expect(selected).toContainText("Reply delta text.");
  expect(posts.filter((post) => post.endsWith("/reply"))).toEqual([]);

  // Whitespace is empty: it is not a reply, so the shortcut still marks read.
  await card("delta").getByRole("textbox", { name: "Reply to Finch" }).fill("   ");
  await page.keyboard.press("Control+Enter");
  await expect.poll(() => stateOf(daemon, "delta")).toBe("handled");
  await expect(selected).toContainText("Reply echo text.");

  // Several quick presses on one Reply file one request: no double action, no skipped entry.
  let delayed = false;
  await page.route("**/api/voice/replies/r-echo/read", async (route) => {
    delayed = true;
    // Long enough that all three presses land while the first request is still on its way, even on a loaded host.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await route.continue();
  });
  posts.length = 0;
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => stateOf(daemon, "echo")).toBe("handled");
  expect(delayed).toBe(true);
  expect(posts.filter((post) => post === "r-echo/read")).toHaveLength(1);
  await expect(selected).toContainText("Reply foxtrot text.");
  expect(stateOf(daemon, "foxtrot")).toBe("filed");
  await page.unroute("**/api/voice/replies/r-echo/read");

  // A refused Mark read stays on the Reply, says why, and does not advance.
  let refuse = true;
  await page.route("**/api/voice/replies/r-foxtrot/read", async (route) => {
    if (!refuse) return route.continue();
    refuse = false;
    await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ ok: false, error: "This reply changed. Review it and try again." }) });
  });
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(pane.getByRole("alert")).toHaveText("This reply changed. Review it and try again.");
  // The previous press's "Moved on" line does not claim a move this press did not make.
  await expect(pane.getByText("Done. Moved on to the next item.")).toBeHidden();
  await expect(selected).toContainText("Reply foxtrot text.");
  expect(stateOf(daemon, "foxtrot")).toBe("filed");
  await capture(page, inbox, "03-refused-stays");

  // Pressed again, it is marked read, and as the last entry the inbox closes: no stale selection.
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => stateOf(daemon, "foxtrot")).toBe("handled");
  await expect(inbox).toBeHidden();
});

test("Cmd+Enter with words in the reply box sends the reply, once, and the next Reply opens", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await seeded(page, daemon, ["alpha", "bravo"]);
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/api\/voice\/replies\//.test(request.url())) posts.push(new URL(request.url()).pathname.split("/replies/")[1]!);
  });
  await page.route("**/api/voice/replies/r-alpha/reply", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.continue();
  });

  const inbox = await openInbox(page, daemon);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const box = pane.getByRole("textbox", { name: "Reply to Finch" });
  await box.fill("Rerun it on the release branch.");
  await expect(box).toHaveAttribute("data-dialog-default-button", /.+/);
  // Two presses while the send is on its way: the reply goes once, and Mark read cannot answer the second.
  await page.keyboard.press("ControlOrMeta+Enter");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => stateOf(daemon, "alpha")).toBe("handled");
  expect(posts.filter((post) => post === "r-alpha/reply")).toHaveLength(1);
  expect(posts.filter((post) => post === "r-alpha/read")).toHaveLength(0);
  await expect(list.getByRole("option", { selected: true })).toContainText("Reply bravo text.");
  expect(stateOf(daemon, "bravo")).toBe("filed");
});

test("under Focused Inbox, Cmd+Enter presses Mark N read on a conversation card, and one selected original takes the shortcut for itself", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await setFlag(daemon, "focused-inbox", true);
  await seeded(page, daemon, ["alpha", "bravo", "charlie", "delta", "echo"], (name) =>
    name === "alpha" || name === "bravo" ? "conv:first" : name === "charlie" || name === "delta" ? "conv:second" : "conv:third");

  const inbox = await openInbox(page, daemon);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const selected = list.getByRole("option", { selected: true });
  await expect(list.getByRole("option")).toHaveCount(3);

  // The first conversation: its card's default is Mark 2 read, and the shortcut presses it.
  const markAll = pane.getByRole("button", { name: "Mark 2 read" });
  await expect(markAll).toHaveAttribute("data-dialog-default", "keep-open");
  await capture(page, inbox, "04-group-card");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => [stateOf(daemon, "alpha"), stateOf(daemon, "bravo")]).toEqual(["handled", "handled"]);
  await expect(list.getByRole("option")).toHaveCount(2);
  await expect(pane.getByRole("button", { name: "Mark 2 read" })).toBeVisible();

  // The second conversation, with one original selected: that original's Mark read takes the shortcut.
  await pane.getByRole("button", { name: "Show 2 originals" }).click();
  await pane.getByRole("button", { name: /^Select reply 2 of 2/ }).click();
  await expect(pane.getByRole("button", { name: "Mark 2 read" })).not.toHaveAttribute("data-dialog-default", /.*/);
  await expect(pane.locator("[data-dialog-default]")).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => [stateOf(daemon, "charlie"), stateOf(daemon, "delta")]).toEqual(["filed", "handled"]);
  await expect(selected).toBeVisible();
});

test("Meta+Enter and Ctrl+Enter work however the Reply was selected: arrow keys, J, a click, right after opening, and in the narrow layout", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await seeded(page, daemon, ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"]);
  const inbox = await openInbox(page, daemon);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const selected = list.getByRole("option", { selected: true });
  await expect(list.getByRole("option")).toHaveCount(6);

  // Arrow keys: step down to the second Reply, and Meta+Enter marks it (not the first).
  await list.getByRole("option").first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(selected).toContainText("Reply bravo text.");
  await page.keyboard.press("Meta+Enter");
  await expect.poll(() => stateOf(daemon, "bravo")).toBe("handled");
  expect(stateOf(daemon, "alpha")).toBe("filed");
  await expect(selected).toContainText("Reply charlie text.");

  // J steps on, from the pane, and Ctrl+Enter marks the Reply it landed on.
  await pane.focus();
  await page.keyboard.press("j");
  await expect(selected).toContainText("Reply delta text.");
  await page.keyboard.press("Control+Enter");
  await expect.poll(() => stateOf(daemon, "delta")).toBe("handled");
  expect(stateOf(daemon, "charlie")).toBe("filed");

  // A click on a row, then Meta+Enter.
  await list.getByRole("option").filter({ hasText: "Reply foxtrot text." }).click();
  await page.keyboard.press("Meta+Enter");
  await expect.poll(() => stateOf(daemon, "foxtrot")).toBe("handled");

  // The narrow, single-column layout: the open Reply fills the inbox, and the chord still marks it.
  await page.setViewportSize({ width: 700, height: 900 });
  await expect(list).toBeHidden();
  await expect(pane).toBeVisible();
  await expect(selected.or(pane.getByRole("article"))).toBeVisible();
  await pane.focus();
  const open = await pane.getByRole("article").first().getAttribute("data-voice-id");
  expect(open).not.toBeNull();
  await page.keyboard.press("Meta+Enter");
  await expect.poll(() => withDaemonDb(daemon, db =>
    (db.prepare("SELECT state FROM voice_replies WHERE request_id = ?").get(open!) as { state: string }).state)).toBe("handled");
});

test("a Reply that changed under the operator is refused by the daemon: it stays selected, the reason shows, and the last press's 'Moved on' line is gone", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await seeded(page, daemon, ["alpha", "bravo", "charlie"]);
  const inbox = await openInbox(page, daemon);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const selected = list.getByRole("option", { selected: true });

  // The first press succeeds and says it moved on.
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => stateOf(daemon, "alpha")).toBe("handled");
  await expect(selected).toContainText("Reply bravo text.");
  await expect(pane.getByText("Done. Moved on to the next item.")).toBeVisible();

  // Another window clears the open Reply while this one still shows it. The real route refuses it.
  withDaemonDb(daemon, db => db.prepare("UPDATE voice_replies SET state = 'handled', handled_by = 'read' WHERE request_id = 'r-bravo'").run());
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(pane.getByRole("alert")).toHaveText("This reply is not in the inbox.");
  await expect(pane.getByText("Done. Moved on to the next item.")).toBeHidden();
  await expect(selected).toContainText("Reply bravo text.");
  expect(stateOf(daemon, "charlie")).toBe("filed");
});

test("a Focused Inbox conversation that changed since it was drawn is refused: Mark N read is rejected by the real snapshot check and nothing is marked read", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await setFlag(daemon, "focused-inbox", true);
  await seeded(page, daemon, ["alpha", "bravo"], () => "conv:first");
  const inbox = await openInbox(page, daemon);
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const markAll = pane.getByRole("button", { name: "Mark 2 read" });
  await expect(markAll).toHaveAttribute("data-dialog-default", "keep-open");

  // One of the two Replies is edited behind the dashboard, so the snapshot it captured is stale.
  withDaemonDb(daemon, db => db.prepare("UPDATE voice_replies SET written_text = 'Reply bravo text, edited.' WHERE request_id = 'r-bravo'").run());
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(pane.getByRole("alert")).toBeVisible();
  await expect(markAll).toBeVisible();
  expect([stateOf(daemon, "alpha"), stateOf(daemon, "bravo")]).toEqual(["filed", "filed"]);
});

test("with Mark read already on its way, a draft typed afterwards cannot be sent: one action only, whichever starts first", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await seeded(page, daemon, ["alpha", "bravo"]);
  const posts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/api\/voice\/replies\//.test(request.url())) posts.push(new URL(request.url()).pathname.split("/replies/")[1]!);
  });
  // Mark read starts first and is held; Send starts first (the other order) is the earlier test.
  await page.route("**/api/voice/replies/r-alpha/read", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await route.continue();
  });
  const inbox = await openInbox(page, daemon);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const box = pane.getByRole("textbox", { name: "Reply to Finch" });
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(pane.getByRole("button", { name: "Mark read" })).toBeDisabled();
  await box.fill("Now rerun it on the release branch.");
  // The words are ready to send, but Send is held while Mark read is pending, and so is the shortcut.
  await expect(pane.getByRole("button", { name: "Send reply" })).toBeDisabled();
  await expect(box).not.toHaveAttribute("data-dialog-default-button", /.+/);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => stateOf(daemon, "alpha")).toBe("handled");
  expect(posts.filter((post) => post === "r-alpha/read")).toHaveLength(1);
  expect(posts.filter((post) => post.endsWith("/reply"))).toEqual([]);
  await expect(list.getByRole("option", { selected: true })).toContainText("Reply bravo text.");
});

for (const [modifier, boxText] of [["Meta+Enter", ""], ["Control+Enter", ""], ["Meta+Enter", "   "], ["Control+Enter", "   "]] as const) {
  test(`${modifier} with the reply box focused and ${boxText === "" ? "empty" : "holding only spaces"} marks the Reply read and opens the next one`, async ({ dashboard: page, daemon }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1400, height: 900 });
    await seeded(page, daemon, ["alpha", "bravo"]);
    const inbox = await openInbox(page, daemon);
    const list = inbox.getByRole("listbox", { name: "Inbox items" });
    const box = inbox.getByRole("region", { name: "Selected item" }).getByRole("textbox", { name: "Reply to Finch" });
    await box.click();
    if (boxText) await box.fill(boxText);
    await expect(box).toBeFocused();
    await page.keyboard.press(modifier);
    await expect.poll(() => stateOf(daemon, "alpha")).toBe("handled");
    await expect(list.getByRole("option", { selected: true })).toContainText("Reply bravo text.");
    expect(stateOf(daemon, "bravo")).toBe("filed");
  });
}

test("the 'Moved on' line stays away while a refused Mark read is retried, and returns only when the retry succeeds", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await seeded(page, daemon, ["alpha", "bravo", "charlie"]);
  let refuse = true;
  await page.route("**/api/voice/replies/r-bravo/read", async (route) => {
    if (refuse) {
      refuse = false;
      return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ ok: false, error: "This reply changed. Review it and try again." }) });
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await route.continue();
  });
  const inbox = await openInbox(page, daemon);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const moved = pane.getByText("Done. Moved on to the next item.");

  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => stateOf(daemon, "alpha")).toBe("handled");
  await expect(moved).toBeVisible();

  // The refused press: the reason shows and the earlier success line is retired.
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(pane.getByRole("alert")).toHaveText("This reply changed. Review it and try again.");
  await expect(moved).toBeHidden();

  // The retry, held open: no error, no success line, until the daemon has answered.
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(pane.getByRole("button", { name: "Mark read" })).toBeDisabled();
  await expect(pane.getByRole("alert")).toHaveCount(0);
  await expect(moved).toBeHidden();
  await page.waitForTimeout(400);
  await expect(moved).toBeHidden();
  expect(stateOf(daemon, "bravo")).toBe("filed");

  // It succeeds: the next Reply opens and the line comes back for this press.
  await expect.poll(() => stateOf(daemon, "bravo")).toBe("handled");
  await expect(list.getByRole("option", { selected: true })).toContainText("Reply charlie text.");
  await expect(moved).toBeVisible();
});

test("a pending Mark N read press (a keep-open default) retires the last 'Moved on' line, and leaves the inbox open once it clears the group", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await setFlag(daemon, "focused-inbox", true);
  await seeded(page, daemon, ["alpha", "bravo", "charlie"], (name) => (name === "alpha" ? null : "conv:first"));
  await page.route("**/api/voice/replies/read-batch", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await route.continue();
  });
  const inbox = await openInbox(page, daemon);
  const pane = inbox.getByRole("region", { name: "Selected item" });
  const moved = pane.getByText("Done. Moved on to the next item.");

  // The first Reply is marked read: the group card opens and the line says so.
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect.poll(() => stateOf(daemon, "alpha")).toBe("handled");
  await expect(pane.getByRole("button", { name: "Mark 2 read" })).toBeVisible();
  await expect(moved).toBeVisible();

  // Mark 2 read is held open: its press is a newer press, so the earlier line is retired while it is pending.
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(pane.getByRole("button", { name: "Mark 2 read" })).toBeDisabled();
  await expect(moved).toBeHidden();
  expect(stateOf(daemon, "bravo")).toBe("filed");
  await expect.poll(() => [stateOf(daemon, "bravo"), stateOf(daemon, "charlie")], { timeout: 30_000 }).toEqual(["handled", "handled"]);

  // Nothing is left, and a keep-open press never closes the inbox: it stays on its all-clear line.
  await expect(inbox).toBeVisible();
  await expect(pane).toContainText("You are all clear.");
});

test("a keep-open Mark N read, clicked while another original owns Cmd+Enter, does not close the inbox through the marker an earlier submit left on the group", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1400, height: 900 });
  await setFlag(daemon, "focused-inbox", true);
  await seeded(page, daemon, ["alpha", "bravo", "charlie"], () => "conv:first");
  const inbox = await openInbox(page, daemon);
  const pane = inbox.getByRole("region", { name: "Selected item" });

  // An original is marked read through its own card (a normal submit): the group stays selected and
  // carries the submit marker, with two unread Replies left in it.
  await pane.getByRole("button", { name: "Show 3 originals" }).click();
  await pane.getByRole("button", { name: /^Select reply 1 of 3/ }).click();
  await pane.getByRole("article", { name: /Reply: Reply alpha text\./ }).getByRole("button", { name: "Mark read" }).click();
  await expect.poll(() => stateOf(daemon, "alpha")).toBe("handled");
  const markRest = pane.getByRole("button", { name: "Mark 2 read" });
  await expect(markRest).toBeVisible();
  await expect(inbox).toBeVisible();

  // Another original is selected, so it owns Cmd+Enter and the group's Mark N read is no longer the
  // default. Clicking it still clears the last of the inbox, and must not close it through the earlier marker.
  await pane.getByRole("button", { name: /^Select reply 1 of 2/ }).click();
  await expect(markRest).not.toHaveAttribute("data-dialog-default", /.*/);
  await markRest.click();
  await expect.poll(() => [stateOf(daemon, "bravo"), stateOf(daemon, "charlie")]).toEqual(["handled", "handled"]);
  await expect(inbox).toBeVisible();
  await expect(pane).toContainText("You are all clear.");
});
