import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { VoiceInboxEvent } from "../src/shared/voice-answers.ts";
import type { VoiceReplyItem } from "../src/shared/voice-replies.ts";
import { act, app, applyFeatureFlagIntent, cards, pending, post, queued, registry, replies, reports, say } from "./helpers/voice-http.ts";
import { mockCaptureClock, put } from "./helpers/voice-question.ts";

// The Replies routes and "{name}, mark read" on a Reply (`voice-inbox-replies`), over the daemon's
// real router and owners. A filed Reply is seeded as `ReplyManager` stores one, so these tests
// exercise reading, marking read, muting and voice resolution rather than filing.

const { openDb } = await import("../src/server/db.ts");

function enableReplies(t: TestContext) {
  for (const id of ["voice-spoken-replies", "voice-inbox-replies"] as const) applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
  t.after(() => {
    for (const id of ["voice-inbox-replies", "voice-spoken-replies"] as const) applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
    openDb().exec("DELETE FROM voice_replies; DELETE FROM reply_mutes");
  });
}

/** A Reply as the owner files one: Steve's, for one voice request. */
function seed(id: string, sessionId = "sdk:Steve", filedAt = Date.now()) {
  openDb().prepare(`INSERT INTO voice_replies (request_id, session_id, speaker_key, voice_id, author_name, channel, written_text,
    takeaway, state, staged_at, confirmed_at, filed_at) VALUES (?, ?, ?, 'supertonic-3/F1', ?, 'voice', 'CI passed on the branch.',
    'CI passed.', 'filed', ?, ?, ?)`).run(id, sessionId, "session:" + sessionId, sessionId.slice(4), filedAt, filedAt, filedAt);
}

const get = async (path: string) => app.request(path, { headers: { host: "localhost" } });
const del = async (path: string) => app.request(path, { method: "DELETE", headers: { host: "localhost" } });
const listed = async () => ((await (await get("/api/voice/replies")).json()) as { replies: VoiceReplyItem[] }).replies.map(reply => reply.id);

test("every Replies route answers 404 while the feature is off, and reads, mutes and marks read while it is on", async t => {
  // Replies are on by default: the off half is an operator who switched them off.
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: false });
  seed("off-request");
  for (const [method, path] of [["GET", "/api/voice/replies"], ["POST", "/api/voice/replies/off-request/read"],
    ["POST", "/api/voice/replies/off-request/play"], ["GET", "/api/voice/replies/mutes"],
    ["POST", "/api/voice/replies/off-request/reply"], ["POST", "/api/voice/replies/off-request/follow-up"]] as const) {
    const response = method === "GET" ? await get(path) : await post(path);
    assert.equal(response.status, 404, path);
  }
  openDb().exec("DELETE FROM voice_replies");
  enableReplies(t);
  seed("on-request");
  assert.deepEqual(await listed(), ["on-request"]);
  assert.equal((await post("/api/voice/replies/mutes", { sourceKey: "session:sdk:Steve" })).status, 200);
  assert.deepEqual(registry.snapshot().replyMutes?.map(mute => mute.sourceKey), ["session:sdk:Steve"]);
  assert.equal((await post("/api/voice/replies/mutes", { sourceKey: "not a key" })).status, 400);
  assert.equal((await del("/api/voice/replies/mutes/" + encodeURIComponent("session:sdk:Steve"))).status, 200);
  assert.equal((await del("/api/voice/replies/mutes/" + encodeURIComponent("session:sdk:Steve"))).status, 404);
  const unavailable = await (await get("/api/voice/replies/on-request/play")).json() as { unavailable: string | null };
  assert.equal(typeof unavailable.unavailable, "string", "a disabled Play says why");
  assert.equal((await post("/api/voice/replies/on-request/read")).status, 200);
  assert.equal((await post("/api/voice/replies/on-request/read")).status, 404);
  assert.deepEqual(await listed(), []);
});

test("a page on another site cannot play, read or mute Replies; the dashboard and the daemon itself can", async t => {
  enableReplies(t);
  seed("cross-origin");
  const send = (method: string, path: string, origin?: string, body?: unknown) => app.request(path, { method,
    headers: { host: "localhost", ...(origin && { origin }), ...(body !== undefined && { "content-type": "application/json" }) },
    ...(body !== undefined && { body: JSON.stringify(body) }) });
  for (const origin of ["https://evil.example", "http://evil.example", "null"]) {
    for (const [method, path, body] of [["POST", "/api/voice/replies/cross-origin/read"], ["POST", "/api/voice/replies/cross-origin/play"],
      ["POST", "/api/voice/replies/mutes", { sourceKey: "session:sdk:Steve" }],
      ["DELETE", "/api/voice/replies/mutes/" + encodeURIComponent("session:sdk:Steve")]] as const) {
      assert.equal((await send(method, path, origin, body)).status, 403, `${origin} ${method} ${path}`);
    }
  }
  assert.ok(replies.get("cross-origin"), "nothing was read");
  assert.deepEqual(replies.listMutes(), []);
  assert.equal((await send("POST", "/api/voice/replies/cross-origin/read", "http://127.0.0.1:4100")).status, 200, "a loopback dashboard");
  seed("internal");
  assert.equal((await send("POST", "/api/voice/replies/internal/read")).status, 200, "the daemon's own body-less call");
});

test("{name}, mark read reads the agent's only Reply with the inbox closed, and refuses beside a report", async t => {
  mockCaptureClock(t);
  enableReplies(t);
  seed("sole-reply");
  await say("Steve, mark read", "reply-closed-inbox");
  assert.equal((await act("reply-closed-inbox", "send-now")).status, 200);
  assert.equal(replies.get("sole-reply"), null, "marked read");
  assert.equal((openDb().prepare("SELECT handled_by FROM voice_replies WHERE request_id = 'sole-reply'").get() as { handled_by: string }).handled_by, "read");
  // Two unread items for one agent: the open card decides, and with none open nothing is read.
  seed("second-reply");
  const steve = registry.getSession("sdk:Steve")!;
  const report = await reports.post(steve, { title: "Status", body: "Working." });
  t.after(() => reports.markRead(report.id, "mark-read"));
  await say("Steve, mark read");
  assert.equal(cards.at(-1)?.detail, "Open the report first.");
  reports.markRead(report.id, "mark-read");
  seed("third-reply");
  await say("Steve, mark read");
  assert.equal(cards.at(-1)?.detail, "Open the reply first.");
  assert.ok(replies.get("second-reply") && replies.get("third-reply"));
});

test("{name}, mark read neither reads nor names a muted agent's hidden Reply", async t => {
  mockCaptureClock(t);
  enableReplies(t);
  seed("muted-reply");
  assert.equal((await post("/api/voice/replies/mutes", { sourceKey: "session:sdk:Steve" })).status, 200);
  assert.deepEqual(replies.listedFor("session:sdk:Steve"), []);
  await say("Steve, mark read");
  assert.equal(cards.at(-1)?.detail, "Open the report first.", "the notice never points at a Reply the inbox hides");
  assert.ok(replies.get("muted-reply"), "nothing marked read");
  assert.equal((await del("/api/voice/replies/mutes/" + encodeURIComponent("session:sdk:Steve"))).status, 200);
  assert.deepEqual(replies.listedFor("session:sdk:Steve").map(reply => reply.id), ["muted-reply"]);
});

test("{name}, mark read presses the open Reply card's own button", async t => {
  mockCaptureClock(t);
  enableReplies(t);
  seed("drawn-reply");
  seed("other-reply");
  const windowId = "reply-inbox";
  t.after(registry.voiceRouter!.openCards.connect(windowId));
  const actions: Extract<VoiceInboxEvent, { type: "voice_inbox_action" }>[] = [];
  t.after(registry.subscribe(event => { if (event.type === "voice_inbox_action") actions.push(event); }));
  await put("/api/voice/open-cards", { windowId, focused: true, cards: [
    { kind: "reply", id: "drawn-reply", sessionId: "sdk:Steve", focused: true, actions: ["mark-read"] },
  ] });
  await say("Steve, mark read");
  t.mock.timers.tick(1000);
  assert.equal(actions.length, 1);
  assert.equal(actions[0]!.kind, "reply");
  assert.equal(actions[0]!.cardId, "drawn-reply");
  assert.equal(actions[0]!.action, "mark-read");
  assert.ok(replies.get("drawn-reply"), "the write belongs to the button's click");
});

test("Send reply queues the restated Reply in the agent's outbox as an operator request, and the Reply leaves at once", async t => {
  enableReplies(t);
  seed("answered");
  const removed: string[] = [];
  t.after(registry.subscribe(event => { if (event.type === "voice_reply_remove") removed.push(event.id); }));
  const before = queued("Steve").length;
  const response = await post("/api/voice/replies/answered/reply", { text: "Ship it after the retry." });
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json() as { reply: VoiceReplyItem; sessionId: string; pendingTurn: { id: string } };
  assert.equal(body.sessionId, "sdk:Steve");
  // The session is busy taking nothing here, so the message waits in its outbox: the Reply is handled all the same.
  assert.equal(queued("Steve").length, before + 1);
  assert.match(queued("Steve").at(-1)!, /^Reply to your answer, filed just now\.\n\nYour answer:\nCI passed on the branch\.\n\nYour operator's reply:\nShip it after the retry\.$/u);
  const turn = openDb().prepare("SELECT operator_session_id FROM pending_turns WHERE id = ?").get(body.pendingTurn.id) as { operator_session_id: string | null };
  assert.equal(turn.operator_session_id, "sdk:Steve", "an operator request, whose answer is tracked and can file");
  const row = openDb().prepare("SELECT state, handled_by, reply_request_id FROM voice_replies WHERE request_id = 'answered'").get() as Record<string, unknown>;
  assert.deepEqual({ ...row }, { state: "handled", handled_by: "reply", reply_request_id: body.pendingTurn.id });
  assert.deepEqual(removed, ["answered"]);
  assert.deepEqual(await listed(), []);

  assert.equal((await post("/api/voice/replies/answered/reply", { text: "Again" })).status, 409, "a handled Reply is refused");
  seed("bodies");
  assert.equal((await post("/api/voice/replies/bodies/reply", { text: "  " })).status, 400, "words are required");
  const agent = await app.request("/api/voice/replies/bodies/reply", { method: "POST",
    headers: { host: "localhost", "content-type": "application/json", "x-mission-operation-actor": "agent" }, body: JSON.stringify({ text: "Hi" }) });
  assert.equal(agent.status, 403, "an agent never replies as the operator");
  assert.equal(queued("Steve").length, before + 1, "nothing else was sent");
  assert.ok(replies.get("bodies"));
});

test("reply, ... and {name}, follow up, ... press a focused Reply card's own reply and follow-up controls", async t => {
  mockCaptureClock(t);
  enableReplies(t);
  seed("live-reply");
  seed("ended-reply");
  const windowId = "reply-answers";
  t.after(registry.voiceRouter!.openCards.connect(windowId));
  const actions: Array<[string, string, string]> = [];
  t.after(registry.subscribe(event => { if (event.type === "voice_inbox_action") actions.push([event.cardId, event.action, event.text]); }));
  const speak = async (words: string) => {
    await say(words);
    t.mock.timers.tick(1000);
    return actions.splice(0);
  };
  await put("/api/voice/open-cards", { windowId, focused: true, cards: [
    { kind: "reply", id: "live-reply", sessionId: "sdk:Steve", focused: true, actions: ["mark-read", "reply"] },
  ] });
  assert.deepEqual(await speak("reply, ship it after the retry"), [["live-reply", "reply", "ship it after the retry"]]);
  assert.deepEqual(await speak("Steve, ship it after the retry"), [["live-reply", "reply", "ship it after the retry"]]);
  await put("/api/voice/open-cards", { windowId, focused: true, cards: [
    { kind: "reply", id: "ended-reply", sessionId: "sdk:Steve", focused: true, actions: ["mark-read", "follow-up"] },
  ] });
  assert.deepEqual(await speak("Steve, follow up, pin the clock"), [["ended-reply", "follow-up", "pin the clock"]]);
  assert.deepEqual(await speak("reply, pin the clock"), [["ended-reply", "follow-up", "pin the clock"]]);
  assert.ok(replies.get("live-reply") && replies.get("ended-reply"), "every write belongs to the card's own button");
});

test("a Send reply recalled from the outbox and sent again from the composer keeps the Reply's scope on its new request", async t => {
  enableReplies(t);
  seed("recalled");
  const sent = await (await post("/api/voice/replies/recalled/reply", { text: "Ship it after the retry." })).json() as { pendingTurn: { id: string } };
  const turn = registry.getSession("sdk:Steve")!.pendingTurns.find(row => row.id === sent.pendingTurn.id)!;
  assert.ok(pending.recall("sdk:Steve", turn.id, turn.revision), "the queued reply is recalled before delivery");
  const resend = await post("/api/sessions/" + encodeURIComponent("sdk:Steve") + "/send",
    { text: "Ship it after the retry, and tag the release.", submit: true, recalledTurnId: turn.id });
  assert.equal(resend.status, 200, await resend.clone().text());
  const again = await resend.json() as { pendingTurn: { id: string } };
  assert.notEqual(again.pendingTurn.id, turn.id, "the outbox assigned a new request id");
  const row = openDb().prepare("SELECT reply_request_id FROM voice_replies WHERE request_id = 'recalled'").get() as { reply_request_id: string };
  assert.equal(row.reply_request_id, again.pendingTurn.id, "the Reply now names the request its answer will come from");
});

test("focused-inbox keeps a paired Report + Reply as two unread sources for singular voice targeting and excludes hidden Reports from markReadTarget and unreadKind", async t => {
  const { FOCUSED_INBOX_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
  const { FOREVER_OCCURRENCE, reportDismissalKey } = await import("../src/shared/inbox/index.ts");
  const { UI_CONFIG_DEFAULTS } = await import("../src/shared/protocol.ts");
  const { setUiConfig } = await import("../src/server/ui-config.ts");

  mockCaptureClock(t);
  enableReplies(t);
  applyFeatureFlagIntent({ kind: "flag", id: INBOX_TITLE_BAR_FLAG_ID, enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  t.after(() => {
    setUiConfig({ inbox: UI_CONFIG_DEFAULTS.inbox, alerts: UI_CONFIG_DEFAULTS.alerts });
    openDb().exec("DELETE FROM attention_dismissals; DELETE FROM report_mutes; DELETE FROM operator_request_deliveries; DELETE FROM reports;");
    applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
    applyFeatureFlagIntent({ kind: "flag", id: INBOX_TITLE_BAR_FLAG_ID, enabled: false });
  });

  const steve = registry.getSession("sdk:Steve")!;
  const identity = registry.operatorReplyIdentity(steve.id)!;
  const now = Date.now();
  const reqId = "paired-voice-req";
  openDb().prepare(
    `INSERT INTO operator_request_deliveries
      (request_id, session_id, resident_run_id, channel, delivered_at, caller_identity, final_record_id, cancelled_at)
     VALUES (?, ?, NULL, 'voice', ?, ?, NULL, NULL)`,
  ).run(reqId, steve.id, now, identity);

  const report = await reports.post(steve, { title: "Paired status", body: "All green.", requestId: reqId });
  assert.equal(report.linkedRequestId, reqId, "report carries verified linkedRequestId under focused-inbox");
  seed(reqId);

  // 1. Paired Report + Reply counts as 2 distinct unread sources when no card is open:
  // singular "{name}, mark read" never implicitly bulk-clears both.
  await say("Steve, mark read");
  assert.equal(cards.at(-1)?.detail, "Open the report first.");
  assert.equal(reports.get(report.id)?.readAt, null, "paired report stays unread");
  assert.ok(replies.get(reqId), "paired reply stays unread");

  // 2. Hide Reports category under inbox-title-bar:
  //    - With 2 visible Replies + 1 hidden Report, unreadKind skips the hidden Report and names "reply".
  setUiConfig({ inbox: { ...UI_CONFIG_DEFAULTS.inbox, categories: { ...UI_CONFIG_DEFAULTS.inbox.categories, reports: false } } });
  seed("paired-voice-req-2");
  await say("Steve, mark read");
  assert.equal(cards.at(-1)?.detail, "Open the reply first.", "unreadKind ignores hidden Report under focused-inbox");

  //    - With 1 visible Reply + 1 hidden Report, markReadTarget resolves the sole visible Reply and leaves the hidden Report unread.
  assert.ok(replies.markRead("paired-voice-req-2"));
  await say("Steve, mark read", "focused-hidden-cat-reply");
  assert.equal((await act("focused-hidden-cat-reply", "send-now")).status, 200);
  assert.equal(replies.get(reqId), null, "sole visible Reply marked read");
  assert.equal(reports.get(report.id)?.readAt, null, "hidden Report stayed unread");
  setUiConfig({ inbox: UI_CONFIG_DEFAULTS.inbox });

  // 3. Forever-dismissed Report under inbox-title-bar is also excluded by markReadTarget.
  openDb().prepare("INSERT OR REPLACE INTO attention_dismissals (item_id, occurrence, dismissed_at) VALUES (?, ?, ?)")
    .run(reportDismissalKey(report.rootId).itemId, FOREVER_OCCURRENCE, now);
  seed("dismissed-report-sole-reply");
  await say("Steve, mark read", "focused-dismissed-report-reply");
  assert.equal((await act("focused-dismissed-report-reply", "send-now")).status, 200);
  assert.equal(replies.get("dismissed-report-sole-reply"), null, "sole visible Reply marked read past dismissed Report");
  assert.equal(reports.get(report.id)?.readAt, null, "dismissed Report stayed unread");
  openDb().exec("DELETE FROM attention_dismissals;");

  // 4. Legacy vs focused-inbox contrast with inbox-title-bar OFF and a muted Report:
  //    - With focused-inbox OFF, legacy markReadTarget/unreadKind still counts the muted open Report (refuses sole Reply and says "report").
  //    - With focused-inbox ON, isReportVisibleInInbox excludes the muted Report so the sole visible Reply is targeted and cleared.
  applyFeatureFlagIntent({ kind: "flag", id: INBOX_TITLE_BAR_FLAG_ID, enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  reports.mute(report.author.key);
  seed("legacy-muted-report-reply");
  await say("Steve, mark read");
  assert.equal(cards.at(-1)?.detail, "Open the report first.", "focused-inbox OFF keeps legacy open-report count");
  assert.ok(replies.get("legacy-muted-report-reply"), "focused-inbox OFF leaves Reply unread beside muted Report");

  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  await say("Steve, mark read", "focused-muted-report-reply");
  assert.equal((await act("focused-muted-report-reply", "send-now")).status, 200);
  assert.equal(replies.get("legacy-muted-report-reply"), null, "focused-inbox ON excludes muted Report and clears sole visible Reply");
  assert.equal(reports.get(report.id)?.readAt, null, "muted Report stayed unread");
});
