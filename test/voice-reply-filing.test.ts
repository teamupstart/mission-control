import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { claimNextPendingTurn, createPendingTurn, openDb, retireDeliveredPendingTurnKey } from "../src/server/db.ts";
import { bindWrittenReply, stageWrittenReply } from "../src/server/voice/direct-answer-records.ts";
import { toMessage } from "../src/server/harness/claude/transcript.ts";
import type { AnnouncementJob, AnnouncementOutcome } from "../src/server/voice/speech.ts";
import type { ServerEvent } from "../src/shared/types.ts";
import type { VoiceConfig } from "../src/shared/voice.ts";
import { REPLY_DAY_MS, REPLY_IN_CONVERSATION, REPLY_IN_INBOX, REPLY_MORE_IN_INBOX } from "../src/shared/voice-replies.ts";
import { announcementKey } from "../src/shared/voice-announcements.ts";

// Voice replies in the inbox, Phase 2 (`voice-inbox-replies`): every row of the plan's filing
// table, driven through the real confirmation point (`admitWrittenAnswer`) with the speech
// manager's admission captured, so each test plays the line's outcome itself. Covers R5 to R9.

const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { setVoiceConfig, getVoiceConfig } = await import("../src/server/voice/config.ts");
const { voiceStateStore } = await import("../src/server/voice/state.ts");
const { speakerStore } = await import("../src/server/voice/speakers.ts");
const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
const { ReplyManager } = await import("../src/server/voice-replies.ts");
const { ReportManager } = await import("../src/server/reports.ts");
const { Registry } = await import("../src/server/registry.ts");

const FLAGS = ["voice", "voice-spoken-replies", "voice-inbox-replies"] as const;
const DEFAULT_REPLIES: Partial<VoiceConfig["spokenReplies"]> = {
  directAnswers: true, completionAcknowledgment: true, scope: "addressed", intent: "questions",
  replyFiling: "unspoken", replyScope: "voice-and-cued", replyRetentionDays: 7,
};

function setFlags(enabled: boolean) {
  for (const id of FLAGS) applyFeatureFlagIntent({ kind: "flag", id, enabled });
}

interface Fixture {
  registry: InstanceType<typeof Registry>;
  replies: InstanceType<typeof ReplyManager>;
  sessionId: string;
  identity: string;
  jobs: AnnouncementJob[];
  events: ServerEvent[];
  /** Whether the speech manager admits the next final line. */
  admit: { value: boolean };
  clock: { now: number };
  timers: Array<{ fn: () => void; ms: number; cleared: boolean }>;
}

let sequence = 0;
async function fixture(t: TestContext, replies: Partial<VoiceConfig["spokenReplies"]> = {}): Promise<Fixture> {
  setFlags(true);
  t.after(() => setFlags(false));
  setVoiceConfig({ muted: false, speech: { playback: true }, spokenReplies: { ...DEFAULT_REPLIES, ...replies } });
  openDb().exec("DELETE FROM voice_replies; DELETE FROM reply_mutes; DELETE FROM voice_announcements");
  const registry = new Registry();
  const sessionId = `sdk:replies-${++sequence}`;
  registry.registerSdkSession({ id: sessionId, name: "Finch", cwd: "/test", agent: "claude", agentSessionId: `replies-${sequence}` });
  const identity = registry.operatorReplyIdentity(sessionId)!;
  t.mock.method(voiceStateStore, "speakerUnavailable", () => null);
  const jobs: AnnouncementJob[] = [];
  const admit = { value: true };
  t.mock.method(voiceStateStore.speech, "open", (_purpose: string, _text: string, _card: null, job: AnnouncementJob) => {
    if (!admit.value) return null;
    jobs.push(job);
    return { id: `job-${jobs.length}` };
  });
  const events: ServerEvent[] = [];
  t.after(registry.subscribe(event => events.push(event)));
  const clock = { now: Date.now() };
  const timers: Fixture["timers"] = [];
  const manager = new ReplyManager(registry, {
    now: () => clock.now,
    timers: { set: (fn, ms) => { const timer = { fn, ms, cleared: false }; timers.push(timer); return timer; },
      clear: timer => { (timer as Fixture["timers"][number]).cleared = true; } },
    speech: () => ({ open: (...args: Parameters<typeof voiceStateStore.speech.open>) => voiceStateStore.speech.open(...(args as [never, never, never, never])) }),
    speakerUnavailable: () => null,
  });
  t.after(() => manager.stop());
  return { registry, replies: manager, sessionId, identity, jobs, events, admit, clock, timers };
}

interface Request {
  kind?: "information" | "work";
  channel?: "voice" | "typed";
  takeaway?: string;
  covers?: boolean;
  /** The written final. */
  written?: string;
  /** Leave the request staged and unconfirmed. */
  confirm?: boolean;
}

/** Deliver, stage and confirm one operator request, as the outbox, `spoken_reply` and the scan do. */
function request(f: Fixture, id: string, options: Request = {}): () => void {
  const { kind = "information", channel = "voice", takeaway, covers, written = "CI passed on the branch.", confirm = true } = options;
  createPendingTurn({ noteKey: f.sessionId, id, text: "Did CI pass?", now: Date.now(),
    operatorTarget: { sessionId: f.sessionId, answerPolicy: kind === "information" ? "questions" : null } });
  const turn = claimNextPendingTurn(f.sessionId, Date.now())!;
  retireDeliveredPendingTurnKey(id, turn.revision, Date.now(), null, f.sessionId, f.identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = ? WHERE request_id = ?").run(channel, id);
  const reply = { requestId: id, kind, final: true, ...(takeaway && { takeaway }), ...(covers && { covers }) } as const;
  const receipt = stageWrittenReply(f.sessionId, f.identity, reply)?.receipt;
  f.replies.stage(f.sessionId, id, { takeaway, covers });
  const settle = () => {
    const native = toMessage({ type: "assistant", uuid: id + "-final", message: { role: "assistant",
      content: written + (receipt ? "\n\n[mission-control:final receipt=" + receipt + "]" : ""), stop_reason: "end_turn" } })!;
    assert.equal(bindWrittenReply(f.identity, native), id);
    admitWrittenAnswer(f.registry, f.sessionId, id, "receipt", { recordId: id + "-final", text: written }, f.replies);
  };
  if (confirm) settle();
  return settle;
}

/** Play the captured final line: render it as the manager would, hand it off, then end it. */
function play(job: AnnouncementJob, outcome: AnnouncementOutcome, handedOff = true): string {
  const line = job.render();
  const tail = job.tail?.();
  if (handedOff) job.handedOff?.();
  job.settled?.(outcome);
  return tail ? line + " " + tail : line;
}

function state(id: string): string | undefined {
  return (openDb().prepare("SELECT state FROM voice_replies WHERE request_id = ?").get(id) as { state: string } | undefined)?.state;
}

const listed = (f: Fixture) => f.replies.list().map(reply => reply.id);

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
  request(f, "vetoed", { takeaway: "CI passed on the branch.", covers: true, written: "CI passed. The log is at https://ci.example.com/1." });
  assert.equal(play(f.jobs[1]!, "finished"), "CI passed on the branch. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("vetoed"), "filed", "covers vetoed by a link");
  setVoiceConfig({ spokenReplies: { replyFiling: "always" } });
  request(f, "always", { takeaway: "CI passed on the branch.", covers: true });
  assert.equal(play(f.jobs[2]!, "finished"), "CI passed on the branch.");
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
  const long = "CI passed on the branch. ".repeat(3000) + "The log is at https://ci.example.com/1.";
  request(f, "long", { takeaway: "CI passed on the branch.", covers: true, written: long });
  assert.equal(play(f.jobs[0]!, "finished"), "CI passed on the branch. " + REPLY_MORE_IN_INBOX, "the link past the cut still vetoes covers");
  assert.equal(state("long"), "filed");
  const stored = f.replies.get("long")!;
  assert.equal(stored.truncated, true);
  assert.ok(!stored.text.includes("https://"), "the stored text keeps only its first 64 KiB");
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
  request(f, "spoken-1", { takeaway: "CI passed on the branch.", covers: true });
  request(f, "spoken-2", { takeaway: "CI passed on the branch.", covers: true });
  play(f.jobs[0]!, "finished");
  play(f.jobs[1]!, "finished");
  assert.equal(state("spoken-1"), undefined);
  assert.equal(state("spoken-2"), undefined);
  assert.equal(checkpoint().length, 1, "two discards share one scheduled checkpoint");
  const wal = openDb().location() + "-wal";
  checkpoint()[0]!.fn();
  assert.equal((await import("node:fs")).statSync(wal).size, 0, "the log holding the deleted frames is truncated");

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

test("scope: each value admits exactly its requests (R8)", async t => {
  const f = await fixture(t);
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
