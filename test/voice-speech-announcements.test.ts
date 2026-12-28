import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "./helpers/voice-supervisor.ts";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import test, { before } from "node:test";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { VOICE_SPEECH_DEFAULT_NEURAL, VOICE_SPEECH_PREPARE_LIMIT_MS, VOICE_SPEECH_START_LIMIT_MS } from "../src/shared/voice-speech.ts";
import { SPEAKER_VOICE_IDS } from "../src/shared/voice-announcements.ts";
import { SPEECH_STOP_CAUSES, VoiceSpeechManager, type AnnouncementJob } from "../src/server/voice/speech.ts";
import { tempDir } from "./temp-root.mjs";

Object.assign(process.env, fixtureSupervisorEnv);
before(() => ensureNativeStateLockAddon());

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

function harness(t: test.TestContext, options: { now?: () => number; callDetected?: () => boolean; conversation?: () => string | undefined; failFirst?: number; hold?: () => boolean; runTimers?: boolean; callSign?: (speaker: string) => string | null;
  dictation?: () => { open: boolean; openCount: number; draining: number } } = {}) {
  const home = tempDir("speech-announcements-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { instance, proof } = fixtureVoiceSupervisor();
  const synthesized: Array<{ text: string; voice: string }> = [];
  const pending: Array<{ resolve: () => void; reject: () => void }> = [];
  let failures = options.failFirst ?? 0;
  const ready = new Set<string>(SPEAKER_VOICE_IDS);
  // An in-memory stand-in for the claim owner: admitted and handed-off keys, and handoffs to refuse.
  const claims = { admitted: new Set<string>(), handed: [] as string[], refuseHandoff: new Set<string>(),
    admit(key: string) { if (this.admitted.has(key)) return false; this.admitted.add(key); return true; },
    handOff(key: string) { if (this.refuseHandoff.has(key) || this.handed.includes(key)) return false; this.handed.push(key); return true; },
    handedOff(key: string) { return this.handed.includes(key); } };
  const manager = new VoiceSpeechManager({
    directory: join(home, "voice"), now: options.now ?? Date.now, changed() {},
    ...(!options.runTimers && { setTimer: () => 0, clearTimer() {} }), claims, holdAnnouncements: options.hold, callSign: options.callSign,
    dictation: options.dictation, conversation: options.conversation, callDetected: options.callDetected,
    target: (purpose, voice) => purpose === "announcement" || purpose === "reply"
      ? voice && ready.has(voice.id) ? { instance, voice } : null
      : { instance, voice: { engine: "neural", id: VOICE_SPEECH_DEFAULT_NEURAL } },
    synthesizer: { warm() {}, stop() {}, synthesize: (text, voice) => new Promise((resolve, reject) => {
      synthesized.push({ text, voice: voice.id });
      pending.push({ resolve: () => resolve({ wav: new Uint8Array([1]), durationMs: 30 }), reject: () => reject(new Error("transient")) });
      if (failures > 0) { failures--; pending.pop()!.reject(); }
    }) },
  });
  t.after(() => manager.dispose());
  manager.supervised(instance, "started", proof("started"));
  const finishSynthesis = async () => { pending.shift()?.resolve(); await flush(); };
  return { manager, instance, synthesized, finishSynthesis, ready, home, claims };
}

function job(eventKey: string, voiceId: string, overrides: Partial<AnnouncementJob> & { text?: string } = {}): AnnouncementJob & { handoffs: number } {
  const state = { handoffs: 0 };
  return Object.assign(state, {
    eventKey, priority: "background" as const, voice: { engine: "neural" as const, id: voiceId }, speaker: "session:s-1", kind: "update" as const,
    valid: () => true, render: () => overrides.text ?? `Line for ${eventKey}.`,
    handedOff: () => { state.handoffs++; },
    ...overrides,
  });
}

test("a conversation blocks ordinary jobs, rechecks audio, reports actual start and never holds a line for call replay", async t => {
  let generation: string | undefined = "first";
  const { manager, instance, synthesized, finishSynthesis } = harness(t, { conversation: () => generation });
  const voice = SPEAKER_VOICE_IDS[0]!;
  const ordinary = job("question:other", voice);
  assert.equal(manager.open("announcement", "", null, ordinary), null);
  const events: string[] = [];
  let current = true;
  const line = (id: string) => job(id, voice, {
    text: "I checked. It passed. What next?", conversation: "first", valid: () => current,
    checkHandoff: () => current, playbackStarted: () => events.push("started"), settled: outcome => events.push(outcome),
  });
  const stale = manager.open("announcement", "", null, line("stale"))!;
  await finishSynthesis();
  current = false;
  assert.equal(manager.audio(stale.id, instance), undefined);
  manager.event(stale.id, instance, "ended", "stopped");
  current = true;
  const fetched = manager.open("announcement", "", null, line("fetched"))!;
  await finishSynthesis();
  assert.ok(manager.audio(fetched.id, instance));
  current = false;
  assert.equal(manager.event(fetched.id, instance, "started"), "stopping");
  assert.equal(fetched.state, "stopping");
  assert.deepEqual(events, ["stopped"], "an invalidated job must not announce a start");
  manager.event(fetched.id, instance, "ended", "finished");
  assert.deepEqual(events, ["stopped", "stopped"]);
  current = true;
  const live = manager.open("announcement", "", null, line("live"))!;
  await finishSynthesis();
  assert.ok(manager.audio(live.id, instance));
  assert.deepEqual(events, ["stopped", "stopped"]);
  manager.event(live.id, instance, "started");
  manager.event(live.id, instance, "started");
  manager.holdAnnouncementsForCall(() => assert.fail("a conversation line entered the held list"));
  manager.event(live.id, instance, "ended", "finished");
  assert.deepEqual(events, ["stopped", "stopped", "started", "stopped"]);
  generation = undefined;
  assert.equal(manager.open("announcement", "", null, ordinary), null);
  assert.equal(manager.open("announcement", "", null, line("retired")), null);
  assert.equal(synthesized.length, 3);
});

test("each built-in voice reaches synthesis with its exact catalog id, and never a fallback", async t => {
  const { manager, instance, synthesized, finishSynthesis } = harness(t);
  for (const id of SPEAKER_VOICE_IDS) {
    const opened = manager.open("announcement", "", null, job(`report:${id}`, id));
    assert.ok(opened);
    await finishSynthesis();
    assert.equal(opened.state, "ready");
    assert.deepEqual(opened.voice, { engine: "neural", id });
    manager.event(opened.id, instance, "started");
    manager.event(opened.id, instance, "ended", "finished");
  }
  assert.deepEqual(synthesized.map(entry => entry.voice), [...SPEAKER_VOICE_IDS]);
});

test("an unavailable speaker voice stays silent rather than using another voice", async t => {
  const { manager, synthesized, ready } = harness(t);
  ready.delete("supertonic-3/M3");
  const opened = manager.open("announcement", "", null, job("report:r-1", "supertonic-3/M3"));
  await flush();
  assert.equal(opened?.state, "stopped");
  assert.equal(synthesized.length, 0);
});

test("the active line finishes first, then routing questions come before pending announcements in arrival order", async t => {
  const { manager, instance, synthesized, finishSynthesis } = harness(t);
  const active = manager.open("announcement", "", null, job("report:a", "supertonic-3/F1"));
  const later = manager.open("announcement", "", null, job("report:b", "supertonic-3/F2"));
  const ask = manager.open("ask", "Steve or Will?", "card");
  assert.ok(active && later && ask);
  assert.equal(manager.live, active, "the line already preparing keeps its place");
  await finishSynthesis();
  manager.event(active.id, instance, "started");
  manager.event(active.id, instance, "ended", "finished");
  await finishSynthesis();
  assert.equal(ask.state, "ready", "the routing question is served before the pending announcement");
  manager.event(ask.id, instance, "started");
  manager.event(ask.id, instance, "ended", "finished");
  await finishSynthesis();
  assert.equal(later.state, "ready");
  assert.deepEqual(synthesized.map(entry => entry.text), ["Line for report:a.", "Steve or Will?", "Line for report:b."]);
});

test("queue pressure drops the oldest pending notice, a duplicate key is refused, and the active line is kept", async t => {
  const { manager } = harness(t);
  const active = manager.open("announcement", "", null, job("report:0", "supertonic-3/F1"));
  const queued = [1, 2, 3].map(n => manager.open("announcement", "", null, job(`report:${n}`, "supertonic-3/F1")));
  assert.equal(manager.open("announcement", "", null, job("report:2", "supertonic-3/F1")), null, "one logical event, one job");
  const newest = manager.open("announcement", "", null, job("report:4", "supertonic-3/F1"));
  assert.ok(newest);
  assert.equal(queued[0]?.state, "stopped");
  assert.equal(active?.state, "preparing");
  assert.deepEqual([queued[1]?.state, queued[2]?.state], ["preparing", "preparing"]);
});

test("a policy change during synthesis rebuilds the words once, and a refused handoff claim never reaches the listener", async t => {
  const { manager, instance, synthesized, finishSynthesis, claims } = harness(t);
  let privateMode = false;
  const changing = job("report:r-1", "supertonic-3/M1", { render: () => privateMode ? "I published a report in your inbox." : "I published “Build status” in your inbox." });
  const opened = manager.open("announcement", "", null, changing);
  assert.ok(opened);
  privateMode = true;
  await finishSynthesis();
  await finishSynthesis();
  assert.deepEqual(synthesized.map(entry => entry.text), ["I published “Build status” in your inbox.", "I published a report in your inbox."]);
  assert.equal(opened.state, "ready");
  assert.equal(opened.text, "I published a report in your inbox.");
  assert.equal(changing.handoffs, 1);
  assert.deepEqual(claims.handed, ["report:r-1"], "the manager records the handoff itself");
  manager.event(opened.id, instance, "ended", "finished");
  assert.equal(manager.open("announcement", "", null, job("report:r-1", "supertonic-3/M1")), null, "a claimed event is never admitted again");

  claims.refuseHandoff.add("report:r-2");
  const refused = manager.open("announcement", "", null, job("report:r-2", "supertonic-3/M1"));
  await finishSynthesis();
  assert.equal(refused?.state, "stopped");
  assert.equal(manager.speak(instance), null);
});

test("a work start with a pending native handoff fails at its original preparation deadline", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const { manager, instance, finishSynthesis, claims } = harness(t, { runTimers: true });
  const checkHandoff = t.mock.fn(() => "pending" as const);
  const start = manager.open("announcement", "", null, job("start:session:finch:fix-ci", "supertonic-3/F1", { checkHandoff }));
  assert.ok(start);
  const synthesisMs = 1_000;
  t.mock.timers.tick(synthesisMs);
  assert.equal(checkHandoff.mock.callCount(), 0);
  await finishSynthesis();
  assert.equal(checkHandoff.mock.callCount(), 1);

  t.mock.timers.tick(VOICE_SPEECH_PREPARE_LIMIT_MS - synthesisMs - 1);
  assert.ok(checkHandoff.mock.callCount() > 1, "the native handoff was retried");
  assert.equal(start.state, "preparing");
  assert.equal(manager.speak(instance), null);
  assert.equal(manager.audio(start.id, instance), undefined);
  t.mock.timers.tick(1);
  assert.equal(start.state, "failed");
  assert.deepEqual(claims.handed, []);
  assert.equal(manager.speak(instance), null);
  assert.equal(manager.audio(start.id, instance), undefined);
});

async function deliveredWork(t: test.TestContext, requestId: string, options: Parameters<typeof harness>[1] = {}) {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { createPendingTurn, claimNextPendingTurn, retireDeliveredPendingTurnKey } = await import("../src/server/db.ts");
  const { bindWrittenReply, stageWrittenReply } = await import("../src/server/voice/direct-answer-records.ts");
  const { admitWrittenAnswer, admitWorkStart } = await import("../src/server/voice/direct-answer-playback.ts");
  const { toMessage } = await import("../src/server/harness/claude/transcript.ts");
  const playback = harness(t, options);
  const { manager } = playback;
  for (const id of ["voice", "voice-spoken-replies"] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const before = getVoiceConfig().spokenReplies;
  t.after(() => setVoiceConfig({ spokenReplies: before }));
  setVoiceConfig({ spokenReplies: { directAnswers: true, completionAcknowledgment: true, workStarted: true } });
  t.mock.method(voiceStateStore, "speakerUnavailable", () => null);
  t.mock.getter(voiceStateStore, "speech", () => manager);
  const registry = new Registry();
  const sessionId = "sdk:queued-final";
  registry.registerSdkSession({ id: sessionId, name: "Finch", cwd: "/test", agent: "claude", agentSessionId: "queued-final" });
  const identity = registry.operatorReplyIdentity(sessionId)!;
  createPendingTurn({ noteKey: sessionId, id: requestId, text: "Fix CI", now: 1, operatorTarget: { sessionId, answerPolicy: "explicit" } });
  const turn = claimNextPendingTurn(sessionId, 2)!;
  retireDeliveredPendingTurnKey(requestId, turn.revision, Date.now(), null, sessionId, identity);
  const answer = "A signing key is missing.";
  function queueVerifiedFinal() {
    const receipt = stageWrittenReply(sessionId, identity, { requestId, kind: "work", final: true, takeaway: answer })?.receipt;
    assert.ok(receipt);
    const message = toMessage({ type: "assistant", uuid: requestId + "-final", message: { role: "assistant", stop_reason: "end_turn",
      content: answer + "\n\n[mission-control:final receipt=" + receipt + "]" } })!;
    assert.equal(bindWrittenReply(identity, message), requestId);
    admitWrittenAnswer(registry, sessionId, requestId, "receipt", { recordId: requestId + "-final", text: "The build passed." });
  }
  return { ...playback, answer, sessionId, finalKey: `final:session:${sessionId}:${requestId}`, queueVerifiedFinal, setVoiceConfig,
    startWork: () => admitWorkStart(registry, sessionId, identity, requestId) };
}

test("turning off Direct answers before handoff delivers one generic work completion on the same final key ahead of a waiting inbox notice", async t => {
  const { manager, instance, synthesized, finishSynthesis, claims, startWork, answer, finalKey, queueVerifiedFinal, setVoiceConfig } =
    await deliveredWork(t, "fix-ci");
  assert.equal(startWork(), true);
  const start = manager.live;
  assert.ok(start);
  assert.equal(start.text, "I’m on it.");
  const inbox = manager.open("announcement", "", null, job("question:waiting", "supertonic-3/F2"));
  assert.ok(inbox);
  queueVerifiedFinal();
  const final = manager.live;
  assert.ok(final);
  assert.equal(start.state, "stopped");
  assert.notEqual(final.id, inbox.id, "the waiting inbox notice must not take the withdrawn start’s place");
  assert.equal(final.text, answer);
  await finishSynthesis(); // Resolve the already withdrawn start's in-flight synthesis.
  assert.equal(manager.speak(instance), null);
  setVoiceConfig({ spokenReplies: { directAnswers: false } });
  manager.revalidate();
  await finishSynthesis();
  assert.equal(manager.speak(instance), null, "the original answer audio never reaches the listener");
  setVoiceConfig({ spokenReplies: { directAnswers: true } });
  manager.revalidate();
  await finishSynthesis();
  assert.deepEqual(synthesized.map(entry => entry.text), ["I’m on it.", answer, "My reply is ready."]);
  assert.equal(final.text, "My reply is ready.");
  assert.equal(manager.speak(instance)?.id, final.id);
  assert.deepEqual(claims.handed, [finalKey]);
  manager.event(final.id, instance, "ended");
  await finishSynthesis();
  assert.equal(manager.speak(instance)?.id, inbox.id);
  assert.deepEqual(claims.handed, [finalKey, "question:waiting"]);
});

test("re-enabling completion cannot restore the fallback for a queued direct answer", async t => {
  const { manager, instance, finishSynthesis, claims, queueVerifiedFinal, setVoiceConfig, answer, finalKey } =
    await deliveredWork(t, "retired-completion");
  queueVerifiedFinal();
  const final = manager.live;
  assert.ok(final && claims.admitted.has(finalKey));
  setVoiceConfig({ spokenReplies: { completionAcknowledgment: false } });
  manager.revalidate();
  assert.equal(manager.live, final);
  assert.equal(final.state, "preparing");
  assert.equal(final.text, answer);

  setVoiceConfig({ spokenReplies: { completionAcknowledgment: true, directAnswers: false } });
  manager.revalidate();
  await finishSynthesis();
  assert.equal(final.state, "stopped");
  assert.deepEqual(claims.handed, []);
  assert.equal(manager.speak(instance), null);
  assert.equal(manager.audio(final.id, instance), undefined);
});

test("revalidation drops waiting lines and stops a handed-off line whose words policy no longer allows", async t => {
  const { manager, instance, finishSynthesis } = harness(t);
  let eligible = true;
  let privateMode = false;
  const playing = job("question:q-1", "supertonic-3/F3", { render: () => privateMode ? "I need your answer in the inbox." : "I need your answer in the inbox: Release date." });
  const waiting = job("question:q-2", "supertonic-3/F3", { valid: () => eligible });
  const first = manager.open("announcement", "", null, playing);
  const second = manager.open("announcement", "", null, waiting);
  await finishSynthesis();
  manager.event(first!.id, instance, "started");
  eligible = false;
  manager.revalidate();
  assert.equal(second?.state, "stopped", "a resolved question drops from the queue");
  assert.equal(first?.state, "speaking");
  privateMode = true;
  manager.revalidate();
  assert.equal(first?.state, "stopping", "private mode stops a title already being spoken");
  assert.deepEqual(manager.speak(instance), { id: first!.id, stop: true });
});

test("a transient synthesis failure before handoff retries once; a second failure stays silent", async t => {
  const retried = harness(t, { failFirst: 1 });
  const once = retried.manager.open("announcement", "", null, job("report:retry", "supertonic-3/F5"));
  await flush();
  await retried.finishSynthesis();
  assert.equal(once?.state, "ready");
  assert.equal(retried.synthesized.length, 2);

  const failing = harness(t, { failFirst: 2 });
  const twice = failing.manager.open("announcement", "", null, job("report:fail", "supertonic-3/F5"));
  await flush();
  assert.equal(twice?.state, "failed");
  assert.equal(failing.synthesized.length, 2);
});

test("an announcement hold left by a crash is recovered and stopped, never replayed", t => {
  const home = tempDir("speech-announcement-recovery-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { instance, proof } = fixtureVoiceSupervisor();
  const directory = join(home, "voice");
  mkdirSync(directory, { recursive: true });
  const jobId = crypto.randomUUID();
  writeFileSync(join(directory, "speech-holds.json"), JSON.stringify([{ jobId, instance, purpose: "announcement" }]));
  const manager = new VoiceSpeechManager({ directory, now: Date.now, changed() {}, setTimer: () => 0, clearTimer() {},
    target: () => null });
  t.after(() => manager.dispose());
  manager.supervised(instance, "started", proof("started"));
  assert.equal(manager.live?.purpose, "announcement");
  assert.equal(manager.live?.state, "stopping");
  assert.deepEqual(manager.speak(instance), { id: jobId, stop: true });
  assert.equal(manager.event(jobId, instance, "ended", "stopped"), "accepted");
  assert.deepEqual(JSON.parse(readFileSync(join(directory, "speech-holds.json"), "utf8")), []);
});

test("an interactive producer line is served with routing questions, ahead of waiting background notices", async t => {
  const { manager, instance, synthesized, finishSynthesis } = harness(t);
  const active = manager.open("announcement", "", null, job("report:a", "supertonic-3/F1"));
  manager.open("announcement", "", null, job("report:b", "supertonic-3/F2"));
  const answer = manager.open("announcement", "", null, job("final:session:s-1:req-1", "supertonic-3/M2", { priority: "interactive" }));
  assert.ok(active && answer);
  await finishSynthesis();
  manager.event(active.id, instance, "ended", "finished");
  await finishSynthesis();
  assert.equal(answer.state, "ready", "the interactive line goes ahead of the waiting notice");
  manager.event(answer.id, instance, "ended", "finished");
  await finishSynthesis();
  assert.deepEqual(synthesized.map(entry => entry.voice), ["supertonic-3/F1", "supertonic-3/M2", "supertonic-3/F2"]);
});

test("without a claim owner no announcement is admitted", async t => {
  const home = tempDir("speech-announcements-unclaimed-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { instance } = fixtureVoiceSupervisor();
  const manager = new VoiceSpeechManager({ directory: join(home, "voice"), now: Date.now, changed() {}, setTimer: () => 0, clearTimer() {},
    target: (_purpose, voice) => voice ? { instance, voice } : null });
  t.after(() => manager.dispose());
  assert.equal(manager.open("announcement", "", null, job("report:x", "supertonic-3/F1")), null);
});

test("the manager enforces the spoken-line budget for every producer: over budget is dropped, never cropped", async t => {
  const { manager, instance, synthesized, finishSynthesis } = harness(t);
  const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ") + ".";
  const tooLong = manager.open("announcement", "", null, job("final:s:long", "supertonic-3/F1", { priority: "interactive", text: words(26) }));
  await finishSynthesis();
  assert.equal(tooLong?.state, "stopped");
  const threeSentences = manager.open("announcement", "", null, job("final:s:three", "supertonic-3/F1", { text: "One. Two. Three." }));
  await finishSynthesis();
  assert.equal(threeSentences?.state, "stopped");
  assert.equal(synthesized.length, 0, "nothing over budget reaches synthesis");

  const fits = manager.open("announcement", "", null, job("final:s:fits", "supertonic-3/F1", { text: words(25) }));
  await finishSynthesis();
  assert.equal(fits?.state, "ready");
  assert.equal(fits?.text, words(25));
  manager.event(fits!.id, instance, "ended", "finished");

  // A line that grows past the budget during synthesis is rechecked and dropped before handoff.
  let grown = false;
  const growing = manager.open("announcement", "", null, job("final:s:grows", "supertonic-3/F1", { render: () => grown ? words(30) : "Short answer." }));
  grown = true;
  await finishSynthesis();
  assert.equal(growing?.state, "stopped");
  assert.equal(manager.speak(instance), null);
  assert.deepEqual(synthesized.map(entry => entry.text), [words(25), "Short answer."]);
});

test("the manager puts the speaker's call sign before every producer's line, after the budget and never twice", async t => {
  const names: Record<string, string> = { "session:s-1": "Finch", "resident:atlas": "Atlas" };
  const asked: string[] = [];
  const { manager, instance, synthesized, finishSynthesis } = harness(t, { callSign: speaker => {
    asked.push(speaker);
    return names[speaker] ?? null;
  } });
  const words = (n: number) => Array.from({ length: n }, (_, i) => "word" + String(i)).join(" ") + ".";
  const play = async (opened: ReturnType<typeof manager.open>) => {
    await finishSynthesis();
    if (opened?.state === "ready") manager.event(opened.id, instance, "ended", "finished");
    return opened;
  };
  const session = await play(manager.open("announcement", "", null, job("report:r-1", "supertonic-3/F1", { text: "I published “Build status” in your inbox." })));
  assert.equal(session?.text, "Finch: I published “Build status” in your inbox.");
  const resident = await play(manager.open("announcement", "", null, job("final:resident:atlas:req", "supertonic-3/M2",
    { speaker: "resident:atlas", priority: "interactive", text: "My reply is ready." })));
  assert.equal(resident?.text, "Atlas: My reply is ready.");
  // The agent's own 25 words fit; the name is added after the check and is not counted.
  const full = await play(manager.open("announcement", "", null, job("final:s:full", "supertonic-3/F1", { text: words(25) })));
  assert.equal(full?.text, "Finch: " + words(25));
  const over = await play(manager.open("announcement", "", null, job("final:s:over", "supertonic-3/F1", { text: words(26) })));
  assert.equal(over?.state, "stopped", "an over-budget line is still dropped, name or not");
  const already = await play(manager.open("announcement", "", null, job("start:s:already", "supertonic-3/F1", { text: "Finch here, on it." })));
  assert.equal(already?.text, "Finch here, on it.");
  const unnamed = await play(manager.open("announcement", "", null, job("report:r-2", "supertonic-3/F3", { speaker: "session:untitled", text: "I published a report in your inbox." })));
  assert.equal(unnamed?.text, "I published a report in your inbox.", "a speaker without a call sign gets none invented");
  assert.deepEqual(synthesized.map(entry => entry.text), [
    "Finch: I published “Build status” in your inbox.", "Atlas: My reply is ready.", "Finch: " + words(25),
    "Finch here, on it.", "I published a report in your inbox.",
  ]);
  assert.ok(asked.every(speaker => speaker in names || speaker === "session:untitled"), "the manager asks with the job's own speaker");
});

test("turning the call sign on or off applies from the next line and never stops a line already prepared or playing", async t => {
  let on = false;
  const { manager, instance, synthesized, finishSynthesis } = harness(t, { callSign: () => on ? "Finch" : null });
  const first = manager.open("announcement", "", null, job("question:q-1", "supertonic-3/F1", { text: "I need your answer in the inbox." }));
  await finishSynthesis();
  assert.equal(first?.state, "ready");
  on = true;
  manager.revalidate();
  manager.event(first!.id, instance, "started");
  manager.revalidate();
  assert.equal(first?.state, "speaking", "the prepared words stand");
  assert.equal(first?.text, "I need your answer in the inbox.");
  manager.event(first!.id, instance, "ended", "finished");
  // A change during synthesis rebuilds the line once, as any other policy change does.
  const second = manager.open("announcement", "", null, job("question:q-2", "supertonic-3/F1", { text: "I need your decisions in the inbox." }));
  on = false;
  await finishSynthesis();
  await finishSynthesis();
  assert.equal(second?.state, "ready");
  assert.equal(second?.text, "I need your decisions in the inbox.");
  assert.deepEqual(synthesized.map(entry => entry.text), [
    "I need your answer in the inbox.", "Finch: I need your decisions in the inbox.", "I need your decisions in the inbox.",
  ]);
});

test("work started and a direct answer reach synthesis with the session's call sign", async t => {
  const named = (sessionId: string) => (speaker: string) => speaker === `session:${sessionId}` ? "Finch" : null;
  const work = await deliveredWork(t, "named-work", { callSign: named("sdk:queued-final") });
  assert.equal(work.startWork(), true);
  const start = work.manager.live;
  assert.ok(start);
  await work.finishSynthesis();
  assert.equal(start.text, "Finch: I’m on it.");
  work.manager.event(start.id, work.instance, "ended", "finished");
  work.queueVerifiedFinal();
  const final = work.manager.live;
  assert.ok(final);
  await work.finishSynthesis();
  assert.equal(final.text, "Finch: A signing key is missing.");
  assert.deepEqual(work.synthesized.map(entry => entry.text), ["Finch: I’m on it.", "Finch: A signing key is missing."]);
});

test("a completion acknowledgment speaks the prefixed fallback line", async t => {
  const fallback = await deliveredWork(t, "named-fallback", { callSign: speaker => speaker === "session:sdk:queued-final" ? "Finch" : null });
  fallback.setVoiceConfig({ spokenReplies: { directAnswers: false } });
  fallback.queueVerifiedFinal();
  const final = fallback.manager.live;
  assert.ok(final);
  await fallback.finishSynthesis();
  assert.equal(final.text, "Finch: My reply is ready.");
});

test("a refused repeat with the waiting queue full evicts nothing", async t => {
  const { manager, finishSynthesis, instance } = harness(t);
  const done = manager.open("announcement", "", null, job("report:heard", "supertonic-3/F1"));
  await finishSynthesis();
  manager.event(done!.id, instance, "ended", "finished");
  const active = manager.open("announcement", "", null, job("report:active", "supertonic-3/F1"));
  const queued = [1, 2, 3].map(n => manager.open("announcement", "", null, job(`report:w${n}`, "supertonic-3/F1")));
  assert.ok(active && queued.every(Boolean));
  // The repeat was claimed earlier and has left the queue: the claim refuses it before any eviction.
  assert.equal(manager.open("announcement", "", null, job("report:heard", "supertonic-3/F1")), null);
  assert.deepEqual(queued.map(item => item?.state), ["preparing", "preparing", "preparing"]);
  // A genuinely new notice still takes the oldest waiting place.
  assert.ok(manager.open("announcement", "", null, job("report:new", "supertonic-3/F1")));
  assert.equal(queued[0]?.state, "stopped");
});

test("an announcement filed while playback is held waits with its claim, then plays on resume if still valid", async t => {
  let held = true;
  const { manager, synthesized, finishSynthesis, claims } = harness(t, { hold: () => held });
  let fresh = true;
  const waiting = manager.open("announcement", "", null, job("report:held", "supertonic-3/F3"));
  const stale = job("report:stale", "supertonic-3/F3", { valid: () => fresh });
  manager.open("announcement", "", null, stale);
  await finishSynthesis();
  assert.equal(waiting?.state, "preparing");
  assert.equal(synthesized.length, 0, "nothing is synthesized while the key is held");
  assert.ok(claims.admitted.has("report:held"), "its claim is kept, so release plays it rather than a duplicate");
  manager.resume();
  assert.equal(waiting?.state, "preparing", "still held: resume does nothing");
  held = false;
  manager.resume();
  await finishSynthesis();
  assert.equal(waiting?.state, "ready");
  assert.deepEqual(synthesized.map(entry => entry.text), ["Line for report:held."]);
  // A line that went stale while waiting is dropped when its turn comes, never played late.
  fresh = false;
  manager.event(waiting!.id, manager.live!.holder!, "ended", "finished");
  await finishSynthesis();
  assert.equal(manager.live, null);
  assert.equal(synthesized.length, 1);
});

test("a talk key pressed during synthesis keeps the notice waiting, unclaimed for handoff, and release plays it", async t => {
  let held = false;
  const { manager, synthesized, finishSynthesis, claims, instance } = harness(t, { hold: () => held });
  const notice = manager.open("announcement", "", null, job("report:mid", "supertonic-3/F4"));
  assert.equal(synthesized.length, 1, "synthesis started before the key went down");
  held = true;
  await finishSynthesis();
  assert.equal(notice?.state, "preparing", "not failed, not handed off");
  assert.deepEqual(claims.handed, []);
  assert.equal(manager.speak(instance), null);
  held = false;
  manager.resume();
  await finishSynthesis();
  assert.equal(notice?.state, "ready");
  assert.deepEqual(claims.handed, ["report:mid"], "handed off exactly once, after release");
});

test("only a line certainly never heard can be withdrawn", async t => {
  const { manager, instance, finishSynthesis } = harness(t);
  const waiting = manager.open("announcement", "", null, job("question:a", "supertonic-3/F1"));
  await finishSynthesis();
  assert.equal(waiting?.state, "ready");
  assert.equal(manager.withdrawUnplayed("question:a"), true, "ready but its audio never fetched");
  assert.deepEqual(manager.speak(instance), { id: waiting!.id, stop: true });
  assert.equal(manager.audio(waiting!.id, instance), undefined, "a withdrawn line's audio is never served");
  manager.event(waiting!.id, instance, "ended", "stopped");

  const fetched = manager.open("announcement", "", null, job("question:b", "supertonic-3/F1"));
  await finishSynthesis();
  assert.ok(manager.audio(fetched!.id, instance), "the listener fetched the audio");
  assert.equal(manager.withdrawUnplayed("question:b"), false, "it may have been heard");
  assert.equal(fetched?.state, "ready");
  assert.equal(manager.withdrawUnplayed("question:gone"), false, "nothing known is never treated as unheard");
});

test("no spoken line is handed over while dictation is open, and the wait is logged without words", async t => {
  let open = true;
  const { manager, synthesized, finishSynthesis, claims, instance } = harness(t, { dictation: () => ({ open, openCount: open ? 1 : 0, draining: 1 }) });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  const announcement = manager.open("announcement", "", null, job("report:dictating", "supertonic-3/F2"));
  await finishSynthesis();
  assert.equal(announcement?.state, "preparing", "an open hold or a released one still posting keeps the speaker free");
  assert.equal(synthesized.length, 0);
  assert.deepEqual(claims.handed, []);
  assert.equal(manager.speak(instance), null);
  open = false;
  manager.resume();
  await finishSynthesis();
  assert.equal(announcement?.state, "ready");
  assert.deepEqual(claims.handed, ["report:dictating"]);
  const waits = warnings.filter(line => line.startsWith("[voice] speech handoff waited"));
  assert.equal(waits.length, 1);
  assert.match(waits[0]!, /^\[voice\] speech handoff waited for dictation purpose=announcement waitedMs=\d+ dictationOpen=0 draining=1$/u);
  assert.equal(warnings.filter(line => line.startsWith("[voice] speech handed ")).length, 1, "and the handoff that followed is its own line");
});

test("an audition also waits for open dictation", async t => {
  let open = true;
  const { manager, finishSynthesis, instance } = harness(t, { dictation: () => ({ open, openCount: open ? 1 : 0, draining: 0 }) });
  t.mock.method(console, "warn", () => {});
  const audition = manager.open("audition", "Steve or Stephen?", null);
  await finishSynthesis();
  assert.equal(audition?.state, "preparing");
  assert.equal(manager.speak(instance), null);
  open = false;
  manager.resume();
  await finishSynthesis();
  assert.equal(audition?.state, "ready");
});

test("a talk-key press stops only the line holding the speaker; lines still waiting keep their place", async t => {
  const { manager, finishSynthesis, instance } = harness(t);
  const playing = manager.open("announcement", "", null, job("report:playing", "supertonic-3/F1"));
  await finishSynthesis();
  manager.event(playing!.id, instance, "started");
  const waiting = manager.open("announcement", "", null, job("report:waiting", "supertonic-3/F1"));
  assert.equal(manager.interruptForPress(), true);
  assert.deepEqual(manager.speak(instance), { id: playing!.id, stop: true });
  assert.equal(waiting?.state, "preparing");
  manager.event(playing!.id, instance, "ended", "stopped");
  assert.equal(manager.interruptForPress(), false, "nothing holds the speaker once the stop is confirmed");
});

test("a capture granted after a line ended is never dated inside it, even a few milliseconds early", async t => {
  const { manager, finishSynthesis, instance } = harness(t);
  const line = manager.open("announcement", "", null, job("report:interrupted", "supertonic-3/F1"));
  await finishSynthesis();
  manager.event(line!.id, instance, "started");
  // A frame dated inside the line, as clock skew dates the first frame of a press that interrupted it.
  const during = Date.now();
  while (Date.now() <= during + 5) await new Promise(resolve => setTimeout(resolve, 2));
  manager.event(line!.id, instance, "ended", "stopped");
  const ended = Date.now();
  assert.equal(manager.captureConflict(during, ended + 1), null, "the grant came after the line, so the microphone did too");
  assert.equal(manager.captureConflict(during), "while-speaking", "without a later grant the frame may be the line");
  assert.equal(manager.captureConflict(during, during - 50), "while-speaking", "a grant from before the line proves nothing");
});

test("a line handed over once the dictation wait expired says so in its log line", async t => {
  // The store reports open=false at its bound while the listener still counts open dictation.
  const { manager, finishSynthesis, claims } = harness(t, { dictation: () => ({ open: false, openCount: 1, draining: 2 }) });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  manager.open("announcement", "", null, job("report:expired", "supertonic-3/F2"));
  await finishSynthesis();
  assert.deepEqual(claims.handed, ["report:expired"]);
  assert.deepEqual(warnings.filter(line => line.startsWith("[voice] speech handoff waited")),
    ["[voice] speech handoff waited for dictation purpose=announcement waitedMs=0 dictationOpen=1 draining=2 waitExpired=true"]);
});

test("a line waiting out a push-to-talk message's countdown says so in its log line", async t => {
  let countdown = true;
  const { manager, finishSynthesis, claims } = harness(t, { dictation: () => ({ open: countdown, openCount: 0, draining: 1, countdown }) });
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(line); });
  manager.open("announcement", "", null, job("report:countdown", "supertonic-3/F2"));
  await finishSynthesis();
  assert.deepEqual(claims.handed, [], "no handoff while the message counts down");
  countdown = false;
  manager.resume();
  await finishSynthesis();
  assert.deepEqual(claims.handed, ["report:countdown"]);
  assert.match(warnings.filter(line => line.startsWith("[voice] speech handoff waited")).at(-1) ?? "",
    /^\[voice\] speech handoff waited for dictation purpose=announcement waitedMs=\d+ dictationOpen=0 draining=1$/u);
});

test("every admitted announcement settles exactly once with how it ended", async t => {
  const outcomes = new Map<string, string[]>();
  const settled = (key: string, overrides: Partial<AnnouncementJob> = {}) => job(key, "supertonic-3/F1", {
    settled: outcome => outcomes.set(key, [...outcomes.get(key) ?? [], outcome]), ...overrides });
  const { manager, instance, finishSynthesis, claims } = harness(t);
  const played = async (key: string, overrides: Partial<AnnouncementJob> = {}) => {
    const opened = manager.open("announcement", "", null, settled(key, overrides));
    assert.ok(opened);
    await finishSynthesis();
    return opened;
  };

  // The listener reports the end with no stop requested: the only `finished`.
  const finished = await played("finished");
  assert.equal(manager.event(finished.id, instance, "started"), "accepted");
  assert.equal(manager.event(finished.id, instance, "ended", "finished"), "accepted");
  // A stop requested during playback stays `stopped` even when the listener says it finished.
  const interrupted = await played("listener-stop");
  manager.event(interrupted.id, instance, "started");
  manager.stop(interrupted.id);
  manager.event(interrupted.id, instance, "ended", "finished");
  // The playback deadline.
  const late = await played("timed-out");
  manager.stop(late.id, "timed-out");
  manager.event(late.id, instance, "ended", "stopped");
  // The claim owner refuses the handoff.
  claims.refuseHandoff.add("refused-handoff");
  await played("refused-handoff");
  // Stopped while still preparing, before any handoff.
  const early = manager.open("announcement", "", null, settled("stop-before-handoff"))!;
  manager.stop(early.id);
  await finishSynthesis();
  // Withdrawn unplayed, and retired by a policy recheck.
  const withdrawn = await played("withdrawn");
  assert.equal(manager.withdrawUnplayed("withdrawn"), true);
  manager.event(withdrawn.id, instance, "ended", "stopped");
  // A policy recheck retires a handed-off line as a stop, since the listener may be playing it,
  // and a line still waiting for synthesis as a drop.
  let valid = true;
  const retired = await played("revalidated-handed-off", { valid: () => valid });
  const waiting = manager.open("announcement", "", null, settled("revalidated-waiting", { valid: () => valid }))!;
  valid = false;
  manager.revalidate();
  manager.event(retired.id, instance, "ended", "stopped");
  assert.equal(waiting.state, "stopped");
  await finishSynthesis();
  // A refused admission (the key is already claimed) is never told: the producer owns that.
  assert.equal(manager.open("announcement", "", null, settled("finished")), null);
  // A listener that reports twice cannot settle twice.
  assert.equal(manager.event(finished.id, instance, "ended", "finished"), "not_holder");

  assert.deepEqual(Object.fromEntries(outcomes), {
    "finished": ["finished"], "listener-stop": ["stopped"], "timed-out": ["timed-out"], "refused-handoff": ["stopped"],
    "stop-before-handoff": ["stopped"], "withdrawn": ["dropped"], "revalidated-handed-off": ["stopped"],
    "revalidated-waiting": ["dropped"],
  });
});

test("synthesis failure, eviction under queue pressure and disposal settle their announcements", async t => {
  const outcomes: Array<[string, string]> = [];
  const settled = (key: string) => job(key, "supertonic-3/F1", { settled: outcome => outcomes.push([key, outcome]) });
  const failing = harness(t, { failFirst: 2 });
  failing.manager.open("announcement", "", null, settled("failed"));
  await flush();
  assert.deepEqual(outcomes, [["failed", "failed"]]);

  outcomes.length = 0;
  const { manager, finishSynthesis } = harness(t);
  // The active line keeps its place; the oldest of the waiting background lines is dropped.
  for (const key of ["active", "waiting-1", "waiting-2", "waiting-3", "waiting-4"]) assert.ok(manager.open("announcement", "", null, settled(key)));
  assert.deepEqual(outcomes, [["waiting-1", "dropped"]]);
  await finishSynthesis();
  // A settled callback that throws cannot break the manager.
  assert.ok(manager.open("announcement", "", null, job("throws", "supertonic-3/F1", { settled: () => { throw new Error("producer"); } })));
  manager.dispose();
  assert.deepEqual(outcomes.map(([key, outcome]) => key + ":" + outcome).sort(),
    ["active:stopped", "waiting-1:dropped", "waiting-2:dropped", "waiting-3:dropped", "waiting-4:dropped"],
    "disposing a handed-off line is a stop; lines never handed off are drops");
});

// ---- voice replies in the inbox (`voice-inbox-replies`) ----

test("a tail is said after the budget-checked line and the call sign before it, never counted against the line", async t => {
  const { manager, synthesized, finishSynthesis } = harness(t, { callSign: () => "Finch" });
  const words = Array.from({ length: 25 }, (_, i) => "word" + i).join(" ") + ".";
  const opened = manager.open("announcement", "", null, job("final:session:s-1:tail", SPEAKER_VOICE_IDS[0]!, {
    text: words, tail: () => "More is in your inbox." }));
  assert.ok(opened);
  await finishSynthesis();
  assert.equal(synthesized.at(-1)?.text, "Finch: " + words + " More is in your inbox.");
  assert.equal(opened.state, "ready", "a line at the budget still speaks with its tail");
});

test("Play's reply purpose speaks in the Reply's own voice, takes no announcement claim, and plays again", async t => {
  const { manager, instance, synthesized, finishSynthesis, claims } = harness(t);
  const voiceId = SPEAKER_VOICE_IDS[3]!;
  const reply = () => job("reply:req-1", voiceId, { priority: "interactive", text: "CI passed on the branch." });
  for (let round = 0; round < 2; round++) {
    const opened = manager.open("reply", "", "req-1", reply());
    assert.ok(opened, "repeatable: round " + round);
    assert.equal(manager.open("reply", "", "req-1", reply()), null, "one press cannot queue the same Reply twice");
    await finishSynthesis();
    assert.equal(opened.cardId, "req-1");
    assert.deepEqual(opened.voice, { engine: "neural", id: voiceId });
    assert.equal(opened.state, "ready");
    manager.event(opened.id, instance, "started");
    manager.event(opened.id, instance, "ended", "finished");
  }
  assert.equal(synthesized.filter(entry => entry.text === "CI passed on the branch.").length, 2);
  assert.equal(claims.admitted.size, 0, "no claim admitted");
  assert.deepEqual(claims.handed, [], "no handoff recorded in the claims ledger");
});

test("a start the listener reported only in its end receipt is logged as heard, once, ahead of the outcome", async t => {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  t.after(() => { console.warn = original; });
  const { manager, instance, finishSynthesis } = harness(t);
  const recovered: Array<number | undefined> = [];
  const line = job("question:recovered-start", SPEAKER_VOICE_IDS[0]!, { playbackStarted: (_id, startedUs) => recovered.push(startedUs) });
  const opened = manager.open("announcement", "", null, line)!;
  await finishSynthesis();
  assert.ok(manager.audio(opened.id, instance), "the listener fetched the audio");
  // The start event never reached the daemon; the end receipt carries the start the listener recorded.
  assert.equal(manager.event(opened.id, instance, "ended", "finished", false, undefined,
    { finished: () => ({ endedUs: 4_500_000, recoveredStartUs: 1_000_000 }) }), "accepted");
  Object.assign(console, { warn: original });
  assert.deepEqual(recovered, [1_000_000], "the producer still receives the recovered start");
  const speech = lines.filter(entry => entry.startsWith("[voice] speech "));
  assert.deepEqual(speech.map(entry => entry.split(" ")[2]), ["handed", "started", "playback"], speech.join("\n"));
  const job_ = (entry: string) => entry.match(/ job=([0-9a-f-]{36})$/u)![1];
  assert.equal(job_(speech[0]!), job_(speech[1]!));
  assert.equal(job_(speech[1]!), job_(speech[2]!));
  assert.match(speech[2]!, /outcome=finished cause=- handedOff=yes heard=yes sinceStartMs=3500 /u,
    "the interval is the one the receipt records between the recovered start and the end, not the daemon's clock");
});

test("the stop causes the log can carry are exactly the ones the voice guide lists", () => {
  const guide = readFileSync(join(import.meta.dirname, "..", "docs", "voice.md"), "utf8");
  const sentence = guide.match(/`cause` says why the daemon ended it \(([^)]*)\)/u);
  assert.ok(sentence, "the guide lists the causes after 'cause says why the daemon ended it'");
  const listed = [...sentence[1]!.matchAll(/`([a-z-]+)`/gu)].map(match => match[1]!).sort();
  assert.deepEqual(listed, [...SPEECH_STOP_CAUSES].sort());
});

test("a line handed to the listener is logged at the handoff, before any start or outcome", async t => {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  t.after(() => { console.warn = original; });
  const { manager, finishSynthesis } = harness(t);
  const announcement = manager.open("announcement", "", null, job("question:handoff-log", SPEAKER_VOICE_IDS[0]!))!;
  await finishSynthesis();
  Object.assign(console, { warn: original });
  assert.equal(announcement.state, "ready", "the line is handed to the listener");

  // Nothing has been fetched, started or ended: the handoff is already in the log.
  const speech = lines.filter(line => line.startsWith("[voice] speech "));
  assert.equal(speech.length, 1, speech.join("\n"));
  assert.match(speech[0]!, /^\[voice\] speech handed purpose=announcement part=1\/1 voice=\S+ durationMs=\d+ textChars=\d+ nameChars=0 kind=\w+ speaker=session:s-1 call=no job=[0-9a-f-]{36}$/u);
  assert.ok(speech[0]!.endsWith(" job=" + announcement.id));
});

test("a recovered start that does not precede the end receipt reports the elapsed time as unknown", async t => {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  t.after(() => { console.warn = original; });
  const { manager, instance, finishSynthesis } = harness(t);
  const opened = manager.open("announcement", "", null, job("question:unordered-recovery", SPEAKER_VOICE_IDS[0]!))!;
  await finishSynthesis();
  assert.ok(manager.audio(opened.id, instance));
  manager.event(opened.id, instance, "ended", "finished", false, undefined, { finished: () => ({ endedUs: 1_000_000, recoveredStartUs: 2_000_000 }) });
  Object.assign(console, { warn: original });
  const playback = lines.find(line => line.startsWith("[voice] speech playback "))!;
  assert.match(playback, /heard=yes sinceStartMs=- /u, playback);
});

/** The playback line for one job, with the log captured around `run`. */
async function playbackLine(t: test.TestContext, run: () => Promise<string> | string): Promise<string> {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try { await run(); } finally { console.warn = original; }
  const playback = lines.filter(line => line.startsWith("[voice] speech playback "));
  assert.equal(playback.length, 1, lines.join("\n"));
  void t;
  return playback[0]!;
}

test("the playback line tells a synthesis failure, a listener failure, a start that timed out and a line dropped before handoff apart", async t => {
  const voice = SPEAKER_VOICE_IDS[0]!;

  // Synthesis fails on every attempt: the line was never handed over, never started.
  const synthesis = await playbackLine(t, async () => {
    const { manager } = harness(t, { failFirst: 5 });
    manager.open("announcement", "", null, job("question:synthesis-fails", voice));
    await flush();
    return "";
  });
  assert.match(synthesis, /outcome=failed cause=- handedOff=no heard=no sinceStartMs=0 /u, synthesis);

  // The listener starts the line and then reports it failed: handed over and heard.
  const listener = await playbackLine(t, async () => {
    const { manager, instance, finishSynthesis } = harness(t);
    const opened = manager.open("announcement", "", null, job("question:listener-fails", voice))!;
    await finishSynthesis();
    assert.ok(manager.audio(opened.id, instance));
    manager.event(opened.id, instance, "started");
    manager.event(opened.id, instance, "ended", "failed");
    return "";
  });
  assert.match(listener, /outcome=failed cause=- handedOff=yes heard=yes /u, listener);

  // Handed over, but the listener never reports a start within its limit: timed out, handed and not heard.
  const timedOut = await playbackLine(t, async () => {
    let clock = 1_000;
    const { manager, instance, finishSynthesis } = harness(t, { now: () => clock });
    const opened = manager.open("announcement", "", null, job("question:start-times-out", voice))!;
    await finishSynthesis();
    clock += VOICE_SPEECH_START_LIMIT_MS + 1;
    manager.audio(opened.id, instance);
    manager.event(opened.id, instance, "ended", "stopped");
    return "";
  });
  assert.match(timedOut, /outcome=timed-out cause=- handedOff=yes heard=no sinceStartMs=0 /u, timedOut);

  // Invalid before it was handed over: dropped, with the reason, never handed and never heard.
  const dropped = await playbackLine(t, async () => {
    const { manager, finishSynthesis } = harness(t);
    let valid = true;
    manager.open("announcement", "", null, job("question:dropped", voice, { valid: () => valid }));
    valid = false;
    manager.revalidate();
    await finishSynthesis();
    return "";
  });
  assert.match(dropped, /outcome=dropped cause=no-longer-valid handedOff=no heard=no /u, dropped);
});


test("a start recovered from the end receipt is marked, keeps the receipt's start time, and reports the call state at the receipt", async t => {
  const lines: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  t.after(() => { console.warn = original; });
  let call = true;
  const { manager, instance, finishSynthesis } = harness(t, { callDetected: () => call });
  const opened = manager.open("announcement", "", null, job("question:recovered-during-call", SPEAKER_VOICE_IDS[0]!))!;
  await finishSynthesis();
  assert.ok(manager.audio(opened.id, instance));
  // The line started during the call and the start report was lost; the call clears before the end receipt arrives.
  call = false;
  manager.event(opened.id, instance, "ended", "finished", false, undefined, { finished: () => ({ endedUs: 4_500_000, recoveredStartUs: 1_000_000 }) });
  Object.assign(console, { warn: original });
  const started = lines.find(line => line.startsWith("[voice] speech started "))!;
  assert.match(started, / recovered=yes startUs=1000000 callAtReceipt=no job=/u, started);
  assert.ok(!/ call=/u.test(started), "a recovered start does not claim the call state at the start: " + started);
  // A live start still reports call= as before.
  const handed = lines.find(line => line.startsWith("[voice] speech handed "))!;
  assert.match(handed, / call=yes job=/u);
});

test("queued replies waiting behind a >180 s dictation hold survive past 120 s and 180 s, stay bounded by dictationWaitMs(), and preserve unspoken and call-hold invariants", async t => {
  const { randomUUID } = await import("node:crypto");
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
  const { VoiceStateStore } = await import("../src/server/voice/state.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { InboxAnnouncer } = await import("../src/server/voice/announcements.ts");
  const { speakerStore } = await import("../src/server/voice/speakers.ts");
  const { Registry } = await import("../src/server/registry.ts");
  const { createPendingTurn, claimNextPendingTurn, openDb, retireDeliveredPendingTurnKey } = await import("../src/server/db.ts");
  const { bindWrittenReply, stageWrittenReply } = await import("../src/server/voice/direct-answer-records.ts");
  const { admitWrittenAnswer } = await import("../src/server/voice/direct-answer-playback.ts");
  const { ReplyManager } = await import("../src/server/voice-replies.ts");
  const { toMessage } = await import("../src/server/harness/claude/transcript.ts");
  const { VOICE_CONFIG_DEFAULTS, VOICE_DICTATION_HANDOFF_GRACE_MS, VOICE_FLAG, VOICE_LOCAL_HOLDS_FLAG, VOICE_MAX_HOLD_MS, VOICE_MODEL_STATE_NONE } = await import("../src/shared/voice.ts");
  const { ANNOUNCEMENT_FRESH_MS, VOICE_SPOKEN_REPLIES_FLAG } = await import("../src/shared/voice-announcements.ts");
  const { VOICE_SPEECH_NEURAL_VOICES } = await import("../src/shared/voice-models.ts");
  const { VOICE_INBOX_REPLIES_FLAG } = await import("../src/shared/voice-replies.ts");
  const { FOCUSED_INBOX_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");

  const home = tempDir("speech-long-dictation-hold-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const speechDirectory = join(home, "voice");
  mkdirSync(speechDirectory);

  const flags = [VOICE_FLAG, VOICE_LOCAL_HOLDS_FLAG, VOICE_SPOKEN_REPLIES_FLAG, VOICE_INBOX_REPLIES_FLAG, FOCUSED_INBOX_FLAG_ID] as const;
  for (const id of flags) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  const beforeConfig = getVoiceConfig();
  t.after(() => setVoiceConfig(beforeConfig));
  setVoiceConfig({
    listeningMode: "push-to-talk",
    muted: false,
    speech: { playback: true, voice: { engine: "neural", id: SPEAKER_VOICE_IDS[0]! } },
    spokenReplies: {
      directAnswers: true,
      completionAcknowledgment: true,
      inboxQuestions: true,
      reports: true,
      replyFiling: "unspoken",
      replyScope: "voice",
      muteDuringCalls: true,
      holdDuringCalls: true,
    },
  });
  openDb().exec("DELETE FROM voice_replies; DELETE FROM reply_mutes; DELETE FROM voice_announcements");

  let wallNow = Date.now();
  let monoNow = 1_000_000;
  t.mock.method(Date, "now", () => wallNow);
  t.mock.method(performance, "now", () => monoNow);
  const storeTimers: Array<{ fn: () => void; at: number }> = [];
  const replyTimers: Array<{ fn: () => void; at: number; cleared: boolean }> = [];
  const synthesized: string[] = [];
  let nextSynthDurationMs = 400;
  const store = new VoiceStateStore({
    speechDirectory,
    now: () => monoNow,
    wallNow: () => wallNow,
    hostNowUs: () => monoNow * 1000,
    enabled: id => (flags as readonly string[]).includes(id),
    config: () => getVoiceConfig(),
    announcementClaims: { admit: () => true, handOff: () => true, handedOff: () => false, inheritHandoff: () => {} },
    setTimer: (fn, ms) => { const entry = { fn, at: monoNow + ms }; storeTimers.push(entry); return entry; },
    clearTimer: handle => { const i = storeTimers.indexOf(handle as (typeof storeTimers)[number]); if (i >= 0) storeTimers.splice(i, 1); },
    speechBackend: {
      model: () => ({ ...VOICE_MODEL_STATE_NONE, status: "ready" }),
      neural: () => VOICE_SPEECH_NEURAL_VOICES,
      synthesizer: {
        warm() {},
        stop() {},
        synthesize: async (text) => {
          synthesized.push(text);
          return { durationMs: nextSynthDurationMs, wav: new Uint8Array([82, 73, 70, 70]) };
        },
      },
    },
  });
  t.after(() => store.reset());

  const { instance, proof } = fixtureVoiceSupervisor();
  store.speech.supervised(instance, "started", proof("started"));
  const listenerId = randomUUID();
  const hello = () => assert.ok(store.acceptHello(listenerId, {
    backend: "fluidaudio", version: "4.3", configurableCapture: true, devices: [], modelLoaded: true,
    microphone: "granted", speech: { audio: true, systemVoices: [] },
  }, instance).ok);
  hello();
  assert.equal(store.dictationWaitMs(), VOICE_MAX_HOLD_MS + VOICE_DICTATION_HANDOFF_GRACE_MS, "hold limit plus 30 s grace");
  const report = (patch: Partial<import("../src/shared/voice.ts").VoiceShellReport> = {}) => {
    store.acceptShellReport({
      capabilities: { hotkey: { available: true, reason: null } },
      microphone: null, callActive: false, pushToTalk: false, hotkeyError: null,
      registeredHotkey: VOICE_CONFIG_DEFAULTS.hotkey, reportedAtHostUs: monoNow * 1000,
      pushToTalkSession: store.state().pushToTalkSession, ...patch,
    });
  };
  report();

  // Route `admitWrittenAnswer`'s singleton lookups to our fake-clock store.
  t.mock.getter(voiceStateStore, "speech", () => store.speech);
  t.mock.method(voiceStateStore, "speakerUnavailable", (voiceId: string, state?: unknown, queueDuringTalk?: boolean) =>
    store.speakerUnavailable(voiceId, state as undefined, queueDuringTalk));
  t.mock.method(voiceStateStore, "speechParts", () => store.speechParts());

  const registry = new Registry();
  const sessionId = "sdk:long-hold-agent";
  registry.registerSdkSession({ id: sessionId, name: "Finch", cwd: "/test", agent: "claude", agentSessionId: "long-hold-agent" });
  const identity = registry.operatorReplyIdentity(sessionId)!;
  const replies = new ReplyManager(registry, {
    now: () => wallNow,
    timers: {
      set: (fn, ms) => { const entry = { fn, at: wallNow + ms, cleared: false }; replyTimers.push(entry); return entry; },
      clear: handle => { (handle as (typeof replyTimers)[number]).cleared = true; },
    },
    speech: () => ({ open: (...args: Parameters<typeof store.speech.open>) => store.speech.open(...(args as [never, never, never, never])) }),
    speakerUnavailable: () => null,
    callHolds: () => store.callHolds,
  });
  t.after(() => replies.stop());

  const pendingReviews = new Map<string, import("../src/shared/types.ts").ReviewItem>();
  const announcer = new InboxAnnouncer({
    registry: {
      getSession: id => registry.getSession(id),
      getTask: () => undefined,
      getReview: id => pendingReviews.get(id),
      listResidentRuns: () => [],
      reportsToRead: () => [],
      listReportMutes: () => [],
    },
    speakers: speakerStore,
    claims: { handedOff: () => false, inheritHandoff: () => {} },
    speech: () => store.speech,
    enabled: id => (flags as readonly string[]).includes(id),
    config: () => getVoiceConfig(),
    now: () => wallNow,
  });

  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
  const advance = async (ms: number, keepHold?: { pressUs: number }) => {
    for (let left = ms; left > 0;) {
      const step = Math.min(left, 10_000);
      left -= step;
      monoNow += step;
      wallNow += step;
      hello();
      if (keepHold) report({ pushToTalk: true, pushToTalkPressedAtHostUs: keepHold.pressUs });
      else report();
      for (let due = storeTimers.find(entry => entry.at <= monoNow); due; due = storeTimers.find(entry => entry.at <= monoNow)) {
        storeTimers.splice(storeTimers.indexOf(due), 1);
        due.fn();
      }
      for (const timer of replyTimers.slice()) {
        if (!timer.cleared && timer.at <= wallNow) {
          timer.cleared = true;
          timer.fn();
        }
      }
      await settle();
    }
  };

  // Start a 210-second (3.5-minute) push-to-talk hold.
  const armed = store.directiveFor(instance);
  assert.ok(armed.localHold);
  store.directiveServed(listenerId, armed);
  monoNow += 10; wallNow += 10;
  const pressUs = monoNow * 1000;
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: pressUs });
  store.noteDictation(listenerId, "1", "1");

  // Queue BOTH a verified direct answer (covers: true, replyFiling: unspoken) AND an inbox question announcement.
  const reqId = "long-hold-direct";
  createPendingTurn({ noteKey: sessionId, id: reqId, text: "Did CI pass?", now: wallNow,
    operatorTarget: { sessionId, answerPolicy: "questions" } });
  const turn = claimNextPendingTurn(sessionId, wallNow)!;
  retireDeliveredPendingTurnKey(reqId, turn.revision, wallNow, null, sessionId, identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(reqId);
  const takeaway = "CI passed on the branch.";
  const receipt = stageWrittenReply(sessionId, identity, { requestId: reqId, kind: "information", final: true, takeaway, covers: true })?.receipt;
  assert.ok(receipt);
  replies.stage(sessionId, reqId, { takeaway, covers: true });
  const msg = toMessage({ type: "assistant", uuid: `${reqId}-final`, message: { role: "assistant", stop_reason: "end_turn",
    content: `${takeaway}\n\n[mission-control:final receipt=${receipt}]` } })!;
  assert.equal(bindWrittenReply(identity, msg), reqId);
  admitWrittenAnswer(registry, sessionId, reqId, "receipt", { recordId: `${reqId}-final`, text: takeaway }, replies);

  const review: import("../src/shared/types.ts").ReviewItem = {
    id: "q-long-hold", sessionId, kind: "input", title: "Deploy staging?", body: "", status: "pending",
    response: null, createdAt: wallNow, resolvedAt: null, decisions: [],
  };
  pendingReviews.set(review.id, review);
  announcer.questionFiled(review, []);
  await settle();
  assert.equal(store.speech.live?.state, "preparing", "direct answer defers while holding the talk key");

  // Hold for 210 seconds (> 120 s ANNOUNCEMENT_FRESH_MS AND > 180 s VoiceReplies base outcome_deadline).
  await advance(210_000, { pressUs });
  assert.equal(store.speech.live?.state, "preparing", "queued reply survives past 120 s and 180 s during active dictation");
  assert.equal(replies.list().length, 0, "ReplyManager must not prematurely file deadline-expired during active dictation");
  assert.equal(
    (openDb().prepare("SELECT state FROM voice_replies WHERE request_id = ?").get(reqId) as { state: string } | undefined)?.state,
    "awaiting-outcome",
    "reply row stays awaiting-outcome throughout the 210 s hold",
  );

  // Release the hold, settle dictation, and verify the 700 ms post-dictation grace before handoff.
  monoNow += 10; wallNow += 10;
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: monoNow * 1000 });
  store.settlePendingRelease(`${armed.localHold.grant}:${pressUs}`);
  store.noteDictation(listenerId, "0", "2");
  await settle();
  assert.equal(store.speech.live?.state, "preparing", "queued reply waits through post-dictation grace after release");
  await advance(700);

  const directJob = store.speech.live;
  assert.equal(directJob?.state, "ready", "direct answer hands off cleanly after a 210 s hold");
  assert.equal(directJob?.text, takeaway, "direct answer keeps its actual takeaway instead of degrading to a generic cue");
  assert.equal(store.speech.event(directJob!.id, instance, "started"), "accepted");
  assert.equal(store.speech.event(directJob!.id, instance, "ended", "finished"), "accepted");
  await settle();

  // Verified complete playback under `unspoken` suppresses filing cleanly (no duplicate written Reply).
  assert.equal(replies.list().length, 0, "unspoken suppresses written Reply after complete post-hold playback");
  assert.equal(openDb().prepare("SELECT state FROM voice_replies WHERE request_id = ?").get(reqId), undefined);

  // The queued inbox question announcement behind it ALSO survived and now hands off.
  const inboxJob = store.speech.live;
  assert.equal(inboxJob?.state, "ready", "queued inbox announcement also survived the 210 s hold");
  assert.match(inboxJob?.text ?? "", /Deploy staging/u);
  assert.equal(store.speech.event(inboxJob!.id, instance, "ended", "finished"), "accepted");
  await settle();

  // Credit is strictly bounded by dictationWaitMs(): waiting beyond dictationWaitMs() + ANNOUNCEMENT_FRESH_MS expires.
  const maxCredit = store.dictationWaitMs();
  const armedCap = store.directiveFor(instance);
  assert.ok(armedCap.localHold);
  store.directiveServed(listenerId, armedCap);
  monoNow += 10; wallNow += 10;
  let capPressUs = monoNow * 1000;
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: capPressUs });
  store.noteDictation(listenerId, "1", "3");
  const reviewCapped: import("../src/shared/types.ts").ReviewItem = {
    id: "q-capped-hold", sessionId, kind: "input", title: "Ship release?", body: "", status: "pending",
    response: null, createdAt: wallNow, resolvedAt: null, decisions: [],
  };
  pendingReviews.set(reviewCapped.id, reviewCapped);
  announcer.questionFiled(reviewCapped, []);
  await settle();
  assert.equal(store.speech.live?.state, "preparing");
  // Hold #1 (240 s) + Hold #2 (240 s) = 480 s > maxCredit (360 s) + ANNOUNCEMENT_FRESH_MS (120 s) -> must expire!
  await advance(240_000, { pressUs: capPressUs });
  assert.equal(store.speech.live?.state, "preparing", "still within bounded credit at 240 s");
  monoNow += 10; wallNow += 10;
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: monoNow * 1000 });
  store.settlePendingRelease(`${armedCap.localHold.grant}:${capPressUs}`);
  store.noteDictation(listenerId, "0", "4");
  monoNow += 100; wallNow += 100;
  capPressUs = monoNow * 1000;
  report({ pushToTalk: true, pushToTalkPressedAtHostUs: capPressUs });
  store.noteDictation(listenerId, "1", "5");
  await advance(maxCredit + ANNOUNCEMENT_FRESH_MS - 240_000 + 1_000, { pressUs: capPressUs });
  assert.equal(store.speech.live, null, "dictation credit is strictly capped at dictationWaitMs() so expired items drop");
  monoNow += 10; wallNow += 10;
  report({ pushToTalk: false, pushToTalkReleasedAtHostUs: monoNow * 1000 });
  store.settlePendingRelease(`${armedCap.localHold.grant}:${capPressUs}`);
  store.noteDictation(listenerId, "0", "6");
  await advance(700);

  // Without dictation, a reply still expires cleanly at ANNOUNCEMENT_FRESH_MS (120 s) and files under `unspoken`.
  const noDictId = "no-dictation-expiry";
  createPendingTurn({ noteKey: sessionId, id: noDictId, text: "Status?", now: wallNow,
    operatorTarget: { sessionId, answerPolicy: "questions" } });
  const turn2 = claimNextPendingTurn(sessionId, wallNow)!;
  retireDeliveredPendingTurnKey(noDictId, turn2.revision, wallNow, null, sessionId, identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(noDictId);
  const receipt2 = stageWrittenReply(sessionId, identity, { requestId: noDictId, kind: "information", final: true, takeaway: "All green.", covers: true })?.receipt;
  assert.ok(receipt2);
  replies.stage(sessionId, noDictId, { takeaway: "All green.", covers: true });
  // Hold the speaker with a long playing line so the new reply waits WITHOUT active dictation.
  nextSynthDurationMs = 200_000;
  const blocker = store.speech.open("audition", "Blocking line.", null)!;
  await settle();
  nextSynthDurationMs = 400;
  assert.equal(blocker.state, "ready");
  assert.equal(store.speech.event(blocker.id, instance, "started"), "accepted");
  const msg2 = toMessage({ type: "assistant", uuid: `${noDictId}-final`, message: { role: "assistant", stop_reason: "end_turn",
    content: `All green.\n\n[mission-control:final receipt=${receipt2}]` } })!;
  assert.equal(bindWrittenReply(identity, msg2), noDictId);
  admitWrittenAnswer(registry, sessionId, noDictId, "receipt", { recordId: `${noDictId}-final`, text: "All green." }, replies);
  await advance(ANNOUNCEMENT_FRESH_MS + 1_000);
  // Without dictation credit, revalidation drops it at 120 s and `unspoken` files the written fallback!
  assert.equal(replies.get(noDictId)?.deliveryReason, "not-admitted", "non-dictation wait still expires at 120 s and falls back to written Reply");
  assert.equal(store.callHolds.summary().unread, 0, "dictation deferral never spills into the call-hold queue");
  assert.equal(store.speech.event(blocker.id, instance, "ended", "finished"), "accepted");
  await settle();

  // Call-hold behavior and Focused Inbox proof/fallback invariants remain unchanged when a call starts.
  const callId = "call-hold-invariant";
  createPendingTurn({ noteKey: sessionId, id: callId, text: "Deploy status?", now: wallNow,
    operatorTarget: { sessionId, answerPolicy: "questions" } });
  const turn3 = claimNextPendingTurn(sessionId, wallNow)!;
  retireDeliveredPendingTurnKey(callId, turn3.revision, wallNow, null, sessionId, identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(callId);
  const receipt3 = stageWrittenReply(sessionId, identity, { requestId: callId, kind: "information", final: true, takeaway: "Deploy finished.", covers: true })?.receipt;
  assert.ok(receipt3);
  replies.stage(sessionId, callId, { takeaway: "Deploy finished.", covers: true });
  monoNow += 10; wallNow += 10;
  report({ callActive: true });
  const msg3 = toMessage({ type: "assistant", uuid: `${callId}-final`, message: { role: "assistant", stop_reason: "end_turn",
    content: `Deploy finished.\n\n[mission-control:final receipt=${receipt3}]` } })!;
  assert.equal(bindWrittenReply(identity, msg3), callId);
  admitWrittenAnswer(registry, sessionId, callId, "receipt", { recordId: `${callId}-final`, text: "Deploy finished." }, replies);
  await settle();
  assert.equal(store.callHolds.summary().unread, 1, "active call diverts spoken reply to call-hold queue unchanged");
  assert.equal(replies.get(callId)?.deliveryReason, "held-during-call", "Focused Inbox call-hold filing invariant unchanged");
});
