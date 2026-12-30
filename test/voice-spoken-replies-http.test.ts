import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import { applyFeatureFlagIntent, cards, home, inboxAnnouncer, listenerId, name, registry, reports, reviews, sdk,
  token, voiceStateStore } from "./helpers/voice-http.ts";
import { deferred } from "./helpers/deferred.ts";
import { TaskManager } from "./helpers/task-manager-fixture.ts";
import { buildApp } from "../src/server/routes.ts";
import { PendingTurnManager } from "../src/server/pending-turns.ts";
import { QueueManager } from "../src/server/queue.ts";
import { claimNextPendingTurn, createPendingTurn, openDb, retireDeliveredPendingTurnKey } from "../src/server/db.ts";
import { bindWrittenReply, stageWrittenReply } from "../src/server/voice/direct-answer-records.ts";
import { admitWrittenAnswer } from "../src/server/voice/direct-answer-playback.ts";
import { toMessage } from "../src/server/harness/claude/transcript.ts";
import { parseWrittenReply } from "../src/shared/voice-direct-answers.ts";
import { voiceChoiceProviders } from "../src/server/voice/choice-providers.ts";
import { SpeechHolds } from "../src/server/voice/speech-holds.ts";
import { speechModelManager } from "../src/server/voice/models.ts";
import { NeuralSynthesizer } from "../src/server/voice/synthesizer.ts";
import { VOICE_TURN_PREFIX } from "../src/shared/voice-delivery.ts";
import { VOICE_SUPERVISOR_PROOF_HEADER } from "../src/server/voice/supervisor-auth.ts";
import { voiceHostTimeUs } from "../src/server/voice/host-clock.ts";
import type { ConversationPorts } from "../src/server/voice/conversation.ts";
import type { ConversationTurn } from "../src/server/voice/conversation-listener.ts";
import { VoiceStateStore, wireVoiceStateEvents } from "../src/server/voice/state.ts";
import { registerVoiceRoutes, registerVoiceUtteranceRoutes } from "../src/server/voice/routes.ts";
import { registerSpeakerRoutes } from "../src/server/voice/speaker-routes.ts";
import { InboxAnnouncer } from "../src/server/voice/announcements.ts";
import { ReviewManager } from "../src/server/reviews.ts";
import { ReplyManager } from "../src/server/voice-replies.ts";
import type { ReviewItem } from "../src/shared/types.ts";
import { SpeakerStore, speakerStore } from "../src/server/voice/speakers.ts";
import { announcementClaims } from "../src/server/voice/announcement-claims.ts";
import { getVoiceConfig, setVoiceConfig } from "../src/server/voice/config.ts";
import { featureEnabled } from "../src/server/feature-flags/index.ts";
import { VOICE_CAPTURE_END_HEADER, VOICE_CAPTURE_START_HEADER, VOICE_CONVERSATION_FLAG, VOICE_FLAG, VOICE_HELD_REVISION_HEADER,
  VOICE_LISTENER_PROTOCOL_VERSION, VOICE_MODEL_STATE_NONE, VOICE_SPEECH_START_HEADER, VoiceShellReportSchema } from "../src/shared/voice.ts";
import { VOICE_WAKE_WORD_FLAG } from "../src/shared/voice-wake-word.ts";
import { VOICE_INSTANCE_HEADER, VOICE_SPEECH_START_LIMIT_MS } from "../src/shared/voice-speech.ts";
import { type VoiceCard, VoiceUtteranceSchema } from "../src/shared/voice-routing.ts";
import { ANNOUNCEMENT_FRESH_MS, announcementKey, SPEAKER_VOICE_IDS, VOICE_SPOKEN_REPLIES_FLAG } from "../src/shared/voice-announcements.ts";
import { VOICE_SPEECH_NEURAL_VOICES } from "../src/shared/voice-models.ts";

Object.assign(process.env, fixtureSupervisorEnv);

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

/** A speech store whose neural model is ready, a supervised player, and the announcer wired to both. */
function rig(t: TestContext) {
  const synthesized: Array<{ text: string; voice: string }> = [];
  const unavailableVoices = new Set<string>();
  const synthesisDelays = new Map<string, Promise<void>>();
  const store = new VoiceStateStore({
    now: () => performance.now(), enabled: featureEnabled, config: getVoiceConfig, announcementClaims,
    speechDirectory: join(home, "spoken-replies-" + randomUUID(), "voice"),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES.filter(({ id }) => !unavailableVoices.has(id))
        .map(({ id, name, detail }) => ({ id, name, detail })),
      synthesizer: { warm() {}, stop() {}, synthesize: async (text, voice) => {
        synthesized.push({ text, voice: voice.id });
        const delay = synthesisDelays.get(text);
        if (delay) await delay;
        return { durationMs: 40, wav: new Uint8Array([82, 73, 70, 70]) };
      } },
    },
  });
  const server = new Hono();
  registerVoiceRoutes(server, store);
  registerSpeakerRoutes(server, registry, store);
  const announcer = new InboxAnnouncer({ registry, speakers: speakerStore, claims: announcementClaims, speech: () => store.speech,
    enabled: featureEnabled, config: getVoiceConfig, now: Date.now });
  inboxAnnouncer.current = announcer;
  t.after(() => { inboxAnnouncer.current = null; store.reset(); });
  return { store, server, synthesized, unavailableVoices, synthesisDelays, ...supervisedPlayer(server, randomUUID()) };
}

function supervisedPlayer(server: Hono, listener: string) {
  const supervisor = fixtureVoiceSupervisor("dev");
  const headers = { host: "localhost", "content-type": "application/json", "x-harness-token": token,
    "x-voice-listener-id": listener, [VOICE_INSTANCE_HEADER]: supervisor.instance };
  const request = (path: string, body?: unknown) => server.request(path, { method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body) });
  const player = {
    async start() {
      const report = await server.request("/voice/listener/supervised", { method: "POST", headers: { "content-type": "application/json",
        "x-harness-token": token, [VOICE_SUPERVISOR_PROOF_HEADER]: supervisor.proof("started") },
        body: JSON.stringify({ instance: supervisor.instance, state: "started" }) });
      assert.equal(report.status, 200);
      const hello = await request("/voice/listener/hello", { version: VOICE_LISTENER_PROTOCOL_VERSION, backend: "fluidaudio", devices: [],
        modelLoaded: true, microphone: "granted", speech: { audio: true, systemVoices: [] } });
      assert.equal(hello.status, 200);
    },
    async poll(revision?: string) {
      return (await request("/voice/listener/directive" + (revision ? "?revision=" + encodeURIComponent(revision) : ""))).json();
    },
    audio(id: string) { return request("/voice/speech/jobs/" + id + "/audio"); },
    event(id: string, type: "started" | "ended", outcome: "finished" | "stopped" = "finished") {
      return request("/voice/speech/jobs/" + id + "/events", { type, ...(type === "ended" && { outcome }) });
    },
  };
  return { player, headers };
}

function enable(on: boolean) {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_SPOKEN_REPLIES_FLAG, enabled: on });
}

test("a filed question and a posted report reach the listener once, in the session's own voice, with capture paused", async t => {
  enable(true);
  t.after(() => enable(false));
  setVoiceConfig({ muted: false, speech: { playback: true }, spokenReplies: { inboxQuestions: true, reports: true, privateAnnouncements: false } });
  const { synthesized, player, store } = rig(t);
  await player.start();
  const voice = speakerStore.voice("session:sdk:Steve");
  assert.ok(SPEAKER_VOICE_IDS.includes(voice));

  const question = reviews.create("sdk:Steve", "input", "Release date", "Which day should we ship?");
  await flush();
  let directive = await player.poll();
  assert.equal(directive.capture, false, "capture closes before the audio is offered");
  assert.equal(directive.speak.kind, "audio");
  assert.deepEqual(synthesized, [{ text: "I need your answer in the inbox: Release date.", voice }]);
  assert.equal((await player.event(directive.speak.id, "started")).status, 200);
  assert.equal((await player.event(directive.speak.id, "ended")).status, 200);
  assert.equal(store.speech.live, null);
  // Answering, filing the identical question again (a retry) and reconnecting are silent.
  assert.equal(reviews.create("sdk:Steve", "input", "Release date", "Which day should we ship?").id, question.id);
  await player.start();
  await flush();
  assert.equal(synthesized.length, 1);

  const session = registry.getSession("sdk:Steve")!;
  const posted = await reports.post(session, { title: "Build status", body: "All green." });
  await flush();
  directive = await player.poll();
  assert.equal(directive.speak.kind, "audio");
  assert.deepEqual(synthesized.at(-1), { text: "I published “Build status” in your inbox.", voice });
  await player.event(directive.speak.id, "ended");
  // Replacing an announced report creates no further announcement.
  await reports.post(session, { title: "Build status final", body: "Still green.", replaces: posted.id });
  await flush();
  assert.equal(synthesized.length, 2);
});

test("private mode keeps the title out of synthesis; manual mic mute preserves playback while turning playback off stops and drops waiting lines", async t => {
  enable(true);
  t.after(() => { enable(false); setVoiceConfig({ muted: false, speech: { playback: true }, spokenReplies: { privateAnnouncements: false } }); });
  setVoiceConfig({ muted: false, speech: { playback: true }, spokenReplies: { inboxQuestions: true, reports: true, privateAnnouncements: true } });
  const { synthesized, player, store } = rig(t);
  await player.start();
  const session = registry.getSession("sdk:Will")!;
  await reports.post(session, { title: "Secret launch", body: "Body text never spoken." });
  await reports.post(session, { title: "Second report", body: "Also never spoken." });
  await flush();
  assert.equal(synthesized.length, 1);
  assert.equal(synthesized[0]!.text, "I published a report in your inbox.");
  assert.ok(!JSON.stringify(synthesized).includes("Secret") && !JSON.stringify(synthesized).includes("Body text"));
  const directive = await player.poll();
  await player.event(directive.speak.id, "started");
  setVoiceConfig({ muted: true });
  store.publish();
  assert.equal(store.state().mode, "muted");
  const afterMute = await player.poll();
  assert.equal(afterMute.capture, false);
  assert.equal(afterMute.speak.id, directive.speak.id);
  assert.equal(afterMute.speak.kind, "audio", "muting the microphone does not stop the playing announcement");
  await player.event(directive.speak.id, "ended");
  await flush();
  const second = await player.poll();
  assert.equal(second.capture, false);
  assert.equal(second.speak.kind, "audio", "the waiting report still plays while the microphone is muted");
  assert.equal(synthesized.length, 2);
  await player.event(second.speak.id, "started");
  await reports.post(session, { title: "Third report", body: "Dropped when playback turns off." });
  await flush();
  setVoiceConfig({ speech: { playback: false } });
  store.publish();
  assert.deepEqual((await player.poll()).speak, { id: second.speak.id, stop: true }, "turning Speak replies aloud off stops playback");
  await player.event(second.speak.id, "ended");
  await flush();
  assert.equal(store.speech.live, null, "the third report was dropped when playback turned off");
  assert.equal(synthesized.length, 2);
});

test("speaker routes read identity and mute separately, gate on the preview, and a mute silences the source", async t => {
  const { server, synthesized, player } = rig(t);
  const get = (query: string) => server.request("/api/voice/speakers?" + query, { headers: { host: "localhost" } });
  const mute = (sourceKey: string, muted: boolean) => server.request("/api/voice/speakers/mute", { method: "PUT",
    headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ sourceKey, muted }) });
  enable(false);
  assert.equal((await get("session=sdk:Bill")).status, 404);
  enable(true);
  t.after(() => enable(false));
  setVoiceConfig({ muted: false, speech: { playback: true }, spokenReplies: { inboxQuestions: true, reports: true, privateAnnouncements: false } });
  const before = await (await get("session=sdk:Bill")).json();
  assert.equal(before.sourceKey, "session:sdk:Bill");
  assert.equal(before.voiceId, speakerStore.voice("session:sdk:Bill"));
  assert.equal(before.muted, false);
  assert.equal(before.unavailable, "No listener is running.");
  assert.equal((await get("session=nobody")).status, 404);
  assert.equal((await mute("session:nobody", true)).status, 404);
  assert.equal((await mute("bogus", true)).status, 400);
  t.after(() => speakerStore.setMuted("session:sdk:Bill", false));
  assert.deepEqual(await (await mute("session:sdk:Bill", true)).json(), { sourceKey: "session:sdk:Bill", muted: true });
  await player.start();
  const after = await (await get("session=sdk:Bill")).json();
  assert.deepEqual([after.voiceId, after.muted, after.unavailable], [before.voiceId, true, null], "identity is kept across the mute");
  reviews.create("sdk:Bill", "input", "Muted question", "Should stay quiet");
  await flush();
  assert.equal(synthesized.length, 0, "a muted source is never heard");
});

test("without the call hold, a call detected mid-line stops the announcement and drops the waiting one, even with call auto-mute off", async t => {
  enable(true);
  t.after(() => { enable(false); setVoiceConfig({ autoMuteDuringCalls: true, spokenReplies: { holdDuringCalls: true } }); });
  setVoiceConfig({ muted: false, autoMuteDuringCalls: false, speech: { playback: true },
    spokenReplies: { inboxQuestions: true, reports: true, privateAnnouncements: false, holdDuringCalls: false } });
  const { synthesized, player, store } = rig(t);
  await player.start();
  const session = registry.getSession("sdk:Steve")!;
  await reports.post(session, { title: "Playing report", body: "First." });
  await reports.post(session, { title: "Waiting report", body: "Second." });
  await flush();
  const directive = await player.poll();
  assert.equal(directive.speak.kind, "audio");
  assert.equal((await player.event(directive.speak.id, "started")).status, 200);
  assert.equal(store.state().mode, "listening");

  store.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true }));
  assert.equal(store.state().mode, "listening", "auto-mute is off, so capture keeps listening");
  assert.deepEqual((await player.poll()).speak, { id: directive.speak.id, stop: true }, "the playing line is told to stop");
  assert.equal((await player.event(directive.speak.id, "ended")).status, 200);
  await flush();
  assert.equal(store.speech.live, null, "the waiting announcement was dropped, not played after the stop");
  assert.deepEqual(synthesized.map(entry => entry.text), ["I published “Playing report” in your inbox."]);

  // While the call lasts, a new filing is not heard either.
  await reports.post(session, { title: "During the call", body: "Third." });
  await flush();
  assert.equal((await player.poll()).speak, null);
  assert.equal(synthesized.length, 1);
  assert.equal(store.callHolds.summary().total, 0, "with the hold off, nothing is kept for after the call");
});

function storedReply(t: TestContext, store: VoiceStateStore) {
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: true });
  const voiceId = SPEAKER_VOICE_IDS[2]!;
  openDb().prepare(`INSERT INTO voice_replies (request_id, session_id, speaker_key, voice_id, author_name, channel, written_text,
    takeaway, state, staged_at, confirmed_at, filed_at) VALUES ('call-reply', 'sdk:Steve', 'session:sdk:Steve', ?, 'Atlas', 'voice',
    'CI passed on the branch.', 'CI passed on the branch.', 'filed', 1, 1, ?)`).run(voiceId, Date.now());
  const replies = new ReplyManager(registry, { speech: () => store.speech,
    speakerUnavailable: id => store.replyPlayUnavailable(id) });
  t.after(() => {
    replies.stop();
    applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: false });
    openDb().exec("DELETE FROM voice_replies WHERE request_id = 'call-reply'");
  });
  return { replies, voiceId };
}

test("the speaker overlay uses a filed Reply's stored author without a roster name, and a call stops and blocks Play", async t => {
  enable(true);
  applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: true });
  t.after(() => {
    applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: false });
    enable(false);
    setVoiceConfig({ autoMuteDuringCalls: true });
  });
  setVoiceConfig({ muted: false, autoMuteDuringCalls: false, speech: { playback: true } });
  const { synthesized, player, store } = rig(t);
  await player.start();
  const { replies, voiceId } = storedReply(t, store);
  // Its job's own validity check also reads the call refusal: this manager ignores calls, so
  // only the store stopping every `reply` job on the call can end the line below.
  const ignoringCalls = new ReplyManager(registry, { speech: () => store.speech, speakerUnavailable: () => null });
  t.after(() => ignoringCalls.stop());

  assert.deepEqual(store.state().roster, [], "the stored author differs from the live session and has no roster entry");
  const played = ignoringCalls.play("call-reply");
  assert.equal(played.ok, true, JSON.stringify(played));
  await flush();
  const directive = await player.poll();
  assert.equal(directive.speak.kind, "audio");
  assert.deepEqual(synthesized.at(-1), { text: "CI passed on the branch.", voice: voiceId }, "spoken in the Reply's recorded voice");
  assert.equal(store.speech.live?.purpose, "reply");
  assert.equal((await player.event(directive.speak.id, "started")).status, 200);
  assert.equal(store.state().speech.overlay?.current?.name, "Atlas");

  store.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true }));
  assert.equal(store.state().speech.overlay?.current, null);
  assert.deepEqual((await player.poll()).speak, { id: directive.speak.id, stop: true }, "the playing Reply is told to stop");
  assert.equal((await player.event(directive.speak.id, "ended")).status, 200);
  await flush();
  assert.equal(store.speech.live, null);
  assert.deepEqual(replies.play("call-reply"), { ok: false, status: 409, reason: "A call is in progress and Mute spoken replies during calls is on." });
  assert.equal(replies.get("call-reply")?.id, "call-reply", "a stopped Play never clears the Reply");
});

test("turning a category off mid-line stops only that line, the other category still plays, and nothing replays", async t => {
  enable(true);
  t.after(() => { enable(false); setVoiceConfig({ spokenReplies: { inboxQuestions: true, reports: true } }); });
  setVoiceConfig({ muted: false, autoMuteDuringCalls: true, speech: { playback: true },
    spokenReplies: { inboxQuestions: true, reports: true, privateAnnouncements: false } });
  const { synthesized, player, store } = rig(t);
  await player.start();
  const session = registry.getSession("sdk:Will")!;
  await reports.post(session, { title: "Switched off report", body: "Playing." });
  reviews.create("sdk:Will", "input", "Still wanted", "Is the question category still heard?");
  await flush();
  const playing = await player.poll();
  assert.equal(playing.speak.kind, "audio");
  assert.equal((await player.event(playing.speak.id, "started")).status, 200);

  setVoiceConfig({ spokenReplies: { reports: false } });
  store.publish();
  assert.deepEqual((await player.poll()).speak, { id: playing.speak.id, stop: true }, "the report line is told to stop");
  assert.equal((await player.event(playing.speak.id, "ended")).status, 200);
  await flush();
  const next = await player.poll();
  assert.equal(next.speak.kind, "audio", "the waiting question is a different category and still plays");
  assert.deepEqual(synthesized.map(entry => entry.text),
    ["I published “Switched off report” in your inbox.", "I need your answer in the inbox: Still wanted."]);
  await player.event(next.speak.id, "started");
  await player.event(next.speak.id, "ended");

  // Turning the switch back on never replays the stopped report.
  setVoiceConfig({ spokenReplies: { reports: true } });
  store.publish();
  await player.start();
  await flush();
  assert.equal((await player.poll()).speak, null);
  assert.equal(store.speech.live, null);
  assert.equal(synthesized.length, 2);
});

function conversationSession(label: string) {
  const entry = name(label);
  const sessionId = entry.sessionId!;
  if (!registry.getSession(sessionId)) {
    registry.registerSdkSession({ id: sessionId, agent: "claude", name: entry.name, cwd: home, agentSessionId: entry.key });
  }
  return { ...entry, sessionId };
}

async function conversationRig(t: TestContext, submit: ConversationPorts["submit"] = () => assert.fail("Unexpected turn")) {
  const finch = conversationSession("Finch");
  const sessionId = finch.sessionId;
  const sourceKey = "session:" + sessionId;
  enable(true);
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CONVERSATION_FLAG, enabled: true });
  t.after(() => {
    speakerStore.setMuted(sourceKey, false);
    applyFeatureFlagIntent({ kind: "flag", id: VOICE_CONVERSATION_FLAG, enabled: false });
    enable(false);
    setVoiceConfig({ listeningMode: "always-on" });
  });
  setVoiceConfig({ listeningMode: "push-to-talk", muted: false, speech: { playback: true } });
  const { server, store, player, synthesized, headers, unavailableVoices, synthesisDelays } = rig(t);
  store.useRoster(() => [finch]);
  store.connectConversation({ registry, operatorName: () => "Avery", retract() {}, submit });
  await player.start();
  const registerShortcut = () => store.acceptShellReport(VoiceShellReportSchema.parse({
    capabilities: { hotkey: { available: true } }, registeredHotkey: getVoiceConfig().hotkey,
    pushToTalkSession: store.state().pushToTalkSession, reportedAtHostUs: voiceHostTimeUs(),
  }));
  registerShortcut();
  const put = async (path: string, body: unknown) => {
    const response = await server.request("/api/voice/" + path, { method: "PUT",
      headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.text());
  };
  const conversation = () => store.state().conversation!;
  const start = () => put("conversation", { action: "start", sessionId, generation: conversation().generation });
  const playNext = async (text: string) => {
    await flush();
    const directive = await player.poll();
    assert.equal(directive.capture, false);
    // After a hold the listener must acknowledge the microphone pause before receiving audio.
    const { speak } = directive.speak ? directive : await player.poll(directive.revision);
    assert.equal(speak.kind, "audio");
    assert.equal(synthesized.at(-1)?.text, text);
    assert.equal((await player.audio(speak.id)).status, 200);
    assert.equal((await player.event(speak.id, "started")).status, 200);
    assert.equal(store.speech.live?.state, "speaking");
    return speak.id;
  };

  return { server, store, player, synthesized, sessionId, sourceKey, put, conversation, start, headers, registerShortcut, unavailableVoices, synthesisDelays, playNext };
}

for (const [label, setting] of [
  ["Voice addressing", VOICE_FLAG],
  ["Spoken inbox announcements", VOICE_SPOKEN_REPLIES_FLAG],
  ["Speak replies aloud", "playback"],
  ["Push-to-talk", "listeningMode"],
] as const) {
  test(`disabling ${label} retires Finch and restoring it requires an explicit start`, async t => {
    const { store, sessionId, conversation, start, put, registerShortcut } = await conversationRig(t);
    t.after(wireVoiceStateEvents(() => {}, store));
    const set = async (enabled: boolean) => {
      if (setting === "listeningMode") await put("config", { listeningMode: enabled ? "push-to-talk" : "always-on" });
      else if (setting === "playback") await put("config", { speech: { playback: enabled } });
      else applyFeatureFlagIntent({ kind: "flag", id: setting, enabled });
    };
    await start();
    const connected = conversation();
    assert.equal(connected.status, "connected");
    assert.equal(connected.target?.sessionId, sessionId);
    await set(false);
    // Voice off hides the projection, so check the coordinator before restoring settings.
    const call = store.conversation!;
    assert.equal(call.current, null);
    assert.notEqual(call.epoch, connected.generation);
    const retired = call.epoch;
    if (setting === "listeningMode") {
      assert.match(conversation().unavailable!, /Choose Push-to-talk in Voice settings/);
      assert.equal(conversation().target, null);
      assert.equal(conversation().status, "idle");
    }
    await set(true);
    if (setting === VOICE_FLAG || setting === "listeningMode") registerShortcut();
    assert.equal(conversation().status, "idle");
    assert.equal(conversation().target, null);
    assert.equal(conversation().generation, retired);
    assert.equal(conversation().unavailable, null);
    await start();
    assert.equal(conversation().status, "connected");
    assert.equal(conversation().target?.sessionId, sessionId);
    assert.notEqual(conversation().generation, retired);
  });
}

test("disabling only the conversation preview rejects a stale dashboard Start with 404 and no Finch greeting", async t => {
  const { server, store, sessionId, conversation, player, synthesized } = await conversationRig(t);
  t.after(wireVoiceStateEvents(() => {}, store));
  const idle = conversation();
  assert.equal(idle.status, "idle");
  assert.equal(idle.unavailable, null);
  const start = { action: "start", sessionId, generation: idle.generation };

  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CONVERSATION_FLAG, enabled: false });
  const response = await server.request("/api/voice/conversation", {
    method: "PUT", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" },
    body: JSON.stringify(start),
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "This feature is disabled.", feature: VOICE_CONVERSATION_FLAG });
  await flush();
  assert.equal(store.state().conversation, undefined);
  assert.equal(store.conversation!.current, null);
  assert.equal(store.speech.live, null);
  assert.equal((await player.poll()).speak, null);
  assert.deepEqual(synthesized, []);
});

test("a stale Start returns 409 after playback is disabled and restored while idle, then a fresh Start connects Finch", async t => {
  const { server, store, sessionId, conversation, put } = await conversationRig(t);
  t.after(wireVoiceStateEvents(() => {}, store));
  const start = (generation: string) => server.request("/api/voice/conversation", {
    method: "PUT", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" },
    body: JSON.stringify({ action: "start", sessionId, generation }),
  });
  const initial = conversation();
  assert.equal(initial.status, "idle");
  assert.equal(initial.unavailable, null);
  await put("config", { speech: { playback: false } });
  assert.equal(conversation().unavailable, "Turn on Speak replies aloud.");
  await put("config", { speech: { playback: true } });
  const restored = conversation();
  assert.equal(restored.status, "idle");
  assert.equal(restored.target, null);
  assert.equal(restored.unavailable, null);

  const stale = await start(initial.generation);
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: "The conversation changed. Try again." });
  assert.notEqual(restored.generation, initial.generation);
  assert.deepEqual(conversation(), restored);

  assert.equal((await start(restored.generation)).status, 200);
  assert.equal(conversation().status, "connected");
  assert.equal(conversation().target?.sessionId, sessionId);
});

test("a stale End returns 409 after Finch reconnects and only the current generation can end the second call", async t => {
  const { server, sessionId, conversation, start } = await conversationRig(t);
  const end = (generation: string) => server.request("/api/voice/conversation", {
    method: "PUT", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" },
    body: JSON.stringify({ action: "end", sessionId, generation }),
  });
  await start();
  const first = conversation();
  assert.equal(first.status, "connected");
  assert.equal(first.target?.sessionId, sessionId);
  assert.equal((await end(first.generation)).status, 200);
  assert.equal(conversation().status, "idle");

  await start();
  const second = conversation();
  assert.equal(second.status, "connected");
  assert.deepEqual(second.target, first.target);
  assert.notEqual(second.generation, first.generation);

  const stale = await end(first.generation);
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: "The conversation changed. Try again." });
  assert.deepEqual(conversation(), second);

  assert.equal((await end(second.generation)).status, 200);
  assert.equal(conversation().status, "idle");
  assert.equal(conversation().target, null);
});

test("a trusted dashboard hangup with an unexpected field returns 400 and keeps Finch connected", async t => {
  const { server, sessionId, conversation, start } = await conversationRig(t);
  await start();
  const connected = conversation();
  assert.equal(connected.status, "connected");
  assert.equal(connected.target?.sessionId, sessionId);

  const end = { action: "end", sessionId, generation: connected.generation };
  const response = await server.request("/api/voice/conversation", {
    method: "PUT", headers: { host: "localhost", origin: "http://localhost", "content-type": "application/json" },
    body: JSON.stringify({ ...end, unexpected: true }),
  });
  assert.equal(response.status, 400);
  const { error } = await response.json();
  const [issue] = JSON.parse(error);
  assert.equal(issue.code, "unrecognized_keys");
  assert.deepEqual(issue.keys, ["unexpected"]);
  assert.deepEqual(conversation(), connected);
});

test("an untrusted origin cannot end Finch's conversation with the current session and generation", async t => {
  const { server, sessionId, conversation, start } = await conversationRig(t);
  await start();
  const connected = conversation();
  assert.equal(connected.status, "connected");
  assert.equal(connected.target?.sessionId, sessionId);

  const end = (origin: string) => server.request("/api/voice/conversation", {
    method: "PUT", headers: { host: "localhost", origin, "content-type": "application/json" },
    body: JSON.stringify({ action: "end", sessionId, generation: connected.generation }),
  });
  const denied = await end("http://untrusted.example");
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: "forbidden" });
  assert.deepEqual(conversation(), connected);

  // The identical request succeeds when only its origin changes to the dashboard's.
  assert.equal((await end("http://localhost")).status, 200);
  assert.equal(conversation().status, "idle");
});

test("connecting Finch from idle stops the playing report and greets only after acknowledgment without replay", async t => {
  const { store, player, synthesized, sessionId, conversation, start, playNext } = await conversationRig(t);
  setVoiceConfig({ spokenReplies: { reports: true, privateAnnouncements: false } });
  await reports.post(registry.getSession("sdk:Steve")!, { title: "Build complete", body: "All green." });
  const report = "I published “Build complete” in your inbox.";
  const reportId = await playNext(report);
  assert.equal(conversation().status, "idle");
  await start();
  assert.equal(conversation().target?.sessionId, sessionId);
  assert.deepEqual((await player.poll()).speak, { id: reportId, stop: true });
  assert.deepEqual(synthesized.map(line => line.text), [report]);

  assert.equal((await player.event(reportId, "ended", "stopped")).status, 200);
  const greeting = "Finch here. Ready to listen.";
  const greetingId = await playNext(greeting);
  assert.notEqual(greetingId, reportId);
  assert.equal((await player.event(greetingId, "ended")).status, 200);
  await flush();
  assert.equal((await player.poll()).speak, null);
  assert.equal(store.speech.live, null);
  assert.deepEqual(synthesized.map(line => line.text), [report, greeting]);
});

type HoldOptions = { interrupt?: string; utteranceId?: string };

async function beginHold(t: TestContext, store: VoiceStateStore, server: Hono,
  { player, headers }: ReturnType<typeof supervisedPlayer>, text: string, { interrupt, utteranceId }: HoldOptions = {}) {
  const controls = { capabilities: { hotkey: { available: true } }, registeredHotkey: getVoiceConfig().hotkey,
    pushToTalkSession: store.state().pushToTalkSession };
  const press = store.hostNowUs() + 1_000;
  let now = press;
  t.mock.method(store, "hostNowUs", () => now);
  store.acceptShellReport(VoiceShellReportSchema.parse({ ...controls, reportedAtHostUs: press,
    pushToTalk: true, pushToTalkPressedAtHostUs: press }));
  if (interrupt) {
    const stopping = await player.poll();
    assert.equal(stopping.capture, false);
    assert.deepEqual(stopping.speak, { id: interrupt, stop: true });
    assert.equal((await player.event(interrupt, "ended", "stopped")).status, 200);
  }
  const held = await player.poll();
  assert.equal(held.capture, true);
  now += 50_000;
  const onsetUs = now;
  const query = "?revision=" + encodeURIComponent(held.revision);
  const onset = await server.request("/voice/listener/speech" + query, {
    method: "POST", headers, body: JSON.stringify({ phase: "start", speechStartUs: onsetUs }),
  });
  assert.equal(onset.status, 200);
  assert.deepEqual(await onset.json(), { accepted: true });
  const utterance = VoiceUtteranceSchema.parse({ id: utteranceId ?? randomUUID(), text, backend: "fluidaudio", capturedAt: Date.now() });
  now += 500_000;
  const release = () => store.acceptShellReport(VoiceShellReportSchema.parse({
    ...controls, reportedAtHostUs: now, pushToTalkReleasedAtHostUs: now,
  }));
  const upload = () => server.request("/voice/utterances" + query, {
    method: "POST", headers: { ...headers, [VOICE_CAPTURE_START_HEADER]: String(onsetUs),
      [VOICE_SPEECH_START_HEADER]: String(onsetUs), [VOICE_CAPTURE_END_HEADER]: String(Math.floor(now / 1000)) },
    body: JSON.stringify(utterance),
  });
  return { press, utterance, revision: held.revision, release, upload };
}

async function releaseHold(t: TestContext, store: VoiceStateStore, server: Hono,
  listener: ReturnType<typeof supervisedPlayer>, text: string,
  { afterOnset, ...options }: HoldOptions & { afterOnset?: () => void } = {}) {
  const { press, utterance, release, upload } = await beginHold(t, store, server, listener, text, options);
  afterOnset?.();
  release();
  const response = await upload();
  assert.equal(response.status, 200);
  return { press, utterance, result: await response.json() };
}

async function routedConversation(t: TestContext, automatic = false) {
  const submitted: ConversationTurn[] = [];
  const fixture = await conversationRig(t, (turn, queued) => {
    submitted.push(turn);
    queued(turn.utterance.id);
    return "sent";
  });
  const server = new Hono();
  const dictated: string[] = [];
  const notices: VoiceCard[] = [];
  const router = registerVoiceUtteranceRoutes(server, { deliver: async () => assert.fail("Unexpected ordinary delivery") },
    card => notices.push(card), undefined, {
      pending: () => [], forSession: () => [], resolve: async () => false,
      publish() {}, removeCompanion() {}, open() {}, confirmFocus() {},
      dictate: (_window, _target, text) => dictated.push(text),
    }, undefined, fixture.store);
  t.after(() => router.reset());
  if (automatic) {
    setVoiceConfig({ listeningMode: "always-on", inputDevice: "built-in" });
    const hello = await fixture.server.request("/voice/listener/hello", { method: "POST", headers: fixture.headers,
      body: JSON.stringify({ version: VOICE_LISTENER_PROTOCOL_VERSION, backend: "fluidaudio", devices: [],
        configurableCapture: true, reportsSpeechOnset: true, modelLoaded: true, microphone: "granted",
        interruption: { method: "near-end-v1", inputDevice: "built-in", route: randomUUID() },
        speech: { audio: true, audioParts: true, systemVoices: [] } }) });
    assert.equal(hello.status, 200);
  }
  await fixture.start();
  return { ...fixture, server, speechServer: fixture.server, submitted, router, dictated, notices };
}

async function automaticPlayback(t: TestContext, onsetDelayUs = 40_000, multipart = false, secondPart?: Promise<void>) {
  const fixture = await routedConversation(t, true);
  const { player, store, speechServer, headers, server } = fixture;
  let now = Math.ceil(store.hostNowUs() / 1000) * 1000 + 10_000;
  t.mock.method(store, "hostNowUs", () => now);
  await flush();
  let directive = await player.poll();
  const partStarts: Array<number | undefined> = [];
  if (multipart) {
    if (secondPart) fixture.synthesisDelays.set("The build passed.", secondPart);
    const greeting = directive.speak.id;
    assert.equal((await player.audio(greeting)).status, 200);
    assert.equal((await player.event(greeting, "started")).status, 200);
    assert.equal((await player.event(greeting, "ended")).status, 200);
    assert.ok(store.speech.open("announcement", "", null, {
      eventKey: randomUUID(), priority: "interactive", kind: "reply", speaker: fixture.sourceKey,
      voice: { engine: "neural", id: SPEAKER_VOICE_IDS[0]! }, conversation: directive.conversation.generation,
      valid: () => true, render: () => "Here is the answer. The build passed.", budget: () => "detailed",
      playbackStarted: (_, time) => partStarts.push(time),
    }));
    await flush();
    directive = await player.poll();
    if (!directive.speak) directive = await player.poll(directive.revision);
    assert.equal(directive.speak.last, false);
  }
  const { job, part, grant } = directive.conversation.overlap;
  const generation = directive.conversation.generation;
  const playback = { generation, part, grant, startedUs: now };
  const other = { ...headers, "x-voice-listener-id": randomUUID() };
  const path = "/voice/speech/jobs/" + job;
  const report = (body: unknown, owner = headers) => speechServer.request(path + "/events",
    { method: "POST", headers: owner, body: JSON.stringify(body) });
  const onsetUs = now + onsetDelayUs;
  const capturedAt = Date.now();
  const upload = async (startUs = playback.startedUs, endMs?: number, ageUs?: number, text = "First word intact.") => {
    now = endMs !== undefined && ageUs !== undefined ? endMs * 1000 + ageUs : now + 1_000_000;
    const response = await server.request("/voice/utterances?revision=" + grant, { method: "POST",
      headers: { ...headers, [VOICE_CAPTURE_START_HEADER]: String(startUs),
        [VOICE_SPEECH_START_HEADER]: String(onsetUs), [VOICE_CAPTURE_END_HEADER]: String(endMs ?? Math.floor(now / 1000)) },
      body: JSON.stringify({ id: randomUUID(), text, backend: "fluidaudio", capturedAt }) });
    assert.equal(response.status, 200);
    return (await response.json()).accepted;
  };
  return { ...fixture, other, path, job, report, playback, onsetUs, upload, partStarts, advance: (us: number) => now += us };
}

test("Always-on overlap rejects another listener with the same player instance and cannot arm its turn", async t => {
  const { other, speechServer, path, job, report, playback, onsetUs, advance, player, upload, submitted } = await automaticPlayback(t);
  assert.equal((await speechServer.request("/voice/listener/directive", { headers: other })).status, 409);
  assert.equal((await speechServer.request(path + "/audio", { headers: other })).status, 404);
  assert.equal((await player.audio(job)).status, 200);
  const start = { type: "started", playback };
  assert.equal((await report(start, other)).status, 409);
  assert.equal((await report(start)).status, 200);
  const interruption = { ...playback, onsetUs, stoppedUs: advance(160_000) };
  // The holder can still report silence. It cannot grant a different microphone an onset.
  await report({ type: "ended", outcome: "stopped", interruption }, other);
  assert.notEqual((await player.poll()).captureRevision, playback.grant);
  assert.equal(await upload(), false);
  assert.equal(submitted.length, 0);
});

test("Always-on holds the grant during silent synthesis and carries buffered speech into part two", async t => {
  const ready = deferred();
  t.after(() => ready.resolve());
  const { job, player, playback, report, advance, onsetUs, upload, submitted, store, other, speechServer } =
    await automaticPlayback(t, 40_000, true, ready.promise);
  assert.equal((await player.audio(job)).status, 200);
  assert.equal((await report({ type: "started", playback })).status, 200);
  const finished = { ...playback, finishedUs: advance(80_000) };
  assert.equal((await report({ type: "part-ended", part: 1, finished })).status, 200);
  const gap = await player.poll();
  assert.equal(store.speech.held, true);
  assert.equal(gap.capture, false);
  assert.equal(gap.speak, null);
  assert.deepEqual(gap.conversation, { generation: playback.generation, overlap: { job, grant: playback.grant, part: 1 } });
  assert.equal((await speechServer.request("/voice/listener/directive", { headers: other })).status, 409);
  ready.resolve();
  await flush();
  const next = await player.poll(gap.revision);
  assert.deepEqual(next.conversation.overlap, { job, grant: playback.grant, part: 2 });
  assert.equal(next.speak.part, 2);
  assert.equal((await player.audio(job)).status, 200);
  const second = { ...playback, part: 2, startedUs: advance(40_000) };
  assert.equal((await report({ type: "started", playback: second })).status, 200);
  const interruption = { ...second, onsetUs, stoppedUs: advance(100_000) };
  assert.equal((await report({ type: "ended", outcome: "stopped", interruption })).status, 200);
  assert.equal((await player.poll()).captureRevision, playback.grant);
  assert.equal(await upload(), true);
  assert.equal(await upload(), false);
  assert.deepEqual(submitted.map(turn => [turn.onsetUs, turn.interruptedJob]), [[onsetUs, job]]);
});

for (const [reason, accepted] of [["same grant", true], ["before grant", false], ["no fetch", false],
  ["stop too late", false], ["before first start acknowledgment", true]] as const) {
  test("Always-on speech during first fetch retains only verified opening audio: " + reason, async t => {
    const { job, player, playback, report, advance, onsetUs, upload, submitted } = await automaticPlayback(t);
    if (reason !== "no fetch") assert.equal((await player.audio(job)).status, 200);
    const audible = { ...playback, startedUs: advance(200_000) };
    if (reason !== "before first start acknowledgment") {
      assert.equal((await report({ type: "started", playback: audible })).status, reason === "no fetch" ? 409 : 200);
    }
    const interruption = { ...audible, onsetUs, stoppedUs: advance(reason === "stop too late" ? 340_001 : 120_000) };
    assert.equal((await report({ type: "ended", outcome: "stopped", interruption })).status, 200);
    const resumed = await player.poll();
    if (accepted) assert.equal(resumed.captureRevision, playback.grant);
    assert.equal(await upload(playback.startedUs - (reason === "before grant" ? 1 : 0)), accepted);
    assert.equal(await upload(), false);
    assert.deepEqual(submitted.map(turn => [turn.onsetUs, turn.interruptedJob, turn.utterance.text]),
      accepted ? [[onsetUs, job, "First word intact."]] : []);
  });
}

function requireWakeWord(t: TestContext) {
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: VOICE_WAKE_WORD_FLAG, enabled: true }).ok);
  setVoiceConfig({ wakeWordRequired: true, wakeWord: "Houston" });
  t.after(() => {
    setVoiceConfig({ wakeWordRequired: false });
    applyFeatureFlagIntent({ kind: "flag", id: VOICE_WAKE_WORD_FLAG, enabled: false });
  });
}

for (const text of ["Steve, check the build", "send that to Luna", "Houston, check the build"]) {
  test(`in a conversation the wake word is not needed: "${text}" goes whole to Finch and nobody else`, async t => {
    requireWakeWord(t);
    const { job, player, playback, report, advance, onsetUs, upload, submitted, sessionId, notices, store } = await automaticPlayback(t);
    assert.equal(store.wakeWordGate(), undefined);
    assert.equal((await player.audio(job)).status, 200);
    assert.equal((await report({ type: "started", playback })).status, 200);
    const interruption = { ...playback, onsetUs, stoppedUs: advance(120_000) };
    assert.equal((await report({ type: "ended", outcome: "stopped", interruption })).status, 200);
    await player.poll();
    assert.equal(await upload(playback.startedUs, undefined, undefined, text), true);
    // The fixture fails on any ordinary delivery.
    assert.deepEqual(submitted.map(turn => [turn.sessionId, turn.utterance.text]), [[sessionId, text]]);
    assert.deepEqual(notices, []);
  });
}

test("Always-on speech starts a conversation only after the wake word", async t => {
  requireWakeWord(t);
  const { server, store, headers, player, conversation, put, sessionId, notices } = await routedConversation(t, true);
  await put("conversation", { action: "end", sessionId, generation: conversation().generation });
  await flush();
  const settle = await player.poll();
  if (settle.speak) await player.event(settle.speak.id, "ended", "stopped");
  assert.equal(conversation().status, "idle");
  const say = async (text: string) => {
    const { revision, capture } = await player.poll();
    assert.equal(capture, true);
    const onsetUs = store.hostNowUs();
    const speech = (body: object) => server.request("/voice/listener/speech?revision=" + encodeURIComponent(revision), {
      method: "POST", headers, body: JSON.stringify({ ...body, speechStartUs: onsetUs }) });
    await speech({ phase: "start" });
    await speech({ phase: "preview", text });
    const response = await server.request("/voice/utterances?revision=" + encodeURIComponent(revision), { method: "POST",
      headers: { ...headers, [VOICE_CAPTURE_START_HEADER]: String(onsetUs), [VOICE_SPEECH_START_HEADER]: String(onsetUs),
        [VOICE_CAPTURE_END_HEADER]: String(Math.ceil(store.hostNowUs() / 1000)) },
      body: JSON.stringify({ id: randomUUID(), text, backend: "fluidaudio", capturedAt: Date.now() }) });
    assert.deepEqual(await response.json(), { accepted: true });
    await flush();
  };
  await say("Talk to Finch.");
  assert.equal(conversation().status, "idle");
  assert.deepEqual(notices, []);
  await say("Houston, talk to Finch.");
  assert.equal(conversation().target?.sessionId, sessionId);
});

for (const outcome of ["stopped", "finished"] as const) {
  for (const started of [true, false]) {
    test(`Always-on retries a ${outcome} receipt after hold release fails (start acknowledged: ${started})`, async t => {
      const { job, player, report, playback, onsetUs, advance, upload, submitted, store, headers, server, speechServer } = await automaticPlayback(t);
      assert.equal((await player.audio(job)).status, 200);
      if (started) assert.equal((await report({ type: "started", playback })).status, 200);
      const time = advance(180_000);
      const receipt = outcome === "stopped"
        ? { type: "ended", outcome, interruption: { ...playback, onsetUs, stoppedUs: time } }
        : { type: "ended", outcome, finished: { ...playback, finishedUs: time } };
      t.mock.method(SpeechHolds.prototype, "save", () => false, { times: 1 });
      assert.equal((await report(receipt)).status, 503);
      assert.equal(store.speech.live?.state, "stopping");
      const stop = await player.poll();
      assert.deepEqual(stop.speak, { id: job, stop: true });
      // A poll can acknowledge the stop while the durable hold is still being retried.
      // A different form stream returns the directive without waiting for a change.
      const query = new URLSearchParams({ revision: stop.revision, formStream: "previous" });
      const ack = await speechServer.request("/voice/listener/directive?" + query, { headers });
      assert.equal(ack.status, 200);
      assert.deepEqual((await ack.json()).speak, stop.speak);
      assert.equal((await player.audio(job)).status, 404);
      assert.equal((await report({ type: "started", playback })).status, 409);
      assert.equal((await report({ type: "part-ended", part: 1, finished: { ...playback, finishedUs: time } })).status, 409);
      assert.equal((await report(receipt)).status, 200);
      assert.equal((await player.poll()).captureRevision, playback.grant);
      const start = await server.request("/voice/listener/speech?revision=" + playback.grant, { method: "POST", headers,
        body: JSON.stringify({ phase: "start", speechStartUs: onsetUs }) });
      assert.deepEqual(await start.json(), { accepted: outcome === "finished" });
      assert.equal(await upload(), true);
      assert.equal(await upload(), false);
      assert.deepEqual(submitted.map(turn => [turn.onsetUs, turn.interruptedJob]), [[onsetUs, outcome === "stopped" ? job : undefined]]);
    });
  }
}

test("Always-on recovers a fetched start from the stop receipt before acknowledgment and delivers once", async t => {
  const { job, player, report, playback, onsetUs, advance, upload, submitted, store } = await automaticPlayback(t);
  const events: Array<[string, number]> = [];
  const unsubscribe = store.conversation!.observe(event => {
    if (event.jobId === job) events.push([event.outcome, event.atUs]);
  });
  t.after(() => { unsubscribe(); });
  assert.equal((await player.audio(job)).status, 200);
  const interruption = { ...playback, onsetUs, stoppedUs: advance(180_000) };
  assert.equal((await report({ type: "ended", outcome: "stopped", interruption })).status, 200);
  assert.equal((await report({ type: "started", playback })).status, 409);
  assert.deepEqual(events, [["started", playback.startedUs], ["stopped", interruption.stoppedUs]]);
  assert.equal((await player.poll()).captureRevision, playback.grant);
  assert.equal(await upload(), true);
  assert.equal(await upload(), false);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]?.onsetUs, onsetUs);
  assert.equal(submitted[0]?.interruptedJob, job);
});

for (const outcome of ["stopped", "finished"] as const) {
  const badTiming = outcome === "stopped" ? "late stop" : "finish before start";
  for (const reason of ["no fetch", "start before fetch", "wrong owner", "wrong generation", "wrong grant", "wrong part", "late receipt", badTiming]) {
    test(`Always-on rejects an unacknowledged start for a ${outcome} receipt (${reason})`, async t => {
      const { job, player, report, playback, onsetUs, advance, upload, submitted, other, headers } = await automaticPlayback(t);
      if (reason === "start before fetch") advance(1);
      if (reason !== "no fetch") assert.equal((await player.audio(job)).status, 200);
      const physical = { ...playback };
      if (reason === "wrong generation") physical.generation = randomUUID();
      if (reason === "wrong grant") physical.grant = randomUUID();
      if (reason === "wrong part") physical.part = 2;
      const endedUs = reason === "finish before start" ? playback.startedUs - 1 : advance(reason === "late stop" ? 540_001 : 180_000);
      if (reason === "late receipt") advance(2_000_001);
      const receipt = outcome === "finished" ? { finished: { ...physical, finishedUs: endedUs } }
        : { interruption: { ...physical, onsetUs, stoppedUs: endedUs } };
      await report({ type: "ended", outcome, ...receipt }, reason === "wrong owner" ? other : headers);
      assert.notEqual((await player.poll()).captureRevision, playback.grant);
      assert.equal(await upload(), false);
      assert.equal(submitted.length, 0);
    });
  }
}

for (const timing of ["after start acknowledgment", "before start acknowledgment", "before final part acknowledgment",
  "when local endpointing finishes before capture resumes"] as const) {
  test("Always-on natural completion preserves one overlapping turn " + timing, async t => {
    const multipart = timing === "before final part acknowledgment";
    const { headers, job, player, report, playback, onsetUs, advance, server, upload, submitted, store } =
      await automaticPlayback(t, 40_000, multipart);
    const events: Array<[string, number]> = [];
    const unsubscribe = store.conversation!.observe(event => {
      if (event.jobId === job) events.push([event.outcome, event.atUs]);
    });
    t.after(() => { unsubscribe(); });
    assert.equal((await player.audio(job)).status, 200);
    if (timing !== "before start acknowledgment") assert.equal((await report({ type: "started", playback })).status, 200);
    let last = playback;
    if (multipart) {
      const first = { ...playback, finishedUs: advance(80_000) };
      assert.equal((await report({ type: "ended", outcome: "finished", finished: first })).status, 409);
      assert.equal((await report({ type: "part-ended", part: 1 })).status, 200);
      assert.deepEqual((await player.poll()).conversation.overlap, { job, grant: playback.grant, part: 2 });
      assert.equal((await player.audio(job)).status, 200);
      last = { ...playback, part: 2, startedUs: advance(20_000) };
      assert.equal((await report({ type: "ended", outcome: "finished", finished: first })).status, 409);
      assert.equal(store.speech.held, true);
      assert.deepEqual((await player.poll()).conversation.overlap, { job, grant: playback.grant, part: 2 });
    }
    const finished = { ...last, finishedUs: advance(80_000) };
    advance(250_000);
    assert.equal((await report({ type: "ended", outcome: "finished", finished })).status, 200);
    assert.equal((await report({ type: "started", playback: last })).status, 409);
    // A clear turn has already closed at the tap before the capture directive arrives.
    const endMs = timing === "when local endpointing finishes before capture resumes" ? advance(950_000) / 1000 : undefined;
    if (endMs !== undefined) advance(100_000);
    // The fixture's multipart producer has no playback observer.
    if (!multipart) assert.deepEqual(events, [["started", playback.startedUs], ["finished", finished.finishedUs]]);
    assert.equal((await player.poll()).captureRevision, playback.grant);
    const start = () => server.request("/voice/listener/speech?revision=" + playback.grant, { method: "POST", headers,
      body: JSON.stringify({ phase: "start", speechStartUs: onsetUs }) });
    assert.deepEqual(await (await start()).json(), { accepted: true });
    assert.deepEqual(await (await start()).json(), { accepted: false });
    assert.equal(await upload(playback.startedUs, endMs), true);
    assert.equal(await upload(playback.startedUs, endMs), false);
    assert.equal(submitted.length, 1);
    const [turn] = submitted;
    assert.ok(turn);
    assert.equal(turn.onsetUs, onsetUs);
    assert.equal(turn.generation, playback.generation);
    assert.equal(turn.interruptedJob, undefined);
    assert.equal(turn.utterance.text, "First word intact.");
  });
}

test("Always-on retains speech starting 600 ms after natural completion before a 900 ms grant handoff", async t => {
  const { headers, job, player, report, playback, onsetUs, advance, server, upload, submitted } =
    await automaticPlayback(t, 680_000);
  assert.equal((await player.audio(job)).status, 200);
  assert.equal((await report({ type: "started", playback })).status, 200);
  const finished = { ...playback, finishedUs: advance(80_000) };
  assert.equal(onsetUs - finished.finishedUs, 600_000);
  advance(900_000);
  assert.equal((await report({ type: "ended", outcome: "finished", finished })).status, 200);
  assert.equal((await player.poll()).captureRevision, playback.grant);
  const start = () => server.request("/voice/listener/speech?revision=" + playback.grant, { method: "POST", headers,
    body: JSON.stringify({ phase: "start", speechStartUs: onsetUs }) });
  assert.deepEqual(await (await start()).json(), { accepted: true });
  assert.deepEqual(await (await start()).json(), { accepted: false });
  assert.equal(await upload(onsetUs - 400_000), true);
  assert.equal(await upload(onsetUs - 400_000), false);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]?.onsetUs, onsetUs);
  assert.equal(submitted[0]?.interruptedJob, undefined);
  assert.equal(submitted[0]?.utterance.text, "First word intact.");
});

test("Always-on preserves the interrupted turn when a second onset precedes the resumed grant", async t => {
  const { headers, job, player, report, playback, onsetUs, advance, server, upload, submitted } = await automaticPlayback(t);
  assert.equal((await player.audio(job)).status, 200);
  assert.equal((await report({ type: "started", playback })).status, 200);
  const interruption = { ...playback, onsetUs, stoppedUs: advance(180_000) };
  const firstEndMs = advance(1_080_000) / 1000;
  const second = advance(140_000);
  advance(160_000);
  assert.equal((await report({ type: "ended", outcome: "stopped", interruption })).status, 200);
  assert.equal((await player.poll()).captureRevision, playback.grant);
  const start = () => server.request("/voice/listener/speech?revision=" + playback.grant, { method: "POST", headers,
    body: JSON.stringify({ phase: "start", speechStartUs: second }) });
  assert.deepEqual(await (await start()).json(), { accepted: true });
  assert.equal(await upload(playback.startedUs, firstEndMs), true);
  assert.equal(await upload(playback.startedUs, firstEndMs), false);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]?.interruptedJob, job);
  assert.equal(submitted[0]?.onsetUs, onsetUs);
  const send = () => server.request("/voice/utterances?revision=" + playback.grant, { method: "POST",
    headers: { ...headers, [VOICE_CAPTURE_START_HEADER]: String(second - 100_000),
      [VOICE_SPEECH_START_HEADER]: String(second), [VOICE_CAPTURE_END_HEADER]: String((second + 1_200_000) / 1000) },
    body: JSON.stringify({ id: randomUUID(), text: "Second turn.", backend: "fluidaudio", capturedAt: Date.now() }) });
  assert.equal((await (await send()).json()).accepted, true);
  assert.equal((await (await send()).json()).accepted, false);
  assert.deepEqual(submitted.map(turn => [turn.onsetUs, turn.interruptedJob]), [[onsetUs, job], [second, undefined]]);
});

test("Always-on refuses an unfetched or stale non-final part receipt without advancing", async t => {
  const { job, player, report, playback, advance, partStarts } = await automaticPlayback(t, 40_000, true);
  const finished = { ...playback, finishedUs: advance(80_000) };
  const receipt = { type: "part-ended", part: 1, finished };
  assert.equal((await report(receipt)).status, 409);
  assert.equal((await player.audio(job)).status, 200);
  assert.equal((await report(receipt)).status, 409, "physical start predates fetch");
  finished.startedUs = finished.finishedUs;
  finished.finishedUs = advance(80_000);
  advance(2_000_001);
  assert.equal((await report(receipt)).status, 409);
  assert.equal((await player.poll()).speak.part, 1);
  assert.deepEqual(partStarts, []);
});

for (const ageUs of [2_000_000, 2_000_001]) {
  test(`Always-on checks the acknowledged start of a non-final part at receipt age ${ageUs} us`, async t => {
    const { job, player, report, playback, advance, partStarts } = await automaticPlayback(t, 40_000, true);
    assert.equal((await player.audio(job)).status, 200);
    assert.equal((await report({ type: "started", playback })).status, 200);
    const finishedUs = advance(80_000);
    const receipt = (startedUs: number) => report({ type: "part-ended", part: 1,
      finished: { ...playback, startedUs, finishedUs } });
    const overlap = { job, grant: playback.grant, part: 1 };
    assert.equal((await receipt(playback.startedUs + 1)).status, 409);
    assert.deepEqual((await player.poll()).conversation.overlap, overlap);
    advance(ageUs);
    const fresh = ageUs === 2_000_000;
    assert.equal((await receipt(playback.startedUs)).status, fresh ? 200 : 409);
    assert.deepEqual((await player.poll()).conversation.overlap, { ...overlap, part: fresh ? 2 : 1 });
    assert.deepEqual(partStarts, [playback.startedUs]);
  });
}

test("Always-on verifies a non-final part before start acknowledgment and delivers the opening once", async t => {
  const { job, player, report, playback, other, onsetUs, advance, upload, submitted, partStarts, store } =
    await automaticPlayback(t, 40_000, true);
  const completion = { type: "part-ended", part: 1 };
  const finished = { ...playback, finishedUs: playback.startedUs + 80_000 };
  const receipt = { ...completion, finished };
  assert.equal((await player.audio(job)).status, 200);
  advance(80_000);
  assert.equal((await report(completion)).status, 409, "cannot infer a start from the part number");
  assert.equal((await report(receipt, other)).status, 409);
  for (const invalid of [{ generation: randomUUID() }, { grant: randomUUID() }, { part: 2 },
    { startedUs: playback.startedUs - 1 }, { finishedUs: playback.startedUs - 1 }, { finishedUs: finished.finishedUs + 1 }]) {
    assert.equal((await report({ ...completion, finished: { ...finished, ...invalid } })).status, 409);
  }
  assert.deepEqual(partStarts, []);
  assert.equal((await report(receipt)).status, 200);
  assert.equal(store.speech.held, true);
  assert.equal((await report(receipt)).status, 409, "replay");
  const next = await player.poll();
  assert.deepEqual(next.conversation.overlap, { job, grant: playback.grant, part: 2 });
  assert.equal((await report({ type: "started", playback })).status, 409, "late start for the previous part");
  assert.deepEqual(partStarts, [playback.startedUs]);
  assert.equal((await player.audio(job)).status, 200);
  const second = { ...playback, part: 2, startedUs: advance(20_000) };
  assert.equal((await report({ type: "started", playback: second })).status, 200);
  assert.deepEqual(partStarts, [playback.startedUs, second.startedUs]);
  const interruption = { ...second, onsetUs, stoppedUs: advance(100_000) };
  assert.equal((await report({ type: "ended", outcome: "stopped", interruption })).status, 200);
  assert.equal((await player.poll()).captureRevision, playback.grant);
  assert.equal(await upload(), true);
  assert.equal(await upload(), false);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]?.onsetUs, onsetUs);
  assert.equal(submitted[0]?.interruptedJob, job);
  assert.equal(submitted[0]?.utterance.text, "First word intact.");
});

for (const transition of ["between parts", "into the next playing part", "before the next start acknowledgment"] as const) {
  test("Always-on carries the original onset " + transition, async t => {
    const nextStarted = transition !== "between parts";
    const { job, player, report, playback, other, onsetUs, advance, upload, submitted } = await automaticPlayback(t, 40_000, true);
    assert.equal((await player.audio(job)).status, 200);
    assert.equal((await report({ type: "started", playback })).status, 200);
    advance(80_000);
    const ended = { type: "part-ended", part: 1 };
    if (!nextStarted) assert.equal((await report(ended, other)).status, 409);
    assert.equal((await report(ended)).status, 200);
    const next = await player.poll();
    assert.deepEqual(next.conversation.overlap, { job, grant: playback.grant, part: 2 });
    const second = { ...playback, part: 2, startedUs: advance(20_000) };
    if (nextStarted) {
      assert.equal((await player.audio(job)).status, 200);
      if (transition === "into the next playing part") assert.equal((await report({ type: "started", playback: second })).status, 200);
    }
    const interruption = { ...(nextStarted ? second : playback), onsetUs, stoppedUs: advance(100_000) };
    assert.equal((await report({ type: "ended", outcome: "stopped", interruption })).status, 200);
    assert.equal((await player.poll()).captureRevision, playback.grant);
    assert.equal(await upload(), true);
    assert.equal(await upload(), false);
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0]?.onsetUs, onsetUs);
    assert.equal(submitted[0]?.interruptedJob, job);
    assert.equal(submitted[0]?.generation, playback.generation);
  });
}

for (const [label, delayUs, leadUs, endAfterStopMs, ageUs, accepted] of [
  ["500 ms lead", 600_000, 500_000, 100, 1_000_000, true],
  ["500 ms lead plus 1 us", 600_000, 500_001, 100, 1_000_000, false],
  ["end at stop", 600_000, 100_000, 0, 1_000_000, false],
  ["end 1 ms after stop", 600_000, 100_000, 1, 1_000_000, true],
  ["start at playback start", 200_000, 200_000, 100, 1_000_000, true],
  ["start 1 us before playback", 200_000, 200_001, 100, 1_000_000, false],
  ["age of 60 seconds", 600_000, 100_000, 100, 60_000_000, true],
  ["age of 60 seconds plus 1 us", 600_000, 100_000, 100, 60_000_001, false],
  ["end 1 ms in the future", 600_000, 100_000, 100, -1_000, true],
  ["end 1 ms plus 1 us in the future", 600_000, 100_000, 100, -1_001, false],
  ["negotiated duration plus 3 seconds", 600_000, 100_000, null, 1_000_000, true],
  ["negotiated duration plus 3 seconds and 1 us", 599_999, 100_000, null, 1_000_000, false],
] as const) {
  test(`Always-on interrupted upload ${accepted ? "accepts" : "rejects"} ${label}`, async t => {
    if (endAfterStopMs === null) {
      const previous = getVoiceConfig().captureSeconds;
      setVoiceConfig({ captureSeconds: 120 });
      t.after(() => { setVoiceConfig({ captureSeconds: previous }); });
    }
    // Align the stop to the upload clock's millisecond grid.
    const { job, player, report, playback, onsetUs, advance, upload, submitted } = await automaticPlayback(t, delayUs);
    assert.equal((await player.audio(job)).status, 200);
    assert.equal((await report({ type: "started", playback })).status, 200);
    const stoppedMs = Math.ceil((onsetUs + 120_000) / 1000);
    const stoppedUs = stoppedMs * 1000;
    advance(stoppedUs - playback.startedUs + 250_000);
    const interruption = { ...playback, onsetUs, stoppedUs };
    assert.equal((await report({ type: "ended", outcome: "stopped", interruption })).status, 200);
    const resumed = await player.poll();
    assert.equal(resumed.captureRevision, playback.grant);
    if (endAfterStopMs === null) assert.equal(resumed.captureSeconds, 120);
    // With a sub-millisecond onset, rounding up moves the end one microsecond past the limit.
    const endMs = endAfterStopMs === null ? Math.ceil(onsetUs / 1000) + 123_000 : stoppedMs + endAfterStopMs;
    assert.equal(await upload(onsetUs - leadUs, endMs, ageUs), accepted);
    assert.equal(submitted.length, accepted ? 1 : 0);
    if (accepted) assert.equal(submitted[0]?.interruptedJob, job);
  });
}

async function automaticSpeech(t: TestContext) {
  const fixture = await automaticPlayback(t);
  const { player, headers, playback, report, job, server, advance } = fixture;
  assert.equal((await player.audio(job)).status, 200);
  assert.equal((await report({ type: "started", playback })).status, 200);
  assert.equal((await report({ type: "ended", outcome: "finished" })).status, 200);
  const { captureRevision } = await player.poll();
  const query = "?revision=" + captureRevision;
  const onsetUs = advance(30_000);
  const speech = async (phase: "start" | "finish" | "capture-limit", owner = headers) => {
    const response = await server.request("/voice/listener/speech" + query, { method: "POST", headers: owner,
      body: JSON.stringify({ phase, speechStartUs: onsetUs }) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const endpoint = async (lastVoiceUs: number, owner = headers, generation = playback.generation) => {
    const response = await server.request("/voice/listener/endpoint" + query, { method: "POST", headers: owner,
      body: JSON.stringify({ generation, onsetUs, lastVoiceUs, text: "I was going to" }) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const body = JSON.stringify({ id: randomUUID(), text: "One more question.", backend: "fluidaudio", capturedAt: Date.now() });
  let endMs: number | undefined;
  const send = async () => {
    endMs ??= Math.floor(advance(1_400_000) / 1000);
    const response = await server.request("/voice/utterances" + query, { method: "POST", body,
      headers: { ...headers, [VOICE_CAPTURE_START_HEADER]: String(onsetUs - 20_000),
        [VOICE_SPEECH_START_HEADER]: String(onsetUs), [VOICE_CAPTURE_END_HEADER]: String(endMs) } });
    assert.equal(response.status, 200);
    return (await response.json()).accepted;
  };
  return { ...fixture, captureRevision, onsetUs, speech, endpoint, send };
}

test("Always-on delivers an ordinary turn once on the fresh capture grant after playback settles", async t => {
  const { playback, captureRevision, speech, onsetUs, send, submitted } = await automaticSpeech(t);
  assert.ok(captureRevision);
  assert.notEqual(captureRevision, playback.grant);
  assert.deepEqual(await speech("start"), { accepted: true });
  assert.equal(await send(), true);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0]?.onsetUs, onsetUs);
  assert.equal(submitted[0]?.generation, playback.generation);
  assert.equal(submitted[0]?.interruptedJob, undefined);
  assert.equal(submitted[0]?.utterance.text, "One more question.");
  assert.equal(await send(), false);
  assert.equal(submitted.length, 1);
});

// A connected call decides itself when speech may overlap a reply, so neither hold that ordinary
// Always-on listening puts on a reply may reach it (docs/voice.md#always-on-listening-and-spoken-replies).
for (const hold of ["open Always-on speech", "an open Cancel window"] as const) {
  test(`an Always-on conversation hands a reply over at once despite ${hold}`, async t => {
    const { store, player, sourceKey, playback, headers } = await automaticSpeech(t);
    if (hold === "open Always-on speech") store.noteDictation(headers["x-voice-listener-id"], "0", "1", "1");
    else store.setCancelWindowOpen(true, 4000);
    const reply = store.speech.open("announcement", "", null, {
      eventKey: randomUUID(), priority: "interactive", kind: "reply", speaker: sourceKey,
      voice: { engine: "neural", id: SPEAKER_VOICE_IDS[0]! }, conversation: playback.generation,
      valid: () => true, render: () => "The build passed.",
    });
    assert.ok(reply);
    await flush();
    assert.equal(reply.state, "ready");
    const pause = await player.poll();
    assert.equal(pause.conversation.generation, playback.generation, "the call is still connected");
    assert.equal(pause.conversation.leadIn.job, reply.id, "and its own lead-in carries speech across the pause");
  });
}

test("Always-on drains a confirmed onset racing the speaker pause before acknowledging it", async t => {
  const { store, player, sourceKey, playback, speech, send, submitted, onsetUs, advance, captureRevision, endpoint, other, headers, server } =
    await automaticSpeech(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reply = store.speech.open("announcement", "", null, {
    eventKey: randomUUID(), priority: "interactive", kind: "reply", speaker: sourceKey,
    voice: { engine: "neural", id: SPEAKER_VOICE_IDS[0]! }, conversation: playback.generation,
    valid: () => true, render: () => "The build passed.",
  });
  assert.ok(reply);
  await flush();
  const pause = await player.poll();
  assert.equal(pause.capture, false);
  assert.deepEqual(pause.conversation.leadIn, { job: reply.id, from: captureRevision });
  advance(140_000);
  assert.deepEqual(await speech("start", other), { accepted: false });
  assert.deepEqual(await speech("start"), { accepted: true });
  assert.deepEqual(await speech("start"), { accepted: false });
  const last = advance(80_000);
  advance(1_000_000);
  const provider = t.mock.method(voiceChoiceProviders, "resolveChoices", async () => null);
  assert.deepEqual(await endpoint(last), { complete: false });
  assert.equal(provider.mock.callCount(), 1);
  // The normal player start deadline passes while the listener is still recording.
  t.mock.timers.tick(2_500);
  advance(1_500_000);
  assert.equal(store.speech.live?.state, "ready");
  assert.equal((await player.poll()).revision, pause.revision);
  assert.notEqual((await player.audio(reply.id)).status, 200);
  assert.equal(await send(), true);
  assert.equal(await send(), false);
  assert.deepEqual(submitted.map(turn => [turn.onsetUs, turn.interruptedJob]), [[onsetUs, undefined]]);
  // The upload can finish a full start window before the tap actually pauses.
  t.mock.timers.tick(VOICE_SPEECH_START_LIMIT_MS + 1);
  assert.equal(store.speech.live?.state, "ready");
  assert.notEqual((await player.audio(reply.id)).status, 200);
  const next = await player.poll(pause.revision);
  assert.equal(next.speak.id, reply.id);
  assert.notEqual(next.conversation.overlap.grant, captureRevision);
  // Use a fresh onset so the replay guard cannot mask a stale authorization.
  const stale = await server.request("/voice/listener/speech?revision=" + captureRevision, {
    method: "POST", headers, body: JSON.stringify({ phase: "start", speechStartUs: advance(1) }),
  });
  assert.deepEqual(await stale.json(), { accepted: false });
  assert.equal((await player.audio(reply.id)).status, 200);
  t.mock.timers.tick(VOICE_SPEECH_START_LIMIT_MS);
  assert.equal(store.speech.live?.state, "stopping");
});

for (const beforeGrant of [false, true]) {
  test("Always-on speaker pause " + (beforeGrant ? "rejects audio before ordinary capture" : "carries the ordinary opening once"), async t => {
    const { store, sourceKey, playback, captureRevision, player, speechServer, advance, submitted, server, headers } = await automaticSpeech(t);
    const issuedUs = advance(0) - 30_000;
    const onsetUs = advance(50_000);
    const reply = store.speech.open("announcement", "", null, {
      eventKey: randomUUID(), priority: "interactive", kind: "reply", speaker: sourceKey,
      voice: { engine: "neural", id: SPEAKER_VOICE_IDS[0]! }, conversation: playback.generation,
      valid: () => true, render: () => "The build passed.",
    });
    assert.ok(reply);
    await flush();
    advance(80_000);
    const pause = await player.poll();
    assert.equal(pause.capture, false);
    assert.equal(pause.speak, null);
    assert.deepEqual(pause.conversation.leadIn, { job: reply.id, from: captureRevision });
    assert.notEqual((await player.audio(reply.id)).status, 200);
    const next = await player.poll(pause.revision);
    assert.deepEqual(next.conversation.leadIn, pause.conversation.leadIn);
    const { job, part, grant } = next.conversation.overlap;
    assert.equal(job, reply.id);
    assert.notEqual(grant, captureRevision);
    assert.equal((await player.audio(job)).status, 200);
    const start = { generation: playback.generation, part, grant, startedUs: advance(40_000) };
    const event = (body: unknown) => speechServer.request("/voice/speech/jobs/" + job + "/events", {
      method: "POST", headers, body: JSON.stringify(body),
    });
    assert.equal((await event({ type: "started", playback: start })).status, 200);
    const interruption = { ...start, onsetUs, stoppedUs: advance(140_000) };
    assert.equal((await event({ type: "ended", outcome: "stopped", interruption })).status, 200);
    assert.equal((await player.poll()).captureRevision, grant);
    const end = advance(1_000_000);
    const upload = async () => {
      const response = await server.request("/voice/utterances?revision=" + grant, { method: "POST",
        headers: { ...headers, [VOICE_CAPTURE_START_HEADER]: String(issuedUs - Number(beforeGrant)),
          [VOICE_SPEECH_START_HEADER]: String(onsetUs), [VOICE_CAPTURE_END_HEADER]: String(end / 1000) },
        body: JSON.stringify({ id: randomUUID(), text: "First word intact.", backend: "fluidaudio", capturedAt: Date.now() }) });
      assert.equal(response.status, 200);
      return (await response.json()).accepted;
    };
    assert.equal(await upload(), !beforeGrant);
    assert.equal(await upload(), false);
    assert.deepEqual(submitted.map(turn => [turn.onsetUs, turn.interruptedJob]), beforeGrant ? [] : [[onsetUs, job]]);
  });
}

test("Always-on releases one queued reply at 365 seconds when the final upload is lost", async t => {
  const { speech, store, sourceKey, playback, player, synthesized } = await automaticSpeech(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.deepEqual(await speech("start"), { accepted: true });
  const line = "The build passed.";
  const reply = store.speech.open("announcement", "", null, {
    eventKey: randomUUID(), priority: "interactive", kind: "reply", speaker: sourceKey,
    voice: { engine: "neural", id: SPEAKER_VOICE_IDS[0]! }, conversation: playback.generation,
    valid: () => true, render: () => line,
  });
  assert.ok(reply);
  const count = () => synthesized.filter(item => item.text === line).length;
  t.mock.timers.tick(364_999);
  await flush();
  assert.equal(count(), 0);
  assert.equal(store.speech.live?.state, "preparing");
  assert.equal((await player.poll()).speak, null);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(count(), 1);
  assert.equal(store.speech.live?.state, "ready");
  const pause = await player.poll();
  const { speak } = pause.speak ? pause : await player.poll(pause.revision);
  assert.equal(speak.id, reply.id);
  assert.equal((await player.audio(reply.id)).status, 200);
  assert.equal((await player.event(reply.id, "started")).status, 200);
  assert.equal((await player.event(reply.id, "ended")).status, 200);
  t.mock.timers.tick(365_000);
  await flush();
  assert.equal((await player.poll()).speak, null);
  assert.equal(count(), 1);
});

test("Always-on owner capture-limit posts one notice and retires the onset before a late upload", async t => {
  const { speech, notices, send, submitted } = await automaticSpeech(t);
  assert.deepEqual(await speech("start"), { accepted: true });
  assert.deepEqual(await speech("capture-limit"), { accepted: true });
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.state, "cancelled");
  assert.equal(notices[0]?.reason, "capture-limit");
  assert.equal(notices[0]?.detail, `Voice capture exceeded ${getVoiceConfig().captureSeconds} seconds. Repeat the message in shorter parts.`);
  assert.deepEqual(await speech("capture-limit"), { accepted: false });
  assert.equal(await send(), false);
  assert.equal(notices.length, 1);
  assert.equal(submitted.length, 0);
});

test("Always-on speech only lets the capture owner start and settle a turn", async t => {
  const { other, speech } = await automaticSpeech(t);
  assert.deepEqual(await speech("start", other), { accepted: false });
  assert.deepEqual(await speech("start"), { accepted: true });
  assert.deepEqual(await speech("finish", other), { accepted: false });
  assert.deepEqual(await speech("capture-limit", other), { accepted: false });
  assert.deepEqual(await speech("finish"), { accepted: true });
  assert.deepEqual(await speech("finish"), { accepted: false });
});

test("Always-on endpoint returns a confident completion only while the utterance is live", async t => {
  const { speech, endpoint, advance } = await automaticSpeech(t);
  assert.deepEqual(await speech("start"), { accepted: true });
  const entered = deferred();
  const release = deferred();
  let hold = false;
  t.mock.method(voiceChoiceProviders, "resolveChoices", async () => {
    if (hold) {
      entered.resolve();
      await release.promise;
    }
    return { value: { choice: "complete", confidence: 1 }, source: { provider: "openai", model: "fake" } };
  });
  const first = advance(200_000);
  advance(1_000_000);
  assert.deepEqual(await endpoint(first), { complete: true });
  hold = true;
  const last = advance(200_000);
  advance(1_000_000);
  const pending = endpoint(last);
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail("check returned before provider"))]);
    assert.deepEqual(await speech("finish"), { accepted: true });
  } finally {
    release.resolve();
  }
  assert.deepEqual(await pending, { complete: false });
});

test("Always-on endpoint uses the admitted deadline for both the provider budget and a late positive", async t => {
  const { store, speech, advance, endpoint } = await automaticSpeech(t);
  assert.deepEqual(await speech("start"), { accepted: true });
  const last = advance(200_000);
  const now = advance(1_500_000);
  const admit = store.checkConversationSpeech.bind(store);
  // Shorten this admission so a route that recomputes the usual cutoff fails both checks.
  t.mock.method(store, "checkConversationSpeech", (...args: Parameters<typeof admit>) => {
    const check = admit(...args);
    assert.equal(check?.deadlineUs, last + 2_500_000);
    return check && { ...check, deadlineUs: now + 350_000 };
  });
  const wall = Date.now();
  t.mock.method(Date, "now", () => wall);
  const budgets: number[] = [];
  t.mock.method(voiceChoiceProviders, "resolveChoices", async (_request: unknown, _signal: AbortSignal, deadline: number) => {
    budgets.push(deadline - wall);
    advance(350_000);
    return { value: { choice: "complete", confidence: 1 }, source: { provider: "openai", model: "fake" } };
  });
  assert.deepEqual(await endpoint(last), { complete: false });
  assert.deepEqual(budgets, [350]);
});

test("Always-on endpoint requires the capture owner, live generation and silence in [900 ms, 2500 ms)", async t => {
  const { headers, other, advance, speech, endpoint } = await automaticSpeech(t);
  assert.deepEqual(await speech("start"), { accepted: true });
  const provider = t.mock.method(voiceChoiceProviders, "resolveChoices", async () => null);
  const check = async (lastVoiceUs: number, owner = headers, generation?: string) => {
    assert.deepEqual(await endpoint(lastVoiceUs, owner, generation), { complete: false });
    return provider.mock.callCount();
  };
  const first = advance(200_000);
  advance(899_999);
  assert.equal(await check(first), 0);
  advance(1);
  assert.equal(await check(first, other), 0);
  assert.equal(await check(first, headers, randomUUID()), 0);
  assert.equal(await check(first), 1);
  const resumed = advance(200_000);
  advance(2_499_999);
  assert.equal(await check(resumed), 2);
  const last = advance(200_000);
  advance(2_500_000);
  assert.equal(await check(last), 2);
});

test("an upload without talk-key release leaves Finch connected and reaches neither conversation nor dictation", async t => {
  const fixture = await routedConversation(t);
  const { store, server, player, playNext, conversation, sessionId, submitted, router, dictated } = fixture;
  const greeting = await playNext("Finch here. Ready to listen.");
  assert.equal((await player.event(greeting, "ended")).status, 200);
  const connected = conversation();
  assert.equal(connected.status, "connected");
  assert.equal(connected.target?.sessionId, sessionId);
  t.after(router.openCards.connect("dashboard"));
  assert.ok(router.openCards.report({ windowId: "dashboard", focused: true, cards: [], dictationTarget: "composer" }));
  assert.deepEqual(await router.resolveDictation(), { windowId: "dashboard", target: "composer" });
  const ordinary = t.mock.method(router, "accept");
  const hold = await beginHold(t, store, server, fixture, "Check the build.");

  // Expire the HTTP wait without advancing the listener lease or reporting key-up.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waiting = hold.upload();
  await flush();
  t.mock.timers.tick(25_000);
  const response = await waiting;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get(VOICE_HELD_REVISION_HEADER), hold.revision);
  assert.deepEqual(await response.json(), { accepted: false });
  assert.equal(store.releasedCapture(hold.revision), undefined);
  assert.deepEqual(conversation(), connected);

  // Even a current capture grant alone cannot authorize a conversation turn or ordinary routing.
  t.mock.method(store, "classifyUtterance", () => ({ kind: "current" as const }));
  const retry = await hold.upload();
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { accepted: false });
  assert.deepEqual(submitted, []);
  assert.deepEqual(dictated, []);
  assert.equal(ordinary.mock.callCount(), 0);
  assert.deepEqual(conversation(), connected);
});

test("the utterance route rejects an accepted ID on a new valid hold and accepts a fresh ID without reconnecting", async t => {
  const fixture = await routedConversation(t);
  const { store, server, player, playNext, conversation, sessionId, submitted } = fixture;
  const greeting = await playNext("Finch here. Ready to listen.");
  assert.equal((await player.event(greeting, "ended")).status, 200);
  const connected = conversation();
  assert.equal(connected.status, "connected");
  assert.equal(connected.target?.sessionId, sessionId);
  const words = "Check the build.";
  const first = await releaseHold(t, store, server, fixture, words);
  assert.deepEqual(first.result, { accepted: true });
  assert.equal(submitted.length, 1);

  // Verify the second press passed the capture and key-up checks before its ID was rejected.
  const classify = t.mock.method(store, "classifyUtterance");
  const repeated = await releaseHold(t, store, server, fixture, words, { utteranceId: first.utterance.id });
  assert.ok(repeated.press > first.press);
  const disposition = classify.mock.calls.at(-1)?.result;
  assert.ok(disposition?.kind === "released");
  assert.equal(disposition.release.pressedAtUs, repeated.press);
  assert.deepEqual(repeated.result, { accepted: false });
  assert.equal(submitted.length, 1);
  assert.deepEqual(conversation(), connected);

  const fresh = await releaseHold(t, store, server, fixture, words);
  assert.ok(fresh.press > repeated.press);
  assert.notEqual(fresh.utterance.id, first.utterance.id);
  assert.deepEqual(fresh.result, { accepted: true });
  assert.deepEqual(submitted.map(turn => [turn.pressedAtUs, turn.utterance.id]), [
    [first.press, first.utterance.id], [fresh.press, fresh.utterance.id],
  ]);
  assert.deepEqual(conversation(), connected);
});

test("with only Hmm Sidekick on the roster, Hmm Sidekick, let’s talk switches from Finch without a spoken outbox turn", async t => {
  const fixture = await routedConversation(t);
  const { store, server, player, playNext, conversation, sessionId, submitted } = fixture;
  const greeting = await playNext("Finch here. Ready to listen.");
  assert.equal((await player.event(greeting, "ended")).status, 200);
  const target = conversationSession("Hmm Sidekick");
  store.useRoster(() => [target]);
  store.publish();
  assert.equal(conversation().target?.sessionId, sessionId);
  const { result, utterance } = await releaseHold(t, store, server, fixture, "Hmm Sidekick, let’s talk.");
  assert.deepEqual(result, { accepted: true });
  assert.deepEqual(submitted, []);
  assert.deepEqual(conversation().target, { sessionId: target.sessionId, name: target.name });
  assert.equal(openDb().prepare("SELECT 1 FROM spoken_outbox_ids WHERE turn_id = ?").get(VOICE_TURN_PREFIX + utterance.id), undefined);
});

test("the speech and utterance routes reject a mid-hold call-sign reassignment and switch on a fresh hold", async t => {
  const fixture = await routedConversation(t);
  const { store, server, player, playNext, conversation, sessionId, submitted } = fixture;
  const greeting = await playNext("Finch here. Ready to listen.");
  assert.equal((await player.event(greeting, "ended")).status, 200);
  const connected = conversation();
  assert.equal(connected.target?.sessionId, sessionId);

  // Keep the capture revision valid. Of two entries named Luna, only the running one owns the call sign.
  const original = conversationSession("Luna");
  const replacement = { ...conversationSession("Steve"), name: "Luna" };
  const finch = name("Finch");
  store.useRoster(() => [finch, original, { ...replacement, state: "hibernated" }]);
  store.publish();
  const words = "Talk to Luna.";
  const first = await releaseHold(t, store, server, fixture, words, { afterOnset() {
    store.useRoster(() => [finch, { ...original, state: "hibernated" }, replacement]);
    store.publish();
  } });
  assert.deepEqual(first.result, { accepted: false });
  assert.deepEqual(conversation(), connected);
  assert.deepEqual(submitted, []);
  const failure = await playNext("I couldn’t switch. Check the call sign and speaker.");
  assert.equal((await player.event(failure, "ended")).status, 200);

  const fresh = await releaseHold(t, store, server, fixture, words);
  assert.deepEqual(fresh.result, { accepted: true });
  assert.deepEqual(conversation().target, { sessionId: replacement.sessionId, name: "Luna" });
  assert.notEqual(conversation().generation, connected.generation);
  assert.deepEqual(submitted, []);
});

test("the utterance route submits the same talk-key press and exact interrupted playback job with Finch's follow-up turn", async t => {
  const { store, player, sessionId, server, headers, submitted } = await routedConversation(t);
  await flush();
  const { speak } = await player.poll();
  assert.equal(speak.kind, "audio");
  assert.equal((await player.audio(speak.id)).status, 200);
  assert.equal((await player.event(speak.id, "started")).status, 200);
  assert.equal(store.speech.live?.state, "speaking");

  const { press, utterance, result } = await releaseHold(t, store, server, { player, headers }, "Talk to the team.", { interrupt: speak.id });
  assert.deepEqual(result, { accepted: true });
  assert.equal(submitted.length, 1);
  const followUp = submitted[0]!;
  assert.equal(followUp.sessionId, sessionId);
  assert.equal(followUp.utterance.id, utterance.id);
  assert.equal(followUp.utterance.text, utterance.text);
  assert.equal(followUp.pressedAtUs, press);
  assert.equal(followUp.interruptedJob, speak.id);
});

test("the utterance route reports an outbox refusal once and keeps the conversation without a turn or reply grant", async t => {
  // Leave the outbox in its startup state so submitSpoken returns a real refusal before committing.
  const pendingTurns = new PendingTurnManager(registry, sdk);
  const submit = t.mock.method(pendingTurns, "submitSpoken");
  const previousRouter = registry.voiceRouter;
  const server = buildApp({ registry, reviews, pendingTurns, tasks: new TaskManager(registry), queues: new QueueManager(registry) });
  const store = voiceStateStore;
  const spoken: string[] = [];
  t.mock.method(speechModelManager, "state", () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }));
  t.mock.method(NeuralSynthesizer.prototype, "warm", () => {});
  t.mock.method(NeuralSynthesizer.prototype, "synthesize", async (text: string) => {
    spoken.push(text);
    return { durationMs: 40, wav: new Uint8Array([82, 73, 70, 70]) };
  });
  t.after(() => {
    store.reset();
    registry.voiceRouter!.reset();
    registry.voiceRouter = previousRouter;
    pendingTurns.stop();
    applyFeatureFlagIntent({ kind: "flag", id: VOICE_CONVERSATION_FLAG, enabled: false });
    enable(false);
    setVoiceConfig({ listeningMode: "always-on" });
  });
  enable(true);
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CONVERSATION_FLAG, enabled: true });
  setVoiceConfig({ listeningMode: "push-to-talk", muted: false, speech: { playback: true } });
  const listener = supervisedPlayer(server, listenerId);
  await listener.player.start();
  store.acceptShellReport(VoiceShellReportSchema.parse({
    capabilities: { hotkey: { available: true } }, registeredHotkey: getVoiceConfig().hotkey,
    pushToTalkSession: store.state().pushToTalkSession, reportedAtHostUs: voiceHostTimeUs(),
  }));
  const sessionId = "sdk:Steve";
  const call = store.conversation!;
  assert.equal(call.change({ action: "start", sessionId, generation: call.epoch }), null);
  const connected = store.state().conversation!;
  assert.equal(connected.status, "connected");
  assert.equal(connected.target?.sessionId, sessionId);
  const finishLine = async () => {
    await flush();
    const directive = await listener.player.poll();
    assert.equal(directive.capture, false);
    // Acknowledge the microphone pause after the hold before fetching the failure cue.
    const { speak } = directive.speak ? directive : await listener.player.poll(directive.revision);
    assert.equal(speak.kind, "audio");
    assert.equal((await listener.player.audio(speak.id)).status, 200);
    assert.equal((await listener.player.event(speak.id, "started")).status, 200);
    assert.equal((await listener.player.event(speak.id, "ended")).status, 200);
  };
  await finishLine();
  const { utterance, result } = await releaseHold(t, store, server, listener, "Check the build.");
  assert.deepEqual(result, { accepted: false });
  assert.equal(submit.mock.callCount(), 1);
  const attempt = submit.mock.calls[0]!;
  assert.deepEqual(attempt.arguments.slice(0, 3), [sessionId, utterance.text, utterance.id]);
  assert.equal(attempt.arguments[4], "conversation");
  assert.equal(attempt.result?.ok, false);
  assert.equal(attempt.result?.pendingTurn, undefined);
  const requestId = VOICE_TURN_PREFIX + utterance.id;
  assert.equal(openDb().prepare("SELECT 1 FROM spoken_outbox_ids WHERE turn_id = ?").get(requestId), undefined);
  assert.deepEqual(registry.getSession(sessionId)!.pendingTurns, []);
  assert.equal(call.guidance(sessionId, requestId), null);
  await finishLine();
  await flush();
  assert.equal((await listener.player.poll()).speak, null);
  assert.deepEqual(spoken, ["Steve here. Ready to listen.", "I couldn’t send that message."]);
  assert.deepEqual(store.state().conversation, connected);
  assert.deepEqual(cards.map(card => [card.id, card.reason, card.detail]), [[utterance.id, "not-sent", "Message not sent."]]);
  assert.deepEqual(registry.voiceRouter!.heard.list().map(entry => [entry.id, entry.text, entry.outcome]),
    [[utterance.id, utterance.text, "failed"]]);
});

test("explicit unmute preserves Finch's Push-to-talk conversation and mute toggle retires its generation", async t => {
  const { server, sessionId, conversation, start } = await conversationRig(t);
  const mute = async (command: { muted: boolean } | { toggle: true }) => {
    const response = await server.request("/api/voice/mute", {
      method: "POST", headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify(command),
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).state.conversation, conversation());
  };
  await start();
  const connected = conversation();
  assert.equal(connected.status, "connected");
  assert.equal(connected.target?.sessionId, sessionId);

  await mute({ muted: false });
  assert.deepEqual(conversation(), connected);

  await mute({ toggle: true });
  const idle = conversation();
  assert.equal(idle.status, "idle");
  assert.equal(idle.target, null);
  assert.notEqual(idle.generation, connected.generation);
});

async function playingFinchReply(t: TestContext) {
  const fixture = await conversationRig(t, (turn, queued) => {
    queued(turn.utterance.id);
    return "sent";
  });
  const { store, player, synthesized, sessionId, conversation, start, playNext } = fixture;
  await start();
  const connected = conversation();
  assert.equal(connected.target?.sessionId, sessionId);
  const greetingId = await playNext("Finch here. Ready to listen.");
  assert.equal((await player.event(greetingId, "ended")).status, 200);

  const { listener, voiceId, identity } = admitFinchFinal(store, sessionId);
  const replyId = await playNext("CI passed.");
  assert.notEqual(replyId, greetingId);
  assert.equal(synthesized.at(-1)?.voice, voiceId);
  assert.deepEqual(conversation(), connected);
  return { ...fixture, connected, listener, voiceId, identity, replyId };
}

function admitFinchFinal(store: VoiceStateStore, sessionId: string) {
  const call = store.conversation!;
  const { listener, voiceId, identity } = call.current!;
  const requestId = randomUUID();
  const text = "Did CI pass?";
  const utterance = VoiceUtteranceSchema.parse({ id: requestId, text, backend: "fluidaudio", capturedAt: Date.now() });
  const press = voiceHostTimeUs();
  const turn = call.input.complete(press, press, utterance, listener, call.epoch, call.current);
  assert.ok(turn && call.accept(turn, null));
  const queued = createPendingTurn({ noteKey: sessionId, id: requestId, text, spokenWords: text, now: Date.now(),
    operatorTarget: { sessionId, answerPolicy: "conversation" } });
  const delivery = claimNextPendingTurn(sessionId, Date.now(), queued, words => words)!;
  retireDeliveredPendingTurnKey(requestId, delivery.revision, Date.now(), null, sessionId, identity);
  const cycle = registry.getSession(sessionId)?.workCycle;
  if (cycle?.active) call.delivered(sessionId, requestId, cycle.generation);
  const writtenAnswer = "All four checks passed.\n\n<spoken>CI passed.</spoken>";
  const receipt = stageWrittenReply(sessionId, identity, { requestId, kind: "information", final: true,
    takeaway: "CI passed.", writtenAnswer }, null, null, call)?.receipt;
  assert.ok(receipt);
  const native = toMessage({ type: "assistant", uuid: randomUUID(), message: {
    role: "assistant", stop_reason: "end_turn", content: writtenAnswer + "\n\n[mission-control:final receipt=" + receipt + "]",
  } })!;
  assert.equal(bindWrittenReply(identity, native), requestId);
  admitWrittenAnswer(registry, sessionId, requestId, "receipt",
    { recordId: native.id, text: parseWrittenReply(native.text)!.answer }, undefined, () => store.conversation);
  return { listener, voiceId, identity, requestId };
}

for (const handedOff of [false, true]) {
  const result = handedOff ? "keeps a handed-off final silent" : "restores one neutral outcome for an unplayed final";
  test(`returning to the same work after a session switch ${result}`, async t => {
    const { store, player, synthesized, sessionId, sourceKey, conversation, start, put, playNext } =
      await conversationRig(t, (turn, queued) => { queued(turn.utterance.id); return "accepted"; });
    const luna = conversationSession("Luna");
    const roster = [...store.state().roster, luna];
    store.useRoster(() => roster);
    await start();
    const greeting = await playNext("Finch here. Ready to listen.");
    if (handedOff) assert.equal((await player.event(greeting, "ended")).status, 200);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    registry.applyDriverEvent(sessionId, { kind: "state", state: "working", activity: null });
    const cycle = registry.getSession(sessionId)!.workCycle!;
    assert.ok(cycle.active);
    const { requestId } = admitFinchFinal(store, sessionId);
    const key = announcementKey.final(sourceKey, requestId);
    assert.equal(announcementClaims.admit(key), false, "the final was admitted");
    // Leaving the greeting in flight keeps the final queued until the switch cancels it.
    const interrupted = handedOff ? await playNext("CI passed.") : greeting;
    assert.equal(announcementClaims.handedOff(key), handedOff);
    await put("conversation", { action: "start", sessionId: luna.sessionId, generation: conversation().generation });
    assert.deepEqual((await player.poll()).speak, { id: interrupted, stop: true });
    assert.equal((await player.event(interrupted, "ended", "stopped")).status, 200);
    const other = await playNext("Luna here. Ready to listen.");
    assert.equal((await player.event(other, "ended")).status, 200);
    await start();
    const back = await playNext("Finch here. I’m working.");
    assert.equal((await player.event(back, "ended")).status, 200);
    assert.equal(registry.getSession(sessionId)!.workCycle!.generation, cycle.generation);
    registry.applyDriverEvent(sessionId, { kind: "turn_done", usage: null });
    t.mock.timers.tick(1200);
    await flush();
    const outcomes = synthesized.map(line => line.text).filter(line => line === "CI passed." || line === "My turn has ended.");
    assert.deepEqual(outcomes, handedOff ? ["CI passed."] : ["My turn has ended."]);
    if (!handedOff) {
      const end = await playNext("My turn has ended.");
      assert.equal((await player.event(end, "ended")).status, 200);
    }
    t.mock.timers.tick(5000);
    await flush();
    assert.equal((await player.poll()).speak, null);
    assert.equal(announcementClaims.handedOff(key), handedOff);
  });
}

for (const handedOff of [false, true]) {
  const result = handedOff ? "leaves a heard outcome silent" : "restores an outcome missed during grace";
  test(`returning to idle Finch after a session switch ${result}`, async t => {
    const { player, store, synthesized, sessionId, start, put, conversation, playNext } =
      await conversationRig(t);
    const luna = conversationSession("Luna");
    const roster = [...store.state().roster, luna];
    store.useRoster(() => roster);
    const hear = async (line: string) => {
      const id = await playNext(line);
      assert.equal((await player.event(id, "ended")).status, 200);
    };
    await start();
    await hear("Finch here. Ready to listen.");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    registry.applyDriverEvent(sessionId, { kind: "state", state: "working", activity: null });
    registry.applyDriverEvent(sessionId, { kind: "turn_done", usage: null });
    assert.equal(registry.getSession(sessionId)?.state, "idle");
    t.mock.timers.tick(handedOff ? 1200 : 1199);
    if (handedOff) await hear("My turn has ended.");
    await put("conversation", { action: "start", sessionId: luna.sessionId, generation: conversation().generation });
    await hear("Luna here. Ready to listen.");
    t.mock.timers.tick(2000);
    await flush();
    assert.equal((await player.poll()).speak, null, "Finch must stay silent during Luna’s call");
    await start();
    await hear("Finch here. Ready to listen.");
    t.mock.timers.tick(1200);
    await flush();
    assert.equal(synthesized.filter(line => line.text === "My turn has ended.").length, 1);
    if (!handedOff) await hear("My turn has ended.");
    t.mock.timers.tick(5000);
    await flush();
    assert.equal((await player.poll()).speak, null);
  });
}

test("a supervised listener hears one neutral outcome when a verified final expires before audio handoff", async t => {
  const { store, player, synthesized, sessionId, sourceKey, conversation, start, playNext } =
    await conversationRig(t, (turn, queued) => { queued(turn.utterance.id); return "accepted"; });
  await start();
  const connected = conversation();
  const greeting = await playNext("Finch here. Ready to listen.");
  // Advance wall time for speech freshness without expiring the monotonic listener lease.
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  registry.applyDriverEvent(sessionId, { kind: "state", state: "working", activity: null });
  const cycle = registry.getSession(sessionId)!.workCycle!;
  assert.ok(cycle.active);
  const { requestId } = admitFinchFinal(store, sessionId);
  const key = announcementKey.final(sourceKey, requestId);
  assert.equal(announcementClaims.admit(key), false, "the verified final already owns a speech claim");
  assert.equal(announcementClaims.handedOff(key), false);
  registry.applyDriverEvent(sessionId, { kind: "turn_done", usage: null });
  t.mock.timers.tick(ANNOUNCEMENT_FRESH_MS + 1);
  assert.equal(store.speech.live?.id, greeting);
  assert.equal((await player.event(greeting, "ended")).status, 200);
  await flush();
  t.mock.timers.tick(2000);
  await flush();
  assert.equal(announcementClaims.handedOff(key), false);
  assert.deepEqual(conversation(), connected);
  assert.deepEqual(synthesized.map(line => line.text), ["Finch here. Ready to listen.", "My turn has ended."]);
  const outcome = await playNext("My turn has ended.");
  assert.equal((await player.event(outcome, "ended")).status, 200);
  t.mock.timers.tick(5000);
  await flush();
  assert.equal((await player.poll()).speak, null);
  assert.equal(synthesized.length, 2);
  assert.deepEqual(conversation(), connected);
});

test("manual Play of a stored reply leaves Finch's verified audio intact and succeeds only on a fresh request after hangup", async t => {
  const { store, player, synthesized, conversation, connected, sessionId, replyId, put, playNext } = await playingFinchReply(t);
  const { replies, voiceId } = storedReply(t, store);
  assert.equal(replies.playUnavailable("call-reply"), null);
  const open = t.mock.method(store.speech, "open");
  assert.deepEqual(replies.play("call-reply"), { ok: false, status: 409, reason: "Speech is busy. Try again after playback ends." });
  assert.equal(open.mock.callCount(), 1);
  assert.equal(open.mock.calls[0]!.arguments[0], "reply");
  assert.equal(open.mock.calls[0]!.result, null);
  assert.deepEqual(conversation(), connected);
  assert.equal(store.speech.live?.state, "speaking");
  const playing = (await player.poll()).speak;
  assert.equal(playing.id, replyId);
  assert.equal(playing.kind, "audio");

  await put("conversation", { action: "end", sessionId, generation: connected.generation });
  assert.equal((await player.audio(replyId)).status, 404);
  assert.deepEqual((await player.poll()).speak, { id: replyId, stop: true });
  assert.equal((await player.event(replyId, "ended", "stopped")).status, 200);
  await flush();
  assert.equal((await player.poll()).speak, null);
  assert.deepEqual(synthesized.map(line => line.text), ["Finch here. Ready to listen.", "CI passed."]);

  const fresh = replies.play("call-reply");
  assert.ok(fresh.ok);
  assert.equal(await playNext("CI passed on the branch."), fresh.jobId);
  assert.equal(store.speech.live?.purpose, "reply");
  assert.equal(synthesized.at(-1)?.voice, voiceId);
  assert.equal((await player.event(fresh.jobId, "ended")).status, 200);
});

test("repeating Start for Finch during a verified reply returns 200 and keeps the same generation and audio job without another greeting", async t => {
  const { store, player, synthesized, put, sessionId, conversation, connected, replyId } = await playingFinchReply(t);
  await put("conversation", { action: "start", sessionId, generation: connected.generation });
  assert.deepEqual(conversation(), connected);
  assert.equal(store.speech.live?.state, "speaking");
  const playing = (await player.poll()).speak;
  assert.equal(playing.id, replyId);
  assert.equal(playing.kind, "audio");

  // Let the reply finish so a greeting queued behind it would be observable.
  assert.equal((await player.event(replyId, "ended", "finished")).status, 200);
  await flush();
  assert.equal((await player.poll()).speak, null);
  assert.deepEqual(synthesized.map(line => line.text), ["Finch here. Ready to listen.", "CI passed."]);
});

test("disabling the conversation preview stops Finch's exact verified reply and restoring it leaves the call idle without replay", async t => {
  const { store, player, synthesized, conversation, connected, replyId } = await playingFinchReply(t);
  t.after(wireVoiceStateEvents(() => {}, store));
  assert.equal(store.speech.live?.id, replyId);
  assert.equal(store.speech.live?.state, "speaking");

  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CONVERSATION_FLAG, enabled: false });
  // Check retirement before a listener poll can trigger another revalidation.
  assert.equal(store.conversation!.current, null);
  assert.equal(store.speech.live?.state, "stopping");
  assert.deepEqual((await player.poll()).speak, { id: replyId, stop: true });
  assert.equal((await player.event(replyId, "ended", "stopped")).status, 200);
  await flush();
  assert.equal(store.speech.live, null);

  applyFeatureFlagIntent({ kind: "flag", id: VOICE_CONVERSATION_FLAG, enabled: true });
  await flush();
  const idle = conversation();
  assert.equal(idle.status, "idle");
  assert.equal(idle.target, null);
  assert.notEqual(idle.generation, connected.generation);
  assert.equal(idle.unavailable, null);
  assert.equal((await player.poll()).speak, null);
  assert.equal(store.speech.live, null);
  assert.deepEqual(synthesized.map(line => line.text), ["Finch here. Ready to listen.", "CI passed."]);
});

test("switching during Finch's verified reply publishes only Luna's new generation and stops Finch's exact job", async t => {
  const { store, player, put, conversation, connected, replyId, playNext } = await playingFinchReply(t);
  const luna = conversationSession("Luna");
  const { sessionId } = luna;
  const roster = [...store.state().roster, luna];
  store.useRoster(() => roster);
  assert.equal(store.speech.live?.id, replyId);
  assert.equal(store.speech.live?.state, "speaking");

  const published: ReturnType<typeof conversation>[] = [];
  const unsubscribe = store.onChange(state => published.push(state.conversation!));
  try {
    await put("conversation", { action: "start", sessionId, generation: connected.generation });
  } finally {
    unsubscribe();
  }
  const switched = conversation();
  assert.equal(switched.status, "connected");
  assert.deepEqual(switched.target, { sessionId, name: luna.name });
  assert.notEqual(switched.generation, connected.generation);
  assert.ok(published.length > 0);
  for (const projection of published) assert.deepEqual(projection, switched);

  assert.deepEqual((await player.poll()).speak, { id: replyId, stop: true });
  assert.equal((await player.event(replyId, "ended", "stopped")).status, 200);
  const greeting = await playNext("Luna here. Ready to listen.");
  assert.equal((await player.event(greeting, "ended")).status, 200);
});

test("reassigning Finch's speaker during a verified reply retires the conversation and stops that job while both voices remain playable", async t => {
  const { store, player, sessionId, sourceKey, connected, listener, voiceId, identity, replyId } = await playingFinchReply(t);
  const replacement = SPEAKER_VOICE_IDS.find(id => id !== voiceId);
  assert.ok(replacement);
  assert.equal(speakerStore.voice(sourceKey), voiceId);
  assert.equal(store.replyPlayUnavailable(voiceId), null);
  assert.equal(store.replyPlayUnavailable(replacement), null);

  // Adopt only the speaker assignment from a fresh fixture source, keeping Finch's session and work episode.
  const assign = (id: string) => new SpeakerStore({ random: () => SPEAKER_VOICE_IDS.indexOf(id) })
    .adoptSession(randomUUID(), sessionId);
  t.after(() => assign(voiceId));
  assign(replacement);
  assert.equal(speakerStore.voice(sourceKey), replacement);
  assert.equal(speakerStore.muted(sourceKey), false);
  const idle = store.publish().conversation!;
  assert.equal(idle.status, "idle");
  assert.equal(idle.target, null);
  assert.notEqual(idle.generation, connected.generation);
  assert.equal(store.conversationListener(), listener);
  assert.equal(registry.operatorReplyIdentity(sessionId), identity);
  assert.equal(store.replyPlayUnavailable(voiceId), null);
  assert.equal(store.replyPlayUnavailable(replacement), null);
  assert.deepEqual((await player.poll()).speak, { id: replyId, stop: true });
  assert.equal((await player.event(replyId, "ended", "stopped")).status, 200);
  await flush();
  assert.equal((await player.poll()).speak, null);
});

test("losing Finch's selected voice stops the exact verified reply and restoring it neither reconnects nor replays", async t => {
  const { store, player, synthesized, sessionId, conversation, unavailableVoices, connected, listener, voiceId, identity, replyId } =
    await playingFinchReply(t);

  const published: ReturnType<typeof conversation>[] = [];
  t.after(store.onChange(state => published.push(state.conversation!)));
  unavailableVoices.add(voiceId);
  store.publish();
  const idle = published.at(-1)!;
  assert.equal(idle.status, "idle");
  assert.equal(idle.target, null);
  assert.notEqual(idle.generation, connected.generation);
  assert.equal(idle.unavailable, null);
  assert.equal(store.conversationListener(), listener);
  assert.equal(registry.operatorReplyIdentity(sessionId), identity);
  assert.equal(store.replyPlayUnavailable(voiceId), "This voice is unavailable.");
  const other = store.state().speech.catalog.neural.find(voice => voice.id !== voiceId);
  assert.ok(other);
  assert.equal(store.replyPlayUnavailable(other.id), null);
  assert.deepEqual((await player.poll()).speak, { id: replyId, stop: true });
  assert.equal((await player.event(replyId, "ended", "stopped")).status, 200);

  unavailableVoices.delete(voiceId);
  store.publish();
  await flush();
  assert.equal(store.replyPlayUnavailable(voiceId), null);
  assert.deepEqual(conversation(), idle);
  assert.equal((await player.poll()).speak, null);
  assert.equal(store.speech.live, null);
  assert.deepEqual(synthesized.map(line => line.text), ["Finch here. Ready to listen.", "CI passed."]);
});

test("muting Finch through the speaker endpoint ends the conversation and unmuting requires an explicit restart", async t => {
  const { store, player, sessionId, sourceKey, put, conversation, start } = await conversationRig(t);
  await start();
  const connected = conversation();
  assert.equal(connected.status, "connected");
  assert.equal(connected.target?.sessionId, sessionId);
  await flush();
  const greeting = (await player.poll()).speak;
  await player.event(greeting.id, "started");
  await player.event(greeting.id, "ended");
  await flush();
  assert.equal(store.speech.live, null);

  // Read the projection before another listener event can trigger revalidation.
  await put("speakers/mute", { sourceKey, muted: true });
  const idle = conversation();
  assert.equal(idle.status, "idle");
  assert.equal(idle.target, null);
  assert.notEqual(idle.generation, connected.generation);
  await put("speakers/mute", { sourceKey, muted: false });
  assert.deepEqual(conversation(), idle);
  await start();
  assert.equal(conversation().status, "connected");
  assert.equal(conversation().target?.sessionId, sessionId);
  assert.notEqual(conversation().generation, idle.generation);
});

test("muting a source mid-line stops its playing line and drops its waiting one, and unmuting replays neither", async t => {
  enable(true);
  t.after(() => enable(false));
  setVoiceConfig({ muted: false, autoMuteDuringCalls: true, speech: { playback: true },
    spokenReplies: { inboxQuestions: true, reports: true, privateAnnouncements: false } });
  const { server, synthesized, player, store } = rig(t);
  const mute = async (muted: boolean) => {
    const response = await server.request("/api/voice/speakers/mute", { method: "PUT",
      headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ sourceKey: "session:sdk:Steve", muted }) });
    assert.equal(response.status, 200);
  };
  await player.start();
  const session = registry.getSession("sdk:Steve")!;
  await reports.post(session, { title: "Muted mid line", body: "Playing." });
  reviews.create("sdk:Steve", "input", "Waiting behind it", "Dropped by the mute?");
  await flush();
  const playing = await player.poll();
  assert.equal(playing.speak.kind, "audio");
  assert.equal((await player.event(playing.speak.id, "started")).status, 200);

  await mute(true);
  assert.deepEqual((await player.poll()).speak, { id: playing.speak.id, stop: true }, "the playing line is told to stop");
  assert.equal((await player.event(playing.speak.id, "ended")).status, 200);
  await flush();
  assert.equal(store.speech.live, null, "the waiting line from the same source was dropped");

  await mute(false);
  store.publish();
  await player.start();
  await flush();
  assert.equal((await player.poll()).speak, null, "unmuting replays neither line");
  assert.deepEqual(synthesized.map(entry => entry.text), ["I published “Muted mid line” in your inbox."]);
});

test("an announcer that throws never fails the filing: the question and report are committed and listed", async t => {
  enable(true);
  t.after(() => enable(false));
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args); });
  const failing = { questionFiled() { throw new TypeError("speech broke with Secret topic"); },
    reportPosted() { throw new RangeError("speech broke with Secret title"); } };
  inboxAnnouncer.current = failing;
  t.after(() => { inboxAnnouncer.current = null; });

  const question = reviews.create("sdk:Bill", "input", "Secret topic", "Still filed?");
  assert.equal(registry.getReview(question.id)?.status, "pending");
  const posted = await reports.post(registry.getSession("sdk:Bill")!, { title: "Secret title", body: "Still published?" });
  assert.equal(reports.get(posted.id)?.title, "Secret title", "the report row was committed");
  assert.ok(registry.reportsToRead().some(report => report.id === posted.id), "and is listed in the inbox");
  // Logged by error kind only: neither the topic nor the error message reaches the log.
  assert.deepEqual(warnings, [["[voice] inbox announcement skipped:", "TypeError"], ["[voice] inbox announcement skipped:", "RangeError"]]);
});

test("a report titled with a plainly labeled password reaches synthesis only as the generic line", async t => {
  enable(true);
  t.after(() => enable(false));
  setVoiceConfig({ muted: false, autoMuteDuringCalls: true, speech: { playback: true },
    spokenReplies: { inboxQuestions: true, reports: true, privateAnnouncements: false } });
  const { synthesized, player } = rig(t);
  await player.start();
  await reports.post(registry.getSession("sdk:Bill")!, { title: "Password hunter2", body: "Rotated." });
  await flush();
  const directive = await player.poll();
  assert.equal(directive.speak.kind, "audio");
  assert.deepEqual(synthesized.map(entry => entry.text), ["I published a report in your inbox."]);
  assert.ok(!JSON.stringify(synthesized).includes("hunter2"));
  await player.event(directive.speak.id, "ended");
});

test("each review owner tells only the announcer it was constructed with", async t => {
  const heard: string[] = [];
  inboxAnnouncer.current = { questionFiled: (review: ReviewItem) => { heard.push(review.title); }, reportPosted() {} };
  t.after(() => { inboxAnnouncer.current = null; });
  const bare = new ReviewManager(registry);
  bare.create("sdk:Will", "input", "Filed by an owner with no announcer", "Silent?");
  reviews.create("sdk:Will", "input", "Filed by the wired owner", "Heard?");
  assert.deepEqual(heard, ["Filed by the wired owner"]);
});

test("a notice filed while the talk key is held waits, then plays on release; a link or address title is never spoken", async t => {
  enable(true);
  t.after(() => { enable(false); setVoiceConfig({ listeningMode: "always-on" }); });
  setVoiceConfig({ muted: false, listeningMode: "push-to-talk", autoMuteDuringCalls: true, speech: { playback: true },
    spokenReplies: { inboxQuestions: true, reports: true, privateAnnouncements: false } });
  const { synthesized, player, store } = rig(t);
  await player.start();
  store.publish();
  const controls = { capabilities: { hotkey: { available: true } }, registeredHotkey: getVoiceConfig().hotkey,
    pushToTalkSession: store.state().pushToTalkSession };
  const pressed = voiceHostTimeUs();
  store.acceptShellReport(VoiceShellReportSchema.parse({ ...controls, reportedAtHostUs: pressed, pushToTalkPressedAtHostUs: pressed, pushToTalk: true }));
  assert.equal(store.state().mode, "push-to-talk");

  await reports.post(registry.getSession("sdk:Steve")!, { title: "Home address 123 Main Street", body: "Moved." });
  await flush();
  assert.equal(synthesized.length, 0, "held: nothing is synthesized");
  assert.equal(store.speech.live?.state, "preparing", "the notice waits rather than being dropped");

  const released = voiceHostTimeUs();
  store.acceptShellReport(VoiceShellReportSchema.parse({ ...controls, reportedAtHostUs: released, pushToTalkReleasedAtHostUs: released }));
  assert.notEqual(store.state().mode, "push-to-talk");
  await flush();
  const directive = await player.poll();
  assert.equal(directive.speak.kind, "audio", "released: the waiting notice plays");
  assert.deepEqual(synthesized.map(entry => entry.text), ["I published a report in your inbox."], "the address is never spoken");
  await player.event(directive.speak.id, "ended");

  await reports.post(registry.getSession("sdk:Steve")!, { title: "internal.example.com", body: "Link." });
  await flush();
  const next = await player.poll();
  assert.equal(next.speak.kind, "audio");
  assert.deepEqual(synthesized.at(-1)?.text, "I published a report in your inbox.");
  await player.event(next.speak.id, "ended");
});

test("a question replaced while its line is ready but unfetched is withdrawn, and the replacement plays once", async t => {
  enable(true);
  t.after(() => enable(false));
  setVoiceConfig({ muted: false, listeningMode: "always-on", autoMuteDuringCalls: true, speech: { playback: true },
    spokenReplies: { inboxQuestions: true, reports: true, privateAnnouncements: false } });
  const { synthesized, player, server, store } = rig(t);
  await player.start();
  const ask = (question: string, now: number) => reviews.create("sdk:Bill", "input", question, question,
    [{ id: "q", question, options: [{ id: "o0", label: "Ship now" }, { id: "o1", label: "Hold the release" }] }], { snoozable: true, now });
  const first = ask("May I ship the release candidate to staging tonight after the checks pass?", Date.now());
  await flush();
  const offered = await player.poll();
  assert.equal(offered.speak.kind, "audio", "handed off: the listener is offered the line, but has not fetched it");
  // The agent's client timed out and it asked again in new words: the retry supersedes the card.
  const retry = ask("The previous prompt timed out. May I ship the release candidate to staging tonight after the checks pass?",
    Date.now() + 60_000);
  assert.notEqual(retry.id, first.id);
  assert.equal(registry.getReview(first.id)?.status, "superseded");
  assert.deepEqual((await player.poll()).speak, { id: offered.speak.id, stop: true }, "the unheard line is withdrawn");
  const audio = await server.request("/voice/speech/jobs/" + offered.speak.id + "/audio", { headers: {
    "x-harness-token": token, [VOICE_INSTANCE_HEADER]: store.speech.live!.holder! } });
  assert.equal(audio.status, 404, "its audio can no longer be fetched");
  await player.event(offered.speak.id, "ended");
  await flush();
  const replacement = await player.poll();
  assert.equal(replacement.speak.kind, "audio", "the replacement plays in its place");
  await player.event(replacement.speak.id, "started");
  await player.event(replacement.speak.id, "ended");
  await flush();
  assert.equal(synthesized.length, 2, "one line each: the withdrawn one was never heard, the replacement once");
  assert.equal((await player.poll()).speak, null);
});

for (const [mode, callOn] of [["play", true], ["mute", true], ["hold", true], ["play", false], ["mute", false], ["hold", false]] as const) {
  const refused = callOn && mode !== "play";
  test(`the operator's Play of a stored Reply (${mode} mode, call ${callOn ? "on" : "off"}): ${refused ? "is refused and nothing plays" : "reaches the speaker"}`, async t => {
    enable(true);
    t.after(() => { enable(false); setVoiceConfig({ autoMuteDuringCalls: true, spokenReplies: { muteDuringCalls: true, holdDuringCalls: true } }); });
    setVoiceConfig({ muted: false, autoMuteDuringCalls: false, speech: { playback: true }, spokenReplies: {
      play: { muteDuringCalls: false, holdDuringCalls: false }, mute: { muteDuringCalls: true, holdDuringCalls: false },
      hold: { muteDuringCalls: true, holdDuringCalls: true } }[mode] });
    const { synthesized, player, store } = rig(t);
    await player.start();
    const { replies, voiceId } = storedReply(t, store);
    store.acceptShellReport(VoiceShellReportSchema.parse({ callActive: callOn }));
    store.publish();
    // The same gate the Replies owner and the dashboard's Play button read.
    assert.equal(replies.playUnavailable("call-reply"), refused ? "A call is in progress and Mute spoken replies during calls is on." : null);

    const played = replies.play("call-reply");
    if (refused) {
      assert.deepEqual(played, { ok: false, status: 409, reason: "A call is in progress and Mute spoken replies during calls is on." });
      await flush();
      assert.deepEqual(synthesized, [], "nothing was prepared for the speaker");
      assert.equal((await player.poll()).speak, null, "and nothing is offered to the listener");
      return;
    }
    assert.equal(played.ok, true, JSON.stringify(played));
    await flush();
    const directive = await player.poll();
    assert.equal(directive.speak.kind, "audio", "the stored reply is offered to the listener during the call");
    assert.deepEqual(synthesized.at(-1), { text: "CI passed on the branch.", voice: voiceId }, "in the Reply's recorded voice");
    assert.equal(store.speech.live?.purpose, "reply");
    assert.equal((await player.event(directive.speak.id, "started")).status, 200);
    assert.equal((await player.poll()).speak?.id, directive.speak.id, "a call that does not mute leaves the playing Reply alone");
    assert.equal((await player.event(directive.speak.id, "ended")).status, 200);
  });
}
