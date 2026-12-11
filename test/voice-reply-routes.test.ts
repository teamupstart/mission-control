import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { VoiceInboxEvent } from "../src/shared/voice-answers.ts";
import type { VoiceReplyItem } from "../src/shared/voice-replies.ts";
import { act, app, applyFeatureFlagIntent, cards, post, registry, replies, reports, say } from "./helpers/voice-http.ts";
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
  seed("off-request");
  for (const [method, path] of [["GET", "/api/voice/replies"], ["POST", "/api/voice/replies/off-request/read"],
    ["POST", "/api/voice/replies/off-request/play"], ["GET", "/api/voice/replies/mutes"]] as const) {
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
