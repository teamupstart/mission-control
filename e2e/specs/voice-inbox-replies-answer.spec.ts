import type { Locator, Page } from "@playwright/test";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { Session, Task } from "../../src/shared/types.ts";
import type { OpenCardsReport } from "../../src/shared/voice-answers.ts";
import { COPILOT_PROFILE_ID, startCopilot, waitForCopilotIdle } from "../fixtures/copilot.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect } from "../fixtures/test.ts";
import { beSpeaker } from "../fixtures/voice.ts";
import { api, capture as save, fileCuedTypedRequests, enable, openInbox, prepare, repliesGroup, replyState, send, setFlag, test } from "../fixtures/voice-replies.ts";

// Answering a voice Reply (`voice-inbox-replies`), Phase 4 of
// `docs/plans/spoken-replies-inbox-and-answer-length/`: a Reply is answered the way a report is.
// Send reply reaches the agent's outbox naming the Reply and removes the row at once, and the
// agent's answer files as a fresh row (R3); "reply, ..." does the same by voice on a focused Reply
// card; Start a follow-up task appears once the session has ended and follows its task; a resident
// that is not running is named in text. Real daemon, routes and SSE, the built dashboard, the fake
// Claude agent's spoken adapter probe and the supervised fixture listener.

const capture = (target: Locator, name: string) => save("voice-inbox-replies-answer", target, name);

const replyColumns = (daemon: DaemonHandle, requestId: string) => withDaemonDb(daemon, db => {
  const row = db.prepare("SELECT state, handled_by, reply_request_id, follow_up_task_id FROM voice_replies WHERE request_id = ?").get(requestId) as
    { state: string; handled_by: string | null; reply_request_id: string | null; follow_up_task_id: string | null } | undefined;
  return row ? { ...row } : null;
});

/** The operator turns the session received, as its conversation shows them. */
async function delivered(daemon: DaemonHandle, sessionId: string): Promise<string[]> {
  const transcript = await api<{ messages?: { role: string; text: string }[] }>(daemon, "/api/sessions/" + encodeURIComponent(sessionId) + "/transcript");
  return (transcript.messages ?? []).filter(message => message.role === "user").map(message => message.text);
}

/** The Reply's card, opened from its row. Replies of one agent share a title, so the row is picked by the card it opens. */
async function openReply(page: Page, requestId: string): Promise<Locator> {
  const inbox = await openInbox(page);
  const card = inbox.locator(`article[data-voice-id="${requestId}"]`);
  await expect(async () => {
    if (!(await card.isVisible())) await repliesGroup(inbox).getByRole("option").last().click({ timeout: 3000 });
    await expect(card).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 30_000 });
  await expectContentClearsBorder(inbox);
  return card;
}

test("Send reply reaches Finch's outbox naming the Reply and removes the row at once; the answer files fresh, and reply, ... answers that one (R3)", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  // These requests are typed, so their Replies file only under the scope that adds cued typed ones.
  await fileCuedTypedRequests(daemon);
  const speaker = await beSpeaker(daemon);
  try {
    const { session } = await prepare(page, daemon);
    const first = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    await expect.poll(() => replyState(daemon, first), { timeout: 30_000 }).toBe("filed");

    const card = await openReply(page, first);
    const box = card.getByRole("textbox", { name: "Reply to Finch" });
    await expect(box).toHaveAttribute("placeholder", "Reply to Finch. The message names and restates this reply");
    const sendReply = card.getByRole("button", { name: "Send reply" });
    await expect(sendReply).toBeDisabled();
    await expect(card.getByRole("button", { name: "Start a follow-up task" })).toHaveCount(0);
    await box.fill("Rerun the spoken adapter probe on the release branch.");
    await expect(sendReply).toBeEnabled();
    await capture(card, "reply-box");
    const posted = page.waitForResponse(r => r.url().endsWith("/api/voice/replies/" + encodeURIComponent(first) + "/reply"));
    await sendReply.click();
    expect((await posted).ok()).toBe(true);

    // The row leaves at once, handled by the reply, and records the request the reply became.
    await expect(card).toHaveCount(0);
    const answered = replyColumns(daemon, first)!;
    expect(answered).toMatchObject({ state: "handled", handled_by: "reply" });
    const followOn = answered.reply_request_id!;
    expect(followOn).toBeTruthy();

    // Finch receives the operator's message naming and restating the Reply, then the words.
    await expect.poll(async () => (await delivered(daemon, session.id)).find(text => text.includes("Reply to your answer, filed")) ?? null,
      { timeout: 30_000 }).toMatch(/Reply to your answer, filed just now\.\n\nYour answer:\nThe probe passed\.\n\nYour operator's reply:\nRerun the spoken adapter probe on the release branch\./u);

    // Its answer is a fresh row, in scope as the Reply it answers was. "reply, ..." with that Reply
    // card the one open presses its own Send reply. Spoken only once this window has reported the
    // card offering it, as a person says it while looking at it, and with no text field focused,
    // where the words would be dictated instead.
    await expect.poll(() => replyState(daemon, followOn), { timeout: 30_000 }).toBe("filed");
    const offered = page.waitForResponse(r => {
      if (!r.ok() || !r.url().endsWith("/api/voice/open-cards")) return false;
      const report = r.request().postDataJSON() as OpenCardsReport;
      return report.focused && report.cards.some(c => c.id === followOn && c.kind === "reply" && c.actions?.includes("reply"));
    });
    const fresh = await openReply(page, followOn);
    await expect(fresh).toContainText("The probe passed.");
    await expect(fresh).toContainText("Finch, … sends a reply.");
    await capture(fresh, "fresh-answer");
    await offered;
    const spoken = page.waitForResponse(r => r.url().endsWith("/api/voice/replies/" + encodeURIComponent(followOn) + "/reply") && r.request().method() === "POST");
    const said = await speaker.say("reply, ship the spoken adapter probe fix");
    expect(said.ok, await said.text()).toBe(true);
    expect((await spoken).ok()).toBe(true);
    await expect(fresh).toHaveCount(0);
    expect(replyColumns(daemon, followOn)).toMatchObject({ state: "handled", handled_by: "reply" });
    await expect.poll(async () => (await delivered(daemon, session.id)).some(text => text.includes("ship the spoken adapter probe fix")), { timeout: 30_000 }).toBe(true);
  } finally { await speaker.exit(); }
});

test("a voice Reply from running Copilot can be answered from the Inbox", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await enable(daemon);
  const live = await startCopilot(daemon);
  await waitForCopilotIdle(daemon, live.sessionId);

  // Start with a filed voice Reply, as when the operator opens the Inbox after speaking to Copilot.
  await setFlag(daemon, "voice-inbox-replies", false);
  const requestId = "copilot-reply";
  const now = Date.now();
  withDaemonDb(daemon, db => db.prepare(`INSERT INTO voice_replies (request_id, session_id, task_id, speaker_key,
      voice_id, author_name, author_resident_profile_id, channel, written_text, takeaway, state, staged_at, confirmed_at, filed_at)
    VALUES (?, ?, ?, ?, 'supertonic-3/F1', 'Copilot', ?, 'voice', 'The probe passed.', 'The probe passed.', 'filed', ?, ?, ?)`)
    .run(requestId, live.sessionId, live.taskId, `resident:${COPILOT_PROFILE_ID}`, COPILOT_PROFILE_ID, now, now, now));
  await setFlag(daemon, "voice-inbox-replies", true);

  const card = await openReply(page, requestId);
  const box = card.getByRole("textbox", { name: /^Reply to "?Copilot"?$/ });
  await expect(box).toBeVisible();
  await box.fill("Please summarize the remaining checks.");
  await capture(card, "copilot-reply-box");
  await card.getByRole("button", { name: "Send reply" }).click();
  await expect(card).toHaveCount(0);
  await expect.poll(() => replyColumns(daemon, requestId)).toMatchObject({ state: "handled", handled_by: "reply" });
  await expect.poll(async () => (await delivered(daemon, live.sessionId)).some(text => text.includes("Please summarize the remaining checks.")),
    { timeout: 30_000 }).toBe(true);
});

test("once Finch's session has ended its Reply offers Start a follow-up task, which follows its task; a cancel brings the Reply back", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  // These requests are typed, so their Replies file only under the scope that adds cued typed ones.
  await fileCuedTypedRequests(daemon);
  const speaker = await beSpeaker(daemon);
  try {
    const { session } = await prepare(page, daemon);
    const requestId = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    await expect.poll(() => replyState(daemon, requestId), { timeout: 30_000 }).toBe("filed");
    await api(daemon, "/api/sessions/" + encodeURIComponent(session.id) + "/kill", {});
    await expect.poll(async () => (await api<Session[]>(daemon, "/api/sessions")).some(s => s.id === session.id && s.state !== "exited"),
      { timeout: 30_000 }).toBe(false);

    let card = await openReply(page, requestId);
    await expect(card).toContainText("This session has ended and is never resumed. A follow-up task starts a new session with this reply as its context.");
    await expect(card.getByRole("textbox", { name: "Reply to Finch" })).toHaveCount(0);
    const instructions = card.getByRole("textbox", { name: "Instructions for the follow-up task" });
    const start = card.getByRole("button", { name: "Start a follow-up task" });
    await expect(start).toBeDisabled();
    await instructions.fill("Pin the clock in the retry loop.");
    await capture(card, "follow-up-offered");
    await start.click();

    // Dispatched: the Reply leaves, naming its task, and a new session runs in the recorded repository.
    await expect(card).toHaveCount(0, { timeout: 30_000 });
    await expect.poll(() => replyColumns(daemon, requestId)?.handled_by, { timeout: 30_000 }).toBe("follow-up");
    const taskId = replyColumns(daemon, requestId)!.follow_up_task_id!;
    const followUp = (await api<Task[]>(daemon, "/api/tasks")).find(t => t.id === taskId)!;
    expect(followUp.title).toBe("Follow up: The probe passed.");
    const recorded = withDaemonDb(daemon, db => (db.prepare("SELECT repository FROM voice_replies WHERE request_id = ?").get(requestId) as { repository: string }).repository);
    expect(recorded).toBeTruthy();
    expect(followUp.repoRoot).toBe(recorded);
    expect(followUp.intent.startsWith("Pin the clock in the retry loop.\n")).toBe(true);
    expect(followUp.intent).toContain("The probe passed.");
    await expect.poll(async () => {
      const live = (await api<Session[]>(daemon, "/api/sessions")).find(s => s.task?.id === taskId);
      return live ? live.id !== session.id && live.state !== "exited" : false;
    }, { timeout: 60_000 }).toBe(true);

    // Cancelled, it answers nothing: the Reply is back with the instructions box, not Retry.
    await api(daemon, `/api/tasks/${taskId}/cancel`, {});
    await expect.poll(() => replyColumns(daemon, requestId), { timeout: 30_000 }).toMatchObject({ state: "filed", follow_up_task_id: null });
    card = await openReply(page, requestId);
    await expect(card.getByRole("textbox", { name: "Instructions for the follow-up task" })).toBeVisible();
    await expect(card.getByRole("button", { name: "Start a follow-up task" })).toBeDisabled();
    await expect(card.getByRole("button", { name: "Retry" })).toHaveCount(0);
    await capture(card, "follow-up-cancelled");
  } finally { await speaker.exit(); }
});

test("a resident's Reply whose resident is not running says so in text, with no reply box and no follow-up", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await enable(daemon);
  // A Reply from a resident with no run up now. Filing one for real needs a resident to answer a
  // voice request; this seeds the row as `ReplyManager` files it, and turning the preview on lists it.
  await setFlag(daemon, "voice-inbox-replies", false);
  const now = Date.now();
  withDaemonDb(daemon, db => db.prepare(`INSERT INTO voice_replies (request_id, session_id, speaker_key, voice_id, author_name,
      author_resident_profile_id, repository, channel, written_text, takeaway, state, staged_at, confirmed_at, filed_at)
    VALUES ('resident-reply', 'sdk:watcher-gone', 'resident:watcher', 'supertonic-3/F1', 'Watcher', 'watcher', ?, 'voice',
      'The nightly migration check passed.', 'It passed.', 'filed', ?, ?, ?)`).run(daemon.repo, now, now, now));
  await setFlag(daemon, "voice-inbox-replies", true);
  await page.goto(daemon.baseURL + "/#/fleet");
  const card = await openReply(page, "resident-reply");
  await expect(card).toContainText("Watcher isn't running.");
  await expect(card).toContainText("To reply, launch it again from the Residents drawer.");
  await expect(card.getByRole("textbox")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Send reply" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Start a follow-up task" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "Mark read" })).toBeVisible();
  await capture(card, "resident-not-running");
});
