import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import { applyFeatureFlagIntent, home, inboxAnnouncer, registry, reports, reviews, token } from "./helpers/voice-http.ts";
import { VOICE_SUPERVISOR_PROOF_HEADER } from "../src/server/voice/supervisor-auth.ts";
import { VoiceStateStore } from "../src/server/voice/state.ts";
import { registerVoiceRoutes } from "../src/server/voice/routes.ts";
import { registerCallHoldRoutes } from "../src/server/voice/held-routes.ts";
import { InboxAnnouncer } from "../src/server/voice/announcements.ts";
import { memoryCallHoldStore } from "../src/server/voice/call-holds.ts";
import { speakerStore } from "../src/server/voice/speakers.ts";
import { announcementClaims } from "../src/server/voice/announcement-claims.ts";
import { getVoiceConfig, setVoiceConfig } from "../src/server/voice/config.ts";
import { featureEnabled } from "../src/server/feature-flags/index.ts";
import { VOICE_LISTENER_PROTOCOL_VERSION, VOICE_MODEL_STATE_NONE, VoiceShellReportSchema } from "../src/shared/voice.ts";
import { VOICE_INSTANCE_HEADER } from "../src/shared/voice-speech.ts";
import { VOICE_ANSWER_LENGTH_FLAG, VOICE_SPOKEN_REPLIES_FLAG } from "../src/shared/voice-announcements.ts";
import { VOICE_SPEECH_NEURAL_VOICES } from "../src/shared/voice-models.ts";
import type { CallHoldList } from "../src/shared/voice-call-holds.ts";
import type { LongAnswerLevel } from "../src/shared/voice-direct-answers.ts";

// Spoken replies held during a call: the real voice state, speech manager, inbox announcer,
// listener protocol and held-list routes, with a call reported the way the desktop shell does.

Object.assign(process.env, fixtureSupervisorEnv);

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

function rig(t: TestContext, store = memoryCallHoldStore(), speakerMuted?: (sourceKey: string) => boolean) {
  const synthesized: Array<{ text: string; voice: string }> = [];
  const voice = new VoiceStateStore({
    now: () => performance.now(), enabled: featureEnabled, config: getVoiceConfig, announcementClaims, callHolds: store, speakerMuted,
    speechDirectory: join(home, "call-hold-" + randomUUID(), "voice"),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES.map(({ id, name, detail }) => ({ id, name, detail })),
      synthesizer: { warm() {}, stop() {}, synthesize: async (text, chosen) => {
        synthesized.push({ text, voice: chosen.id });
        return { durationMs: 40, wav: new Uint8Array([82, 73, 70, 70]) };
      } },
    },
  });
  const server = new Hono();
  registerVoiceRoutes(server, voice);
  registerCallHoldRoutes(server, voice);
  inboxAnnouncer.current = new InboxAnnouncer({ registry, speakers: speakerStore, claims: announcementClaims, speech: () => voice.speech,
    enabled: featureEnabled, config: getVoiceConfig, now: Date.now });
  t.after(() => { inboxAnnouncer.current = null; voice.reset(); });

  const supervisor = fixtureVoiceSupervisor("dev");
  const headers = { host: "localhost", "content-type": "application/json", "x-harness-token": token,
    "x-voice-listener-id": randomUUID(), [VOICE_INSTANCE_HEADER]: supervisor.instance };
  const request = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
    server.request(path, { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) });
  const held = async (path = "/api/voice/held", body?: unknown, method?: string) => {
    const response = await request(path, body, method);
    return { status: response.status, body: await response.json() as CallHoldList & { reason?: string } };
  };
  const player = {
    async start(audioParts = false) {
      const report = await server.request("/voice/listener/supervised", { method: "POST", headers: { "content-type": "application/json",
        "x-harness-token": token, [VOICE_SUPERVISOR_PROOF_HEADER]: supervisor.proof("started") },
        body: JSON.stringify({ instance: supervisor.instance, state: "started" }) });
      assert.equal(report.status, 200);
      const hello = await request("/voice/listener/hello", { version: VOICE_LISTENER_PROTOCOL_VERSION, backend: "fluidaudio", devices: [],
        modelLoaded: true, microphone: "granted", speech: { audio: true, audioParts, systemVoices: [] } });
      assert.equal(hello.status, 200);
    },
    async poll() { return (await request("/voice/listener/directive")).json(); },
    event(id: string, type: "started" | "ended", part?: number) {
      return request("/voice/speech/jobs/" + id + "/events", { type, part, ...(type === "ended" && { outcome: "finished" }) });
    },
    /** Play whatever the listener is offered to the end, and say what it was. */
    async playOffered(): Promise<string | null> {
      const directive = await this.poll();
      if (!directive.speak || "stop" in directive.speak) return null;
      // Read before it ends: the end starts the next held line, which is synthesized at once.
      const text = synthesized.at(-1)!.text;
      assert.equal((await this.event(directive.speak.id, "started")).status, 200);
      assert.equal((await this.event(directive.speak.id, "ended")).status, 200);
      await flush();
      return text;
    },
  };
  const call = (active: boolean) => voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: active }));
  /** Send `body` exactly as given, so a malformed request reaches the route as malformed bytes. */
  const raw = (path: string, body: string) => server.request(path, { method: "POST", headers, body });
  return { voice, synthesized, player, held, raw, call, store };
}

function enable(on: boolean) {
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_SPOKEN_REPLIES_FLAG, enabled: on });
}

function settle(t: TestContext) {
  enable(true);
  t.after(() => { enable(false); setVoiceConfig({ autoMuteDuringCalls: true, spokenReplies: { holdDuringCalls: true } }); });
  setVoiceConfig({ muted: false, autoMuteDuringCalls: false, speech: { playback: true },
    spokenReplies: { inboxQuestions: true, reports: true, privateAnnouncements: false, holdDuringCalls: true } });
}

test("a call holds the line it cut off, the one waiting and every new one; nothing speaks and its end plays nothing", async t => {
  settle(t);
  const { voice, synthesized, player, held, call } = rig(t);
  await player.start();
  const session = registry.getSession("sdk:Steve")!;
  await reports.post(session, { title: "Playing report", body: "First." });
  await reports.post(session, { title: "Waiting report", body: "Second." });
  await flush();
  const playing = await player.poll();
  assert.equal(playing.speak.kind, "audio");
  assert.equal((await player.event(playing.speak.id, "started")).status, 200);

  call(true);
  assert.equal(voice.holdingForCall(), true);
  assert.deepEqual((await player.poll()).speak, { id: playing.speak.id, stop: true }, "the line playing is told to stop");
  assert.equal((await player.event(playing.speak.id, "ended")).status, 200);
  await flush();
  assert.equal(voice.speech.live, null);

  // While the call lasts, a needs-you question is held like the rest and nothing is synthesized.
  reviews.create("sdk:Steve", "input", "Release date", "Which day should we ship?");
  await flush();
  assert.equal((await player.poll()).speak, null);
  assert.deepEqual(synthesized.map(entry => entry.text), ["I published “Playing report” in your inbox."]);

  const during = await held();
  assert.equal(during.status, 200);
  assert.deepEqual(during.body.lines.map(line => [line.kind, line.text]), [
    ["update", "I published “Playing report” in your inbox."],
    ["update", "I published “Waiting report” in your inbox."],
    ["needs-you", "I need your answer in the inbox: Release date."],
  ]);
  assert.ok(during.body.lines.every(line => line.speaker === "session:sdk:Steve" && line.voiceId === speakerStore.voice("session:sdk:Steve")));
  assert.ok(during.body.lines.every(line => line.name.length > 0 && line.readAt === null));
  assert.deepEqual([during.body.summary.active, during.body.summary.unread], [true, 3]);
  assert.equal(voice.state().callHold?.unread, 3, "the voice state carries the count for the tray");

  const refused = await held("/api/voice/held/play", {});
  assert.equal(refused.status, 409);
  assert.equal(refused.body.reason, "Wait for the call to end.");
  assert.equal(voice.speech.live, null);

  call(false);
  await flush();
  assert.equal(voice.holdingForCall(), false);
  assert.equal((await player.poll()).speak, null, "nothing plays when the call ends");
  assert.equal(synthesized.length, 1);
  const ended = await held();
  assert.deepEqual([ended.body.summary.active, ended.body.summary.unread, ended.body.summary.since], [false, 3, null]);
});

test("after the call, Play all speaks each held line oldest first in its speaker's voice and leaves nothing to play", async t => {
  settle(t);
  const { synthesized, player, held, call } = rig(t);
  await player.start();
  call(true);
  const session = registry.getSession("sdk:Will")!;
  await reports.post(session, { title: "First held", body: "One." });
  await flush();
  reviews.create("sdk:Will", "input", "Second held", "Two?");
  await flush();
  assert.equal(synthesized.length, 0);
  call(false);

  const started = await held("/api/voice/held/play", {});
  assert.equal(started.status, 200);
  assert.ok(started.body.summary.playing);
  await flush();
  assert.equal(await player.playOffered(), "I published “First held” in your inbox.");
  assert.equal(await player.playOffered(), "I need your answer in the inbox: Second held.");
  const voiceId = speakerStore.voice("session:sdk:Will");
  assert.deepEqual(synthesized.map(entry => entry.voice), [voiceId, voiceId]);
  const after = await held();
  assert.deepEqual([after.body.summary.unread, after.body.summary.total, after.body.summary.playing], [0, 2, null]);
  assert.equal((await held("/api/voice/held/play", {})).body.reason, "Nothing is waiting to play.");

  // A read line plays again on request; Clear all empties the list.
  const [first] = after.body.lines;
  assert.equal((await held("/api/voice/held/play", { ids: [first!.id] })).status, 200);
  await flush();
  assert.equal(await player.playOffered(), "I published “First held” in your inbox.");
  const cleared = await held("/api/voice/held", undefined, "DELETE");
  assert.deepEqual([cleared.body.summary.total, cleared.body.lines.length], [0, 0]);
});

test("Mark read and Stop: a stopped Play all keeps the rest unread, and a call starting mid-replay stops it unread", async t => {
  settle(t);
  const { voice, player, held, raw, call } = rig(t);
  await player.start();
  call(true);
  const session = registry.getSession("sdk:Steve")!;
  await reports.post(session, { title: "Alpha", body: "One." });
  await reports.post(session, { title: "Bravo", body: "Two." });
  await reports.post(session, { title: "Charlie", body: "Three." });
  await flush();
  call(false);

  await held("/api/voice/held/play", {});
  await flush();
  const offered = await player.poll();
  assert.equal(offered.speak.kind, "audio");
  await held("/api/voice/held/stop", {});
  assert.deepEqual((await player.poll()).speak, { id: offered.speak.id, stop: true });
  await player.event(offered.speak.id, "ended");
  await flush();
  assert.equal(voice.speech.live, null);
  assert.equal((await held()).body.summary.unread, 3, "a stopped line is still waiting");

  await held("/api/voice/held/play", {});
  await flush();
  const replay = await player.poll();
  assert.equal(replay.speak.kind, "audio");
  await player.event(replay.speak.id, "started");
  call(true);
  assert.deepEqual((await player.poll()).speak, { id: replay.speak.id, stop: true }, "a new call stops the replay");
  await player.event(replay.speak.id, "ended");
  await flush();
  const during = await held();
  assert.deepEqual([during.body.summary.unread, during.body.summary.total], [3, 3], "the replay is not held a second time");

  for (const path of ["/api/voice/held/read", "/api/voice/held/play"]) {
    assert.equal((await raw(path, "{not json")).status, 400, `a garbled body is not a request to ${path} everything`);
  }
  assert.equal((await held()).body.summary.unread, 3, "the garbled requests changed nothing");
  const read = await held("/api/voice/held/read", {});
  assert.deepEqual([read.body.summary.unread, read.body.summary.total], [0, 3]);
});

test("held lines survive a restart, and a call that ends with nothing held leaves the list empty", async t => {
  settle(t);
  const store = memoryCallHoldStore();
  const first = rig(t, store);
  await first.player.start();
  first.call(true);
  first.call(false);
  assert.deepEqual([(await first.held()).body.summary.total, first.voice.state().callHold?.unread], [0, 0], "a quiet call holds nothing");

  first.call(true);
  reviews.create("sdk:Bill", "input", "Kept question", "Still here after a restart?");
  await flush();
  assert.equal((await first.held()).body.summary.unread, 1);
  first.voice.reset();

  const restarted = rig(t, store);
  const list = await restarted.held();
  assert.deepEqual(list.body.lines.map(line => [line.kind, line.text]), [["needs-you", "I need your answer in the inbox: Kept question."]]);
  assert.equal(list.body.summary.active, false);
});

function offerAnswer(voice: VoiceStateStore, words: string, level: LongAnswerLevel | null) {
  const speaker = "session:sdk:Steve";
  voice.speech.open("announcement", "", null, {
    eventKey: randomUUID(), priority: "interactive", speaker, kind: "reply",
    voice: { engine: "neural", id: speakerStore.voice(speaker) },
    valid: () => true, render: () => words, budget: () => level, tail: () => "More is in your inbox.",
  });
}

for (const [level, sentences, words] of [[null, 2, 25], ["detailed", 5, 90], ["extended", 10, 160]] as const) {
  test(`a call holds ${level ?? "brief"} answers at ${sentences} sentences or ${words} words and rejects one over each limit`, async t => {
    settle(t);
    const { voice, player, call, held, synthesized } = rig(t);
    await player.start(true);
    call(true);
    // One word per sentence, then one sentence for the entire word budget.
    const atSentences = Array(sentences).fill("Done.").join(" ");
    const atWords = Array(words).fill("word").join(" ");
    offerAnswer(voice, atSentences, level);
    offerAnswer(voice, atSentences + " More.", level);
    offerAnswer(voice, atWords, level);
    offerAnswer(voice, atWords + " more", level);
    await flush();
    const { body } = await held();
    assert.deepEqual(body.lines.map(line => [line.text, line.level]), [
      [atSentences, level ?? undefined], [atWords, level ?? undefined],
    ]);
    assert.equal(body.summary.unread, 2);
    assert.equal(synthesized.length, 0);
  });
}

test("a call holds a long answer whole under its own budget, and an older listener leaves it unread", async t => {
  settle(t);
  const store = memoryCallHoldStore();
  const first = rig(t, store);
  await first.player.start(true);
  const text = "First. Second. Third.";
  offerAnswer(first.voice, text, "detailed");
  await flush();
  assert.equal((await first.player.poll()).speak.kind, "audio");
  first.call(true);
  offerAnswer(first.voice, text, null);
  offerAnswer(first.voice, "One. Two. Three. Four. Five. Six.", "detailed");
  assert.deepEqual((await first.held()).body.lines.map(line => [line.text, line.level]), [[text, "detailed"]]);
  first.voice.reset();

  const restarted = rig(t, store);
  await restarted.player.start();
  const refused = await restarted.held("/api/voice/held/play", {});
  assert.equal(refused.status, 409);
  assert.match(refused.body.reason!, /listener/);
  assert.equal(refused.body.summary.unread, 1);
  assert.equal(restarted.synthesized.length, 0);
});

test("turning off Spoken answer length refuses or stops a long replay and leaves the answer unread", async t => {
  settle(t);
  const { voice, player, held, call, synthesized } = rig(t);
  const previous = featureEnabled(VOICE_ANSWER_LENGTH_FLAG);
  const answerLength = (enabled: boolean) => {
    applyFeatureFlagIntent({ kind: "flag", id: VOICE_ANSWER_LENGTH_FLAG, enabled });
    voice.publish();
  };
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: VOICE_ANSWER_LENGTH_FLAG, enabled: previous }));
  answerLength(true);
  await player.start(true);
  assert.equal(voice.speechParts(), true);
  call(true);
  offerAnswer(voice, "First. Second. Third.", "detailed");
  call(false);
  const [answer] = (await held()).body.lines;
  assert.equal(answer?.level, "detailed");

  answerLength(false);
  const refused = await held("/api/voice/held/play", {});
  assert.equal(refused.status, 409);
  assert.match(refused.body.reason ?? "", /Spoken answer length/);
  assert.equal(refused.body.summary.unread, 1);
  assert.equal(refused.body.summary.playing, null);
  assert.equal(synthesized.length, 0);

  answerLength(true);
  assert.equal((await held("/api/voice/held/play", {})).status, 200);
  await flush();
  const { speak } = await player.poll();
  assert.equal(speak.part, 1);
  assert.equal(speak.last, false);
  assert.equal((await player.event(speak.id, "started", speak.part)).status, 200);
  assert.equal((await held()).body.summary.playing, answer.id);
  answerLength(false);
  assert.deepEqual((await player.poll()).speak, { id: speak.id, stop: true });
  assert.equal((await player.event(speak.id, "ended", speak.part)).status, 200);
  await flush();
  const stopped = (await held()).body;
  assert.equal(stopped.summary.playing, null);
  assert.equal(stopped.summary.unread, 1);
  assert.deepEqual(stopped.lines, [answer]);
  assert.equal((await player.poll()).speak, null);
});

test("with the hold off, a call drops lines and keeps none; a direct answer counts as unavailable only without the hold", async t => {
  settle(t);
  const { voice, synthesized, player, held, call } = rig(t);
  await player.start();
  call(true);
  const voiceId = speakerStore.voice("session:sdk:Steve");
  assert.equal(voice.speakerUnavailable(voiceId), "A call is in progress.");
  assert.equal(voice.speakerUnavailable(voiceId, undefined, true), null, "a direct answer may be produced: the call holds it");
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  voice.publish();
  assert.equal(voice.holdingForCall(), false);
  assert.equal(voice.speakerUnavailable(voiceId, undefined, true), "A call is in progress.");
  await reports.post(registry.getSession("sdk:Steve")!, { title: "Dropped", body: "Not kept." });
  await flush();
  assert.equal((await held()).body.summary.total, 0);
  assert.equal(synthesized.length, 0);
  assert.equal((await player.poll()).speak, null);
});

test("while the microphone is muted a call still holds lines and replays them while muted; playback off holds nothing", async t => {
  settle(t);
  t.after(() => setVoiceConfig({ muted: false, speech: { playback: true } }));
  const { voice, synthesized, player, held, call } = rig(t);
  await player.start();
  setVoiceConfig({ muted: true });
  call(true);
  assert.equal(voice.state().mode, "muted");
  reviews.create("sdk:Will", "input", "Muted call question", "Held while muted?");
  await reports.post(registry.getSession("sdk:Will")!, { title: "Muted call report", body: "Held while muted?" });
  await flush();
  assert.equal((await held()).body.summary.total, 2, "mic mute does not prevent holding replies during a call");
  assert.equal(synthesized.length, 0);

  call(false);
  assert.equal(voice.state().mode, "muted");
  assert.equal((await held("/api/voice/held/play", {})).status, 200, "held lines can replay while the microphone is muted");
  await flush();
  const first = await player.poll();
  assert.equal(first.capture, false);
  assert.equal(first.speak.kind, "audio");
  await player.event(first.speak.id, "started");
  await player.event(first.speak.id, "ended");
  await flush();
  const second = await player.poll();
  assert.equal(second.capture, false);
  assert.equal(second.speak.kind, "audio");
  await player.event(second.speak.id, "started");
  await player.event(second.speak.id, "ended");
  await flush();
  assert.equal((await held()).body.summary.unread, 0);

  // Turning Speak replies aloud off keeps calls from holding lines, since nothing would have spoken.
  setVoiceConfig({ speech: { playback: false } });
  call(true);
  reviews.create("sdk:Will", "input", "Playback off call question", "Held when playback off?");
  await flush();
  assert.equal((await held()).body.summary.total, 0);
});

test("a saved microphone mute still holds lines without a listener, while playback off holds nothing even without a listener", async t => {
  settle(t);
  t.after(() => setVoiceConfig({ muted: false, speech: { playback: true } }));
  const { voice, held, call } = rig(t);
  setVoiceConfig({ muted: true });
  call(true);
  assert.equal(voice.state().mode, "unavailable", "no listener said hello");
  reviews.create("sdk:Will", "input", "Muted without a listener", "Held while muted?");
  await flush();
  assert.equal((await held()).body.summary.total, 1);

  call(false);
  await held("/api/voice/held", undefined, "DELETE");
  setVoiceConfig({ speech: { playback: false } });
  call(true);
  reviews.create("sdk:Will", "input", "Playback off without a listener", "Held when playback off?");
  await flush();
  assert.equal((await held()).body.summary.total, 0);
});

test("a source muted before or during playback is not played, and its line stays unread", async t => {
  settle(t);
  const muted = new Set<string>();
  const { voice, player, held, call } = rig(t, memoryCallHoldStore(), key => muted.has(key));
  await player.start();
  call(true);
  reviews.create("sdk:Steve", "input", "Muted source", "Play while muted?");
  await flush();
  call(false);
  const [line] = (await held()).body.lines;
  muted.add(line!.speaker);
  const refused = await held("/api/voice/held/play", {});
  assert.equal(refused.status, 409);
  assert.match(refused.body.reason ?? "", /is muted\. Unmute it to play its replies\.$/u);

  muted.delete(line!.speaker);
  assert.equal((await held("/api/voice/held/play", {})).status, 200);
  await flush();
  const playing = await player.poll();
  assert.equal(playing.speak.kind, "audio");
  await player.event(playing.speak.id, "started");
  muted.add(line!.speaker);
  voice.speech.revalidate();
  assert.deepEqual((await player.poll()).speak, { id: playing.speak.id, stop: true }, "a mute stops the replay");
  await player.event(playing.speak.id, "ended");
  await flush();
  assert.equal((await held()).body.summary.unread, 1, "a stopped replay stays unread");
});

test("Clear all that cannot delete the stored words keeps the list and says so", async t => {
  settle(t);
  t.mock.method(console, "warn", () => {});
  const store = memoryCallHoldStore();
  let failDelete = true;
  const clear = store.clear;
  store.clear = () => { if (failDelete) throw new Error("disk"); clear(); };
  const { player, held, call } = rig(t, store);
  await player.start();
  call(true);
  reviews.create("sdk:Bill", "input", "Undeletable", "Kept when the delete fails?");
  await flush();
  const failed = await held("/api/voice/held", undefined, "DELETE");
  assert.equal(failed.status, 500);
  assert.equal(failed.body.reason, "The held replies could not be deleted. Try again.");
  assert.equal(failed.body.summary.total, 1, "nothing is reported cleared while its words remain stored");
  assert.equal(store.snapshot().lines.length, 1);
  failDelete = false;
  const cleared = await held("/api/voice/held", undefined, "DELETE");
  assert.deepEqual([cleared.status, cleared.body.summary.total, store.snapshot().lines.length], [200, 0, 0]);
});

test("turning the preview off deletes held words, and so does a restart with it off", async t => {
  settle(t);
  const store = memoryCallHoldStore();
  const { voice, player, held, call } = rig(t, store);
  await player.start();
  call(true);
  reviews.create("sdk:Will", "input", "Purged question", "Kept while the preview is off?");
  await flush();
  assert.equal(store.snapshot().lines.length, 1);
  enable(false);
  voice.publish();
  assert.deepEqual(store.snapshot(), { lines: [], dropped: 0 }, "no panel can show or clear them, so the words are deleted");

  // A list left by an earlier build, read by a daemon that starts with the preview off.
  enable(true);
  call(true);
  reviews.create("sdk:Will", "input", "Left behind", "Still stored after the preview is gone?");
  await flush();
  assert.equal((await held()).body.summary.unread, 1);
  voice.reset();
  enable(false);
  rig(t, store).voice.publish();
  assert.deepEqual(store.snapshot(), { lines: [], dropped: 0 });
});

test("the held routes and the summary exist only with the Spoken inbox announcements preview", async t => {
  settle(t);
  const { voice, held } = rig(t);
  enable(false);
  assert.equal((await held()).status, 404);
  assert.equal(voice.state().callHold, undefined);
});
