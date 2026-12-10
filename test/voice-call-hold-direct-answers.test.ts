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
