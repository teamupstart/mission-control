import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { claimNextPendingTurn, createPendingTurn, getAppConfig, openDb, retireDeliveredPendingTurnKey, setAppConfig } from "../src/server/db.ts";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import type { AnnouncementJob, VoiceSynthesizer } from "../src/server/voice/speech.ts";
import { REPLY_DAY_MS, REPLY_IN_CONVERSATION, REPLY_IN_INBOX, REPLY_MORE_IN_INBOX } from "../src/shared/voice-replies.ts";
import { ANNOUNCEMENT_FRESH_MS, announcementKey } from "../src/shared/voice-announcements.ts";
import { deferred } from "./helpers/deferred.ts";
import { fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import { tempDir } from "./temp-root.mjs";

// Voice replies in the inbox, Phase 2 (`voice-inbox-replies`): every row of the plan's filing
// table, driven through the real confirmation point (`admitWrittenAnswer`) with the speech
// manager's admission captured, so each test plays the line's outcome itself. Covers R5 to R9.

const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
const { ReplyManager } = await import("../src/server/voice-replies.ts");
const { speakerStore } = await import("../src/server/voice/speakers.ts");
const { ReportManager } = await import("../src/server/reports.ts");
const { fixture, listed, play, request, setFlags, state } = await import("./helpers/voice-reply-filing.ts");

test("a complete takeaway played to the end files nothing; stopped mid-line it files (R2)", async t => {
  const f = await fixture(t);
  request(f, "complete", { takeaway: "CI passed on the branch.", covers: true });
  assert.equal(state("complete"), "awaiting-outcome", "waiting is durable before the line plays");
  assert.equal(play(f.jobs[0]!, "finished"), "CI passed on the branch.", "a complete takeaway keeps its words, no tail");
  assert.equal(state("complete"), undefined, "nothing filed and nothing kept");
  for (const outcome of ["stopped", "failed", "timed-out", "dropped"] as const) {
    request(f, "cut-" + outcome, { takeaway: "CI passed on the branch.", covers: true });
    play(f.jobs.at(-1)!, outcome);
    assert.equal(state("cut-" + outcome), "filed", outcome);
  }
  assert.deepEqual(listed(f).sort(), ["cut-dropped", "cut-failed", "cut-stopped", "cut-timed-out"]);
  assert.ok(f.events.some(event => event.type === "voice_reply_upsert" && event.reply.id === "cut-stopped"));
});

test("always files even a complete reply; unspoken files an incomplete one with More is in your inbox", async t => {
  const f = await fixture(t);
  request(f, "incomplete", { takeaway: "CI passed on the branch." });
  assert.equal(play(f.jobs[0]!, "finished"), "CI passed on the branch. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("incomplete"), "filed", "covers absent");
  request(f, "vetoed", { takeaway: "CI passed on the branch.", covers: true, written: "CI passed.\n```\nnpm test\n```" });
  assert.equal(play(f.jobs[1]!, "finished"), "CI passed on the branch. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("vetoed"), "filed", "covers vetoed by a fenced code block");
  request(f, "formatted-complete", {
    takeaway: "Done. I opened the archived scout report in your default browser.",
    covers: true,
    written: "Opened the archived scout report (report.html) in your default browser via [the link](https://ci.example.com/1).",
  });
  assert.equal(play(f.jobs[2]!, "finished"), "Done. I opened the archived scout report in your default browser.");
  assert.equal(state("formatted-complete"), undefined, "formatted written reply with covers suppresses under unspoken");
  setVoiceConfig({ spokenReplies: { replyFiling: "always" } });
  request(f, "always", { takeaway: "CI passed on the branch.", covers: true });
  assert.equal(play(f.jobs[3]!, "finished"), "CI passed on the branch.");
  assert.equal(state("always"), "filed");
});

test("the generic cue names the inbox and files; covers cannot make a cue complete (R1)", async t => {
  const f = await fixture(t);
  request(f, "work", { kind: "work", takeaway: "CI passed on the branch.", covers: true });
  assert.equal(play(f.jobs[0]!, "finished"), REPLY_IN_INBOX);
  assert.equal(state("work"), "filed");
  // An unsafe takeaway falls back to the cue, which is never complete.
  request(f, "filtered", { takeaway: "Read https://example.com", covers: true });
  assert.equal(play(f.jobs[1]!, "finished"), REPLY_IN_INBOX);
  assert.equal(state("filtered"), "filed");
  assert.deepEqual(f.replies.get("work")?.playable, true);
  assert.deepEqual(f.replies.get("filtered")?.playable, false);
});

test("completeness is judged on the whole written final, not the stored 64 KiB", async t => {
  const f = await fixture(t);
  const long = "CI passed on the branch. ".repeat(3000) + "\n```\nnpm test\n```";
  request(f, "long", { takeaway: "CI passed on the branch.", covers: true, written: long });
  assert.equal(play(f.jobs[0]!, "finished"), "CI passed on the branch. " + REPLY_MORE_IN_INBOX, "a fenced block past the cut still vetoes covers");
  assert.equal(state("long"), "filed");
  const stored = f.replies.get("long")!;
  assert.equal(stored.truncated, true);
  assert.ok(!stored.text.includes("```"), "the stored text keeps only its first 64 KiB");
});

test("a Replies mute made while a line waits changes where the line points, and the Reply still files", async t => {
  const f = await fixture(t);
  request(f, "earlier", { kind: "work" });
  play(f.jobs[0]!, "finished");
  request(f, "waiting-cue", { kind: "work" });
  request(f, "waiting-takeaway", { takeaway: "CI passed on the branch." });
  assert.equal(f.replies.mute("session:" + f.sessionId)?.authorName, "Finch");
  assert.equal(play(f.jobs[1]!, "finished"), REPLY_IN_CONVERSATION, "the inbox hides this agent's Replies now");
  assert.equal(play(f.jobs[2]!, "finished"), "CI passed on the branch.", "no More is in your inbox for a hidden Reply");
  assert.equal(state("waiting-cue"), "filed");
  assert.equal(state("waiting-takeaway"), "filed");
});

test("a line queued before the preview turns off speaks the legacy words and files nothing", async t => {
  const f = await fixture(t);
  request(f, "queued-work", { kind: "work" });
  request(f, "queued-answer", { takeaway: "CI passed on the branch." });
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: false });
  assert.equal(play(f.jobs[0]!, "finished"), "My reply is ready.");
  assert.equal(play(f.jobs[1]!, "finished"), "CI passed on the branch.", "no More is in your inbox once the preview is off");
  assert.equal(f.replies.get("queued-work"), null);
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: true });
  assert.deepEqual(listed(f), [], "nothing was filed while it was off");
});

test("a line waiting when the preview turns off never files, even once it is on again before the line ends", async t => {
  const f = await fixture(t);
  request(f, "toggled", { takeaway: "CI passed on the branch." });
  assert.equal(state("toggled"), "awaiting-outcome");
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: false });
  assert.equal(state("toggled"), undefined, "a row not yet filed is deleted when the preview turns off, so no restart files it");
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: true });
  assert.equal(play(f.jobs[0]!, "stopped"), "CI passed on the branch.", "it keeps the legacy words: no More is in your inbox");
  assert.equal(state("toggled"), undefined);
  assert.deepEqual(listed(f), []);
});

test("a scope narrowed to spoken requests while a typed request's line waits files nothing, and the line says so", async t => {
  const f = await fixture(t, { replyScope: "all" });
  request(f, "typed-work", { kind: "work", channel: "typed" });
  request(f, "typed-answer", { channel: "typed", takeaway: "CI passed on the branch." });
  request(f, "spoken-answer", { takeaway: "CI passed on the branch." });
  setVoiceConfig({ spokenReplies: { replyScope: "voice" } });
  assert.equal(play(f.jobs[0]!, "finished"), REPLY_IN_CONVERSATION, "the cue no longer names the inbox");
  assert.equal(play(f.jobs[1]!, "finished"), "CI passed on the branch.", "no More is in your inbox");
  assert.equal(play(f.jobs[2]!, "finished"), "CI passed on the branch. " + REPLY_MORE_IN_INBOX, "a spoken request is still in scope");
  assert.deepEqual(listed(f), ["spoken-answer"]);
});

test("covers attests only the takeaway the line plays: an earlier one Phase 1 kept is judged unattested and files", async t => {
  const f = await fixture(t);
  // The first staging call came while the preview was off: Phase 1 kept its takeaway and no row did.
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: false });
  const settle = request(f, "retried", { takeaway: "CI is still running.", confirm: false });
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: true });
  // The retry brings a different takeaway and attests that one.
  f.replies.stage(f.sessionId, "retried", { takeaway: "CI passed on the branch.", covers: true });
  settle();
  assert.equal(play(f.jobs[0]!, "finished"), "CI is still running. " + REPLY_MORE_IN_INBOX, "the kept takeaway plays, not attested");
  assert.equal(state("retried"), "filed");
});

test("deleted Reply text leaves the write-ahead log: one checkpoint follows deletes close together", async t => {
  const f = await fixture(t);
  const checkpoint = () => f.timers.filter(timer => timer.ms === 1_000 && !timer.cleared);
  // Fire the startup timer first so it cannot stand in for the one the deletes schedule.
  const [startup] = checkpoint();
  assert.ok(startup);
  startup.cleared = true;
  startup.fn();
  // Under load that checkpoint can come back busy (the database's checkpoint worker holds a read),
  // and its 30 s retry would then rightly absorb the deletes below instead of a fresh 1 s timer.
  // Settle it first, so the deletes are what schedule the checkpoint this test counts.
  const retries = () => f.timers.filter(timer => timer.ms === 30_000 && !timer.cleared);
  for (let attempt = 0; retries().length > 0 && attempt < 50; attempt++) {
    const retry = retries()[0]!;
    retry.cleared = true;
    await new Promise(resolve => setTimeout(resolve, 20));
    retry.fn();
  }
  assert.equal(retries().length, 0, "the startup checkpoint ran before the deletes");
  request(f, "spoken-1", { takeaway: "CI passed on the branch.", covers: true });
  request(f, "spoken-2", { takeaway: "CI passed on the branch.", covers: true });
  play(f.jobs[0]!, "finished");
  play(f.jobs[1]!, "finished");
  assert.equal(state("spoken-1"), undefined);
  assert.equal(state("spoken-2"), undefined);
  assert.equal(checkpoint().length, 1, "two discards share one scheduled checkpoint");
  const wal = openDb().location() + "-wal";
  assert.ok(statSync(wal).size > 0, "the deletes have written frames");
  checkpoint()[0]!.fn();
  // The database's own checkpoint worker reads the log on a second connection, so under load
  // TRUNCATE can come back busy; the manager then schedules its 30 s retry. Run that retry once the
  // worker lets go. Each size check follows a checkpoint with no yield in between, so unrelated
  // writes cannot refill the log first.
  for (let attempt = 0; retries().length > 0 && attempt < 50; attempt++) {
    const retry = retries()[0]!;
    retry.cleared = true;
    await new Promise(resolve => setTimeout(resolve, 20));
    retry.fn();
  }
  assert.equal(retries().length, 0, "a busy checkpoint is retried until it runs");
  assert.equal(statSync(wal).size, 0, "the log holding the deleted frames is truncated");

  // A checkpoint still pending when the daemon stopped is lost with it: the next start schedules one
  // even when its sweep deletes nothing.
  f.replies.stop();
  const startTimers: Array<{ ms: number }> = [];
  const restarted = new ReplyManager(f.registry, { now: () => f.clock.now,
    timers: { set: (_fn, ms) => { startTimers.push({ ms }); return startTimers.length; }, clear: () => {} } });
  t.after(() => restarted.stop());
  assert.equal(startTimers.filter(timer => timer.ms === 1_000).length, 1, "startup schedules a checkpoint");
});

test("startup deletes an awaiting row older than the cap before it would file it", async t => {
  const f = await fixture(t);
  request(f, "stale-await", { takeaway: "CI passed on the branch.", covers: true });
  request(f, "fresh-await", { takeaway: "CI passed on the branch.", covers: true });
  assert.equal(state("stale-await"), "awaiting-outcome");
  openDb().prepare("UPDATE voice_replies SET staged_at = ?, confirmed_at = ? WHERE request_id = 'stale-await'")
    .run(f.clock.now - 8 * REPLY_DAY_MS, f.clock.now - 8 * REPLY_DAY_MS);
  f.replies.stop();
  const restarted = new ReplyManager(f.registry, { now: () => f.clock.now });
  t.after(() => restarted.stop());
  assert.equal(state("stale-await"), undefined, "recovery never restarts an expired row's age");
  assert.equal(state("fresh-await"), "filed");
});

test("a line that is not queued or is refused at admission files at once", async t => {
  const f = await fixture(t);
  f.admit.value = false;
  request(f, "refused", { takeaway: "CI passed on the branch.", covers: true });
  assert.equal(state("refused"), "filed", "a refused admission files");
  f.admit.value = true;
  setVoiceConfig({ speech: { playback: false } });
  request(f, "playback-off", { takeaway: "CI passed on the branch.", covers: true });
  assert.equal(f.jobs.length, 0, "nothing queued with playback off");
  assert.equal(state("playback-off"), "filed");
  setVoiceConfig({ speech: { playback: true } });
  speakerStore.setMuted("session:" + f.sessionId, true);
  t.after(() => speakerStore.setMuted("session:" + f.sessionId, false));
  request(f, "speaker-muted", { takeaway: "CI passed on the branch.", covers: true });
  assert.equal(state("speaker-muted"), "filed");
});

test("the outcome deadline files a line that never settles, and a restart files every awaiting row (R9)", async t => {
  const f = await fixture(t);
  request(f, "never-settles", { takeaway: "CI passed on the branch.", covers: true });
  const deadline = f.timers.find(timer => !timer.cleared && timer.ms > 60_000 && timer.ms < 10 * 60_000)!;
  assert.ok(deadline.ms >= 2 * 60_000, "two minutes plus the playback margin");
  deadline.fn();
  assert.equal(state("never-settles"), "filed");
  request(f, "restart", { takeaway: "CI passed on the branch.", covers: true });
  assert.equal(state("restart"), "awaiting-outcome");
  f.replies.stop();
  // A line cut off by the restart was not fully spoken: the next daemon files it before serving.
  const next = new ReplyManager(f.registry, { now: () => f.clock.now });
  t.after(() => next.stop());
  assert.equal(state("restart"), "filed");
  // Its outcome arriving late, for the line the old process held, changes nothing.
  play(f.jobs.at(-1)!, "finished");
  assert.equal(state("restart"), "filed");
});

test("an unset scope reads as spoken requests only: a typed request whose line was handed off files nothing, a spoken one files", async t => {
  const f = await fixture(t);
  // Nothing stored for the scope, as on an install that never chose one.
  const stored = getVoiceConfig();
  const { replyScope: _unset, ...unset } = stored.spokenReplies;
  setAppConfig(APP_CONFIG_ENTRIES.voice, { ...stored, spokenReplies: unset });
  assert.equal("replyScope" in (getAppConfig(APP_CONFIG_ENTRIES.voice) as { spokenReplies: object }).spokenReplies, false);
  assert.equal(getVoiceConfig().spokenReplies.replyScope, "voice");
  request(f, "typed-cued-default", { kind: "work", channel: "typed" });
  openDb().prepare("INSERT INTO voice_announcements (event_key, claimed_at, handed_at) VALUES (?, 1, 2)")
    .run(announcementKey.final("session:" + f.sessionId, "typed-cued-default"));
  assert.equal(play(f.jobs.at(-1)!, "finished"), REPLY_IN_CONVERSATION, "out of scope: the cue says the conversation");
  assert.equal(state("typed-cued-default"), undefined, "handed off, but typed: no Reply");
  request(f, "spoken-default", { kind: "work", channel: "voice" });
  assert.equal(play(f.jobs.at(-1)!, "finished"), REPLY_IN_INBOX);
  assert.equal(state("spoken-default"), "filed");
  assert.deepEqual(listed(f), ["spoken-default"]);
});

test("scope: each value admits exactly its requests (R8)", async t => {
  const f = await fixture(t, { replyScope: "voice-and-cued" });
  const typedCue = (id: string) => {
    request(f, id, { kind: "work", channel: "typed" });
    return f.jobs.at(-1)!;
  };
  // voice-and-cued: a typed request files once its line was handed to a listener.
  const handed = typedCue("typed-handed");
  openDb().prepare("INSERT INTO voice_announcements (event_key, claimed_at, handed_at) VALUES (?, 1, 2)")
    .run(announcementKey.final("session:" + f.sessionId, "typed-handed"));
  assert.equal(play(handed, "finished"), REPLY_IN_INBOX);
  assert.equal(state("typed-handed"), "filed");
  play(typedCue("typed-unheard"), "dropped", false);
  assert.equal(state("typed-unheard"), undefined, "never cued: not in scope");
  setVoiceConfig({ spokenReplies: { replyScope: "voice" } });
  request(f, "typed-voice-scope", { kind: "work", channel: "typed" });
  assert.equal(play(f.jobs.at(-1)!, "finished"), REPLY_IN_CONVERSATION, "out of scope: the cue says the conversation");
  assert.equal(state("typed-voice-scope"), undefined);
  request(f, "spoken-voice-scope", { kind: "work", channel: "voice" });
  play(f.jobs.at(-1)!, "finished");
  assert.equal(state("spoken-voice-scope"), "filed");
  setVoiceConfig({ spokenReplies: { replyScope: "all" } });
  play(typedCue("typed-all"), "dropped", false);
  assert.equal(state("typed-all"), "filed");
});

test("one row per request: a retried notification or staging call keeps the first decision (R6)", async t => {
  const f = await fixture(t);
  request(f, "once", { kind: "work" });
  play(f.jobs[0]!, "finished");
  admitWrittenAnswer(f.registry, f.sessionId, "once", "receipt", { recordId: "once-final", text: "Again." }, f.replies);
  f.replies.stage(f.sessionId, "once", { takeaway: "A later takeaway.", covers: true });
  assert.equal((openDb().prepare("SELECT COUNT(*) AS n FROM voice_replies WHERE request_id = 'once'").get() as { n: number }).n, 1);
  assert.equal(f.replies.get("once")?.text, "CI passed on the branch.");
  assert.equal(f.events.filter(event => event.type === "voice_reply_upsert").length, 1);
});

async function deliveredConversation(t: test.TestContext, requestId: string) {
  const { conversationRequest } = await import("./helpers/conversation-request.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const f = await fixture(t, { replyScope: "voice" });
  const text = "Did CI pass?";
  const call = conversationRequest(t, f.registry, f.sessionId, requestId, text, (turn, queued) => {
    queued(turn.utterance.id);
    return "sent";
  }, () => voiceStateStore.speech);
  deliverConversationRow(f, requestId, text);
  return { f, call };
}

function deliverConversationRow(f: Awaited<ReturnType<typeof fixture>>, requestId: string, text: string) {
  const queued = createPendingTurn({ noteKey: f.sessionId, id: requestId, text, spokenWords: text, now: Date.now(),
    operatorTarget: { sessionId: f.sessionId, answerPolicy: "conversation" } });
  const turn = claimNextPendingTurn(f.sessionId, Date.now(), queued, words => words)!;
  retireDeliveredPendingTurnKey(requestId, turn.revision, Date.now(), null, f.sessionId, f.identity);
}

for (const [evidence, label] of [
  ["unstaged-single-input", "an unstaged single-input"],
  ["turn-only", "a freshly staged turn-only"],
] as const) {
  test(`${label} final in a live conversation files once and offers only the failure cue`, async t => {
    const { stageWrittenReply, verifiedAnswerDelivery } = await import("../src/server/voice/direct-answer-records.ts");
    const requestId = "conversation-" + evidence;
    const { f, call } = await deliveredConversation(t, requestId);
    const final = { recordId: requestId + "-final", text: "All four checks passed on the branch.\n\n<spoken>CI passed.</spoken>" };
    if (evidence === "turn-only") {
      const proposal = { requestId, kind: "information", final: true, writtenAnswer: final.text, takeaway: "CI passed." } as const;
      assert.ok(stageWrittenReply(f.sessionId, f.identity, proposal, null, null, call)?.receipt);
      f.replies.stage(f.sessionId, requestId, proposal);
      assert.equal(state(requestId), "staged");
    }
    // The transcript supplies only turn evidence, even if the proposed prose matches.
    openDb().prepare(`UPDATE operator_request_deliveries SET final_record_id = ?, final_evidence = ?, receipt = NULL
      WHERE request_id = ?`).run(final.recordId, evidence, requestId);
    const row = verifiedAnswerDelivery(f.sessionId, requestId)!;
    if (evidence === "turn-only") assert.ok(row.staged_at !== null && Date.now() - row.staged_at < ANNOUNCEMENT_FRESH_MS);
    else assert.equal(row.staged_at, null);
    assert.ok(call.guidance(f.sessionId, requestId));
    const before = f.jobs.length;
    const admit = () => admitWrittenAnswer(f.registry, f.sessionId, requestId, evidence, final, f.replies, () => call);
    admit();
    assert.equal(state(requestId), "filed");
    admit();
    assert.deepEqual(listed(f), [requestId]);
    assert.equal(f.replies.get(requestId)?.text, final.text);
    assert.equal(f.events.filter(event => event.type === "voice_reply_upsert" && event.reply.id === requestId).length, 1);
    assert.deepEqual(f.jobs.slice(before).map(job => job.render()), ["I couldn’t get a spoken answer."]);
    assert.equal(call.current?.sessionId, f.sessionId);
  });
}

async function verifiedConversation(t: test.TestContext, requestId: string, coordinator: "live" | "retired" | "absent", covers = true) {
  const { f, call } = await deliveredConversation(t, requestId);
  return verifyConversationReply({ f, call }, requestId, coordinator, covers, "CI passed.");
}

async function verifyConversationReply({ f, call }: Awaited<ReturnType<typeof deliveredConversation>>, requestId: string,
  coordinator: "live" | "retired" | "absent", covers: boolean, takeaway: string) {
  const { bindWrittenReply, stageWrittenReply } = await import("../src/server/voice/direct-answer-records.ts");
  const { toMessage } = await import("../src/server/harness/claude/transcript.ts");
  const { parseWrittenReply } = await import("../src/shared/voice-direct-answers.ts");
  const writtenAnswer = "All four checks passed on the branch.\n\n<spoken>" + takeaway + "</spoken>";
  const proposal = { requestId, kind: "information", final: true, writtenAnswer, takeaway, covers } as const;
  const receipt = stageWrittenReply(f.sessionId, f.identity, proposal, null, null, call)?.receipt;
  assert.ok(receipt);
  f.replies.stage(f.sessionId, requestId, proposal);
  assert.equal(state(requestId), "staged");
  if (coordinator !== "live") {
    assert.equal(call.change({ action: "end", sessionId: f.sessionId, generation: call.epoch }), null);
    assert.equal(call.current, null);
  }

  const recordId = requestId + "-final";
  const native = toMessage({ type: "assistant", uuid: recordId, message: {
    role: "assistant", stop_reason: "end_turn", content: writtenAnswer + "\n\n[mission-control:final receipt=" + receipt + "]",
  } })!;
  assert.equal(bindWrittenReply(f.identity, native), requestId);
  const final = { recordId: native.id, text: parseWrittenReply(native.text)!.answer };
  const admit = () => admitWrittenAnswer(f.registry, f.sessionId, requestId, "receipt", final, f.replies,
    () => coordinator === "absent" ? undefined : call);
  return { f, call, writtenAnswer, final, admit };
}

test("two verified finals in one work cycle speak once and preserve both written replies", async t => {
  const { VoiceUtteranceSchema } = await import("../src/shared/voice-routing.ts");
  const ids = ["shared-cycle-first", "shared-cycle-second"] as const;
  const { f, call } = await deliveredConversation(t, ids[0]);
  setVoiceConfig({ spokenReplies: { replyFiling: "always" } });
  const input = VoiceUtteranceSchema.parse({ id: ids[1], text: "Check the logs.", backend: "sherpa-onnx", capturedAt: 20 });
  const turn = call.input.complete(4, 5, input, "fixture", call.epoch, call.current);
  assert.ok(turn && call.accept(turn, null));
  deliverConversationRow(f, input.id, input.text);
  for (const id of ids) call.delivered(f.sessionId, id, 7);
  const first = await verifyConversationReply({ f, call }, ids[0], "live", true, "CI passed.");
  const second = await verifyConversationReply({ f, call }, ids[1], "live", true, "The logs are clean.");
  const before = f.jobs.length;
  first.admit();
  second.admit();
  assert.equal(f.jobs.length, before + 1);
  assert.equal(play(f.jobs[before]!, "finished"), "CI passed.");
  assert.equal(f.replies.get(ids[0])?.text, first.writtenAnswer);
  assert.equal(f.replies.get(ids[1])?.text, second.writtenAnswer);
  assert.deepEqual(listed(f).sort(), ids);
  assert.ok(ids.every(id => !call.hasGrant(f.sessionId, id)));
});

test("a verified final from the wrong work episode files in full without speaking or consuming the current grant", async t => {
  const requestId = "conversation-wrong-episode";
  const { f, call, writtenAnswer, final, admit } = await verifiedConversation(t, requestId, "live");
  const generation = call.epoch;
  const guidance = call.guidance(f.sessionId, requestId);
  assert.ok(guidance);
  assert.equal(call.current?.identity, f.identity);
  const before = f.jobs.length;
  const filing = f.replies.confirm(f.sessionId, requestId, final, "receipt", "CI passed.");
  assert.ok(filing);

  call.final(f.sessionId, requestId, f.identity + "-previous", final.text, filing);
  assert.equal(state(requestId), "filed");
  assert.equal(f.replies.get(requestId)?.text, writtenAnswer);
  assert.equal(f.jobs.length, before);
  assert.equal(call.current?.sessionId, f.sessionId);
  assert.equal(call.epoch, generation);
  assert.equal(call.guidance(f.sessionId, requestId), guidance);

  // Admit the same native final with the caller identity from the original delivery.
  admit();
  assert.deepEqual(f.jobs.slice(before).map(job => job.render()), ["CI passed."]);
  assert.equal(call.guidance(f.sessionId, requestId), null);
  assert.equal(f.events.filter(event => event.type === "voice_reply_upsert" && event.reply.id === requestId).length, 1);
});

for (const { replyFiling, outcome, covers, files } of [
  { replyFiling: "unspoken", outcome: "finished", covers: true, files: false },
  { replyFiling: "unspoken", outcome: "finished", covers: false, files: true },
  { replyFiling: "unspoken", outcome: "stopped", covers: true, files: true },
  { replyFiling: "always", outcome: "finished", covers: true, files: true },
  { replyFiling: "always", outcome: "stopped", covers: true, files: true },
] as const) {
  const result = files ? "files the full reply once" : "leaves no inbox reply";
  test(`verified conversation playback ${outcome} with ${replyFiling} filing and covers=${covers} ${result}`, async t => {
    const requestId = `conversation-${replyFiling}-${outcome}-${covers}`;
    const { f, call, writtenAnswer, admit } = await verifiedConversation(t, requestId, "live", covers);
    setVoiceConfig({ spokenReplies: { replyFiling } });
    const updates = () => f.events.filter(event => event.type === "voice_reply_upsert" && event.reply.id === requestId);
    const before = f.jobs.length;
    admit();
    assert.equal(state(requestId), "awaiting-outcome");
    assert.equal(f.jobs.length, before + 1);
    const job = f.jobs[before]!;
    assert.equal(job.conversation, call.epoch);
    assert.equal(job.render(), "CI passed.");
    assert.equal(job.checkHandoff?.(), true);
    job.handedOff!();
    job.playbackStarted!(`job-${f.jobs.length}`);
    assert.equal(state(requestId), "awaiting-outcome");
    assert.deepEqual(listed(f), []);
    assert.equal(updates().length, 0);

    job.settled!(outcome);
    assert.equal(state(requestId), files ? "filed" : undefined);
    assert.deepEqual(listed(f), files ? [requestId] : []);
    assert.equal(f.replies.get(requestId)?.text, files ? writtenAnswer : undefined);
    assert.equal(updates().length, files ? 1 : 0);
  });
}

async function conversationPlayback(t: test.TestContext, requestId: string, synthesize: VoiceSynthesizer["synthesize"]) {
  const { VoiceSpeechManager } = await import("../src/server/voice/speech.ts");
  const { announcementClaims } = await import("../src/server/voice/announcement-claims.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { f, call, writtenAnswer, admit } = await verifiedConversation(t, requestId, "live");
  const { instance } = fixtureVoiceSupervisor("dev");
  const manager = new VoiceSpeechManager({
    directory: join(tempDir("conversation-synthesis-"), "voice"), now: Date.now, changed() {}, claims: announcementClaims,
    conversation: () => call.current?.generation,
    target: (_purpose, voice) => voice ? { instance, voice } : null,
    synthesizer: { warm() {}, stop() {}, synthesize },
  });
  manager.announced.add(instance);
  t.after(() => manager.dispose());
  t.mock.getter(voiceStateStore, "speech", () => manager);
  const observations: string[][] = [];
  call.observe(({ jobId, outcome }) => observations.push([jobId, outcome]));
  const updates = () => f.events.filter(event => event.type === "voice_reply_upsert" && event.reply.id === requestId);
  return { f, call, writtenAnswer, admit, instance, manager, observations, updates, announcementClaims };
}

async function readyReplyBeforeExpiry(t: test.TestContext, requestId: string) {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const playback = await conversationPlayback(t, requestId, async () => ({ wav: new Uint8Array([1]), durationMs: 30 }));
  const { f, call, admit, instance, manager, updates } = playback;
  const connected = call.current;
  assert.equal(connected?.sessionId, f.sessionId);
  // Reach the last fresh millisecond before the listener's playback timeout starts.
  now += ANNOUNCEMENT_FRESH_MS - 1;
  admit();
  await new Promise<void>(resolve => setImmediate(resolve));
  const job = manager.live;
  assert.ok(job);
  assert.equal(job.text, "CI passed.");
  assert.equal(job.state, "ready");
  assert.deepEqual(manager.speak(instance), { id: job.id, kind: "audio", durationMs: 30 });
  assert.equal(state(requestId), "awaiting-outcome");
  assert.equal(updates().length, 0);
  return { ...playback, connected, job, expire() { now++; } };
}

test("a verified conversation reply started one millisecond before its freshness deadline survives audio and start retries at expiry", async t => {
  const { manager, job, instance, observations, expire } = await readyReplyBeforeExpiry(t, "conversation-last-fresh-start");
  assert.deepEqual(manager.audio(job.id, instance), new Uint8Array([1]));
  assert.deepEqual(observations, []);
  assert.equal(manager.event(job.id, instance, "started"), "accepted");
  assert.deepEqual(observations, [[job.id, "started"]]);
  expire();
  assert.deepEqual(manager.audio(job.id, instance), new Uint8Array([1]));
  assert.deepEqual(manager.speak(instance), { id: job.id, kind: "audio", durationMs: 30 });
  assert.equal(manager.event(job.id, instance, "started"), "accepted");
  assert.equal(manager.live?.id, job.id);
  assert.equal(manager.live?.state, "speaking");
  assert.deepEqual(observations, [[job.id, "started"]]);
  assert.equal(manager.event(job.id, instance, "ended", "finished"), "accepted");
  assert.deepEqual(observations, [[job.id, "started"], [job.id, "finished"]]);
});

for (const boundary of ["audio fetch", "audio retry before start", "playback start"] as const) {
  test(`a verified conversation reply reaching its freshness deadline before ${boundary} stops and files the full answer once`, async t => {
    const requestId = "conversation-expired-before-" + boundary.replaceAll(" ", "-");
    const { f, call, writtenAnswer, instance, manager, observations, updates, connected, job, expire } =
      await readyReplyBeforeExpiry(t, requestId);

    if (boundary !== "audio fetch") assert.deepEqual(manager.audio(job.id, instance), new Uint8Array([1]));
    expire();
    if (boundary === "playback start") {
      assert.equal(manager.event(job.id, instance, "started"), "stopping");
    } else {
      assert.equal(manager.audio(job.id, instance), undefined);
    }
    assert.deepEqual(manager.speak(instance), { id: job.id, stop: true });
    assert.deepEqual(observations, []);
    assert.equal(state(requestId), "awaiting-outcome");
    assert.equal(updates().length, 0);
    assert.equal(manager.event(job.id, instance, "ended", "stopped"), "accepted");
    assert.deepEqual(observations, [[job.id, "stopped"]]);
    assert.equal(call.current, connected);
    assert.equal(state(requestId), "filed");
    assert.deepEqual(listed(f), [requestId]);
    assert.equal(f.replies.get(requestId)?.text, writtenAnswer);
    assert.equal(updates().length, 1);
  });
}

test("synthesis failure after conversation reply admission files the full answer once without starting playback", async t => {
  const requestId = "conversation-synthesis-failure";
  const failure = deferred();
  const attempts: string[] = [];
  const { f, writtenAnswer, admit, manager, observations, updates, announcementClaims } =
    await conversationPlayback(t, requestId, async text => {
      attempts.push(text);
      await failure.promise;
      throw new Error("Fixture synthesis failure");
    });

  admit();
  const job = manager.live;
  assert.ok(job);
  assert.equal(job.state, "preparing");
  assert.deepEqual(attempts, ["CI passed."]);
  assert.equal(state(requestId), "awaiting-outcome");
  assert.equal(updates().length, 0);

  failure.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(attempts, ["CI passed.", "CI passed."]);
  assert.deepEqual(observations, [[job.id, "failed"]]);
  assert.equal(announcementClaims.handedOff(announcementKey.final("session:" + f.sessionId, requestId)), false);
  assert.equal(manager.live, null);
  assert.equal(state(requestId), "filed");
  assert.deepEqual(listed(f), [requestId]);
  assert.equal(f.replies.get(requestId)?.text, writtenAnswer);
  assert.equal(updates().length, 1);
});

async function verifyFilingAfterHangup(t: test.TestContext, coordinator: "retired" | "absent") {
  const requestId = "conversation-after-hangup-" + coordinator;
  const { f, writtenAnswer, admit } = await verifiedConversation(t, requestId, coordinator);
  const before = f.jobs.length;
  admit();
  assert.equal(state(requestId), "filed");
  admit();
  assert.deepEqual(listed(f), [requestId]);
  assert.equal(f.replies.get(requestId)?.text, writtenAnswer);
  assert.equal(f.events.filter(event => event.type === "voice_reply_upsert" && event.reply.id === requestId).length, 1);
  assert.equal(f.jobs.length, before);
}

test("a verified conversation final after ordinary hangup files the full reply once and opens no playback",
  t => verifyFilingAfterHangup(t, "retired"));

test("a verified conversation final without its coordinator files the full reply once and opens no playback",
  t => verifyFilingAfterHangup(t, "absent"));

test("an unstaged single-input final files with no spoken version (R7)", async t => {
  const f = await fixture(t);
  createPendingTurn({ noteKey: f.sessionId, id: "unstaged", text: "Fix CI", now: Date.now(), operatorTarget: { sessionId: f.sessionId } });
  const turn = claimNextPendingTurn(f.sessionId, Date.now())!;
  retireDeliveredPendingTurnKey("unstaged", turn.revision, Date.now(), null, f.sessionId, f.identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice', final_record_id = 'u-final', final_evidence = 'unstaged-single-input' WHERE request_id = 'unstaged'").run();
  admitWrittenAnswer(f.registry, f.sessionId, "unstaged", "unstaged-single-input", { recordId: "u-final", text: "Fixed." }, f.replies);
  assert.equal(f.jobs.length, 0);
  assert.equal(f.replies.get("unstaged")?.playable, false);
  assert.equal(f.replies.playUnavailable("unstaged"), "No spoken version was written.");
});

test("a report bound to the open request replaces its Reply, before or after filing; two open requests bind nothing (R6)", async t => {
  const f = await fixture(t);
  // A report standing in for its Reply is the Focused Inbox off path; on, both are kept and paired.
  applyFeatureFlagIntent({ kind: "flag", id: "focused-inbox", enabled: false });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "focused-inbox", enabled: true }));
  const reports = new ReportManager(f.registry, { replies: f.replies });
  t.after(() => reports.stop());
  const session = f.registry.getSession(f.sessionId)!;
  const settle = request(f, "reported", { kind: "work", confirm: false });
  const bound = await reports.post(session, { title: "CI fixed", body: "Done." });
  assert.equal((openDb().prepare("SELECT request_id FROM reports WHERE id = ?").get(bound.id) as { request_id: string }).request_id, "reported");
  settle();
  assert.equal(f.jobs.at(-1)!.render(), REPLY_IN_CONVERSATION, "the cue does not point at an inbox Reply");
  assert.equal(state("reported"), undefined, "the report stands in: nothing filed");
  // Filed first, then a report binds: the Reply leaves as handled by report.
  request(f, "late-report", { kind: "work" });
  play(f.jobs.at(-1)!, "stopped");
  assert.equal(state("late-report"), "filed");
  f.replies.reportPosted("late-report");
  assert.equal(state("late-report"), "handled");
  assert.ok(f.events.some(event => event.type === "voice_reply_remove" && event.id === "late-report"));
  // Two open requests: nothing binds and both stand.
  request(f, "open-a", { kind: "work", confirm: false });
  const settleB = request(f, "open-b", { kind: "work", confirm: false });
  const unbound = await reports.post(session, { title: "Status", body: "Working." });
  assert.equal((openDb().prepare("SELECT request_id FROM reports WHERE id = ?").get(unbound.id) as { request_id: string | null }).request_id, null);
  settleB();
  play(f.jobs.at(-1)!, "stopped");
  assert.equal(state("open-b"), "filed", "an unbound report and the Reply both stand");
});

test("a report binds only to an open request delivered within the last 24 hours, the boundary included", async t => {
  const f = await fixture(t);
  const delivered = (id: string, at: number) => openDb().prepare("UPDATE operator_request_deliveries SET delivered_at = ? WHERE request_id = ?").run(at, id);
  const day = 24 * 60 * 60_000;
  // A stale open request beside a fresh one: only the fresh one counts, so the report binds to it.
  request(f, "stale", { kind: "work", confirm: false });
  request(f, "fresh", { kind: "work", confirm: false });
  delivered("stale", f.clock.now - day - 1);
  assert.equal(f.replies.openRequestFor(f.sessionId), "fresh");
  // Exactly at the window's edge still counts: two open requests, so nothing binds.
  delivered("stale", f.clock.now - day);
  assert.equal(f.replies.openRequestFor(f.sessionId), null);
  // Both past the window: nothing is open for a report to answer.
  delivered("stale", f.clock.now - day - 1);
  delivered("fresh", f.clock.now - day - 1);
  assert.equal(f.replies.openRequestFor(f.sessionId), null);
  // The flag off binds nothing even with one fresh open request.
  delivered("fresh", f.clock.now);
  assert.equal(f.replies.openRequestFor(f.sessionId), "fresh");
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: false });
  assert.equal(f.replies.openRequestFor(f.sessionId), null);
});

test("Replies mutes hide nothing from filing and change the cue; Mark read handles a Reply once", async t => {
  const f = await fixture(t);
  request(f, "first", { kind: "work" });
  play(f.jobs[0]!, "finished");
  const speaker = "session:" + f.sessionId;
  assert.equal(f.replies.mute(speaker)?.authorName, "Finch");
  assert.deepEqual(f.replies.listMutes().map(mute => mute.sourceKey), [speaker]);
  request(f, "muted", { kind: "work" });
  assert.equal(play(f.jobs[1]!, "finished"), REPLY_IN_CONVERSATION, "a muted speaker's Reply is filed but not where the cue points");
  assert.equal(state("muted"), "filed");
  request(f, "muted-takeaway", { takeaway: "CI passed on the branch." });
  assert.equal(play(f.jobs[2]!, "finished"), "CI passed on the branch.", "no More is in your inbox for a hidden Reply");
  assert.equal(f.replies.unmute(speaker), true);
  assert.equal(f.replies.unmute(speaker), false);
  assert.equal(f.replies.markRead("first")?.id, "first");
  assert.equal(f.replies.markRead("first"), null);
  assert.equal(state("first"), "handled");
  assert.equal(f.replies.mute("session:unknown"), null);
});

test("expiry hard-deletes at the cap from filing, handled or not; lowering deletes now; the flag off still sweeps (R5)", async t => {
  const f = await fixture(t);
  request(f, "old", { kind: "work" });
  play(f.jobs[0]!, "finished");
  request(f, "handled", { kind: "work" });
  play(f.jobs[1]!, "finished");
  f.replies.markRead("handled");
  request(f, "staged-only", { kind: "work", confirm: false });
  f.clock.now += 6 * REPLY_DAY_MS;
  request(f, "young", { kind: "work" });
  play(f.jobs[2]!, "finished");
  openDb().prepare("UPDATE voice_replies SET filed_at = ? WHERE request_id = 'young'").run(f.clock.now);
  f.clock.now += REPLY_DAY_MS;
  assert.equal(f.replies.sweep(), 3, "filed, handled and never-filed rows at the cap");
  assert.deepEqual(listed(f), ["young"]);
  assert.ok(f.events.some(event => event.type === "voice_reply_remove" && event.id === "old"));
  // Raising extends what is still present; lowering deletes at once, by the setting's own write.
  setVoiceConfig({ spokenReplies: { replyRetentionDays: 30 } });
  assert.deepEqual(listed(f), ["young"]);
  setVoiceConfig({ spokenReplies: { replyRetentionDays: 1 } });
  assert.deepEqual(listed(f), [], "lowering deleted at the next sweep, which a retention write runs");
  // With the flag off nothing is listed or filed, and the sweep still deletes.
  setVoiceConfig({ spokenReplies: { replyRetentionDays: 7 } });
  request(f, "kept-off", { kind: "work" });
  play(f.jobs.at(-1)!, "finished");
  setFlags(false);
  assert.deepEqual(f.replies.list(), []);
  assert.ok(f.events.some(event => event.type === "voice_reply_remove" && event.id === "kept-off"));
  f.clock.now += 8 * REPLY_DAY_MS;
  // A downgraded daemon never swept; the next start of this version deletes first.
  const restarted = new ReplyManager(f.registry, { now: () => f.clock.now });
  t.after(() => restarted.stop());
  assert.equal(state("kept-off"), undefined);
  assert.equal(getVoiceConfig().spokenReplies.replyRetentionDays, 7);
});

test("with the flag off nothing is staged, filed or worded differently; on again lists what is unexpired (R9)", async t => {
  const f = await fixture(t);
  request(f, "before", { kind: "work" });
  play(f.jobs[0]!, "finished");
  // Only the Replies flag off: spoken replies themselves keep working, with their legacy words.
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: false });
  request(f, "off", { kind: "work", takeaway: "CI passed on the branch.", covers: true });
  assert.equal(state("off"), undefined, "no staging storage and no filing");
  assert.equal(f.jobs[1]!.render(), "My reply is ready.", "the legacy cue");
  assert.equal(f.jobs[1]!.tail, undefined);
  request(f, "awaiting-off", { kind: "work", confirm: false });
  assert.equal(state("awaiting-off"), undefined);
  assert.deepEqual(f.replies.list(), [], "stored rows stay hidden");
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: true });
  assert.deepEqual(listed(f), ["before"], "nothing filed retroactively");
});

test("Play speaks the stored takeaway in the recorded voice, repeatably, and says why it cannot", async t => {
  const f = await fixture(t);
  request(f, "playable", { takeaway: "CI passed on the branch." });
  play(f.jobs[0]!, "stopped");
  const opened: Array<{ purpose: string; card: string; job: AnnouncementJob }> = [];
  const manager = new ReplyManager(f.registry, {
    speech: () => ({ open: (purpose, _text, card, job) => { opened.push({ purpose, card, job }); return { id: "play-" + opened.length } as never; } }),
    speakerUnavailable: () => null,
  });
  t.after(() => manager.stop());
  assert.deepEqual(manager.play("playable"), { ok: true, jobId: "play-1" });
  assert.deepEqual(manager.play("playable"), { ok: true, jobId: "play-2" }, "repeatable");
  const { purpose, card, job } = opened[0]!;
  assert.equal(purpose, "reply");
  assert.equal(card, "playable");
  assert.equal(job.render(), "CI passed on the branch.");
  assert.equal(job.voice.id, f.replies.get("playable")!.voiceId);
  assert.equal(job.speaker, "session:" + f.sessionId);
  assert.equal(state("playable"), "filed", "Play never clears");
  speakerStore.setMuted("session:" + f.sessionId, true);
  assert.equal(manager.playUnavailable("playable"), "This speaker is muted.");
  assert.equal(job.valid(), false);
  speakerStore.setMuted("session:" + f.sessionId, false);
  const blocked = new ReplyManager(f.registry, { speakerUnavailable: () => "A call is in progress." });
  t.after(() => blocked.stop());
  assert.deepEqual(blocked.play("playable"), { ok: false, status: 409, reason: "A call is in progress." });
  assert.deepEqual(manager.play("missing").ok, false);
});
