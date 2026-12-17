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
import { VOICE_FLAG, VOICE_LISTENER_PROTOCOL_VERSION, VOICE_MODEL_STATE_NONE, VOICE_SHELL_REPORT_LAPSE_MS, VoiceShellHoldersSchema, VoiceShellReportSchema } from "../src/shared/voice.ts";
import { VOICE_INSTANCE_HEADER } from "../src/shared/voice-speech.ts";
import { VOICE_ANSWER_LENGTH_FLAG, VOICE_SPOKEN_REPLIES_FLAG } from "../src/shared/voice-announcements.ts";
import { VOICE_SPEECH_NEURAL_VOICES } from "../src/shared/voice-models.ts";
import type { CallHoldList } from "../src/shared/voice-call-holds.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import type { LongAnswerLevel } from "../src/shared/voice-direct-answers.ts";

// Spoken replies held during a call: the real voice state, speech manager, inbox announcer,
// listener protocol and held-list routes, with a call reported the way the desktop shell does.

Object.assign(process.env, fixtureSupervisorEnv);

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

function rig(t: TestContext, store = memoryCallHoldStore(), speakerMuted?: (sourceKey: string) => boolean, clock?: () => number) {
  const synthesized: Array<{ text: string; voice: string }> = [];
  const voice = new VoiceStateStore({
    now: clock ?? (() => performance.now()), enabled: featureEnabled, config: getVoiceConfig, announcementClaims, callHolds: store, speakerMuted,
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
  const call = (active: boolean, callApps?: string[]) =>
    voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: active, ...(callApps && { callApps }) }));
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

// The diagnostics a call leaves in the daemon log: when it was seen and ended, and how each spoken
// line ended, so a name heard alone is visible. Only counts, causes and identifiers, never words.

const rosterName = (name: string): SpokenName => ({ key: "task:t1", name, kind: "session", taskId: "t1", sessionId: "sdk:Steve",
  role: "", colorId: null, agent: "claude", state: "running" });

function captureLog(t: TestContext): string[] {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  t.after(() => { console.warn = original; });
  return lines;
}

test("a call that cuts a line after its name is logged as heard, with the cause and without a word of it", async t => {
  settle(t);
  setVoiceConfig({ spokenReplies: { sayCallSign: true } });
  const lines = captureLog(t);
  const { voice, synthesized, player, call } = rig(t);
  voice.useRoster(() => [rosterName("Sidekick")]);
  await player.start();
  await reports.post(registry.getSession("sdk:Steve")!, { title: "Quarterly numbers", body: "First." });
  await flush();
  const playing = await player.poll();
  assert.match(synthesized.at(-1)!.text, /^Sidekick: /u, "the name is spoken first");
  assert.equal((await player.event(playing.speak.id, "started")).status, 200);
  // The listener's start is already in the log, before any stop or end: a daemon that exits now still leaves it.
  const handed = lines.filter(line => line.startsWith("[voice] speech handed "));
  assert.equal(handed.length, 1, lines.join("\n"));
  assert.match(handed[0]!, /^\[voice\] speech handed purpose=announcement part=1\/1 voice=\S+ durationMs=\d+ textChars=\d+ nameChars=8 kind=\w+ speaker=session:sdk:Steve call=no job=[0-9a-f-]{36}$/u);
  assert.ok(lines.indexOf(handed[0]!) < lines.findIndex(line => line.startsWith("[voice] speech started ")), "the handoff is logged ahead of the start");
  const started = lines.filter(line => line.startsWith("[voice] speech started "));
  assert.equal(started.length, 1, lines.join("\n"));
  assert.match(started[0]!, /^\[voice\] speech started purpose=announcement part=1\/1 voice=\S+ durationMs=\d+ textChars=\d+ nameChars=8 kind=\w+ speaker=session:sdk:Steve call=no job=[0-9a-f-]{36}$/u);
  const job = started[0]!.match(/ job=([0-9a-f-]{36})$/u)![1]!;
  assert.equal(lines.filter(line => line.startsWith("[voice] speech playback ")).length, 0, "nothing has ended yet");
  call(true);
  assert.deepEqual((await player.poll()).speak, { id: playing.speak.id, stop: true });
  assert.equal((await player.event(playing.speak.id, "ended")).status, 200);
  await flush();
  assert.equal(lines.filter(line => line.startsWith("[voice] speech started ")).length, 1, "a start is logged once");

  const playback = lines.filter(line => line.startsWith("[voice] speech playback "));
  assert.equal(playback.length, 1, lines.join("\n"));
  assert.ok(playback[0]!.endsWith(" job=" + job), "the outcome names the job the start named");
  assert.match(playback[0]!, /purpose=announcement outcome=stopped cause=call-hold handedOff=yes heard=yes sinceStartMs=\d+ /u);
  assert.match(playback[0]!, /nameChars=8 /u);
  assert.match(playback[0]!, new RegExp(`textChars=${synthesized.at(-1)!.text.length} `, "u"));
  assert.match(playback[0]!, /speaker=session:sdk:Steve call=yes job=[0-9a-f-]{36}$/u);
  assert.doesNotMatch(lines.join("\n"), /Sidekick|Quarterly|published/u, "no name, title or word is ever logged");
});

test("a line that plays to the end is logged finished with no cause", async t => {
  settle(t);
  const lines = captureLog(t);
  const { player } = rig(t);
  await player.start();
  await reports.post(registry.getSession("sdk:Steve")!, { title: "Plain report", body: "First." });
  await flush();
  await player.playOffered();
  const playback = lines.filter(line => line.startsWith("[voice] speech playback "));
  assert.equal(playback.length, 1, lines.join("\n"));
  assert.match(playback[0]!, /outcome=finished cause=- handedOff=yes heard=yes /u);
  assert.match(playback[0]!, / call=no job=[0-9a-f-]{36}$/u);
});

test("a call is logged once when seen and once when it ends, with whether it held lines and how many", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice, call } = rig(t);
  call(true, ["us.zoom.xos"]);
  call(true, ["us.zoom.xos"]);
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true, callApps: ["us.zoom.xos"] }));
  await flush();
  const calls = () => lines.filter(line => line.startsWith("[voice] call detected") || line.startsWith("[voice] call cleared"));
  assert.equal(calls().length, 1, "a repeated report of the same call adds no line");
  assert.match(calls()[0]!, /^\[voice\] call detected holding=yes autoMute=off detection=ok apps=us\.zoom\.xos$/u);
  call(false);
  await flush();
  assert.equal(calls().length, 2);
  assert.match(calls()[1]!, /^\[voice\] call cleared durationMs=\d+ unread=\d+ reason=shell-reported apps=us\.zoom\.xos$/u,
    "the end names who held the microphone, though the shell has stopped reporting them");
});

test("a failing detection query is named in the call line, since the shell keeps its last reading then", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true,
    capabilities: { "call-detection": { available: false, reason: "Retrying microphone check. CoreAudio input query failed (1852797029)." } } }));
  await flush();
  assert.ok(lines.includes("[voice] call detected holding=yes autoMute=off detection=failing apps=unknown"), lines.join("\n"));
});

test("a routing question or sample that opens is logged by purpose and length, never its words", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice, player } = rig(t);
  await player.start();
  voice.speech.open("ask", "Shepherd or Sidekick?", "card-1");
  voice.speech.open("audition", "Steve or Stephen?", null);
  await flush();
  assert.ok(lines.some(line => /^\[voice\] speech opened purpose=ask textChars=21 call=no job=[0-9a-f-]{36}$/u.test(line)), lines.join("\n"));
  assert.ok(lines.some(line => /^\[voice\] speech opened purpose=audition textChars=17 call=no job=[0-9a-f-]{36}$/u.test(line)), lines.join("\n"));
  // The sample reaches the listener, and its handoff is logged when it happens, not only in its outcome.
  assert.ok(lines.some(line => /^\[voice\] speech handed purpose=audition part=1\/1 voice=\S+ durationMs=\d+ textChars=17 nameChars=0 call=no job=[0-9a-f-]{36}$/u.test(line)), lines.join("\n"));
  assert.doesNotMatch(lines.join("\n"), /Shepherd|Sidekick|Stephen/u);
});

test("a hold that starts or ends while the call continues is logged on its own, apart from the call lines", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice, call } = rig(t);
  const holds = () => lines.filter(line => line.startsWith("[voice] call hold "));
  const calls = () => lines.filter(line => line.startsWith("[voice] call detected") || line.startsWith("[voice] call cleared"));

  voice.publish(); // The daemon has published long before any call: the first change has something to compare with.
  call(true, ["us.zoom.xos"]);
  await flush();
  assert.equal(holds().length, 1);
  assert.match(holds()[0]!, /^\[voice\] call hold started reason=call-started unread=\d+ apps=us\.zoom\.xos$/u);

  // The call goes on, but lines stop being held: the hold ends with no call line.
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  voice.publish();
  await flush();
  assert.equal(holds().length, 2);
  assert.match(holds()[1]!, /^\[voice\] call hold ended reason=setting-off durationMs=\d+ unread=\d+ apps=us\.zoom\.xos$/u);
  assert.equal(calls().length, 1, "the call did not change, so no call line was added");

  // A different app takes the microphone mid-call: the next hold line names it.
  call(true, ["com.example.dictation"]);
  setVoiceConfig({ spokenReplies: { holdDuringCalls: true } });
  voice.publish();
  await flush();
  assert.equal(holds().length, 3);
  assert.match(holds()[2]!, /^\[voice\] call hold started reason=setting-on unread=\d+ apps=com\.example\.dictation$/u);
  call(false);
  await flush();
  assert.equal(holds().length, 4);
  assert.match(holds()[3]!, /^\[voice\] call hold ended reason=call-ended durationMs=\d+ unread=\d+ apps=com\.example\.dictation$/u);
  assert.equal(calls().length, 2);
});

test("a call is logged when it starts and ends even while Voice is off, and nothing is held then", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice, call } = rig(t);
  const was = featureEnabled(VOICE_FLAG);
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_FLAG, enabled: false });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: VOICE_FLAG, enabled: was }));
  const calls = () => lines.filter(line => line.startsWith("[voice] call detected") || line.startsWith("[voice] call cleared"));

  call(true, ["us.zoom.xos"]);
  await flush();
  assert.equal(calls().length, 1, lines.join("\n"));
  assert.match(calls()[0]!, /^\[voice\] call detected holding=no autoMute=\w+ detection=ok apps=us\.zoom\.xos$/u);
  voice.publish();
  assert.equal(calls().length, 1, "turning nothing on or off adds no line, and the call is not reported cleared");
  call(false);
  await flush();
  assert.equal(calls().length, 2);
  assert.match(calls()[1]!, /^\[voice\] call cleared durationMs=\d+ unread=0 reason=shell-reported apps=us\.zoom\.xos$/u);
  assert.equal(lines.filter(line => line.startsWith("[voice] call hold ")).length, 0, "Voice off holds nothing");
});

test("the lines that end a call and its hold name the last holder reported, even when it changed mid-call with no transition", async t => {
  settle(t);
  const lines = captureLog(t);
  const { call } = rig(t);
  call(true, ["us.zoom.xos"]);
  await flush();
  // Dictation takes the microphone while the call stays active: no call or hold line is written.
  call(true, ["com.example.dictation"]);
  await flush();
  const quiet = lines.filter(line => line.startsWith("[voice] call "));
  assert.equal(quiet.length, 2, "only the call and the hold started lines so far: " + lines.join("\n"));
  call(false);
  await flush();
  const ends = lines.filter(line => line.startsWith("[voice] call cleared") || line.startsWith("[voice] call hold ended"));
  assert.equal(ends.length, 2, lines.join("\n"));
  assert.ok(ends.every(line => line.endsWith(" apps=com.example.dictation")), ends.join("\n"));
});

test("holder names are constrained where a report arrives, so a name cannot add a line or a field to the log", async t => {
  settle(t);
  const lines = captureLog(t);
  const { call } = rig(t);
  call(true, ["us.zoom.xos\n[voice] call cleared durationMs=1 unread=0 reason=forged apps=x", "ok.app", "a,b"]);
  await flush();
  const detected = lines.filter(line => line.includes("[voice] call detected"));
  assert.equal(detected.length, 1, lines.join("\n"));
  assert.ok(!lines.some(line => line.startsWith("[voice] call cleared")), "a name cannot start a line of its own");
  assert.equal(lines.filter(line => line.includes("\n")).length, 0);
  assert.match(detected[0]!, / apps=us\.zoom\.xos\?\?voice\? call cleared durationMs\?1 unread\?0 reason\?forged apps\?x,ok\.app,a\?b$/u);

  // More than eight names, or one name past the length bound, is not a holder list: it is ignored whole.
  call(false);
  await flush();
  call(true, Array.from({ length: 9 }, (_, index) => "app." + index));
  await flush();
  call(false);
  await flush();
  call(true, ["x".repeat(101)]);
  await flush();
  const later = lines.filter(line => line.includes("[voice] call detected"));
  assert.equal(later.length, 3);
  assert.ok(later[1]!.endsWith(" apps=unknown") && later[2]!.endsWith(" apps=unknown"), later.join("\n"));
});

test("a hold that starts after the holder vanished names nobody, and only the call's end falls back to the last holder", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice, call } = rig(t);
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  call(true, ["us.zoom.xos"]);
  await flush();
  // The sample no longer names anyone: the report says so, and a hold that starts now must not borrow Zoom.
  call(true, []);
  setVoiceConfig({ spokenReplies: { holdDuringCalls: true } });
  voice.publish();
  await flush();
  assert.match(lines.filter(line => line.startsWith("[voice] call hold started")).at(-1)!,
    /^\[voice\] call hold started reason=setting-on unread=\d+ apps=unknown$/u);
  call(false);
  await flush();
  const ends = lines.filter(line => line.startsWith("[voice] call cleared") || line.startsWith("[voice] call hold ended"));
  assert.equal(ends.length, 2, lines.join("\n"));
  assert.ok(ends.every(line => line.endsWith(" apps=us.zoom.xos")), "the end lines name the last holder reported: " + ends.join("\n"));

  // A new call that names nobody does not inherit the previous call's holder.
  call(true, []);
  await flush();
  call(false);
  await flush();
  assert.ok(lines.filter(line => line.startsWith("[voice] call cleared")).at(-1)!.endsWith(" apps=unknown"));
});

test("a hold change says which condition moved: the call, the setting, the preview or Voice itself", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice, call } = rig(t);
  const holds = () => lines.filter(line => line.startsWith("[voice] call hold "))
    .map(line => line.split(" unread=")[0]!.replace("[voice] call hold ", "").replace(/ durationMs=\d+/u, ""));
  const was = featureEnabled(VOICE_FLAG);
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: VOICE_FLAG, enabled: was }));

  voice.publish();
  call(true, ["us.zoom.xos"]);
  await flush();
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  voice.publish();
  setVoiceConfig({ spokenReplies: { holdDuringCalls: true } });
  voice.publish();
  enable(false);
  voice.publish();
  enable(true);
  voice.publish();
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_FLAG, enabled: false });
  voice.publish();
  applyFeatureFlagIntent({ kind: "flag", id: VOICE_FLAG, enabled: true });
  voice.publish();
  call(false);
  await flush();
  assert.deepEqual(holds(), [
    "started reason=call-started", "ended reason=setting-off", "started reason=setting-on",
    "ended reason=preview-off", "started reason=preview-on", "ended reason=voice-off", "started reason=voice-on",
    "ended reason=call-ended",
  ]);
});

test("a call that ends reports the unread count it leaves, even when the hold began after the call did", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice, call } = rig(t);
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  call(true, ["us.zoom.xos"]);
  await flush();
  setVoiceConfig({ spokenReplies: { holdDuringCalls: true } });
  voice.publish();
  await reports.post(registry.getSession("sdk:Steve")!, { title: "Held mid-call", body: "First." });
  await flush();
  call(false);
  await flush();
  const cleared = lines.filter(line => line.startsWith("[voice] call cleared")).at(-1)!;
  const ended = lines.filter(line => line.startsWith("[voice] call hold ended")).at(-1)!;
  assert.match(cleared, /unread=1 /u, cleared);
  assert.match(ended, /unread=1 /u, ended);
});

for (const [cause, arrange] of [
  ["call-auto-mute", () => setVoiceConfig({ listeningMode: "always-on", muted: false, autoMuteDuringCalls: true })],
  ["muted", () => setVoiceConfig({ listeningMode: "always-on", muted: true, autoMuteDuringCalls: false })],
  ["push-to-talk", () => setVoiceConfig({ listeningMode: "push-to-talk", muted: false, autoMuteDuringCalls: false })],
] as const) {
  test(`a routing question stopped by ${cause} is logged with that cause, not a shared one`, async t => {
    settle(t);
    t.after(() => setVoiceConfig({ listeningMode: "always-on", muted: false, whenUnsure: "show", autoMuteDuringCalls: true }));
    setVoiceConfig({ listeningMode: "always-on", muted: false, whenUnsure: "ask", autoMuteDuringCalls: false,
      spokenReplies: { holdDuringCalls: false } });
    const lines = captureLog(t);
    const { voice, player, call } = rig(t);
    await player.start();
    const job = voice.speech.open("ask", "Shepherd or Sidekick?", "card-" + cause);
    await flush();
    const playing = await player.poll();
    assert.equal(playing.speak.kind, "audio", "the question reached the listener");
    assert.ok(lines.some(line => new RegExp(`^\\[voice\\] speech handed purpose=ask part=1/1 voice=\\S+ durationMs=\\d+ textChars=21 nameChars=0 call=\\w+ job=${job!.id}$`, "u").test(line)),
      "the question's handoff is logged when it happens:\n" + lines.join("\n"));
    assert.equal((await player.event(playing.speak.id, "started")).status, 200);
    arrange();
    if (cause === "call-auto-mute") call(true, ["us.zoom.xos"]); else voice.publish();
    await flush();
    const stop = await player.poll();
    assert.deepEqual(stop.speak, { id: job!.id, stop: true });
    assert.equal((await player.event(job!.id, "ended")).status, 200);
    await flush();
    const playback = lines.filter(line => line.startsWith("[voice] speech playback purpose=ask "));
    assert.equal(playback.length, 1, lines.join("\n"));
    assert.match(playback[0]!, new RegExp(`outcome=stopped cause=${cause} `, "u"));
    assert.doesNotMatch(lines.join("\n"), /Shepherd|Sidekick/u);
  });
}

for (const next of [["com.example.dictation"], []] as const) {
  test(`a call whose report lapsed ends with its own holder, then a report ${next.length ? "naming another app" : "naming nobody"} starts the next`, async t => {
    settle(t);
    const lines = captureLog(t);
    let clock = 1_000;
    const { voice, call } = rig(t, memoryCallHoldStore(), undefined, () => clock);
    // The held list's own start and end, as the queue is told: the diagnostics must not add to them.
    const lifecycle: string[] = [];
    const queue = voice.callHolds;
    const started = queue.callStarted.bind(queue);
    const ended = queue.callEnded.bind(queue);
    queue.callStarted = () => { lifecycle.push("started"); started(); };
    queue.callEnded = () => { lifecycle.push("ended"); ended(); };
    voice.publish();
    call(true, ["us.zoom.xos"]);
    await flush();
    assert.deepEqual(lifecycle, ["started"]);
    // The shell goes silent past the lapse and no timer ran: the next report arrives on a fake clock.
    clock += VOICE_SHELL_REPORT_LAPSE_MS + 1;
    call(true, [...next]);
    await flush();
    assert.deepEqual(lifecycle, ["started"], "the live hold is not ended and restarted by the late report");
    assert.equal(voice.holdingForCall(), true);
    assert.equal(queue.holding, true, "and the held list never left its hold");

    const marks = lines.filter(line => /^\[voice\] call (detected|cleared|hold )/u.test(line))
      .map(line => line.replace(/ durationMs=\d+/u, "").replace(/ unread=\d+/u, ""));
    const nextApps = next.length ? "com.example.dictation" : "unknown";
    // The call lapsed and a new one began, but the held list never ended: the log says the first and
    // the second, and writes no hold line, since none started or ended.
    assert.deepEqual(marks, [
      "[voice] call detected holding=yes autoMute=off detection=ok apps=us.zoom.xos",
      "[voice] call hold started reason=call-started apps=us.zoom.xos",
      "[voice] call cleared reason=shell-report-lapsed apps=us.zoom.xos",
      `[voice] call detected holding=yes autoMute=off detection=ok apps=${nextApps}`,
    ], "the expired call is finalized with Zoom before the new report applies, with no hold line:\n" + lines.join("\n"));

    // The hold really ends with the new call, and both end lines name the new call's holder, or none: never Zoom.
    call(false);
    await flush();
    assert.deepEqual(lifecycle, ["started", "ended"]);
    const ends = lines.filter(line => line.startsWith("[voice] call cleared") || line.startsWith("[voice] call hold ended")).slice(-2);
    assert.match(ends[0]!, /^\[voice\] call cleared .* reason=shell-reported apps=/u);
    assert.match(ends[1]!, /^\[voice\] call hold ended reason=call-ended /u);
    assert.ok(ends.every(line => line.endsWith(" apps=" + nextApps)), ends.join("\n"));
    assert.equal(lines.filter(line => line.startsWith("[voice] call hold started")).length, 1, "one hold, one start");
  });
}

test("a hold that starts while the shell's scan is failing marks the names it kept as last known", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice, call } = rig(t);
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  voice.publish();
  call(true, ["us.zoom.xos"]);
  await flush();
  // The next microphone query fails: the shell keeps its last reading, names included, and says detection is failing.
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true, callApps: ["us.zoom.xos"], capabilities: {
    "call-detection": { available: false, reason: "Retrying microphone check. CoreAudio input query failed (1852797029)." } } }));
  setVoiceConfig({ spokenReplies: { holdDuringCalls: true } });
  voice.publish();
  await flush();
  const started = lines.filter(line => line.startsWith("[voice] call hold started"));
  assert.equal(started.length, 1, lines.join("\n"));
  assert.match(started[0]!, /^\[voice\] call hold started reason=setting-on unread=\d+ apps=last-known:us\.zoom\.xos$/u);
  assert.equal(voice.holdingForCall(), true, "the hold itself is unchanged by the marking");

  // A later scan that succeeds confirms the names again.
  call(true, ["us.zoom.xos"]);
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  voice.publish();
  setVoiceConfig({ spokenReplies: { holdDuringCalls: true } });
  voice.publish();
  await flush();
  assert.ok(lines.filter(line => line.startsWith("[voice] call hold started")).at(-1)!.endsWith(" apps=us.zoom.xos"));
});

test("a hold transition names the holder the shell sent after its last report, which it sent without renewing anything", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice, call } = rig(t);
  setVoiceConfig({ spokenReplies: { holdDuringCalls: true } });
  voice.publish();
  call(true, ["us.zoom.xos"]);
  await flush();
  // Dictation takes the microphone and the shell says so apart from a report; the hold is then switched off.
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.dictation"], reportedAtHostUs: voice.hostNowUs() }));
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  voice.publish();
  await flush();
  const ended = lines.filter(line => line.startsWith("[voice] call hold ended"));
  assert.equal(ended.length, 1, lines.join("\n"));
  assert.match(ended[0]!, /^\[voice\] call hold ended reason=setting-off durationMs=\d+ unread=\d+ confirmed=us\.zoom\.xos apps=unattached:com\.example\.dictation$/u,
    "the line names who held the microphone then, marked as not yet tied to the call by a report, beside the report's holder");
  // And the call ends naming that holder too.
  call(false);
  await flush();
  assert.ok(lines.filter(line => line.startsWith("[voice] call cleared")).at(-1)!.endsWith(" apps=com.example.dictation"));
});

test("a holders message sampled before the latest report, or outside a call, names nobody", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice, call } = rig(t);
  voice.publish();
  // Outside a call it is ignored: the next call does not inherit it.
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.early"], reportedAtHostUs: voice.hostNowUs() }));
  const stamp = voice.hostNowUs();
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true, callApps: ["us.zoom.xos"], reportedAtHostUs: stamp }));
  await flush();
  assert.match(lines.find(line => line.startsWith("[voice] call detected"))!, / apps=us\.zoom\.xos$/u);
  // A message the shell sampled before that report is older than it: the report's names stand.
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.older"], reportedAtHostUs: stamp - 1 }));
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  voice.publish();
  await flush();
  assert.match(lines.filter(line => line.startsWith("[voice] call hold ended")).at(-1)!, / apps=us\.zoom\.xos$/u);
  call(false);
  await flush();
});

test("holders messages never renew the call: with only them arriving, the call still lapses on schedule", async t => {
  settle(t);
  let clock = 1_000;
  const { voice, call } = rig(t, memoryCallHoldStore(), undefined, () => clock);
  voice.publish();
  call(true, ["us.zoom.xos"]);
  assert.equal(voice.callDetected(), true);
  clock += VOICE_SHELL_REPORT_LAPSE_MS - 1_000;
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.dictation"], reportedAtHostUs: voice.hostNowUs() }));
  assert.equal(voice.callDetected(), true, "still within the report's own lifetime");
  clock += 2_000;
  assert.equal(voice.callDetected(), false, "the holders message added no time to the call");
  assert.equal(voice.holdingForCall(), false);
});

test("POST /voice/shell-holders takes names only, keeps them to a name's characters, and refuses extra fields", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice, call, raw } = rig(t);
  voice.publish();
  call(true, ["us.zoom.xos"]);
  await flush();
  const body = (callApps: unknown, extra: object = {}) => JSON.stringify({ callApps, reportedAtHostUs: voice.hostNowUs(), ...extra });
  const accepted = await raw("/voice/shell-holders", body(["com.example.dictation\n[voice] call cleared forged"]));
  assert.equal(accepted.status, 200);
  assert.equal((await raw("/voice/shell-holders", body(["x"], { callActive: false }))).status, 400, "it cannot carry a call state");
  assert.equal((await raw("/voice/shell-holders", body(Array.from({ length: 9 }, (_, index) => "app." + index)))).status, 400);
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  voice.publish();
  await flush();
  const ended = lines.filter(line => line.startsWith("[voice] call hold ended")).at(-1)!;
  assert.match(ended, / apps=unattached:com\.example\.dictation\?\?voice\? call cleared forged$/u);
  assert.ok(!lines.some(line => line.startsWith("[voice] call cleared")), "a name cannot start a line of its own");
});

test("the lines that end a call and its hold name the newest holder even when an older heartbeat arrives after a newer holders message", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  voice.publish();
  // The shell samples Zoom (a report), then dictation (a holders message), but a heartbeat sampled between the two
  // is delayed and arrives last. Sample times are on the shell's clock, a few milliseconds before now.
  const base = voice.hostNowUs() - 50_000;
  const report = (callActive: boolean, callApps: string[], reportedAtHostUs: number) =>
    voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive, callApps, reportedAtHostUs }));
  report(true, ["us.zoom.xos"], base);
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.dictation"], reportedAtHostUs: base + 2_000 }));
  report(true, ["us.zoom.xos"], base + 1_000);
  await flush();

  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  voice.publish();
  report(false, [], voice.hostNowUs());
  await flush();
  const ends = lines.filter(line => line.startsWith("[voice] call hold ended") || line.startsWith("[voice] call cleared"));
  assert.equal(ends.length, 2, lines.join("\n"));
  assert.match(ends[0]!, / confirmed=us\.zoom\.xos apps=unattached:com\.example\.dictation$/u, "the hold line, with no report yet covering the message, marks it");
  assert.ok(ends[1]!.endsWith(" apps=com.example.dictation"), "the call's own end line names the newest holder:\n" + ends.join("\n"));
});

test("a holders message older than the last report's names never replaces them on the end lines", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  voice.publish();
  const base = voice.hostNowUs() - 50_000;
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true, callApps: ["us.zoom.xos"], reportedAtHostUs: base + 3_000 }));
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.older"], reportedAtHostUs: base + 2_000 }));
  await flush();
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: false, callApps: [], reportedAtHostUs: voice.hostNowUs() }));
  await flush();
  const ends = lines.filter(line => line.startsWith("[voice] call hold ended") || line.startsWith("[voice] call cleared"));
  assert.equal(ends.length, 2, lines.join("\n"));
  assert.ok(ends.every(line => line.endsWith(" apps=us.zoom.xos")), ends.join("\n"));
});

test("a holders message that reaches the daemon before the call-start report still names the newer holder, and renews nothing", async t => {
  settle(t);
  const lines = captureLog(t);
  let clock = 1_000;
  const { voice } = rig(t, memoryCallHoldStore(), undefined, () => clock);
  voice.publish();
  const base = voice.hostNowUs() - 50_000;
  // The shell samples Zoom (the call starting), then dictation; the later message wins the race to the daemon.
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.dictation"], reportedAtHostUs: base + 2_000 }));
  assert.equal(voice.callDetected(), false, "a holders message starts no call");
  assert.equal(lines.filter(line => line.startsWith("[voice] call ")).length, 0, "and is not itself logged as one");
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true, callApps: ["us.zoom.xos"], reportedAtHostUs: base + 1_000 }));
  await flush();
  assert.match(lines.find(line => line.startsWith("[voice] call detected"))!, / confirmed=us\.zoom\.xos apps=unattached:com\.example\.dictation$/u);
  assert.match(lines.find(line => line.startsWith("[voice] call hold started"))!, / confirmed=us\.zoom\.xos apps=unattached:com\.example\.dictation$/u);

  // It added no time to the call: the call lapses when the report's own 15 seconds are up.
  clock += VOICE_SHELL_REPORT_LAPSE_MS + 1;
  assert.equal(voice.callDetected(), false);
  assert.equal(voice.holdingForCall(), false);
  voice.publish();
  await flush();
  const ends = lines.filter(line => line.startsWith("[voice] call hold ended") || line.startsWith("[voice] call cleared"));
  assert.equal(ends.length, 2, lines.join("\n"));
  // A lapse is bounded by the call's last report. The message was sampled after it, and with the call's own end
  // unknown it cannot be told from one the next call sent, so the lapse lines name the report's holder.
  assert.ok(ends.every(line => line.endsWith(" apps=us.zoom.xos")), ends.join("\n"));
});

test("an early holders message names the holder of a call that begins with a report naming nobody, and a stale one is not inherited", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  voice.publish();
  const base = voice.hostNowUs() - 50_000;
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.dictation"], reportedAtHostUs: base + 2_000 }));
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true, callApps: [], reportedAtHostUs: base + 1_000 }));
  await flush();
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: false, callApps: [], reportedAtHostUs: base + 5_000 }));
  await flush();
  assert.match(lines.find(line => line.startsWith("[voice] call detected"))!, / confirmed=unknown apps=unattached:com\.example\.dictation$/u,
    "the start line marks the early message and says the report itself named nobody");
  assert.ok(lines.find(line => line.startsWith("[voice] call cleared"))!.endsWith(" apps=com.example.dictation"), lines.join("\n"));

  // A later call, sampled after that message, that names nobody does not inherit it.
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true, callApps: [], reportedAtHostUs: base + 8_000 }));
  await flush();
  assert.ok(lines.filter(line => line.startsWith("[voice] call detected")).at(-1)!.endsWith(" apps=unknown"), lines.join("\n"));
});

test("a call whose report has no sample time forgets a stored holders message instead of naming an earlier holder", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice, call } = rig(t);
  voice.publish();
  // A stamped holders message from the shell is stored, but no stamped report ever follows it.
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.earlier"], reportedAtHostUs: voice.hostNowUs() }));
  const detected = () => lines.filter(line => line.startsWith("[voice] call detected"));

  call(true, []);
  await flush();
  assert.ok(detected().at(-1)!.endsWith(" apps=unknown"), "an unnamed call is not given the earlier holder: " + detected().join("\n"));
  call(false);
  await flush();
  assert.ok(lines.filter(line => line.startsWith("[voice] call cleared")).at(-1)!.endsWith(" apps=unknown"));

  call(true, ["us.zoom.xos"]);
  await flush();
  assert.ok(detected().at(-1)!.endsWith(" apps=us.zoom.xos"), "a named call names its own holder: " + detected().join("\n"));
});

test("a holders message from the previous call that arrives after a new unnamed call began stays out of its end lines", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  voice.publish();
  const base = voice.hostNowUs() - 80_000;
  const report = (callActive: boolean, callApps: string[], reportedAtHostUs: number) =>
    voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive, callApps, reportedAtHostUs }));
  report(true, ["us.zoom.xos"], base);
  report(false, [], base + 10_000);
  // The next call names nobody, and only then does a message sampled during the first call arrive.
  report(true, [], base + 20_000);
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.earlier"], reportedAtHostUs: base + 5_000 }));
  await flush();
  report(false, [], base + 30_000);
  await flush();
  const second = lines.slice(lines.findLastIndex(line => line.startsWith("[voice] call detected")));
  const ends = second.filter(line => line.startsWith("[voice] call cleared") || line.startsWith("[voice] call hold ended"));
  assert.equal(ends.length, 2, lines.join("\n"));
  assert.ok(ends.every(line => line.endsWith(" apps=unknown")), "the first call's holder is not carried into the second:\n" + ends.join("\n"));
  assert.ok(second[0]!.endsWith(" apps=unknown"));

  // A message sampled during the second call still names its holder.
  report(true, [], base + 40_000);
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.later"], reportedAtHostUs: base + 45_000 }));
  report(false, [], base + 50_000);
  await flush();
  assert.ok(lines.filter(line => line.startsWith("[voice] call cleared")).at(-1)!.endsWith(" apps=com.example.later"));
});

test("a holders message that arrives after a call's report lapsed cannot rewrite who held the microphone when it ended", async t => {
  settle(t);
  const lines = captureLog(t);
  let clock = 1_000;
  const { voice } = rig(t, memoryCallHoldStore(), undefined, () => clock);
  voice.publish();
  const base = voice.hostNowUs() - 80_000;
  const report = (callActive: boolean, callApps: string[], reportedAtHostUs: number) =>
    voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive, callApps, reportedAtHostUs }));
  report(true, ["us.zoom.xos"], base);
  // The report lapses with no timer run, and a message sampled just after it arrives before the next report.
  clock += VOICE_SHELL_REPORT_LAPSE_MS + 1;
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.late"], reportedAtHostUs: base + 5_000 }));
  report(true, [], base + 9_000);
  await flush();
  const cleared = lines.filter(line => line.startsWith("[voice] call cleared"));
  assert.equal(cleared.length, 1, lines.join("\n"));
  assert.match(cleared[0]!, /reason=shell-report-lapsed apps=us\.zoom\.xos$/u, "the expired call ends with the holder its own report named");
  assert.ok(!lines.some(line => line.includes("com.example.late")), "the late message names nobody: it was sampled after the report lapsed");
  assert.ok(lines.filter(line => line.startsWith("[voice] call detected")).at(-1)!.endsWith(" apps=unknown"),
    "and it was sampled before the next call began, so that call does not take it either");
});

test("a later call's holder that reaches the daemon before an earlier call's delayed end report names only the later call", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  const lifecycle: string[] = [];
  const queue = voice.callHolds;
  const started = queue.callStarted.bind(queue);
  const ended = queue.callEnded.bind(queue);
  queue.callStarted = () => { lifecycle.push("started"); started(); };
  queue.callEnded = () => { lifecycle.push("ended"); ended(); };
  voice.publish();
  const base = voice.hostNowUs() - 80_000;
  const report = (callActive: boolean, callApps: string[], reportedAtHostUs: number) =>
    voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive, callApps, reportedAtHostUs }));
  const holder = (callApps: string[], reportedAtHostUs: number) =>
    voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps, reportedAtHostUs }));

  // Call A, with Zoom. The shell samples A ending at base+10000, but that report is delayed.
  report(true, ["us.zoom.xos"], base);
  assert.deepEqual(lifecycle, ["started"]);
  // Call B starts at base+20000 and its holder changes at base+30000: that message wins the race to the daemon,
  // which still believes call A is on.
  holder(["com.example.dictation"], base + 30_000);
  await flush();
  assert.equal(lifecycle.length, 1, "a holders message changes no hold");

  // A's delayed end report arrives: its lines name A's holder, not B's.
  report(false, [], base + 10_000);
  await flush();
  assert.deepEqual(lifecycle, ["started", "ended"], "the hold ends with call A, as ever");
  const aEnds = lines.filter(line => line.startsWith("[voice] call cleared") || line.startsWith("[voice] call hold ended"));
  assert.equal(aEnds.length, 2, lines.join("\n"));
  assert.ok(aEnds.every(line => line.endsWith(" apps=us.zoom.xos")), "call A's end lines name call A's holder:\n" + aEnds.join("\n"));

  // Then B's start report arrives and takes the early message, since the shell sampled it after B began.
  report(true, [], base + 20_000);
  await flush();
  assert.deepEqual(lifecycle, ["started", "ended", "started"]);
  assert.ok(lines.filter(line => line.startsWith("[voice] call detected")).at(-1)!.endsWith(" apps=unattached:com.example.dictation"));
  report(false, [], base + 40_000);
  await flush();
  assert.deepEqual(lifecycle, ["started", "ended", "started", "ended"]);
  const bEnds = lines.filter(line => line.startsWith("[voice] call cleared") || line.startsWith("[voice] call hold ended")).slice(2);
  assert.equal(bEnds.length, 2, lines.join("\n"));
  assert.ok(bEnds.every(line => line.endsWith(" apps=com.example.dictation")), "call B's end lines name call B's holder:\n" + bEnds.join("\n"));
});

test("an older sample from the earlier call still names it when the later call's holder reached the daemon first", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  voice.publish();
  const base = voice.hostNowUs() - 80_000;
  const report = (callActive: boolean, callApps: string[], reportedAtHostUs: number) =>
    voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive, callApps, reportedAtHostUs }));
  const holder = (callApps: string[], reportedAtHostUs: number) =>
    voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps, reportedAtHostUs }));

  // Call A starts with Zoom and then switches to a notes app at base+8000, but that sample and A's end report
  // (base+10000) are delayed, and call B's holder (base+30000) reaches the daemon first.
  report(true, ["us.zoom.xos"], base);
  holder(["com.example.dictation"], base + 30_000);
  holder(["com.example.notes"], base + 8_000);
  report(false, [], base + 10_000);
  await flush();
  const aEnds = lines.filter(line => line.startsWith("[voice] call cleared") || line.startsWith("[voice] call hold ended"));
  assert.equal(aEnds.length, 2, lines.join("\n"));
  assert.ok(aEnds.every(line => line.endsWith(" apps=com.example.notes")),
    "A's end lines name the holder A had when it ended, not Zoom and not B's app:\n" + aEnds.join("\n"));

  report(true, [], base + 20_000);
  await flush();
  assert.ok(lines.filter(line => line.startsWith("[voice] call detected")).at(-1)!.endsWith(" apps=unattached:com.example.dictation"),
    "B still takes the message it sent early");
});

test("a call whose end report arrives after the previous report lapsed is cleared with its own holder, not a later call's", async t => {
  settle(t);
  const lines = captureLog(t);
  let clock = 1_000;
  const { voice } = rig(t, memoryCallHoldStore(), undefined, () => clock);
  const lifecycle: string[] = [];
  const queue = voice.callHolds;
  const started = queue.callStarted.bind(queue);
  const ended = queue.callEnded.bind(queue);
  queue.callStarted = () => { lifecycle.push("started"); started(); };
  queue.callEnded = () => { lifecycle.push("ended"); ended(); };
  voice.publish();
  const base = voice.hostNowUs() - 80_000;
  const report = (callActive: boolean, callApps: string[], reportedAtHostUs: number) =>
    voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive, callApps, reportedAtHostUs }));

  report(true, ["us.zoom.xos"], base);
  // Call B's holder reaches the daemon while A's last report is still fresh, so it enters A's history.
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.dictation"], reportedAtHostUs: base + 30_000 }));
  // A's report then lapses with no timer run, and A's delayed end report (sampled before B began) arrives.
  clock += VOICE_SHELL_REPORT_LAPSE_MS + 1;
  report(false, [], base + 10_000);
  await flush();
  const ends = lines.filter(line => line.startsWith("[voice] call cleared") || line.startsWith("[voice] call hold ended"));
  assert.equal(ends.length, 2, lines.join("\n"));
  assert.match(ends[0]!, /reason=shell-report-lapsed apps=us\.zoom\.xos$/u, "the lapse line is bounded by the report that ends the call");
  assert.ok(ends.every(line => line.endsWith(" apps=us.zoom.xos")), ends.join("\n"));
  assert.deepEqual(lifecycle, ["started", "ended"], "the hold lifecycle is unchanged");
});

test("a lapse seen by a publication before either delayed report arrives does not name the next call's holder", async t => {
  settle(t);
  const lines = captureLog(t);
  let clock = 1_000;
  const { voice } = rig(t, memoryCallHoldStore(), undefined, () => clock);
  const lifecycle: string[] = [];
  const queue = voice.callHolds;
  const started = queue.callStarted.bind(queue);
  const ended = queue.callEnded.bind(queue);
  queue.callStarted = () => { lifecycle.push("started"); started(); };
  queue.callEnded = () => { lifecycle.push("ended"); ended(); };
  voice.publish();
  const base = voice.hostNowUs() - 80_000;
  const report = (callActive: boolean, callApps: string[], reportedAtHostUs: number) =>
    voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive, callApps, reportedAtHostUs }));

  report(true, ["us.zoom.xos"], base);
  // Call B's holder reaches the daemon while call A's report is still fresh.
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.dictation"], reportedAtHostUs: base + 30_000 }));
  // A's report lapses and a publication sees it, before either of the shell's delayed reports has arrived.
  clock += VOICE_SHELL_REPORT_LAPSE_MS + 1;
  voice.publish();
  await flush();
  const lapse = lines.filter(line => line.startsWith("[voice] call cleared") || line.startsWith("[voice] call hold ended"));
  assert.equal(lapse.length, 2, lines.join("\n"));
  assert.ok(lapse.every(line => line.endsWith(" apps=us.zoom.xos")), "both lapse lines name A's own holder:\n" + lapse.join("\n"));
  assert.deepEqual(lifecycle, ["started", "ended"]);

  // The delayed reports then arrive: A's end adds no second line, and B's start takes the early message.
  report(false, [], base + 10_000);
  report(true, [], base + 20_000);
  await flush();
  assert.equal(lines.filter(line => line.startsWith("[voice] call cleared")).length, 1, "A is cleared once");
  assert.ok(lines.filter(line => line.startsWith("[voice] call detected")).at(-1)!.endsWith(" apps=unattached:com.example.dictation"));
});

test("an identified holder sampled before the call's start report still names it at its end when a later sample is empty", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  voice.publish();
  const base = voice.hostNowUs() - 80_000;
  const report = (callActive: boolean, callApps: string[], reportedAtHostUs: number) =>
    voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive, callApps, reportedAtHostUs }));
  const holder = (callApps: string[], reportedAtHostUs: number) =>
    voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps, reportedAtHostUs }));

  // The start report samples Zoom but is delayed. Before it arrives the shell names a dictation app, then can
  // no longer identify the holder at all.
  holder(["com.example.dictation"], base + 2_000);
  holder([], base + 3_000);
  report(true, ["us.zoom.xos"], base + 1_000);
  await flush();
  assert.ok(lines.filter(line => line.startsWith("[voice] call detected")).at(-1)!.endsWith(" apps=unknown"), "the current holder is unresolved");
  assert.ok(lines.filter(line => line.startsWith("[voice] call hold started")).at(-1)!.endsWith(" apps=unknown"));

  report(false, [], base + 10_000);
  await flush();
  const ends = lines.filter(line => line.startsWith("[voice] call cleared") || line.startsWith("[voice] call hold ended"));
  assert.equal(ends.length, 2, lines.join("\n"));
  assert.ok(ends.every(line => line.endsWith(" apps=com.example.dictation")),
    "the end lines name the latest identified holder, not Zoom from the start report:\n" + ends.join("\n"));
});

test("the last-known label comes from the sample that supplied the names, not from an older failing report", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  voice.publish();
  const base = voice.hostNowUs() - 80_000;
  const failing = { "call-detection": { available: false, reason: "Retrying microphone check. CoreAudio input query failed (1852797029)." } };
  const hold = (on: boolean) => { setVoiceConfig({ spokenReplies: { holdDuringCalls: on } }); voice.publish(); };
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true, callApps: ["us.zoom.xos"], reportedAtHostUs: base, capabilities: failing }));
  await flush();

  hold(true);
  assert.match(lines.filter(line => line.startsWith("[voice] call hold started")).at(-1)!, / apps=last-known:us\.zoom\.xos$/u,
    "the failing report is the latest sample: its names are the shell's kept reading");
  // A successful scan identifies another app and its message arrives before the recovery report.
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.dictation"], reportedAtHostUs: base + 5_000 }));
  hold(false);
  assert.match(lines.filter(line => line.startsWith("[voice] call hold ended")).at(-1)!, / apps=unattached:com\.example\.dictation$/u,
    "a holders message comes from a successful scan, so it is never marked last-known, whatever the older report said");
  hold(true);
  assert.match(lines.filter(line => line.startsWith("[voice] call hold started")).at(-1)!, / apps=unattached:com\.example\.dictation$/u);
});


test("a hold switched off while the next call's holder is in and this call's end report is delayed does not name that holder as this call's", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  const lifecycle: string[] = [];
  const queue = voice.callHolds;
  const started = queue.callStarted.bind(queue);
  const ended = queue.callEnded.bind(queue);
  queue.callStarted = () => { lifecycle.push("started"); started(); };
  queue.callEnded = () => { lifecycle.push("ended"); ended(); };
  voice.publish();
  const base = voice.hostNowUs() - 80_000;
  const report = (callActive: boolean, callApps: string[], reportedAtHostUs: number) =>
    voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive, callApps, reportedAtHostUs }));
  report(true, ["us.zoom.xos"], base);
  await flush();
  // Call B's holder reaches the daemon first: it still believes call A is on, and A's end report is in flight.
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.dictation"], reportedAtHostUs: base + 30_000 }));
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  voice.publish();
  await flush();
  const hold = lines.filter(line => line.startsWith("[voice] call hold ended")).at(-1)!;
  assert.match(hold, / confirmed=us\.zoom\.xos apps=unattached:com\.example\.dictation$/u,
    "the holder that cannot yet be tied to this call is marked, and the one a report confirms is written beside it:\n" + hold);
  assert.deepEqual(lifecycle, ["started", "ended"], "the hold lifecycle is the same as before the marking");

  // A's delayed end report then arrives: its own end line is bounded by it and names A's holder.
  report(false, [], base + 10_000);
  await flush();
  assert.ok(lines.filter(line => line.startsWith("[voice] call cleared")).at(-1)!.endsWith(" apps=us.zoom.xos"));
  assert.deepEqual(lifecycle, ["started", "ended"]);
});

test("a holder identified early in a long call is still named at its end after more than 32 unresolved readings, and not by the next call", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  voice.publish();
  const base = voice.hostNowUs() - 90_000;
  const report = (callActive: boolean, callApps: string[], reportedAtHostUs: number) =>
    voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive, callApps, reportedAtHostUs }));
  report(true, ["us.zoom.xos"], base);
  // Input stays active but the shell cannot name the holder, once per heartbeat, far past what the daemon keeps.
  for (let at = 1; at <= 40; at++) report(true, [], base + at * 1_000);
  await flush();
  report(false, [], base + 50_000);
  await flush();
  const ends = lines.filter(line => line.startsWith("[voice] call cleared") || line.startsWith("[voice] call hold ended"));
  assert.equal(ends.length, 2, lines.join("\n"));
  assert.ok(ends.every(line => line.endsWith(" apps=us.zoom.xos")), "the end lines keep the last identified holder:\n" + ends.join("\n"));

  // The next call, naming nobody, does not inherit it.
  report(true, [], base + 60_000);
  for (let at = 1; at <= 40; at++) report(true, [], base + 60_000 + at * 100);
  report(false, [], base + 70_000);
  await flush();
  assert.ok(lines.filter(line => line.startsWith("[voice] call cleared")).at(-1)!.endsWith(" apps=unknown"),
    "the next call does not inherit the evicted name:\n" + lines.join("\n"));
});

test("a call-start line marks a holder the next call sent early, and the confirmed field is what the start report itself read", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  voice.publish();
  const base = voice.hostNowUs() - 80_000;
  const report = (callActive: boolean, callApps: string[], reportedAtHostUs: number, extra: object = {}) =>
    voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive, callApps, reportedAtHostUs, ...extra }));
  // Call A's start report (Zoom, sampled first) is delayed; a holder sampled during call B reaches the daemon first.
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.nextcall"], reportedAtHostUs: base + 40_000 }));
  report(true, ["us.zoom.xos"], base);
  await flush();
  const started = lines.filter(line => line.startsWith("[voice] call detected") || line.startsWith("[voice] call hold started"));
  assert.equal(started.length, 2, lines.join("\n"));
  assert.ok(started.every(line => line.endsWith(" confirmed=us.zoom.xos apps=unattached:com.example.nextcall")),
    "neither start line presents the later holder as the call's own:\n" + started.join("\n"));
  assert.ok(!started.some(line => / apps=com\.example\.nextcall/u.test(line)));
});

test("the confirmed field keeps the latest report's own uncertainty: last-known after a failing query, unknown after an empty reading", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  voice.publish();
  const base = voice.hostNowUs() - 80_000;
  const failing = { "call-detection": { available: false, reason: "Retrying microphone check. CoreAudio input query failed (1852797029)." } };
  const hold = (on: boolean) => { setVoiceConfig({ spokenReplies: { holdDuringCalls: on } }); voice.publish(); };
  const holdLine = (kind: "started" | "ended") => lines.filter(line => line.startsWith("[voice] call hold " + kind)).at(-1)!;

  // The latest report carries Zoom's last-known name from a failing query; a newer message names another app.
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true, callApps: ["us.zoom.xos"], reportedAtHostUs: base, capabilities: failing }));
  await flush();
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.dictation"], reportedAtHostUs: base + 5_000 }));
  hold(true);
  assert.match(holdLine("started"), / confirmed=last-known:us\.zoom\.xos apps=unattached:com\.example\.dictation$/u,
    "the report's names are still marked as not confirmed");

  // A report that names nobody is not filled in from an older reading.
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true, callApps: [], reportedAtHostUs: base + 10_000 }));
  voice.acceptShellHolders(VoiceShellHoldersSchema.parse({ callApps: ["com.example.notes"], reportedAtHostUs: base + 12_000 }));
  hold(false);
  assert.match(holdLine("ended"), / confirmed=unknown apps=unattached:com\.example\.notes$/u,
    "an empty reading is unknown, not the older app the end lines would fall back to");

  // The end lines keep their historical fallback.
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: false, callApps: [], reportedAtHostUs: base + 20_000 }));
  await flush();
  assert.ok(lines.filter(line => line.startsWith("[voice] call cleared")).at(-1)!.endsWith(" apps=com.example.notes"), lines.join("\n"));
});

test("a newer active report that omits the holder list reads as unknown, and the call still ends naming the last identified holder", async t => {
  settle(t);
  const lines = captureLog(t);
  const { voice } = rig(t);
  setVoiceConfig({ spokenReplies: { holdDuringCalls: true } });
  voice.publish();
  const base = voice.hostNowUs() - 80_000;
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true, callApps: ["us.zoom.xos"], reportedAtHostUs: base }));
  await flush();
  // The next report omits the optional field altogether (an older shell, or one the schema discarded).
  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: true, reportedAtHostUs: base + 5_000 }));
  setVoiceConfig({ spokenReplies: { holdDuringCalls: false } });
  voice.publish();
  await flush();
  assert.ok(lines.filter(line => line.startsWith("[voice] call hold ended")).at(-1)!.endsWith(" apps=unknown"),
    "the hold line does not present the older report's holder as the current one:\n" + lines.join("\n"));

  voice.acceptShellReport(VoiceShellReportSchema.parse({ callActive: false, callApps: [], reportedAtHostUs: base + 10_000 }));
  await flush();
  assert.ok(lines.filter(line => line.startsWith("[voice] call cleared")).at(-1)!.endsWith(" apps=us.zoom.xos"),
    "the end line keeps the historical fallback:\n" + lines.join("\n"));
});
