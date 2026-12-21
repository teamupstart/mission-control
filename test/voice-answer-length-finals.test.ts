import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { claimNextPendingTurn, createPendingTurn, openDb, retireDeliveredPendingTurnKey } from "../src/server/db.ts";
import { bindWrittenReply, stageWrittenReply } from "../src/server/voice/direct-answer-records.ts";
import { toMessage } from "../src/server/harness/claude/transcript.ts";
import type { AnnouncementJob, AnnouncementOutcome } from "../src/server/voice/speech.ts";
import type { SpokenAnswerLevel, VoiceConfig } from "../src/shared/voice.ts";
import { DIRECT_ANSWER_FALLBACK, parseRequestLine } from "../src/shared/voice-direct-answers.ts";
import { NO_SPOKEN_VERSION, REPLY_IN_INBOX, REPLY_MORE_IN_INBOX } from "../src/shared/voice-replies.ts";

// Spoken answer length (`voice-answer-length`, Phase 3) through the real confirmation point: the
// level recorded at delivery, the spoken answer staged beside the takeaway, the fallback order,
// work completions, the listener capability, and with `voice-inbox-replies` on, how each outcome
// of a multi-part answer files (or does not file) the written reply.

const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { setVoiceConfig } = await import("../src/server/voice/config.ts");
const { voiceStateStore } = await import("../src/server/voice/state.ts");
const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
const { markOperatorRequest, operatorAnswerLevel } = await import("../src/server/voice/direct-answer-policy.ts");
const { LONG_ANSWER_UNPLAYABLE, ReplyManager } = await import("../src/server/voice-replies.ts");
const { Registry } = await import("../src/server/registry.ts");

const SPOKEN_ANSWER = "Finch fixed the flaky scan test. The cause was a race between two writes. It now waits for the first one. CI is green on the branch.";
const TAKEAWAY = "The flaky test is fixed and CI is green.";

function setFlags(flags: Record<string, boolean>) {
  for (const [id, enabled] of Object.entries(flags)) applyFeatureFlagIntent({ kind: "flag", id, enabled });
}

interface Fixture {
  registry: InstanceType<typeof Registry>;
  replies: InstanceType<typeof ReplyManager>;
  sessionId: string;
  identity: string;
  jobs: AnnouncementJob[];
  parts: { value: boolean };
}

let sequence = 0;
async function fixture(t: TestContext, options: { filing?: boolean; replies?: Partial<VoiceConfig["spokenReplies"]> } = {}): Promise<Fixture> {
  setFlags({ voice: true, "voice-spoken-replies": true, "voice-answer-length": true, "voice-inbox-replies": !!options.filing });
  t.after(() => setFlags({ voice: false, "voice-spoken-replies": false, "voice-answer-length": false, "voice-inbox-replies": false }));
  setVoiceConfig({ muted: false, speech: { playback: true }, spokenReplies: {
    directAnswers: true, completionAcknowledgment: true, scope: "addressed", intent: "questions", answerLength: "detailed",
    replyFiling: "unspoken", replyScope: "voice-and-cued", ...options.replies } });
  openDb().exec("DELETE FROM voice_replies; DELETE FROM reply_mutes; DELETE FROM voice_announcements");
  const registry = new Registry();
  const sessionId = `sdk:length-${++sequence}`;
  registry.registerSdkSession({ id: sessionId, name: "Finch", cwd: "/test", agent: "claude", agentSessionId: `length-${sequence}` });
  const identity = registry.operatorReplyIdentity(sessionId)!;
  const parts = { value: true };
  t.mock.method(voiceStateStore, "speakerUnavailable", () => null);
  t.mock.method(voiceStateStore, "speechParts", () => parts.value);
  const jobs: AnnouncementJob[] = [];
  t.mock.method(voiceStateStore.speech, "open", (_purpose: string, _text: string, _card: null, job: AnnouncementJob) => {
    jobs.push(job);
    return { id: `job-${jobs.length}` };
  });
  const replies = new ReplyManager(registry, { speakerUnavailable: () => null, speechParts: () => parts.value });
  t.after(() => replies.stop());
  return { registry, replies, sessionId, identity, jobs, parts };
}

interface Request {
  kind?: "information" | "work";
  policy?: string | null;
  level?: SpokenAnswerLevel | null;
  takeaway?: string | null;
  spokenAnswer?: string;
  /** The spoken answer the Replies owner stores, when it differs from the one speech keeps in memory. */
  storedAnswer?: string;
  covers?: boolean;
  written?: string;
}

/** Deliver, stage and confirm one operator request, as the outbox, `spoken_reply` and the scan do. */
function request(f: Fixture, id: string, options: Request = {}) {
  const { kind = "information", policy = "questions", level = "detailed", takeaway = TAKEAWAY, spokenAnswer = SPOKEN_ANSWER,
    storedAnswer = spokenAnswer, covers, written = "Fixed the flaky scan test; CI is green on the branch." } = options;
  createPendingTurn({ noteKey: f.sessionId, id, text: "Why did CI fail?", now: Date.now(),
    operatorTarget: { sessionId: f.sessionId, answerPolicy: policy, answerLevel: level } });
  const turn = claimNextPendingTurn(f.sessionId, Date.now())!;
  assert.equal(turn.answerLevel ?? null, level, "the level queued with the message reaches its claim");
  retireDeliveredPendingTurnKey(id, turn.revision, Date.now(), null, f.sessionId, f.identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(id);
  const reply = { requestId: id, kind, final: true, ...(takeaway ? { takeaway } : {}), ...(spokenAnswer && { spokenAnswer }), ...(covers && { covers }) } as const;
  const receipt = stageWrittenReply(f.sessionId, f.identity, reply)?.receipt;
  f.replies.stage(f.sessionId, id, { ...(takeaway ? { takeaway } : {}), covers, spokenAnswer: storedAnswer, level });
  const native = toMessage({ type: "assistant", uuid: id + "-final", message: { role: "assistant",
    content: written + (receipt ? "\n\n[mission-control:final receipt=" + receipt + "]" : ""), stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(f.identity, native), id);
  admitWrittenAnswer(f.registry, f.sessionId, id, "receipt", { recordId: id + "-final", text: written }, f.replies);
  return f.jobs.at(-1);
}

/** The line as the manager would say it, with its budget, then hand it off and end it. */
function play(job: AnnouncementJob, outcome: AnnouncementOutcome): { line: string; budget: string | null } {
  const line = job.render();
  const budget = job.budget?.() ?? null;
  const tail = job.tail?.();
  job.handedOff?.();
  job.settled?.(outcome);
  return { line: tail ? `${line} ${tail}` : line, budget };
}

const filed = (id: string) => (openDb().prepare("SELECT state FROM voice_replies WHERE request_id = ?").get(id) as { state: string } | undefined)?.state;

test("the level is decided when a candidate is queued, and in detail raises a Brief setting for one message", async t => {
  await fixture(t, { replies: { answerLength: "brief" } });
  assert.equal(operatorAnswerLevel("Finch, in detail: why did CI fail?", "questions"), "detailed");
  assert.equal(operatorAnswerLevel("Why did CI fail?", "questions"), "brief");
  assert.equal(operatorAnswerLevel("In detail: why did CI fail?", null), null, "in detail never makes a message a candidate");
  setVoiceConfig({ spokenReplies: { answerLength: "extended" } });
  assert.equal(operatorAnswerLevel("In detail: why?", "explicit"), "extended", "never shortened");
  assert.match(markOperatorRequest("Why?", "r-line", "questions", "extended"), /spokenAnswer of eight to ten sentences/u);
  assert.equal(parseRequestLine(markOperatorRequest("Why?", "r-line", "questions", "detailed"))?.requestId, "r-line");
  setFlags({ "voice-answer-length": false });
  assert.equal(operatorAnswerLevel("In detail: why?", "questions"), null);
  assert.doesNotMatch(markOperatorRequest("Why?", "r-off", "questions", "extended"), /spokenAnswer/u, "flag off: today's request line");
});

test("a Detailed answer speaks the spoken answer at its budget, and falls back to the takeaway, then the cue", async t => {
  const f = await fixture(t);
  assert.deepEqual(play(request(f, "long")!, "finished"), { line: SPOKEN_ANSWER, budget: "detailed" });
  assert.equal((openDb().prepare("SELECT answer_level FROM operator_request_deliveries WHERE request_id = 'long'").get() as { answer_level: string }).answer_level, "detailed");
  // Over budget, or unsafe to say: the brief takeaway, held to the shared budget.
  const six = "One. Two. Three. Four. Five. Six.";
  assert.deepEqual(play(request(f, "over", { spokenAnswer: six })!, "finished"), { line: TAKEAWAY, budget: null });
  assert.deepEqual(play(request(f, "unsafe", { spokenAnswer: "See https://ci.example.com/1 for the log." })!, "finished"), { line: TAKEAWAY, budget: null });
  // Neither usable: the generic cue.
  assert.deepEqual(play(request(f, "cue", { spokenAnswer: six, takeaway: "See https://ci.example.com." })!, "finished"), { line: DIRECT_ANSWER_FALLBACK, budget: null });
  // A Brief delivery never speaks a spoken answer, even if the agent supplied one.
  assert.deepEqual(play(request(f, "brief", { level: "brief" })!, "finished"), { line: TAKEAWAY, budget: null });
  assert.deepEqual(play(request(f, "unrecorded", { level: null })!, "finished"), { line: TAKEAWAY, budget: null }, "a row without a level is Brief");
});

test("a listener without audioParts, or the preview off, gets the brief takeaway", async t => {
  const f = await fixture(t);
  f.parts.value = false;
  assert.deepEqual(play(request(f, "old-listener")!, "finished"), { line: TAKEAWAY, budget: null });
  f.parts.value = true;
  const job = request(f, "turned-off")!;
  setFlags({ "voice-answer-length": false });
  assert.deepEqual(play(job, "finished"), { line: TAKEAWAY, budget: null }, "read at every render");
});

test("a Detailed work completion speaks the agent's account only with Direct answers on", async t => {
  const f = await fixture(t);
  // Not eligible as a direct answer (a work request under "questions"), but the completion slot.
  assert.deepEqual(play(request(f, "work", { kind: "work" })!, "finished"), { line: SPOKEN_ANSWER, budget: "detailed" });
  setVoiceConfig({ spokenReplies: { directAnswers: false } });
  assert.deepEqual(play(request(f, "work-off", { kind: "work" })!, "finished"), { line: DIRECT_ANSWER_FALLBACK, budget: null },
    "with Direct answers off the completion slot names no content");
  setVoiceConfig({ spokenReplies: { directAnswers: true, completionAcknowledgment: false } });
  const queued = f.jobs.length;
  request(f, "work-silent", { kind: "work" });
  assert.equal(f.jobs.length, queued, "no completion acknowledgment: nothing is queued to say");
});

test("with filing on, a complete spoken answer played to the end files nothing; every interruption files the reply", async t => {
  const f = await fixture(t, { filing: true });
  const complete = play(request(f, "complete", { covers: true, written: "Fixed the flaky scan test. CI is green on the branch." })!, "finished");
  assert.deepEqual(complete, { line: SPOKEN_ANSWER, budget: "detailed" }, "complete: no tail");
  assert.equal(filed("complete"), undefined, "nothing filed");
  // A talk-key press (barge-in), a failed or late part, a routing question cutting in, Stop, mute
  // or a call all end the job as stopped; a listener failure as failed or timed out.
  for (const outcome of ["stopped", "failed", "timed-out"] as const) {
    request(f, `cut-${outcome}`, { covers: true, written: "Fixed the flaky scan test. CI is green on the branch." });
    play(f.jobs.at(-1)!, outcome);
    assert.equal(filed(`cut-${outcome}`), "filed", outcome);
  }
  // `covers` describes the spoken answer: when the takeaway played in its place it is not complete.
  f.parts.value = false;
  const fallback = play(request(f, "fallback", { covers: true, written: "Fixed the flaky scan test. CI is green on the branch." })!, "finished");
  assert.deepEqual(fallback, { line: `${TAKEAWAY} ${REPLY_MORE_IN_INBOX}`, budget: null });
  assert.equal(filed("fallback"), "filed");
  // Without covers the spoken answer is followed by where the rest is, as its last part.
  f.parts.value = true;
  assert.equal(play(request(f, "uncovered")!, "finished").line, `${SPOKEN_ANSWER} ${REPLY_MORE_IN_INBOX}`);
  assert.equal(filed("uncovered"), "filed");
  // The stored Reply keeps the spoken answer and its level for Play.
  const row = openDb().prepare("SELECT spoken_answer, spoken_level FROM voice_replies WHERE request_id = 'uncovered'").get() as { spoken_answer: string; spoken_level: string };
  assert.deepEqual({ ...row }, { spoken_answer: SPOKEN_ANSWER, spoken_level: "detailed" });
  assert.notEqual(REPLY_IN_INBOX, "");
});

test("covers attests only the spoken answer the line speaks: a different stored answer files the reply", async t => {
  const f = await fixture(t, { filing: true });
  // Speech kept the first answer it was given; the Replies row holds a later, different one, as
  // when the agent stages again after Replies in the inbox turned on.
  const job = request(f, "restaged", { covers: true, storedAnswer: "Finch fixed it. Nothing else changed. CI is green.",
    written: "Fixed the flaky scan test. CI is green on the branch." })!;
  assert.deepEqual(play(job, "finished"), { line: `${SPOKEN_ANSWER} ${REPLY_MORE_IN_INBOX}`, budget: "detailed" },
    "not attested, so the rest is in the inbox");
  assert.equal(filed("restaged"), "filed", "finished, but what played is not what was attested");
});

test("Play says when only a long answer was stored and this listener cannot play it in parts", async t => {
  const f = await fixture(t, { filing: true });
  play(request(f, "long-only", { takeaway: "See https://ci.example.com." })!, "stopped");
  assert.equal(filed("long-only"), "filed");
  f.parts.value = false;
  assert.equal(f.replies.playUnavailable("long-only"), LONG_ANSWER_UNPLAYABLE, "not 'No spoken version was written.'");
  f.parts.value = true;
  assert.equal(f.replies.playUnavailable("long-only"), null);
  setFlags({ "voice-answer-length": false });
  assert.equal(f.replies.playUnavailable("long-only"), NO_SPOKEN_VERSION, "with the preview off no stored version may be said");
});

test("under focused-inbox and unspoken, realistic Detailed spoken answers with covers suppress, including spokenAnswer-only staging", async t => {
  const f = await fixture(t, { filing: true });
  setFlags({ "focused-inbox": true });
  t.after(() => setFlags({ "focused-inbox": false }));

  // Exact Sidekick confirmation pattern: natural spoken paraphrase + filename in written final.
  const sidekickSpoken = "Done. I opened the archived Local Inspector failure investigation scout report in your default browser.";
  const sidekickWritten = "Opened the archived Investigate recent Local Inspector failures scout report (report.html) in your default browser.";
  const sidekick = play(request(f, "sidekick-report", {
    takeaway: "Opened the archived scout report.",
    spokenAnswer: sidekickSpoken,
    covers: true,
    written: sidekickWritten,
  })!, "finished");
  assert.deepEqual(sidekick, { line: sidekickSpoken, budget: "detailed" }, "no More is in your inbox tail");
  assert.equal(filed("sidekick-report"), undefined, "completed detailed reply with covers suppresses under unspoken");

  // Staging spokenAnswer with covers: true and no separate takeaway still attests and suppresses.
  const spokenOnly = "All twelve unit checks passed on the branch with no warnings.";
  const spokenOnlyResult = play(request(f, "spoken-only-attested", {
    takeaway: null,
    spokenAnswer: spokenOnly,
    covers: true,
    written: "All 12 checks passed on `main` ([PR #42](https://github.com/org/repo/pull/42)).",
  })!, "finished");
  assert.deepEqual(spokenOnlyResult, { line: spokenOnly, budget: "detailed" });
  assert.equal(filed("spoken-only-attested"), undefined, "spokenAnswer-only staging attests covers when spoken-answer finishes");

  // Mismatched spokenAnswer-only attestation (takeaway: null, covers: true, queued !== stored) must NOT suppress.
  const mismatchedSpokenOnly = play(request(f, "spoken-only-mismatched", {
    takeaway: null,
    spokenAnswer: "First spoken answer kept in memory.",
    storedAnswer: "Later restaged spoken answer stored in replies.",
    covers: true,
    written: "First spoken answer kept in memory.",
  })!, "finished");
  assert.deepEqual(
    mismatchedSpokenOnly,
    { line: `First spoken answer kept in memory. ${REPLY_MORE_IN_INBOX}`, budget: "detailed" },
    "mismatched spokenAnswer-only staging must not be treated as attested",
  );
  assert.equal(filed("spoken-only-mismatched"), "filed", "mismatched spokenAnswer-only reply must file in the Inbox");

  // A written visual block (fenced code) still vetoes covers and files.
  const withFence = play(request(f, "detailed-fence", {
    spokenAnswer: sidekickSpoken,
    covers: true,
    written: sidekickWritten + "\n```\nopen report.html\n```",
  })!, "finished");
  assert.deepEqual(withFence, { line: `${sidekickSpoken} ${REPLY_MORE_IN_INBOX}`, budget: "detailed" });
  assert.equal(filed("detailed-fence"), "filed");
});
