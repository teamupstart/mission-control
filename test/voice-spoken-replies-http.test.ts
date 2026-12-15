import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Hono } from "hono";
import { applyFeatureFlagIntent, home, inboxAnnouncer, registry, reports, reviews, token } from "./helpers/voice-http.ts";
import { VOICE_SUPERVISOR_PROOF_HEADER } from "../src/server/voice/supervisor-auth.ts";
import { voiceHostTimeUs } from "../src/server/voice/host-clock.ts";
import { VoiceStateStore } from "../src/server/voice/state.ts";
import { registerVoiceRoutes } from "../src/server/voice/routes.ts";
import { registerSpeakerRoutes } from "../src/server/voice/speaker-routes.ts";
import { InboxAnnouncer } from "../src/server/voice/announcements.ts";
import { ReviewManager } from "../src/server/reviews.ts";
import type { ReviewItem } from "../src/shared/types.ts";
import { speakerStore } from "../src/server/voice/speakers.ts";
import { announcementClaims } from "../src/server/voice/announcement-claims.ts";
import { getVoiceConfig, setVoiceConfig } from "../src/server/voice/config.ts";
import { featureEnabled } from "../src/server/feature-flags/index.ts";
import { VOICE_LISTENER_PROTOCOL_VERSION, VOICE_MODEL_STATE_NONE, VoiceShellReportSchema } from "../src/shared/voice.ts";
import { VOICE_INSTANCE_HEADER } from "../src/shared/voice-speech.ts";
import { SPEAKER_VOICE_IDS, VOICE_SPOKEN_REPLIES_FLAG } from "../src/shared/voice-announcements.ts";
import { VOICE_SPEECH_NEURAL_VOICES } from "../src/shared/voice-models.ts";

Object.assign(process.env, fixtureSupervisorEnv);

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

/** A speech store whose neural model is ready, a supervised player, and the announcer wired to both. */
function rig(t: TestContext) {
  const synthesized: Array<{ text: string; voice: string }> = [];
  const store = new VoiceStateStore({
    now: () => performance.now(), enabled: featureEnabled, config: getVoiceConfig, announcementClaims,
    speechDirectory: join(home, "spoken-replies-" + randomUUID(), "voice"),
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES.map(({ id, name, detail }) => ({ id, name, detail })),
      synthesizer: { warm() {}, stop() {}, synthesize: async (text, voice) => {
        synthesized.push({ text, voice: voice.id });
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

  const supervisor = fixtureVoiceSupervisor("dev");
  const listener = randomUUID();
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
    async poll() { return (await request("/voice/listener/directive")).json(); },
    event(id: string, type: "started" | "ended") {
      return request("/voice/speech/jobs/" + id + "/events", { type, ...(type === "ended" && { outcome: "finished" }) });
    },
  };
  return { store, server, synthesized, player };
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

test("the speaker overlay uses a filed Reply's stored author without a roster name, and a call stops and blocks Play", async t => {
  enable(true);
  applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: true });
  const { openDb } = await import("../src/server/db.ts");
  const { ReplyManager } = await import("../src/server/voice-replies.ts");
  t.after(() => {
    applyFeatureFlagIntent({ kind: "flag", id: "voice-speaker-overlay", enabled: false });
    applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: false });
    enable(false);
    setVoiceConfig({ autoMuteDuringCalls: true });
    openDb().exec("DELETE FROM voice_replies");
  });
  setVoiceConfig({ muted: false, autoMuteDuringCalls: false, speech: { playback: true } });
  const { synthesized, player, store } = rig(t);
  await player.start();
  const voiceId = SPEAKER_VOICE_IDS[2]!;
  openDb().prepare(`INSERT INTO voice_replies (request_id, session_id, speaker_key, voice_id, author_name, channel, written_text,
    takeaway, state, staged_at, confirmed_at, filed_at) VALUES ('call-reply', 'sdk:Steve', 'session:sdk:Steve', ?, 'Atlas', 'voice',
    'CI passed on the branch.', 'CI passed on the branch.', 'filed', 1, 1, ?)`).run(voiceId, Date.now());
  const replies = new ReplyManager(registry, { speech: () => store.speech,
    speakerUnavailable: id => store.replyPlayUnavailable(id) });
  // Its job's own validity check also reads "A call is in progress.": this manager ignores calls, so
  // only the store stopping every `reply` job on the call can end the line below.
  const ignoringCalls = new ReplyManager(registry, { speech: () => store.speech, speakerUnavailable: () => null });
  t.after(() => { replies.stop(); ignoringCalls.stop(); });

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
  assert.deepEqual(replies.play("call-reply"), { ok: false, status: 409, reason: "A call is in progress." });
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
