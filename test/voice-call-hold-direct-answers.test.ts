import { fixtureSupervisorEnv } from "./helpers/voice-supervisor.ts";
import assert from "node:assert/strict";
import test, { before } from "node:test";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";

// Direct answers and work-start acknowledgments held during a call, through the real producers
// (`direct-answer-playback.ts`) and the daemon's real voice state: the chip each one is held with,
// and that nothing reaches synthesis. Speaker availability is the only stand-in, as in
// `voice-speech-announcements.test.ts`: a unit test has no listener or downloaded voice.

Object.assign(process.env, fixtureSupervisorEnv);
before(() => ensureNativeStateLockAddon());

test("a call holds a work start as an update, a task's final as done and a question's answer as a reply, and speaks none of them", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { openDb, createPendingTurn, claimNextPendingTurn, retireDeliveredPendingTurnKey } = await import("../src/server/db.ts");
  const { bindWrittenReply, stageWrittenReply } = await import("../src/server/voice/direct-answer-records.ts");
  const { admitWrittenAnswer, admitWorkStart } = await import("../src/server/voice/direct-answer-playback.ts");
  const { toMessage } = await import("../src/server/harness/claude/transcript.ts");
  const { VoiceShellReportSchema } = await import("../src/shared/voice.ts");
  type SpokenReplyKind = import("../src/shared/voice-direct-answers.ts").SpokenReplyKind;

  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const saved = getVoiceConfig();
  t.after(() => setVoiceConfig({ muted: saved.muted, spokenReplies: saved.spokenReplies }));
  setVoiceConfig({ muted: false, spokenReplies: { directAnswers: true, completionAcknowledgment: true, workStarted: true, holdDuringCalls: true } });
  t.mock.method(voiceStateStore, "speakerUnavailable", () => null);
  t.after(() => voiceStateStore.reset());
  openDb().exec("DELETE FROM voice_call_holds; DELETE FROM voice_call_hold_state;");

  const registry = new Registry();
  const sessionId = "sdk:held-answers";
  registry.registerSdkSession({ id: sessionId, name: "Finch", cwd: "/test", agent: "claude", agentSessionId: "held-answers" });
  const identity = registry.operatorReplyIdentity(sessionId)!;
  let now = 1;
  /** Deliver an operator request, then verify the agent's written final for it, as the transcript owner does. */
  function deliver(requestId: string, text: string) {
    createPendingTurn({ noteKey: sessionId, id: requestId, text, now: now++, operatorTarget: { sessionId, answerPolicy: "explicit" } });
    const turn = claimNextPendingTurn(sessionId, now++)!;
    retireDeliveredPendingTurnKey(requestId, turn.revision, Date.now(), null, sessionId, identity);
  }
  function verifyFinal(requestId: string, kind: SpokenReplyKind, takeaway: string) {
    const receipt = stageWrittenReply(sessionId, identity, { requestId, kind, final: true, takeaway })?.receipt;
    assert.ok(receipt);
    const message = toMessage({ type: "assistant", uuid: requestId + "-final", message: { role: "assistant", stop_reason: "end_turn",
      content: takeaway + "\n\n[mission-control:final receipt=" + receipt + "]" } })!;
    assert.equal(bindWrittenReply(identity, message), requestId);
    admitWrittenAnswer(registry, sessionId, requestId, "receipt", { recordId: requestId + "-final", text: takeaway });
  }

  deliver("fix-ci", "Fix CI");
  deliver("ci-status", "Did CI pass?");
  voiceStateStore.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true }));
  assert.equal(voiceStateStore.holdingForCall(), true);

  assert.equal(admitWorkStart(registry, sessionId, identity, "fix-ci"), true);
  verifyFinal("fix-ci", "work", "Phase 1 is merged. Phase 2 can start.");
  verifyFinal("ci-status", "information", "CI passed on the branch.");

  const held = voiceStateStore.callHolds.list();
  assert.deepEqual(held.lines.map(line => [line.kind, line.text]), [
    ["update", "I’m on it."],
    ["done", "Phase 1 is merged. Phase 2 can start."],
    ["reply", "CI passed on the branch."],
  ]);
  assert.ok(held.lines.every(line => line.speaker === "session:" + sessionId && line.name === "Finch" && line.readAt === null));
  assert.equal(held.summary.unread, 3);
  assert.equal(voiceStateStore.speech.live, null, "nothing was admitted to play, so nothing reaches synthesis");

  // Without the hold, the same call drops a direct answer instead of keeping it.
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  deliver("dropped", "Anything else?");
  verifyFinal("dropped", "information", "Nothing else is needed.");
  assert.equal(voiceStateStore.callHolds.list().lines.length, 3);
});

test("with Replies on, a direct answer a call holds is kept for the tray and also filed in the inbox, since none of it was heard", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { openDb, createPendingTurn, claimNextPendingTurn, retireDeliveredPendingTurnKey } = await import("../src/server/db.ts");
  const { bindWrittenReply, stageWrittenReply } = await import("../src/server/voice/direct-answer-records.ts");
  const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
  const { ReplyManager } = await import("../src/server/voice-replies.ts");
  const { toMessage } = await import("../src/server/harness/claude/transcript.ts");
  const { VoiceShellReportSchema } = await import("../src/shared/voice.ts");

  for (const id of ["voice", "voice-spoken-replies", "voice-inbox-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const saved = getVoiceConfig();
  t.after(() => setVoiceConfig({ muted: saved.muted, spokenReplies: saved.spokenReplies }));
  setVoiceConfig({ muted: false, spokenReplies: { directAnswers: true, holdDuringCalls: true, replyFiling: "unspoken", replyScope: "voice-and-cued" } });
  t.mock.method(voiceStateStore, "speakerUnavailable", () => null);
  t.after(() => voiceStateStore.reset());
  openDb().exec("DELETE FROM voice_call_holds; DELETE FROM voice_call_hold_state; DELETE FROM voice_replies; DELETE FROM reply_mutes;");

  const registry = new Registry();
  const sessionId = "sdk:held-and-filed";
  registry.registerSdkSession({ id: sessionId, name: "Finch", cwd: "/test", agent: "claude", agentSessionId: "held-and-filed" });
  const identity = registry.operatorReplyIdentity(sessionId)!;
  const replies = new ReplyManager(registry, { speech: () => voiceStateStore.speech, speakerUnavailable: () => null });
  t.after(() => replies.stop());

  const requestId = "held-status";
  createPendingTurn({ noteKey: sessionId, id: requestId, text: "Did CI pass?", now: 1, operatorTarget: { sessionId, answerPolicy: "explicit" } });
  const turn = claimNextPendingTurn(sessionId, 2)!;
  retireDeliveredPendingTurnKey(requestId, turn.revision, Date.now(), null, sessionId, identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(requestId);
  voiceStateStore.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true }));
  assert.equal(voiceStateStore.holdingForCall(), true);

  // A complete takeaway: heard to the end it would file nothing. Held by the call, it was not heard.
  const takeaway = "CI passed on the branch.";
  const receipt = stageWrittenReply(sessionId, identity, { requestId, kind: "information", final: true, takeaway, covers: true })?.receipt;
  assert.ok(receipt);
  replies.stage(sessionId, requestId, { takeaway, covers: true });
  const message = toMessage({ type: "assistant", uuid: requestId + "-final", message: { role: "assistant", stop_reason: "end_turn",
    content: takeaway + "\n\n[mission-control:final receipt=" + receipt + "]" } })!;
  assert.equal(bindWrittenReply(identity, message), requestId);
  admitWrittenAnswer(registry, sessionId, requestId, "receipt", { recordId: requestId + "-final", text: takeaway }, replies);

  assert.deepEqual(voiceStateStore.callHolds.list().lines.map(line => [line.kind, line.text]), [["reply", takeaway]],
    "the held line is the spoken version, without an inbox cue");
  assert.equal(voiceStateStore.speech.live, null, "nothing plays during the call");
  assert.deepEqual(replies.list().map(reply => [reply.id, reply.text]), [[requestId, takeaway]], "the written reply is filed");
});

// The same producers across the three call settings. `speakerUnavailable` keeps only its call gate (`callRefusal`),
// since a unit test has no listener or voice: what each producer does with that gate is what is measured.
// A line is "admitted" when the producer hands it to the speech manager, which then plays it or holds it.
const MODES = {
  play: { muteDuringCalls: false, holdDuringCalls: false },
  mute: { muteDuringCalls: true, holdDuringCalls: false },
  hold: { muteDuringCalls: true, holdDuringCalls: true },
} as const;

for (const mode of Object.keys(MODES) as (keyof typeof MODES)[]) {
  for (const callOn of [false, true]) {
    test(`${mode} mode, call ${callOn ? "on" : "off"}: a start line, a final line and a direct answer reach the speaker, are held, or are filed as text`, async t => {
      const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
      const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
      const { voiceStateStore } = await import("../src/server/voice/state.ts");
      const { Registry } = await import("../src/server/registry.ts");
      const { openDb, createPendingTurn, claimNextPendingTurn, retireDeliveredPendingTurnKey } = await import("../src/server/db.ts");
      const { bindWrittenReply, stageWrittenReply } = await import("../src/server/voice/direct-answer-records.ts");
      const { admitWrittenAnswer, admitWorkStart } = await import("../src/server/voice/direct-answer-playback.ts");
      const { ReplyManager } = await import("../src/server/voice-replies.ts");
      const { toMessage } = await import("../src/server/harness/claude/transcript.ts");
      const { VoiceShellReportSchema } = await import("../src/shared/voice.ts");
      type SpokenReplyKind = import("../src/shared/voice-direct-answers.ts").SpokenReplyKind;
      type AnnouncementJob = import("../src/server/voice/speech.ts").AnnouncementJob;

      for (const id of ["voice", "voice-spoken-replies", "voice-inbox-replies"] as const) {
        applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
        t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
      }
      const saved = getVoiceConfig();
      t.after(() => setVoiceConfig({ muted: saved.muted, spokenReplies: saved.spokenReplies }));
      setVoiceConfig({ muted: false, spokenReplies: { directAnswers: true, completionAcknowledgment: true, workStarted: true,
        replyFiling: "unspoken", replyScope: "voice-and-cued", ...MODES[mode] } });
      // The gate keeps only its call part (`callRefusal`): a unit test has no listener or voice.
      t.mock.method(voiceStateStore, "speakerUnavailable", (_voiceId: string, _state?: unknown, queueDuringTalk = false) =>
        voiceStateStore.callRefusal(queueDuringTalk));
      // Every line the producers hand to the speech manager, as the manager would play it.
      const open = t.mock.method(voiceStateStore.speech, "open");
      t.after(() => voiceStateStore.reset());
      openDb().exec("DELETE FROM voice_call_holds; DELETE FROM voice_call_hold_state; DELETE FROM voice_replies; DELETE FROM reply_mutes;");

      const registry = new Registry();
      const sessionId = "sdk:matrix-" + mode + (callOn ? "-call" : "-quiet");
      registry.registerSdkSession({ id: sessionId, name: "Finch", cwd: "/test", agent: "claude", agentSessionId: sessionId });
      const identity = registry.operatorReplyIdentity(sessionId)!;
      const replies = new ReplyManager(registry, { speech: () => voiceStateStore.speech,
        speakerUnavailable: () => voiceStateStore.callRefusal(true) });
      t.after(() => replies.stop());
      let now = 1;
      const deliver = (requestId: string, text: string) => {
        createPendingTurn({ noteKey: sessionId, id: requestId, text, now: now++, operatorTarget: { sessionId, answerPolicy: "explicit" } });
        const turn = claimNextPendingTurn(sessionId, now++)!;
        retireDeliveredPendingTurnKey(requestId, turn.revision, Date.now(), null, sessionId, identity);
        openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(requestId);
      };
      const verifyFinal = (requestId: string, kind: SpokenReplyKind, takeaway: string) => {
        const receipt = stageWrittenReply(sessionId, identity, { requestId, kind, final: true, takeaway, covers: true })?.receipt;
        assert.ok(receipt);
        replies.stage(sessionId, requestId, { takeaway, covers: true });
        const message = toMessage({ type: "assistant", uuid: requestId + "-final", message: { role: "assistant", stop_reason: "end_turn",
          content: takeaway + "\n\n[mission-control:final receipt=" + receipt + "]" } })!;
        assert.equal(bindWrittenReply(identity, message), requestId);
        admitWrittenAnswer(registry, sessionId, requestId, "receipt", { recordId: requestId + "-final", text: takeaway }, replies);
      };

      const work = "start-and-final-" + mode + callOn;
      const answer = "direct-answer-" + mode + callOn;
      deliver(work, "Fix CI");
      deliver(answer, "Did CI pass?");
      voiceStateStore.acceptShellReport(VoiceShellReportSchema.parse({ callActive: callOn }));
      assert.equal(voiceStateStore.mutingForCall(), callOn && mode !== "play");
      assert.equal(voiceStateStore.holdingForCall(), callOn && mode === "hold");

      assert.equal(admitWorkStart(registry, sessionId, identity, work), true);
      verifyFinal(work, "work", "Phase 1 is merged.");
      verifyFinal(answer, "information", "CI passed on the branch.");

      const lines = open.mock.calls.map(call => call.arguments[3] as AnnouncementJob).map(job => [job.kind, job.render()]);
      const kept = voiceStateStore.callHolds.list().lines;
      const wanted = [["update", "I\u2019m on it."], ["done", "Phase 1 is merged."], ["reply", "CI passed on the branch."]];
      if (callOn && mode === "mute") {
        // Muted and not kept: nothing reaches the speaker, nothing is held, and the answer is filed in the inbox as text.
        assert.deepEqual(lines, [], "mute: no line is handed to the speaker");
        assert.deepEqual(kept, [], "mute: nothing is kept");
        assert.ok(replies.list().some(reply => reply.id === answer && reply.text === "CI passed on the branch."), "mute: the direct answer is filed as text");
      } else {
        // Play (or no call): the start line, the final line and the direct answer each reach the speaker, in the words said outside a call.
        assert.deepEqual(lines, wanted, `${mode}, call ${callOn}: lines handed to the speaker`);
        // Hold keeps all three for after the call; play keeps none.
        if (callOn && mode === "hold") assert.deepEqual(kept.map(line => [line.kind, line.text]), wanted);
        else assert.deepEqual(kept, [], `${mode}, call ${callOn}: nothing is kept`);
      }
    });
  }
}
