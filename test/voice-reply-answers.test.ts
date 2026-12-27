import assert from "node:assert/strict";
import test from "node:test";
import { openDb } from "../src/server/db.ts";
import type { SubmitOperatorTurn } from "../src/server/reports.ts";
import type { PendingTurn } from "../src/shared/types.ts";
import { announcementKey } from "../src/shared/voice-announcements.ts";
import { REPLY_DAY_MS, REPLY_IN_CONVERSATION, REPLY_IN_INBOX } from "../src/shared/voice-replies.ts";
import { mkTask } from "./helpers/session-fixture.ts";

// Answering a voice Reply (`voice-inbox-replies`, Phase 4): Send reply through the agent's outbox,
// and the scope its answer inherits. Driven through the real confirmation point with the speech
// manager's admission captured (`helpers/voice-reply-filing.ts`), so a Reply is filed as Phase 2
// files one and its answer is confirmed and filed under the normal rules.

const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
const { ReplyRefusal } = await import("../src/server/voice-replies.ts");
const { fixture, play, request, state } = await import("./helpers/voice-reply-filing.ts");
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** File a Reply for a work request: its final line is the generic cue, so it files. */
function filed(f: Fixture, id: string, channel: "voice" | "typed" = "voice", cued = false): void {
  request(f, id, { kind: "work", channel, written: "CI passed on the branch." });
  if (cued) {
    openDb().prepare("INSERT INTO voice_announcements (event_key, claimed_at, handed_at) VALUES (?, 1, 2)")
      .run(announcementKey.final("session:" + f.sessionId, id));
  }
  play(f.jobs.at(-1)!, "finished");
  assert.equal(state(id), "filed", `${id} filed`);
}

/** The outbox accepting a message, as `PendingTurnManager.submit` answers, under the request id it assigns. */
function accepting(requestId: string, sent: Array<{ sessionId: string; text: string }> = []): SubmitOperatorTurn {
  return (sessionId, text) => {
    sent.push({ sessionId, text });
    return { ok: true, pendingTurn: { id: requestId } as PendingTurn };
  };
}

/** The agent answers the inbox reply: its request is delivered typed and confirmed. Answers where its line said the reply is. */
function answer(f: Fixture, requestId: string): string {
  const before = f.jobs.length;
  request(f, requestId, { kind: "work", channel: "typed", written: "Shipped the fix." });
  assert.equal(f.jobs.length, before + 1, "the answer's final line was queued");
  return play(f.jobs.at(-1)!, "finished");
}

function column(id: string, name: string): unknown {
  return (openDb().prepare(`SELECT ${name} AS value FROM voice_replies WHERE request_id = ?`).get(id) as { value: unknown } | undefined)?.value;
}

test("Send reply restates the Reply through the outbox, handles it at once, and records the request it became", async t => {
  const f = await fixture(t);
  filed(f, "first");
  const sent: Array<{ sessionId: string; text: string }> = [];
  const result = f.replies.reply("first", "Ship it after the retry.", accepting("first-reply", sent));
  assert.equal(result.sessionId, f.sessionId);
  assert.equal(result.pendingTurn?.id, "first-reply");
  assert.deepEqual(sent, [{ sessionId: f.sessionId, text: [
    "Reply to your answer, filed just now.",
    "",
    "Your answer:",
    "CI passed on the branch.",
    "",
    "Your operator's reply:",
    "Ship it after the retry.",
  ].join("\n") }]);
  assert.equal(state("first"), "handled");
  assert.equal(column("first", "handled_by"), "reply");
  assert.equal(column("first", "reply_request_id"), "first-reply");
  assert.ok(f.events.some(event => event.type === "voice_reply_remove" && event.id === "first"), "every window drops the row at once");
  assert.equal(f.replies.get("first"), null);

  // A handled Reply is refused, and nothing is sent.
  assert.throws(() => f.replies.reply("first", "Again", accepting("again", sent)),
    (error: unknown) => error instanceof ReplyRefusal && error.status === 409 && error.message === "This reply has already left the inbox.");
  assert.throws(() => f.replies.reply("missing", "Again", accepting("again", sent)),
    (error: unknown) => error instanceof ReplyRefusal && error.status === 404);
  assert.equal(sent.length, 1);
});

test("a reply the outbox refuses leaves the Reply in the inbox, and the age names when it was filed", async t => {
  const f = await fixture(t);
  filed(f, "refused");
  const refuse: SubmitOperatorTurn = () => ({ ok: false, error: "this session cannot receive messages" });
  assert.throws(() => f.replies.reply("refused", "Go", refuse),
    (error: unknown) => error instanceof ReplyRefusal && error.status === 409 && error.message === "this session cannot receive messages");
  assert.equal(state("refused"), "filed");
  assert.equal(column("refused", "reply_request_id"), null);
  f.clock.now += 12 * 60_000;
  const sent: Array<{ sessionId: string; text: string }> = [];
  f.replies.reply("refused", "Go", accepting("later", sent));
  assert.match(sent[0]!.text, /^Reply to your answer, filed 12 minutes ago\.\n/u);
});

test("a Reply whose session ended, or whose resident is not running, refuses a reply; a running resident run takes it", async t => {
  const f = await fixture(t);
  const at = f.clock.now;
  const seed = (id: string, sessionId: string, residentProfileId: string | null) => openDb().prepare(`INSERT INTO voice_replies
    (request_id, session_id, speaker_key, voice_id, author_name, author_resident_profile_id, repository, channel, written_text, state, staged_at, confirmed_at, filed_at)
    VALUES (?, ?, ?, 'supertonic-3/F1', 'Finch', ?, '/repo', 'voice', 'CI passed.', 'filed', ?, ?, ?)`)
    .run(id, sessionId, "session:" + sessionId, residentProfileId, at, at, at);
  seed("ended", "sdk:ended", null);
  assert.throws(() => f.replies.reply("ended", "Go", accepting("x")),
    (error: unknown) => error instanceof ReplyRefusal && error.message === "That session has ended and is never resumed. Start a follow-up task instead.");
  seed("resident-down", "sdk:ended-run", "watcher");
  assert.throws(() => f.replies.reply("resident-down", "Go", accepting("x")),
    (error: unknown) => error instanceof ReplyRefusal && error.message === "Finch isn't running. Launch it again from the Residents drawer to reply.");
  assert.equal(state("ended"), "filed");
  assert.equal(state("resident-down"), "filed");

  // The resident is one author across its runs: the run that is up now takes the reply.
  f.registry.upsertTask(mkTask({ id: "watcher-run-task", sessionId: f.sessionId, status: "running" }));
  f.registry.upsertResidentRun({ id: "watcher-run", profileId: "watcher", taskId: "watcher-run-task" } as never);
  t.after(() => f.registry.removeResidentRun("watcher-run"));
  assert.equal(f.registry.getSession(f.sessionId)?.task?.id, "watcher-run-task", "the run's session carries its task");
  // A new run is a new conversation, so Focused Inbox asks the operator to confirm the handoff.
  assert.throws(() => f.replies.reply("resident-down", "Go", accepting("x")),
    (error: unknown) => error instanceof ReplyRefusal && error.details?.code === "target-changed");
  assert.equal(state("resident-down"), "filed");
  const result = f.replies.reply("resident-down", "Go", accepting("resident-reply"), { confirmTargetSessionId: f.sessionId });
  assert.equal(result.sessionId, f.sessionId);
  assert.equal(state("resident-down"), "handled");
});

test("scope inheritance: the answer to a typed inbox reply files under the default scope, as its Reply did", async t => {
  const f = await fixture(t);
  assert.equal(getVoiceConfig().spokenReplies.replyScope, "voice", "the fixture runs under the default scope");
  // voice (the default). A typed request is out of scope on its own...
  answer(f, "unrelated-typed");
  assert.equal(state("unrelated-typed"), undefined);
  // ...but the answer to a reply sent from a voice request's Reply inherits its scope.
  filed(f, "spoken-parent", "voice");
  f.replies.reply("spoken-parent", "Ship it.", accepting("spoken-child"));
  assert.equal(answer(f, "spoken-child"), REPLY_IN_INBOX, "the cue names the inbox");
  assert.equal(state("spoken-child"), "filed", "a fresh row");
  // And so on down a chain of replies to Replies.
  f.replies.reply("spoken-child", "And the docs.", accepting("grandchild"));
  answer(f, "grandchild");
  assert.equal(state("grandchild"), "filed");
});

test("scope inheritance under voice-and-cued: a typed Reply that was cued passes its scope on", async t => {
  const f = await fixture(t, { replyScope: "voice-and-cued" });
  // A typed request nothing cued is out of scope on its own (its queued line assumes its own
  // handoff, so only filing tells)...
  answer(f, "unrelated-typed-cued-scope");
  assert.equal(state("unrelated-typed-cued-scope"), undefined);
  // ...but a typed Reply that was cued passes its scope on, as a spoken one does.
  filed(f, "cued-parent", "typed", true);
  f.replies.reply("cued-parent", "Ship it.", accepting("cued-child"));
  assert.equal(answer(f, "cued-child"), REPLY_IN_INBOX, "the cue names the inbox");
  assert.equal(state("cued-child"), "filed");
});

test("scope inheritance under each scope value: voice keeps only a spoken Reply's answers, all keeps every one", async t => {
  const f = await fixture(t, { replyScope: "all" });
  filed(f, "voice-parent", "voice");
  filed(f, "typed-parent", "typed");
  setVoiceConfig({ spokenReplies: { replyScope: "voice" } });
  f.replies.reply("voice-parent", "Go", accepting("voice-parent-answer"));
  assert.equal(answer(f, "voice-parent-answer"), REPLY_IN_INBOX);
  assert.equal(state("voice-parent-answer"), "filed", "a spoken Reply is in the voice scope, so its answer is");
  f.replies.reply("typed-parent", "Go", accepting("typed-parent-answer"));
  assert.equal(answer(f, "typed-parent-answer"), REPLY_IN_CONVERSATION);
  assert.equal(state("typed-parent-answer"), undefined, "a typed Reply is not, under voice, so its answer is not either");

  setVoiceConfig({ spokenReplies: { replyScope: "voice-and-cued" } });
  setVoiceConfig({ spokenReplies: { replyScope: "all" } });
  filed(f, "all-parent", "typed");
  setVoiceConfig({ spokenReplies: { replyScope: "voice-and-cued" } });
  f.replies.reply("all-parent", "Go", accepting("all-parent-answer"));
  answer(f, "all-parent-answer");
  assert.equal(state("all-parent-answer"), undefined, "filed under all, but uncued: out of scope now, so its answer is too");
  setVoiceConfig({ spokenReplies: { replyScope: "all" } });
  answer(f, "any-typed");
  assert.equal(state("any-typed"), "filed");
});

test("a Reply deleted at its cap passes no scope on; a restart reads the stored request id", async t => {
  const f = await fixture(t);
  filed(f, "capped-parent", "voice");
  f.replies.reply("capped-parent", "Go", accepting("late-answer"));
  f.clock.now += 8 * REPLY_DAY_MS;
  f.replies.sweep();
  assert.equal(state("capped-parent"), undefined);
  answer(f, "late-answer");
  assert.equal(state("late-answer"), undefined);

  filed(f, "kept-parent", "voice");
  f.replies.reply("kept-parent", "Go", accepting("after-restart"));
  f.replies.stop();
  const { ReplyManager } = await import("../src/server/voice-replies.ts");
  const restarted = new ReplyManager(f.registry, { now: () => f.clock.now, timers: { set: () => 0, clear: () => {} } });
  t.after(() => restarted.stop());
  assert.equal(state("kept-parent"), "handled", "a reply accepted before the restart stays handled");
  f.replies = restarted;
  answer(f, "after-restart");
  assert.equal(state("after-restart"), "filed");
});
