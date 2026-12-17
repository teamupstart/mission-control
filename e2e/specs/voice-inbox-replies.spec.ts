import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { Session } from "../../src/shared/types.ts";
import type { OpenCardsReport } from "../../src/shared/voice-answers.ts";
import { expect } from "../fixtures/test.ts";
import { beSpeaker } from "../fixtures/voice.ts";
import { openSpokenRepliesSection } from "../fixtures/voice-settings.ts";
import { api, capture as save, fileCuedTypedRequests, confirmed, enable, heard, openInbox, prepare, repliesGroup, replyState, send, setFlag, test } from "../fixtures/voice-replies.ts";

// Voice replies in the inbox (`voice-inbox-replies`), Phase 2 of
// `docs/plans/spoken-replies-inbox-and-answer-length/`: the reply to a voice request that was
// not fully spoken is filed under Replies, where it can be played, marked read (button or
// "{name}, mark read") and muted per agent. Real daemon, routes and SSE, the built dashboard,
// the fake Claude agent's spoken adapter probe and the supervised fixture listener, whose
// synthesizer tags each WAV with the voice and line it was asked for. Covers R1, R2 and R4.

const capture = (target: Parameters<typeof save>[1], name: string) => save("voice-inbox-replies", target, name);

test("a work reply named by the inbox cue files one Reply that Mark read clears in every window, and the settings follow in two windows (R1)", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  const speaker = await beSpeaker(daemon);
  try {
    const { settings, session, identity } = await prepare(page, daemon);

    // The Inbox replies section, in a second window that follows each change without a reload.
    await openSpokenRepliesSection(page, "Inbox replies");
    const group = settings.getByRole("tabpanel", { name: "Inbox replies" });
    await expect(group).toContainText("deletes both 7 days after filing, read or not");
    await expect(group).toContainText("recovery points keep deleted text until they rotate");
    const peer = await page.context().newPage();
    await openSpokenRepliesSection(peer, "Inbox replies", daemon.baseURL);
    const peerGroup = peer.getByRole("tabpanel", { name: "Inbox replies" });
    await group.getByLabel("When to file").selectOption("always");
    await expect(peerGroup.getByLabel("When to file")).toHaveValue("always");
    await group.getByLabel("Which requests").selectOption("all");
    await expect(peerGroup.getByLabel("Which requests")).toHaveValue("all");
    const retention = group.getByLabel("Keep replies for (days)");
    await retention.fill("3");
    await retention.press("Enter");
    await expect(peerGroup.getByLabel("Keep replies for (days)")).toHaveValue("3");
    await expect(peerGroup).toContainText("deletes both 3 days after filing");
    // Only whole days from 1 to 30 save; anything else says so and keeps the stored value.
    const storedDays = async () => (await api<{ config: { spokenReplies: { replyRetentionDays: number } } }>(daemon, "/api/voice/config")).config.spokenReplies.replyRetentionDays;
    for (const value of ["0", "31", "2.5", ""]) {
      await retention.fill(value);
      await retention.press("Enter");
      await expect(group.getByRole("alert")).toHaveText("Keep replies for a whole number of days from 1 to 30.");
      await expect(retention).toHaveValue("3");
      expect(await storedDays()).toBe(3);
    }
    for (const value of ["1", "30"]) {
      await retention.fill(value);
      await retention.press("Enter");
      await expect.poll(storedDays).toBe(Number(value));
      await expect(group.getByRole("alert")).toHaveCount(0);
      await expect(peerGroup.getByLabel("Keep replies for (days)")).toHaveValue(value);
    }
    await capture(group, "settings");
    // Back to the defaults for the rest of the test, except the scope: the request below is typed,
    // so it files only under the scope that adds typed requests that got a spoken cue.
    await group.getByLabel("When to file").selectOption("unspoken");
    await group.getByLabel("Which requests").selectOption("voice-and-cued");
    await retention.fill("7");
    await retention.press("Enter");
    await expect(peerGroup.getByLabel("Keep replies for (days)")).toHaveValue("7");
    await expect.poll(async () => (await api<{ config: { spokenReplies: Record<string, unknown> } }>(daemon, "/api/voice/config")).config.spokenReplies)
      .toMatchObject({ replyFiling: "unspoken", replyScope: "voice-and-cued", replyRetentionDays: 7 });

    // "Finch, fix CI": the completion cue names the inbox, and one Reply holds the written reply.
    const requestId = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    await expect.poll(() => heard(speaker.lastAudio), { timeout: 30_000 }).toEqual({ voice: identity.voiceId, text: "My reply is in your inbox." });
    await expect.poll(() => replyState(daemon, requestId), { timeout: 15_000 }).toBe("filed");
    const inbox = await openInbox(page);
    const replies = repliesGroup(inbox);
    await expect(replies.getByRole("option")).toHaveCount(1);
    await expect(replies.getByRole("option")).toContainText("The probe passed.");
    await replies.getByRole("option").click();
    const card = inbox.getByRole("article", { name: "Reply: The probe passed." });
    await expect(card).toContainText("Finch");
    await expect(card.getByRole("button", { name: "Play this reply" })).toBeEnabled();
    await capture(inbox, "reply-row");
    const otherInbox = await openInbox(peer);
    await expect(repliesGroup(otherInbox).getByRole("option")).toHaveCount(1);

    await card.getByRole("button", { name: "Mark read" }).click();
    await expect(repliesGroup(inbox)).toHaveCount(0);
    await expect(repliesGroup(otherInbox)).toHaveCount(0);
    expect(replyState(daemon, requestId)).toBe("handled");
    await peer.close();
  } finally { await speaker.exit(); }
});

test("on a fresh profile only spoken requests file Replies: a typed request whose cue was spoken files none, a spoken one files", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  const speaker = await beSpeaker(daemon);
  try {
    const { settings, session, identity } = await prepare(page, daemon);
    // Nothing stored for the scope: the control shows the default, spoken requests only.
    await openSpokenRepliesSection(page, "Inbox replies");
    const group = settings.getByRole("tabpanel", { name: "Inbox replies" });
    const scope = group.getByLabel("Which requests");
    await expect(scope).toHaveValue("voice");
    await expect(scope.locator("option:checked")).toHaveText("Spoken requests");
    await capture(group, "default-scope");

    // Typed: the cue is spoken, but the reply stays in the conversation and nothing files.
    const typed = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    await expect.poll(() => heard(speaker.lastAudio), { timeout: 30_000 }).toEqual({ voice: identity.voiceId, text: "My reply is in the conversation." });
    await expect.poll(() => confirmed(daemon, typed), { timeout: 15_000 }).not.toBeNull();
    expect(replyState(daemon, typed)).toBeNull();

    // Spoken: "Finch, fix CI" is in scope, so its cue names the inbox and one Reply files.
    const latest = () => withDaemonDb(daemon, db => (db.prepare(`SELECT request_id FROM operator_request_deliveries
      WHERE session_id = ? AND channel = 'voice' ORDER BY delivered_at DESC LIMIT 1`).get(session.id) as { request_id: string } | undefined)?.request_id ?? null);
    await expect.poll(() => speaker.capturing).toBe(true);
    const said = await speaker.say("Finch, fix CI for the spoken adapter probe.");
    expect((await said.json() as { accepted: boolean }).accepted).toBe(true);
    await expect.poll(latest, { timeout: 20_000 }).not.toBeNull();
    const spoken = latest()!;
    await expect.poll(() => heard(speaker.lastAudio), { timeout: 30_000 }).toEqual({ voice: identity.voiceId, text: "My reply is in your inbox." });
    await expect.poll(() => replyState(daemon, spoken), { timeout: 15_000 }).toBe("filed");
    expect(replyState(daemon, typed)).toBeNull();
    const inbox = await openInbox(page);
    const replies = repliesGroup(inbox);
    await expect(replies.getByRole("option")).toHaveCount(1);
    await expect(replies.getByRole("option")).toContainText("The probe passed.");
    await capture(inbox, "default-scope-inbox");
  } finally { await speaker.exit(); }
});

test("a complete takeaway played to the end files nothing; stopped mid-line it files, and it plays after the session exits (R2, R4)", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  // These requests are typed, so their Replies file only under the scope that adds cued typed ones.
  await fileCuedTypedRequests(daemon);
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  try {
    const { session, identity } = await prepare(page, daemon);
    const question = "Did the probe pass? This is the spoken adapter probe. Answer aloud.";

    // Played to the end: the agent attested covers, the written reply is the takeaway, nothing files.
    const complete = await send(daemon, session, question);
    await expect.poll(() => heard(speaker.lastAudio), { timeout: 30_000 }).toEqual({ voice: identity.voiceId, text: "The probe passed." });
    await expect.poll(() => speaker.playing).toBe(true);
    await speaker.end("finished");
    await expect.poll(() => confirmed(daemon, complete)).not.toBeNull();
    await expect.poll(() => withDaemonDb(daemon, db => db.prepare("SELECT 1 FROM voice_replies WHERE request_id = ?").get(complete) ?? null))
      .toBeNull();

    // Stopped mid-line: the same answer is not fully spoken, so it files.
    const before = speaker.audioCount;
    const stopped = await send(daemon, session, "Did the probe pass? This is the spoken adapter probe again. Answer aloud.");
    await expect.poll(() => speaker.audioCount, { timeout: 30_000 }).toBe(before + 1);
    await expect.poll(() => speaker.playing).toBe(true);
    await api(daemon, "/api/voice/speech/stop", {});
    await expect.poll(() => replyState(daemon, stopped), { timeout: 15_000 }).toBe("filed");
    expect(replyState(daemon, complete)).toBeNull();

    // The session ends; the Reply still opens and Play speaks the stored version in Finch's voice.
    await api(daemon, "/api/sessions/" + encodeURIComponent(session.id) + "/kill", {});
    await expect.poll(async () => (await api<Session[]>(daemon, "/api/sessions")).some(s => s.id === session.id && s.state !== "exited"),
      { timeout: 30_000 }).toBe(false);
    const inbox = await openInbox(page);
    const replies = repliesGroup(inbox);
    await expect(replies.getByRole("option")).toHaveCount(1);
    await replies.getByRole("option").click();
    const card = inbox.getByRole("article", { name: "Reply: The probe passed." });
    const play = card.getByRole("button", { name: "Play this reply" });
    await expect(play).toBeEnabled();
    const played = speaker.audioCount;
    await play.click();
    await expect.poll(() => speaker.audioCount, { timeout: 30_000 }).toBe(played + 1);
    expect(heard(speaker.lastAudio)).toEqual({ voice: identity.voiceId, text: "The probe passed." });
    const stop = card.getByRole("button", { name: "Stop playing this reply" });
    await expect(stop).toBeVisible();
    await capture(card, "playing-after-exit");
    await stop.click();
    await expect(card.getByRole("button", { name: "Play this reply" })).toBeVisible({ timeout: 15_000 });
    // Playing never clears a Reply.
    expect(replyState(daemon, stopped)).toBe("filed");
  } finally { await speaker.exit(); }
});

test("muting an agent's Replies hides them until Unmute, the flag hides the section in a second window, and voice marks the open Reply read", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  // These requests are typed, so their Replies file only under the scope that adds cued typed ones.
  await fileCuedTypedRequests(daemon);
  const speaker = await beSpeaker(daemon);
  try {
    const { settings, session } = await prepare(page, daemon);
    const first = await send(daemon, session, "Fix CI for the spoken adapter probe.");
    await expect.poll(() => replyState(daemon, first), { timeout: 30_000 }).toBe("filed");

    // A refused Mark read and an unavailable Play each say why on the card, and nothing changes.
    await page.route("**/api/voice/replies/*/play", route => route.request().method() === "GET"
      ? route.fulfill({ json: { unavailable: "A call is in progress." } }) : route.continue());
    await page.route("**/api/voice/replies/*/read", route => route.fulfill({ status: 409, json: { error: "This reply is not in the inbox." } }));
    let inbox = await openInbox(page);
    await repliesGroup(inbox).getByRole("option").click();
    const refusing = inbox.getByRole("article", { name: "Reply: The probe passed." });
    await expect(refusing.getByRole("button", { name: "Play this reply" })).toBeDisabled();
    await expect(refusing).toContainText("A call is in progress.");
    await refusing.getByRole("button", { name: "Mark read" }).click();
    await expect(refusing.getByRole("alert")).toHaveText("This reply is not in the inbox.");
    expect(replyState(daemon, first)).toBe("filed");
    await capture(refusing, "refused-and-unavailable");
    await page.unroute("**/api/voice/replies/*/play");
    await page.unroute("**/api/voice/replies/*/read");

    // Mute from the card: the row leaves without being read, and Settings lists the agent.
    await inbox.getByRole("button", { name: "Mute Finch's replies" }).click();
    await expect(repliesGroup(inbox)).toHaveCount(0);
    expect(replyState(daemon, first)).toBe("filed");
    await page.keyboard.press("Escape");
    await openSpokenRepliesSection(page, "Inbox replies", daemon.baseURL);
    const muted = settings.getByRole("list", { name: "Muted replies" });
    await expect(muted).toContainText("Finch");
    await capture(settings.getByRole("tabpanel", { name: "Inbox replies" }), "muted-replies");
    await muted.getByRole("button", { name: "Unmute Finch's replies" }).click();
    await expect(muted).toHaveCount(0);

    // "Finch, mark read" presses the open Reply card's own Mark read. Spoken only once this window has
    // reported the card and its offered action, as a person says it while looking at it.
    const offered = page.waitForResponse(r => {
      if (!r.ok() || !r.url().endsWith("/api/voice/open-cards")) return false;
      const report = r.request().postDataJSON() as OpenCardsReport;
      return report.focused && report.cards.some(c => c.id === first && c.kind === "reply" && c.actions?.includes("mark-read"));
    });
    inbox = await openInbox(page);
    await repliesGroup(inbox).getByRole("option").click();
    const card = inbox.getByRole("article", { name: "Reply: The probe passed." });
    await expect(card).toContainText("Finch, mark read");
    await offered;
    // The card's own button sends this request from this window; the closed-inbox path would not.
    const read = page.waitForResponse(r => r.url().endsWith("/api/voice/replies/" + encodeURIComponent(first) + "/read") && r.request().method() === "POST");
    const said = await speaker.say("Finch, mark read");
    expect(said.ok, await said.text()).toBe(true);
    expect((await read).ok()).toBe(true);
    await expect(repliesGroup(inbox)).toHaveCount(0);
    expect(replyState(daemon, first)).toBe("handled");
    expect(withDaemonDb(daemon, db =>
      (db.prepare("SELECT handled_by FROM voice_replies WHERE request_id = ?").get(first) as { handled_by: string }).handled_by)).toBe("read");
    await page.keyboard.press("Escape");

    // The flag off hides the section in another window, and on again brings the same Reply back.
    const second = await send(daemon, session, "Fix CI for the spoken adapter probe again.");
    await expect.poll(() => replyState(daemon, second), { timeout: 30_000 }).toBe("filed");
    const peer = await page.context().newPage();
    await peer.goto(daemon.baseURL + "/#/fleet");
    const peerInbox = await openInbox(peer);
    await expect(repliesGroup(peerInbox).getByRole("option")).toHaveCount(1);
    await setFlag(daemon, "voice-inbox-replies", false);
    await expect(repliesGroup(peerInbox)).toHaveCount(0);
    await setFlag(daemon, "voice-inbox-replies", true);
    await expect(repliesGroup(peerInbox).getByRole("option")).toHaveCount(1);
    expect(replyState(daemon, second), "turning the flag off and on files and clears nothing").toBe("filed");
    await peer.close();
  } finally { await speaker.exit(); }
});
