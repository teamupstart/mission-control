import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { Hono } from "hono";
import { tempDir } from "./temp-root.mjs";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";

Object.assign(process.env, fixtureSupervisorEnv);
const home = tempDir("mission-voice-mic-mute-");
process.env.MISSION_HOME = home;

before(() => ensureNativeStateLockAddon());

const { ensureToken } = await import("../src/server/auth.ts");
const {
  claimNextPendingTurn, closeDb, createPendingTurn, openDb, retireDeliveredPendingTurnKey,
} = await import("../src/server/db.ts");
const { applyFeatureFlagIntent, featureEnabled } = await import("../src/server/feature-flags/index.ts");
const { toMessage } = await import("../src/server/harness/claude/transcript.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReportManager } = await import("../src/server/reports.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { ReplyManager } = await import("../src/server/voice-replies.ts");
const { announcementClaims } = await import("../src/server/voice/announcement-claims.ts");
const { InboxAnnouncer } = await import("../src/server/voice/announcements.ts");
const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
const { admitWorkStart, admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
const { operatorAnswerLevel, operatorAnswerPolicy } = await import("../src/server/voice/direct-answer-policy.ts");
const { bindWrittenReply, stageWrittenReply } = await import("../src/server/voice/direct-answer-records.ts");
const { voiceHostTimeUs } = await import("../src/server/voice/host-clock.ts");
const { speechModelManager } = await import("../src/server/voice/models.ts");
const { registerVoiceRoutes } = await import("../src/server/voice/routes.ts");
const { registerSpeakerRoutes } = await import("../src/server/voice/speaker-routes.ts");
const { speakerStore } = await import("../src/server/voice/speakers.ts");
const { voiceStateStore, wireVoiceStateEvents } = await import("../src/server/voice/state.ts");
const { VOICE_SUPERVISOR_PROOF_HEADER } = await import("../src/server/voice/supervisor-auth.ts");
const { NeuralSynthesizer } = await import("../src/server/voice/synthesizer.ts");
const {
  VOICE_CONFIG_DEFAULTS, VOICE_FLAG, VOICE_LISTENER_PROTOCOL_VERSION, VOICE_MODEL_STATE_NONE, VoiceShellReportSchema,
} = await import("../src/shared/voice.ts");
const { VOICE_ANSWER_LENGTH_FLAG, VOICE_SPOKEN_REPLIES_FLAG } = await import("../src/shared/voice-announcements.ts");
const { VOICE_INBOX_REPLIES_FLAG } = await import("../src/shared/voice-replies.ts");
const { focusLinePossible, VOICE_INSTANCE_HEADER } = await import("../src/shared/voice-speech.ts");

const token = ensureToken();
const registry = new Registry();
for (const name of ["Steve", "Will"]) {
  registry.registerSdkSession({ id: "sdk:" + name, agent: "claude", name, cwd: home, agentSessionId: "agent:" + name });
}
const announcer = new InboxAnnouncer({
  registry,
  speakers: speakerStore,
  claims: announcementClaims,
  speech: () => voiceStateStore.speech,
  enabled: featureEnabled,
  config: getVoiceConfig,
  now: Date.now,
});
const replies = new ReplyManager(registry, {
  speech: () => voiceStateStore.speech,
  speakerUnavailable: voiceId => voiceStateStore.replyPlayUnavailable(voiceId),
});
const reviews = new ReviewManager(registry, { announcements: announcer });
const reports = new ReportManager(registry, { announcements: announcer, replies });
const server = new Hono();
registerVoiceRoutes(server, voiceStateStore);
registerSpeakerRoutes(server, registry, voiceStateStore);
const stopEvents = wireVoiceStateEvents(() => {});

after(() => {
  stopEvents();
  reports.stop();
  replies.stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const flush = async () => {
  for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve));
};

let turnClock = 1;

function resetDbTables() {
  openDb().exec(`
    DELETE FROM voice_call_holds;
    DELETE FROM voice_call_hold_state;
    DELETE FROM voice_replies;
    DELETE FROM reply_mutes;
    DELETE FROM voice_announcements;
    DELETE FROM operator_request_deliveries;
    DELETE FROM pending_turns;
    DELETE FROM reviews;
    DELETE FROM reports;
  `);
}

function clearVoiceStateFiles() {
  rmSync(join(home, "voice"), { recursive: true, force: true });
  rmSync(join(home, "voice-speech-used"), { force: true });
}

function setupRig(t: TestContext, options: { audioParts?: boolean } = {}) {
  resetDbTables();
  voiceStateStore.reset();
  clearVoiceStateFiles();
  const flags = [VOICE_FLAG, VOICE_SPOKEN_REPLIES_FLAG, VOICE_INBOX_REPLIES_FLAG, VOICE_ANSWER_LENGTH_FLAG] as const;
  for (const id of flags) applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
  setVoiceConfig({
    ...VOICE_CONFIG_DEFAULTS,
    listeningMode: "always-on",
    muted: false,
    autoMuteDuringCalls: true,
    focusSpoken: true,
    speech: { voice: null, playback: true, speedIncrease: 0 },
    spokenReplies: {
      ...VOICE_CONFIG_DEFAULTS.spokenReplies,
      directAnswers: true,
      workStarted: true,
      completionAcknowledgment: true,
      inboxQuestions: true,
      reports: true,
      privateAnnouncements: false,
      holdDuringCalls: true,
      answerLength: "brief",
      scope: "addressed",
      intent: "questions",
    },
  });
  speakerStore.setMuted("session:sdk:Steve", false);
  speakerStore.setMuted("session:sdk:Will", false);

  const synthesized: Array<{ text: string; voice: string }> = [];
  t.mock.method(speechModelManager, "state", () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" as const }));
  t.mock.method(NeuralSynthesizer.prototype, "synthesize", async (text: string, voice: { id: string }) => {
    synthesized.push({ text, voice: voice.id });
    return { durationMs: 60, wav: new Uint8Array([82, 73, 70, 70]) };
  });

  const supervisor = fixtureVoiceSupervisor("dev");
  const listenerId = randomUUID();
  const headers = {
    host: "localhost",
    "content-type": "application/json",
    "x-harness-token": token,
    "x-voice-listener-id": listenerId,
    [VOICE_INSTANCE_HEADER]: supervisor.instance,
  };
  const request = (path: string, body?: unknown, method?: string) => server.request(path, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const player = {
    async start() {
      const report = await server.request("/voice/listener/supervised", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-harness-token": token,
          [VOICE_SUPERVISOR_PROOF_HEADER]: supervisor.proof("started"),
        },
        body: JSON.stringify({ instance: supervisor.instance, state: "started" }),
      });
      assert.equal(report.status, 200, await report.text());
      const hello = await request("/voice/listener/hello", {
        version: VOICE_LISTENER_PROTOCOL_VERSION,
        backend: "fluidaudio",
        devices: [{ id: "built-in", name: "Built-in microphone", builtIn: true }],
        modelLoaded: true,
        microphone: "granted",
        speech: { audio: true, ...(options.audioParts && { audioParts: true }), systemVoices: [] },
      });
      assert.equal(hello.status, 200, await hello.text());
    },
    async stop() {
      await server.request("/voice/listener/supervised", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-harness-token": token,
          [VOICE_SUPERVISOR_PROOF_HEADER]: supervisor.proof("exited"),
        },
        body: JSON.stringify({ instance: supervisor.instance, state: "exited" }),
      });
    },
    async poll(revision?: string) {
      const query = revision ? "?revision=" + encodeURIComponent(revision) : "";
      return (await request("/voice/listener/directive" + query)).json();
    },
    audio(id: string, part?: number) {
      const query = part === undefined ? "" : "?part=" + part;
      return request("/voice/speech/jobs/" + id + "/audio" + query);
    },
    event(id: string, type: "started" | "ended" | "part-ended", extra: Record<string, unknown> = {}) {
      return request("/voice/speech/jobs/" + id + "/events", {
        type,
        ...(type === "ended" && !("outcome" in extra) && { outcome: "finished" }),
        ...extra,
      });
    },
  };

  t.after(async () => {
    await player.stop();
    speakerStore.setMuted("session:sdk:Steve", false);
    speakerStore.setMuted("session:sdk:Will", false);
    setVoiceConfig(VOICE_CONFIG_DEFAULTS);
    for (const id of flags) applyFeatureFlagIntent({ kind: "flag", id, enabled: false });
    voiceStateStore.reset();
    clearVoiceStateFiles();
  });

  function reportShortcut(pushToTalk: boolean, callActive = false) {
    const state = voiceStateStore.state();
    const at = voiceHostTimeUs();
    voiceStateStore.acceptShellReport(VoiceShellReportSchema.parse({
      registeredHotkey: state.configuredHotkey,
      pushToTalkSession: state.pushToTalkSession,
      capabilities: { hotkey: { available: true } },
      reportedAtHostUs: at,
      pushToTalk,
      callActive,
      ...(pushToTalk ? { pushToTalkPressedAtHostUs: at } : { pushToTalkReleasedAtHostUs: at }),
    }));
    return at;
  }

  function deliverDirectAnswer(
    sessionId: string,
    requestId: string,
    prompt: string,
    takeaway: string,
    opts: { channel?: "typed" | "voice"; choice?: boolean; kind?: "information" | "work"; spokenAnswer?: string } = {},
  ) {
    const channel = opts.channel ?? "typed";
    const policy = operatorAnswerPolicy(prompt, channel, opts.choice);
    assert.ok(policy, `expected answer policy for ${prompt}`);
    const level = operatorAnswerLevel(prompt, policy);
    const identity = registry.operatorReplyIdentity(sessionId)!;
    createPendingTurn({
      noteKey: sessionId,
      id: requestId,
      text: prompt,
      now: turnClock++,
      operatorTarget: { sessionId, answerPolicy: policy, answerLevel: level },
    });
    const turn = claimNextPendingTurn(sessionId, turnClock++)!;
    retireDeliveredPendingTurnKey(requestId, turn.revision, Date.now(), null, sessionId, identity);
    const receipt = stageWrittenReply(sessionId, identity, {
      requestId,
      kind: opts.kind ?? "information",
      final: true,
      takeaway,
      ...(opts.spokenAnswer && { spokenAnswer: opts.spokenAnswer }),
    })?.receipt;
    assert.ok(receipt, "expected receipt");
    const finalText = opts.spokenAnswer ?? takeaway;
    const message = toMessage({
      type: "assistant",
      uuid: requestId + "-final",
      message: {
        role: "assistant",
        stop_reason: "end_turn",
        content: finalText + "\n\n[mission-control:final receipt=" + receipt + "]",
      },
    })!;
    assert.equal(bindWrittenReply(identity, message), requestId);
    admitWrittenAnswer(registry, sessionId, requestId, "receipt", { recordId: requestId + "-final", text: finalText });
  }

  return { synthesized, player, request, reportShortcut, deliverDirectAnswer };
}

test("reproduces saved voice.muted=true in push-to-talk: explicit and addressed spoken replies remain eligible and reach the listener", async t => {
  const { synthesized, player, request, reportShortcut, deliverDirectAnswer } = setupRig(t);
  // Exact observed bug state: stored muted=true alongside push-to-talk and speech.playback=true.
  setVoiceConfig({ listeningMode: "push-to-talk", muted: true, speech: { playback: true } });
  await player.start();
  reportShortcut(false);

  const state = voiceStateStore.state();
  assert.equal(state.mode, "waiting-for-key");
  assert.equal(state.muted, true);
  assert.equal(operatorAnswerPolicy("Answer aloud: did CI pass?", "typed"), "explicit");
  assert.equal(operatorAnswerPolicy("Check build status", "typed", true), "explicit");
  assert.equal(operatorAnswerPolicy("Did CI pass?", "voice"), "questions");

  const summary = await (await request("/api/voice/speakers?session=sdk:Steve")).json();
  assert.equal(summary.unavailable, null);
  assert.equal(summary.muted, false);

  // Work-started cue and explicit direct answer both reach the listener without switching to Always-on or unmuting.
  const identity = registry.operatorReplyIdentity("sdk:Steve")!;
  createPendingTurn({
    noteKey: "sdk:Steve",
    id: "ptt-work-1",
    text: "Answer aloud: run tests",
    now: turnClock++,
    operatorTarget: { sessionId: "sdk:Steve", answerPolicy: "explicit" },
  });
  const turn = claimNextPendingTurn("sdk:Steve", turnClock++)!;
  retireDeliveredPendingTurnKey("ptt-work-1", turn.revision, Date.now(), null, "sdk:Steve", identity);
  assert.equal(admitWorkStart(registry, "sdk:Steve", identity, "ptt-work-1"), true);
  await flush();
  const startDirective = await player.poll();
  assert.equal(startDirective.capture, false);
  assert.equal(startDirective.speak.kind, "audio");
  assert.equal(synthesized.at(-1)?.text, "I’m on it.");
  assert.equal((await player.audio(startDirective.speak.id)).status, 200);
  assert.equal((await player.event(startDirective.speak.id, "started")).status, 200);
  assert.equal((await player.event(startDirective.speak.id, "ended")).status, 200);

  deliverDirectAnswer("sdk:Steve", "ptt-answer-1", "Answer aloud: did CI pass?", "CI passed on the branch.");
  await flush();
  const answerDirective = await player.poll();
  assert.equal(answerDirective.capture, false);
  assert.equal(answerDirective.speak.kind, "audio");
  assert.equal(synthesized.at(-1)?.text, "CI passed on the branch.");
  assert.equal((await player.event(answerDirective.speak.id, "started")).status, 200);
  assert.equal((await player.event(answerDirective.speak.id, "ended")).status, 200);

  // An addressed voice question (questions policy) also reaches the listener under the same saved-mute config.
  deliverDirectAnswer("sdk:Will", "ptt-addressed-1", "Did CI pass?", "All checks are green.", { channel: "voice" });
  await flush();
  const addressedDirective = await player.poll();
  assert.equal(addressedDirective.capture, false);
  assert.equal(addressedDirective.speak.kind, "audio");
  assert.equal(synthesized.at(-1)?.text, "All checks are green.");
  assert.equal((await player.event(addressedDirective.speak.id, "started")).status, 200);
  assert.equal((await player.event(addressedDirective.speak.id, "ended")).status, 200);
});

test("Always-on mic mute preserves active and queued playback (including multi-part), allows announcements, confirmations, and Reply Play, and still stops Ask aloud", async t => {
  const { synthesized, player, request, deliverDirectAnswer } = setupRig(t, { audioParts: true });
  setVoiceConfig({
    listeningMode: "always-on",
    muted: false,
    whenUnsure: "ask",
    speech: { playback: true },
    spokenReplies: { answerLength: "detailed" },
  });
  await player.start();
  assert.equal(voiceStateStore.state().mode, "listening");

  // Queue a two-part direct answer from Steve and a second answer from Will behind it.
  deliverDirectAnswer(
    "sdk:Steve",
    "always-on-multipart",
    "Answer aloud: summarize the build",
    "The build passed.",
    { spokenAnswer: "First sentence passed cleanly. Second sentence finished too." },
  );
  deliverDirectAnswer("sdk:Will", "always-on-queued", "Answer aloud: check lint", "Lint passed with zero warnings.");
  await flush();

  const part1 = await player.poll();
  assert.equal(part1.capture, false);
  assert.equal(part1.speak.kind, "audio");
  assert.equal(part1.speak.part, 1);
  assert.equal(part1.speak.last, false);
  assert.equal((await player.event(part1.speak.id, "started")).status, 200);

  // Mute microphone mid-playback via the HTTP route.
  const muteRes = await request("/api/voice/mute", { muted: true });
  assert.equal(muteRes.status, 200);
  assert.equal(voiceStateStore.state().mode, "muted");

  const stillPlaying = await player.poll();
  assert.equal(stillPlaying.capture, false);
  assert.equal(stillPlaying.speak.id, part1.speak.id);
  assert.equal(stillPlaying.speak.kind, "audio", "muting the mic mid-line must not stop playback");
  assert.equal(stillPlaying.speak.part, 1);

  // Part 2 advances and is delivered to the listener while mic remains muted.
  assert.equal((await player.event(part1.speak.id, "part-ended", { part: 1 })).status, 200);
  await flush();
  const part2 = await player.poll();
  assert.equal(part2.capture, false);
  assert.equal(part2.speak.id, part1.speak.id);
  assert.equal(part2.speak.part, 2);
  assert.equal(part2.speak.last, true);
  assert.equal((await player.event(part2.speak.id, "started")).status, 200);
  assert.equal((await player.event(part2.speak.id, "ended")).status, 200);
  await flush();

  // Will's queued answer was NOT dropped by mic mute and now plays while mic is muted.
  const queued = await player.poll();
  assert.equal(queued.capture, false);
  assert.equal(queued.speak.kind, "audio");
  assert.equal(synthesized.at(-1)?.text, "Lint passed with zero warnings.");
  assert.equal((await player.event(queued.speak.id, "started")).status, 200);
  assert.equal((await player.event(queued.speak.id, "ended")).status, 200);

  // While muted in Always-on, speaker summary stays available and inbox announcements, focus confirmations, and Reply Play work.
  const summary = await (await request("/api/voice/speakers?session=sdk:Steve")).json();
  assert.equal(summary.unavailable, null);
  assert.equal(focusLinePossible(getVoiceConfig(), voiceStateStore.state(), false), true);

  reviews.create("sdk:Steve", "input", "Muted mic question", "Should announce while mic is muted.");
  await flush();
  const questionDir = await player.poll();
  assert.equal(questionDir.capture, false);
  assert.equal(questionDir.speak.kind, "audio");
  assert.equal(synthesized.at(-1)?.text, "I need your answer in the inbox: Muted mic question.");
  await player.event(questionDir.speak.id, "started");
  await player.event(questionDir.speak.id, "ended");

  const focusJob = voiceStateStore.speech.open("confirmation", "You're talking to Steve.", null);
  assert.ok(focusJob);
  await flush();
  const focusDir = await player.poll();
  assert.equal(focusDir.capture, false);
  assert.equal(focusDir.speak.id, focusJob.id);
  assert.equal(focusDir.speak.kind, "audio");
  await player.event(focusDir.speak.id, "started");
  await player.event(focusDir.speak.id, "ended");

  const steveVoice = speakerStore.voice("session:sdk:Steve");
  openDb().prepare(`INSERT INTO voice_replies (request_id, session_id, speaker_key, voice_id, author_name, channel, written_text,
    takeaway, state, staged_at, confirmed_at, filed_at) VALUES ('muted-replay', 'sdk:Steve', 'session:sdk:Steve', ?, 'Steve', 'voice',
    'Replay while muted.', 'Replay while muted.', 'filed', 1, 1, ?)`).run(steveVoice, Date.now());
  const replay = replies.play("muted-replay");
  assert.equal(replay.ok, true, JSON.stringify(replay));
  await flush();
  const replayDir = await player.poll();
  assert.equal(replayDir.capture, false);
  assert.equal(replayDir.speak.kind, "audio");
  assert.equal(synthesized.at(-1)?.text, "Replay while muted.");
  await player.event(replayDir.speak.id, "started");
  await player.event(replayDir.speak.id, "ended");

  // Ask aloud STILL stops when mic is muted and refuses while muted (requires Always-on listening).
  assert.equal(voiceStateStore.speech.open("ask", "Steve or Will?", "card-muted")?.state, "failed");
  await request("/api/voice/mute", { muted: false });
  const askJob = voiceStateStore.speech.open("ask", "Steve or Will?", "card-live")!;
  await flush();
  const askDir = await player.poll();
  assert.equal(askDir.speak.id, askJob.id);
  await request("/api/voice/mute", { muted: true });
  assert.deepEqual((await player.poll()).speak, { id: askJob.id, stop: true }, "Ask aloud stops when mic is muted");
  await player.event(askJob.id, "ended");
});

test("switching between muted Always-on and Push-to-talk keeps playing and queued lines intact", async t => {
  const { synthesized, player, reportShortcut, deliverDirectAnswer } = setupRig(t);
  setVoiceConfig({ listeningMode: "push-to-talk", muted: true, speech: { playback: true } });
  await player.start();
  reportShortcut(false);

  deliverDirectAnswer("sdk:Steve", "switch-1", "Answer aloud: first check", "First check passed.");
  deliverDirectAnswer("sdk:Will", "switch-2", "Answer aloud: second check", "Second check passed.");
  await flush();
  const first = await player.poll();
  assert.equal(first.speak.kind, "audio");
  await player.event(first.speak.id, "started");

  // Switch from Push-to-talk to Always-on while saved muted=true -> mode becomes "muted".
  setVoiceConfig({ listeningMode: "always-on" });
  assert.equal(voiceStateStore.state().mode, "muted");
  const afterToAlwaysOn = await player.poll();
  assert.equal(afterToAlwaysOn.capture, false);
  assert.equal(afterToAlwaysOn.speak.id, first.speak.id);
  assert.equal(afterToAlwaysOn.speak.kind, "audio", "switching to muted Always-on must not stop active playback");

  await player.event(first.speak.id, "ended");
  await flush();
  const second = await player.poll();
  assert.equal(second.capture, false);
  assert.equal(second.speak.kind, "audio", "queued reply survived switch to muted Always-on");
  assert.equal(synthesized.at(-1)?.text, "Second check passed.");
  await player.event(second.speak.id, "started");

  // Queue a third reply behind the active line before switching back to Push-to-talk.
  deliverDirectAnswer("sdk:Steve", "switch-3", "Answer aloud: third check", "Third check passed.");
  await flush();

  // Switch back to Push-to-talk mid-line with saved muted=true -> active and queued lines both survive.
  setVoiceConfig({ listeningMode: "push-to-talk" });
  reportShortcut(false);
  assert.equal(voiceStateStore.state().mode, "waiting-for-key");
  const afterToPtt = await player.poll();
  assert.equal(afterToPtt.speak.id, second.speak.id);
  assert.equal(afterToPtt.speak.kind, "audio", "switching back to Push-to-talk keeps playback running");
  await player.event(second.speak.id, "ended");
  await flush();
  const third = await player.poll();
  assert.equal(third.capture, false);
  assert.equal(third.speak.kind, "audio", "queued reply survived switch from muted Always-on back to Push-to-talk");
  assert.equal(synthesized.at(-1)?.text, "Third check passed.");
  await player.event(third.speak.id, "started");
  await player.event(third.speak.id, "ended");
});

test("push-to-talk hotkey still interrupts active playback even when saved voice.muted=true, and queued lines resume on release", async t => {
  const { synthesized, player, reportShortcut, deliverDirectAnswer } = setupRig(t);
  setVoiceConfig({ listeningMode: "push-to-talk", muted: true, speech: { playback: true } });
  await player.start();
  reportShortcut(false);

  deliverDirectAnswer("sdk:Steve", "ptt-int-1", "Answer aloud: first status", "First status is ready.");
  deliverDirectAnswer("sdk:Will", "ptt-int-2", "Answer aloud: second status", "Second status is queued.");
  await flush();
  const first = await player.poll();
  assert.equal(first.speak.kind, "audio");
  await player.event(first.speak.id, "started");

  // Press the talk key while the first reply is speaking.
  reportShortcut(true);
  assert.equal(voiceStateStore.state().mode, "push-to-talk");
  const stopDir = await player.poll();
  assert.deepEqual(stopDir.speak, { id: first.speak.id, stop: true }, "talk key stops active playback even with saved muted=true");
  assert.equal(stopDir.capture, false, "capture waits until playback stop is confirmed");

  await player.event(first.speak.id, "ended", { outcome: "stopped" });
  await flush();
  const heldDir = await player.poll();
  assert.equal(heldDir.capture, true, "capture opens for the interrupting talk-key hold");
  assert.equal(heldDir.speak, null, "queued reply waits while talk key stays held");

  // Releasing the talk key resumes the queued reply once the listener acknowledges capture pause.
  reportShortcut(false);
  assert.equal(voiceStateStore.state().mode, "waiting-for-key");
  await flush();
  const pauseDir = await player.poll();
  assert.equal(pauseDir.capture, false, "capture closes before queued reply plays");
  const resumed = pauseDir.speak ? pauseDir : await player.poll(pauseDir.revision);
  assert.equal(resumed.capture, false);
  assert.equal(resumed.speak.kind, "audio", "queued reply plays after talk key release");
  assert.equal(synthesized.at(-1)?.text, "Second status is queued.");
  await player.event(resumed.speak.id, "started");
  await player.event(resumed.speak.id, "ended");
});

test("separate output controls (Speak replies aloud, per-speaker mute) and call settings remain independent of microphone mute", async t => {
  const { synthesized, player, request, reportShortcut, deliverDirectAnswer } = setupRig(t);
  setVoiceConfig({ listeningMode: "always-on", muted: true, speech: { playback: true }, spokenReplies: { holdDuringCalls: true } });
  await player.start();
  assert.equal(voiceStateStore.state().mode, "muted");

  // 1. Per-speaker mute stops and drops only that speaker while another speaker plays despite mic mute.
  deliverDirectAnswer("sdk:Steve", "spk-steve-1", "Answer aloud: steve first", "Steve playing now.");
  deliverDirectAnswer("sdk:Steve", "spk-steve-2", "Answer aloud: steve second", "Steve queued behind.");
  deliverDirectAnswer("sdk:Will", "spk-will-1", "Answer aloud: will queued", "Will still speaks.");
  await flush();
  const stevePlaying = await player.poll();
  assert.equal(stevePlaying.speak.kind, "audio");
  await player.event(stevePlaying.speak.id, "started");

  const muteSpeaker = await request("/api/voice/speakers/mute", { sourceKey: "session:sdk:Steve", muted: true }, "PUT");
  assert.equal(muteSpeaker.status, 200);
  assert.deepEqual((await player.poll()).speak, { id: stevePlaying.speak.id, stop: true });
  await player.event(stevePlaying.speak.id, "ended", { outcome: "stopped" });
  await flush();
  const willPlaying = await player.poll();
  assert.equal(willPlaying.speak.kind, "audio");
  assert.equal(synthesized.at(-1)?.text, "Will still speaks.", "only muted speaker was silenced; unmuted speaker plays with mic muted");
  await player.event(willPlaying.speak.id, "started");
  await player.event(willPlaying.speak.id, "ended");
  await request("/api/voice/speakers/mute", { sourceKey: "session:sdk:Steve", muted: false }, "PUT");

  // 2. Call with holdDuringCalls=false stops direct answers and holds nothing even when mic is muted.
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false }, autoMuteDuringCalls: true });
  deliverDirectAnswer("sdk:Steve", "call-drop", "Answer aloud: before call", "Dropped by call.");
  await flush();
  const callLine = await player.poll();
  await player.event(callLine.speak.id, "started");
  reportShortcut(false, true);
  assert.deepEqual((await player.poll()).speak, { id: callLine.speak.id, stop: true });
  await player.event(callLine.speak.id, "ended", { outcome: "stopped" });
  assert.equal(voiceStateStore.callHolds.summary().total, 0);
  // While unmuted in Always-on during a call with holdDuringCalls=false, an audition plays and a talk-key hold interrupts it.
  setVoiceConfig({ muted: false, autoMuteDuringCalls: true });
  assert.equal(voiceStateStore.state().mode, "auto-muted");
  const auditionJob = voiceStateStore.speech.open("audition", "Sample during call.", null)!;
  await flush();
  const auditionDir = await player.poll();
  assert.equal(auditionDir.speak.id, auditionJob.id);
  await player.event(auditionJob.id, "started");
  reportShortcut(true, true);
  assert.equal(voiceStateStore.state().mode, "push-to-talk");
  assert.deepEqual((await player.poll()).speak, { id: auditionJob.id, stop: true }, "talk-key hold during a non-held call interrupts audition");
  await player.event(auditionJob.id, "ended", { outcome: "stopped" });
  reportShortcut(false, false);
  setVoiceConfig({ muted: true });

  // 3. Turning Speak replies aloud off stops active playback, drops queued replies, and disables admission and speaker availability.
  deliverDirectAnswer("sdk:Steve", "pb-off-1", "Answer aloud: playback off active", "Active before playback off.");
  deliverDirectAnswer("sdk:Will", "pb-off-2", "Answer aloud: playback off queued", "Queued before playback off.");
  await flush();
  const beforeOff = await player.poll();
  assert.equal(beforeOff.speak.kind, "audio");
  await player.event(beforeOff.speak.id, "started");

  setVoiceConfig({ speech: { playback: false } });
  assert.deepEqual((await player.poll()).speak, { id: beforeOff.speak.id, stop: true });
  await player.event(beforeOff.speak.id, "ended", { outcome: "stopped" });
  await flush();
  assert.equal(voiceStateStore.speech.live, null, "queued line was dropped when Speak replies aloud turned off");
  assert.equal(operatorAnswerPolicy("Answer aloud: still blocked?", "typed"), null);
  assert.equal(focusLinePossible(getVoiceConfig(), voiceStateStore.state(), false), false);
  const offSummary = await (await request("/api/voice/speakers?session=sdk:Steve")).json();
  assert.equal(offSummary.unavailable, "Spoken replies are off.");
});

test("muting the microphone while a spoken reply is preparing (synthesizing) does not cancel or drop it", async t => {
  const { player, request, deliverDirectAnswer } = setupRig(t);
  setVoiceConfig({ listeningMode: "always-on", muted: false, speech: { playback: true } });
  await player.start();
  assert.equal(voiceStateStore.state().mode, "listening");

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let aborted = false;
  t.mock.method(NeuralSynthesizer.prototype, "synthesize", async (_text: string, _voice: { id: string }, opts?: { signal?: AbortSignal }) => {
    opts?.signal?.addEventListener("abort", () => { aborted = true; });
    await gate;
    return { durationMs: 60, wav: new Uint8Array([82, 73, 70, 70]) };
  });

  deliverDirectAnswer("sdk:Steve", "prep-mute", "Answer aloud: while preparing", "Prepared across mute.");
  await flush();
  assert.equal(voiceStateStore.speech.live?.state, "preparing");

  // Mute microphone while synthesis is in flight.
  assert.equal((await request("/api/voice/mute", { muted: true })).status, 200);
  assert.equal(voiceStateStore.state().mode, "muted");
  assert.equal(aborted, false, "mic mute must not abort in-flight synthesis");
  assert.equal(voiceStateStore.speech.live?.state, "preparing");

  release();
  await flush();
  const dir = await player.poll();
  assert.equal(dir.capture, false);
  assert.equal(dir.speak.kind, "audio", "reply prepared across mic mute is delivered to the listener");
  await player.event(dir.speak.id, "started");
  await player.event(dir.speak.id, "ended");
});
