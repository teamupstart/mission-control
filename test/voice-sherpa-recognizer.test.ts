import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { ensureToken } from "../src/server/auth.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { voiceStateStore } from "../src/server/voice/state.ts";
import { voiceModelManager } from "../src/server/voice/models.ts";
import { setVoiceConfig } from "../src/server/voice/config.ts";
import { registerVoiceRoutes, registerVoiceUtteranceRoutes } from "../src/server/voice/routes.ts";
import { VOICE_CAPTURE_START_HEADER, VoiceFormCoverageSchema, VoiceShellReportSchema } from "../src/shared/voice.ts";
import { VOICE_TEST_MODEL } from "../src/shared/voice-models.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "../src/shared/voice-custom-words.ts";
import { VoiceUtteranceSchema, type VoiceUtterance } from "../src/shared/voice-routing.ts";
import { stateDir, tokenPath } from "../src/shared/harness-runtime.mjs";
import { voiceTestModel } from "./helpers/voice-test-model.ts";
import { voiceHostTimeUs } from "../src/server/voice/host-clock.ts";
import type { FormCaptureUpdate } from "../src/server/voice/form-capture.ts";
import { ListenerClient } from "../src/voice-listener/client.ts";
import { playRecording } from "../src/voice-listener/playback.ts";
import { WINDOW } from "../src/voice-listener/segments.ts";
import { tempDirAsync } from "./temp-root.mjs";

const run = promisify(execFile);
test("the published sherpa addon transcribes a recording through the listener and daemon", async t => {
  const required = process.env.MISSION_VOICE_RECOGNIZER_JOB !== undefined;
  const model = await voiceTestModel(required);
  if (model === null) {
    assert.ok(!required, "The dedicated Linux recognizer job requires a verified model");
    t.skip("Pinned recognizer model is absent from the offline unit-test cache");
    return;
  }
  const cwd = await tempDirAsync("voice-listener-checkout-");
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await run(process.execPath, ["scripts/build-voice-sherpa.mjs", join(cwd, "dist")]);
  const manifests = join(cwd, "models.json");
  await writeFile(manifests, JSON.stringify({ "sherpa-onnx": VOICE_TEST_MODEL }));
  const originalManifest = process.env.MISSION_VOICE_MODEL_MANIFEST;
  t.after(() => {
    if (originalManifest === undefined) delete process.env.MISSION_VOICE_MODEL_MANIFEST;
    else process.env.MISSION_VOICE_MODEL_MANIFEST = originalManifest;
  });
  process.env.MISSION_VOICE_MODEL_MANIFEST = manifests;
  const installed = join(stateDir(), "voice", "models", "sherpa-onnx");
  await mkdir(installed, { recursive: true });
  await symlink(model, join(installed, VOICE_TEST_MODEL.revision), "dir");
  ensureToken();
  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
  setVoiceConfig({ muted: false, backend: "sherpa-onnx", cancelWindow: { enabled: false } });
  voiceModelManager.sync();
  await voiceModelManager.idle();
  assert.equal(voiceModelManager.state().status, "ready");
  voiceStateStore.useRoster(() => [{ key: "resident:steve", name: "Steve", kind: "resident", state: "running",
    sessionId: "sdk:steve", taskId: "task-steve", role: "", colorId: null, agent: "codex" }]);
  t.after(() => voiceStateStore.useRoster(null));
  const app = new Hono();
  const captures: VoiceUtterance[] = [];
  let posts = 0;
  const readings: { phase: string; posts: number; final: boolean; text: string }[] = [];
  app.use("/voice/listener/transcript", async (c, next) => {
    const sample = await c.req.raw.clone().json();
    await next();
    if ((await c.res.clone().json()).accepted) {
      const preview = voiceStateStore.state().transcript;
      if (preview) readings.push({ phase: preview.phase, posts, final: sample.final === true, text: preview.text });
    }
  });
  let hellos = 0;
  let acceptedAfterRelease = false;
  let onDirectivePoll: (() => void) | undefined;
  const vocabularies: unknown[] = [];
  app.use("/voice/listener/directive", async (c, next) => {
    onDirectivePoll?.();
    await next();
    if (c.res.ok) {
      const { vocabulary } = await c.res.clone().json();
      if (vocabulary) vocabularies.push(vocabulary);
    }
  });
  let onAcceptedCapture: (() => void) | undefined;
  let onCaptureResult: ((revision: string | undefined, accepted: boolean, response: Response) => void) | undefined;
  let lastHello: { boostsVocabulary?: boolean } | undefined;
  app.use("/voice/listener/hello", async (c, next) => {
    hellos++;
    lastHello = await c.req.raw.clone().json();
    await next();
  });
  app.use("/voice/utterances", async (c, next) => {
    posts++;
    const payload = await c.req.raw.clone().json();
    if (c.req.header(VOICE_CAPTURE_START_HEADER) && voiceStateStore.state().mode === "push-to-talk") {
      setTimeout(() => {
        const released = voiceHostTimeUs();
        voiceStateStore.acceptShellReport(VoiceShellReportSchema.parse({
          reportedAtHostUs: released, callActive: true, pushToTalkReleasedAtHostUs: released,
        }));
      }, 5);
    }
    await next();
    const { accepted } = await c.res.clone().json();
    onCaptureResult?.(c.req.query("revision"), accepted, c.res);
    if (accepted) {
      captures.push(VoiceUtteranceSchema.parse(payload));
      onAcceptedCapture?.();
      if (voiceStateStore.state().mode === "auto-muted") {
        acceptedAfterRelease = true;
        voiceStateStore.acceptShellReport(VoiceShellReportSchema.parse({ reportedAtHostUs: voiceHostTimeUs(), callActive: false }));
      }
    }
  });
  registerVoiceRoutes(app);
  const deliveries: { target: string; text: string }[] = [];
  const dictation: { target: string; capture: string; text: string; interim: boolean }[] = [];
  let probe: ((windowId: string, sequence: number) => void) | undefined;
  const router = registerVoiceUtteranceRoutes(app, { deliver: async (target, text) => {
    deliveries.push({ target: target.key, text });
    return "queued";
  } }, () => {}, undefined, {
    dictate: (_window, target, text, capture, interim) => dictation.push({ target, capture, text, interim }),
    probeDictation: (windowId, sequence) => probe?.(windowId, sequence),
    pending: () => [], forSession: () => [], resolve: async () => false, publish() {}, removeCompanion() {}, open() {}, confirmFocus() {},
  });
  t.after(() => router.reset());
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const fixture = resolve("test/fixtures/voice/steve-check-the-build.wav");
  const env: NodeJS.ProcessEnv = { ...process.env, MISSION_VOICE_DAEMON_URL: "http://127.0.0.1:" + addr.port, MISSION_VOICE_TOKEN_FILE: tokenPath() };
  delete env.MISSION_VOICE_MODEL_MANIFEST;
  const play = (file: string, ...args: string[]) => run(process.execPath,
    [resolve("scripts/run-voice-listener.ts"), ...args, "--input-file", file], { cwd, env, timeout: 60_000 });
  // The fixture is mono 16-bit PCM with a 44-byte RIFF header.
  const wav = await readFile(fixture);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  await t.test("finishes a zero-frame WAV without claiming the listener lease", async () => {
    const header = Buffer.from(wav.subarray(0, 44));
    header.writeUInt32LE(header.length - 8, 4);
    header.writeUInt32LE(0, 40);
    const path = join(cwd, "empty.wav");
    await writeFile(path, header);
    await play(path);
    assert.equal(hellos, 0);
    assert.equal(posts, 0);
  });
  await t.test("refuses non-finite float PCM samples before hello", async () => {
    const float = Buffer.from(wav.subarray(0, 48)); // One mono float32 sample after the header.
    float.writeUInt32LE(float.length - 8, 4);
    float.writeUInt16LE(3, 20);
    float.writeUInt32LE(16000 * 4, 28);
    float.writeUInt16LE(4, 32);
    float.writeUInt16LE(32, 34);
    float.writeUInt32LE(4, 40);
    const path = join(cwd, "nonfinite.wav");
    for (const sample of [NaN, Infinity, -Infinity]) {
      float.writeFloatLE(sample, 44);
      await writeFile(path, float);
      await assert.rejects(play(path), /Non-finite WAV sample/);
      assert.equal(hellos, 0);
      assert.equal(posts, 0);
    }
  });
  await t.test("refuses an oversized file and an overstated WAV data chunk before hello", async () => {
    const path = join(cwd, "oversized.wav");
    await writeFile(path, wav.subarray(0, 44));
    await truncate(path, 32 * 1024 * 1024 + 1);
    await assert.rejects(play(path), /32 MiB WAV limit/);
    const truncated = Buffer.from(wav);
    truncated.writeUInt32LE(0xffffffff, 40);
    await writeFile(path, truncated);
    await assert.rejects(play(path), /Truncated WAV chunk/);
    assert.equal(hellos, 0);
    assert.equal(posts, 0);
  });
  await t.test("rejects a 16 kHz stereo WAV with speech on channel two before hello", async () => {
    const data = wav.subarray(44);
    const stereo = Buffer.alloc(44 + data.length * 2);
    wav.copy(stereo, 0, 0, 44);
    stereo.writeUInt32LE(stereo.length - 8, 4); // RIFF chunk size
    stereo.writeUInt16LE(2, 22); // channels
    stereo.writeUInt32LE(16000 * 4, 28); // bytes per second
    stereo.writeUInt16LE(4, 32); // bytes per stereo frame
    stereo.writeUInt32LE(data.length * 2, 40);
    for (let i = 0; i < data.length; i += 2) stereo.writeInt16LE(data.readInt16LE(i), 44 + i * 2 + 2);
    const path = join(cwd, "stereo.wav");
    await writeFile(path, stereo);
    await assert.rejects(play(path), /Expected a 16 kHz mono WAV/);
    assert.equal(hellos, 0);
    assert.equal(posts, 0);
  });
  await t.test("rejects an 8 kHz WAV before hello and admits an immediate valid retry", async () => {
    const wrongRate = Buffer.from(wav);
    wrongRate.writeUInt32LE(8000, 24);
    wrongRate.writeUInt32LE(16000, 28);
    const path = join(cwd, "wrong-rate.wav");
    await writeFile(path, wrongRate);
    await assert.rejects(play(path), /Expected a 16 kHz mono WAV/);
    assert.equal(hellos, 0);
    assert.equal(posts, 0);
    await play(fixture);
    assert.ok(hellos > 0);
    assert.equal(posts, 1);
  });
  assert.equal(captures.length, 1);
  await t.test("short WAV playback reports quiet and audio and publishes the accepted final words", () => {
    // Either decoder can finish first on a short file. Completed addressing has priority.
    assert.deepEqual(readings.slice(0, 2).map(r => r.phase), ["ready", "audio"]);
    assert.deepEqual(readings.at(-1), { phase: "words", final: true, posts: 1, text: captures[0]!.text });
  });
  const capture = captures[0]!;
  assert.equal(capture.backend, "sherpa-onnx");
  const normalize = (text: string) => text.toLowerCase().replace(/[^a-z ]/gu, "").trim();
  assert.equal(normalize(capture.text), "steve check the build");
  assert.deepEqual(capture.words.map(word => normalize(word.text)), ["steve", "check", "the", "build"]);
  for (const [i, word] of capture.words.entries()) {
    assert.ok(word.endMs > word.startMs);
    assert.ok(word.startMs >= (capture.words[i - 1]?.endMs ?? 0));
  }
  assert.deepEqual(deliveries.map(({ target, text }) => [target, normalize(text)]), [["resident:steve", "check the build"]]);
  t.diagnostic(JSON.stringify({ transcript: capture.text, words: capture.words, deliveries }));

  await t.test("finishes a silent recording without posting an utterance", async () => {
    voiceStateStore.reset();
    wav.fill(0, 44);
    const path = join(cwd, "silence.wav");
    await writeFile(path, wav);
    await play(path);
    assert.equal(posts, 1);
  });
  await t.test("a conflicting explicit backend is refused before hello, while auto admits the same helper", async () => {
    voiceStateStore.reset();
    setVoiceConfig({ backend: "fluidaudio" });
    const before = hellos;
    await assert.rejects(play(fixture, "--backend", "sherpa-onnx"), /Select sherpa-onnx with PUT \/api\/voice\/config.*Voice Setup/);
    assert.equal(hellos, before, "the incompatible helper must never start its protocol");
    assert.equal(posts, 1);

    setVoiceConfig({ backend: "auto" });
    await play(fixture, "--backend", "sherpa-onnx");
    assert.ok(hellos > before);
    assert.equal(captures.length, 2);
    assert.equal(normalize(captures[1]!.text), "steve check the build");
  });
  await t.test("the native WAV segment remains admissible when key-up arrives during its POST", async () => {
    voiceStateStore.reset();
    voiceStateStore.acceptShellReport(VoiceShellReportSchema.parse({
      reportedAtHostUs: voiceHostTimeUs(), callActive: true, pushToTalk: true,
    }));
    await play(fixture, "--backend", "sherpa-onnx");
    assert.equal(acceptedAfterRelease, true);
    assert.equal(captures.length, 3);
    assert.equal(normalize(captures[2]!.text), "steve check the build");
  });
  const recording = await readFile(fixture);
  const phrase = recording.subarray(44);
  const pcmBytesPerMs = 32;
  const silence = (ms: number) => Buffer.alloc(ms * pcmBytesPerMs);
  async function playPhrases(name: string, ...pcm: Buffer[]): Promise<VoiceUtterance[]> {
    const sequence = Buffer.concat([recording.subarray(0, 44), ...pcm]);
    sequence.writeUInt32LE(sequence.length - 8, 4);
    sequence.writeUInt32LE(sequence.length - 44, 40);
    const path = join(cwd, name);
    await writeFile(path, sequence);
    const before = captures.length;
    await play(path, "--backend", "sherpa-onnx");
    return captures.slice(before);
  }
  await t.test("Sherpa splits or joins the same recorded phrases at the selected silence boundary", async () => {
    // The recording already has about 1.2 seconds of combined trailing and leading quiet.
    for (const [endOfSpeechMs, addedQuietMs, expected] of [[500, 0, 2], [2000, 0, 1], [2000, 1800, 2], [5000, 1800, 1]] as const) {
      voiceStateStore.reset();
      setVoiceConfig({ endOfSpeechMs });
      const messages = await playPhrases("two-phrases.wav", phrase, silence(addedQuietMs), phrase);
      assert.equal(messages.length, expected, `delay ${endOfSpeechMs} ms, added silence ${addedQuietMs} ms`);
      if (expected === 1) {
        // Recognition of the name can vary without priming. Its final word must come from the second phrase.
        assert.ok(messages[0]!.words.at(-1)!.endMs > (phrase.length / pcmBytesPerMs) + addedQuietMs);
      }
    }
  });
  await t.test("a five-second pause setting still joins recorded speech across Sherpa’s 20-second threshold", async () => {
    voiceStateStore.reset();
    setVoiceConfig({ endOfSpeechMs: 5000 });
    const before = posts;
    readings.length = 0;
    const messages = await playPhrases("past-twenty-seconds.wav", ...Array<Buffer>(9).fill(phrase), silence(5000));
    assert.equal(messages.length, 1);
    assert.ok(readings.some(r => r.posts === before && !r.final && r.phase === "words" && r.text.trim()),
      "unpaced playback published a recognized prefix before the long utterance reached the router");
    assert.ok(messages[0]!.words.at(-1)!.endMs > 8 * phrase.length / pcmBytesPerMs, "the ninth command belongs to the first capture");
  });
  await t.test("Sherpa drops a recording’s overlong command through its selected pause and admits the next command", async t => {
    voiceStateStore.reset();
    setVoiceConfig({ endOfSpeechMs: 3000 });
    let polls = 0;
    onDirectivePoll = () => { if (++polls === 18) setVoiceConfig({ endOfSpeechMs: 5000 }); };
    t.after(() => { onDirectivePoll = undefined; });
    const messages = await playPhrases("overlong.wav", ...Array<Buffer>(25).fill(phrase), silence(5000), phrase);
    assert.deepEqual(messages.map(message => normalize(message.text)), ["steve check the build"]);
    assert.ok(messages[0]!.words.at(-1)!.endMs < phrase.length / pcmBytesPerMs);
  });
  await t.test("successive delay edits retain an emerging recorded command after extended silence", async t => {
    voiceStateStore.reset();
    setVoiceConfig({ endOfSpeechMs: 2000 });
    let polls = 0;
    onDirectivePoll = () => {
      polls++;
      if (polls === 8) setVoiceConfig({ endOfSpeechMs: 5000 });
      if (polls === 9) setVoiceConfig({ endOfSpeechMs: 800 });
    };
    t.after(() => { onDirectivePoll = undefined; });
    // At poll eight only the first 64 ms of the name has been voiced, before Silero confirms onset.
    const messages = await playPhrases("quiet-before-edits.wav", silence(7 * 2048 - 256), phrase);
    assert.deepEqual(messages.map(message => normalize(message.text)), ["steve check the build"]);
    assert.ok(polls >= 9 && polls <= 12, `finished at poll ${polls}`);
  });
  await t.test("one running Sherpa listener applies a longer boundary between phrases in the same recording", async t => {
    voiceStateStore.reset();
    setVoiceConfig({ endOfSpeechMs: 500 });
    // The natural gap is ~1.2 s. Extend the later gaps to ~4.2 and ~6.2 s:
    // only the 5 s choice joins the middle pair and still splits the final phrase.
    onAcceptedCapture = () => {
      // The helper waits for this POST before polling and feeding any more audio.
      onAcceptedCapture = undefined;
      setVoiceConfig({ endOfSpeechMs: 5000 });
    };
    t.after(() => { onAcceptedCapture = undefined; });
    const messages = await playPhrases("live-delay.wav", phrase, phrase, silence(3000), phrase, silence(5000), phrase);
    assert.equal(messages.length, 3);
    const phraseMs = phrase.length / pcmBytesPerMs;
    assert.ok(messages[0]!.words.at(-1)!.endMs < phraseMs, "500 ms splits the first phrase");
    assert.ok(messages[1]!.words.at(-1)!.endMs > phraseMs + 3000, "5 s joins both middle phrases");
    assert.ok(messages[2]!.words.at(-1)!.endMs < phraseMs, "the final phrase is separate");
  });
  await t.test("Sherpa retains unfinished words when the silence delay changes during speech or the following pause", async t => {
    t.after(() => { onDirectivePoll = undefined; });
    for (const [leadMs, newDelay, expected] of [[0, 5000, 1], [1000, 5000, 1], [0, 500, 2]] as const) {
      voiceStateStore.reset();
      setVoiceConfig({ endOfSpeechMs: newDelay === 500 ? 5000 : 2000 });
      let polls = 0;
      onDirectivePoll = () => {
        // Poll two follows 2.048 seconds of input: inside the first pause, or mid-command with the lead-in.
        if (++polls === 2) setVoiceConfig({ endOfSpeechMs: newDelay });
      };
      const messages = await playPhrases("unfinished.wav", silence(leadMs), phrase, silence(1800), phrase);
      assert.equal(messages.length, expected, `after a change to ${newDelay} ms`);
      const transcript = messages.map(message => normalize(message.text)).join(" ");
      assert.equal(transcript.match(/check the build/g)?.length, 2, transcript);
    }
  });
  await t.test("a focused field receives incremental Sherpa recognition and one final transcript without session delivery", async t => {
    // Earlier recordings may still have outstanding delivery timers.
    router.reset();
    voiceStateStore.reset();
    setVoiceConfig({ endOfSpeechMs: 2000, cancelWindow: { enabled: false } });
    const disconnect = router.openCards.connect("field-window");
    t.after(disconnect);
    router.openCards.report({ windowId: "field-window", focused: true, dictationTarget: crypto.randomUUID(), cards: [] });
    const before = deliveries.length;
    await play(fixture, "--backend", "sherpa-onnx");
    const final = dictation.at(-1);
    assert.ok(final && !final.interim);
    assert.equal(normalize(final.text), "steve check the build");
    assert.ok(dictation.slice(0, -1).some(frame => normalize(frame.text) && normalize(frame.text) !== normalize(final.text)));
    assert.ok(dictation.slice(0, -1).every(frame => frame.interim && frame.capture === final.capture));
    assert.equal(deliveries.length, before);
    assert.deepEqual(router.heard.list(), []);
    t.diagnostic(JSON.stringify(dictation.map(({ interim, text }) => ({ interim, text }))));
  });
  await t.test("one Sherpa process skips a focus-refused phrase and dictates the next phrase on the same revision", async t => {
    router.reset();
    voiceStateStore.reset();
    setVoiceConfig({ endOfSpeechMs: 500, cancelWindow: { enabled: false } });
    const editor = crypto.randomUUID();
    const other = crypto.randomUUID();
    for (const id of ["editor", "other"]) t.after(router.openCards.connect(id, true));
    let refusals = 0;
    const revisions: string[] = [];
    onCaptureResult = (revision, accepted, response) => {
      assert.ok(revision);
      revisions.push(revision);
      if (!accepted) {
        assert.equal(response.headers.get("x-voice-focus-unconfirmed"), "1");
        refusals++;
      }
    };
    probe = (id, sequence) => {
      router.openCards.acknowledgeDictation(id, sequence, id === "editor" ? editor : refusals ? undefined : other);
    };
    t.after(() => { probe = undefined; onCaptureResult = undefined; });
    const start = dictation.length;
    const previousPosts = posts;
    const previousDeliveries = deliveries.length;
    const messages = await playPhrases("focus-recovers.wav", phrase, silence(1000), phrase);
    assert.equal(posts - previousPosts, 2);
    assert.equal(new Set(revisions).size, 1);
    assert.equal(refusals, 1);
    assert.equal(messages.length, 1);
    const frames = dictation.slice(start);
    const final = frames.at(-1);
    assert.ok(final && !final.interim);
    assert.equal(normalize(final.text), "steve check the build");
    assert.ok(frames.some(frame => frame.interim && normalize(frame.text) !== normalize(final.text)));
    assert.ok(frames.slice(0, -1).every(frame => frame.interim));
    assert.ok(frames.every(frame => frame.target === editor && frame.capture === final.capture));
    assert.equal(deliveries.length, previousDeliveries);
    assert.deepEqual(router.heard.list(), []);
    t.diagnostic(JSON.stringify({ refusals, accepted: messages.length, frames: frames.map(({ text, interim }) => ({ text, interim })) }));
  });
  await t.test("custom words reach the decoder as scored hotwords and leave what was said alone", async () => {
    // Near-miss spellings of the spoken words, at the strongest boost: a hotword that outscored the
    // audio would rewrite the command. The daemon's exact replacements have no heard-as form to match.
    const customWords = [
      { word: "Stevia", heardAs: [], boost: "strong" as const },
      { word: "Bilder", heardAs: [], boost: "strong" as const },
      { word: "kubectl", heardAs: ["cube control"], boost: "normal" as const },
    ];
    voiceStateStore.reset();
    setVoiceConfig({ endOfSpeechMs: 2000 });
    applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: true });
    setVoiceConfig({ customWords });
    t.after(() => {
      setVoiceConfig({ customWords: [] });
      applyFeatureFlagIntent({ kind: "flag", id: VOICE_CUSTOM_WORDS_FLAG, enabled: false });
    });
    const messages = await playPhrases("custom-words.wav", phrase);
    assert.equal(lastHello?.boostsVocabulary, true);
    assert.deepEqual(vocabularies.at(-1), customWords);
    assert.equal(messages.length, 1);
    const boosted = messages[0]!;
    assert.equal(normalize(boosted.text), "steve check the build");
    t.diagnostic(JSON.stringify({ boosted: boosted.text }));
  });
  await t.test("published Sherpa reports form pauses with the transcript hidden and settles one final", async t => {
    voiceStateStore.reset();
    setVoiceConfig({ showTranscript: false, endOfSpeechMs: 5000 });
    const updates: FormCaptureUpdate[] = [];
    t.after(voiceStateStore.subscribeFormCapture(update => { updates.push(update); return update.phase === "final"; }));
    const before = deliveries.length;
    const messages = await playPhrases("form-capture.wav", phrase, silence(750), phrase, silence(750), phrase);
    assert.equal(messages.length, 1);
    assert.equal(deliveries.length, before);
    assert.equal(voiceStateStore.state().transcript, undefined);
    const boundaries = updates.filter(update => update.phase !== "words");
    assert.deepEqual(boundaries.slice(0, 5).map(update => update.phase), ["start", "pause", "start", "pause", "start"]);
    assert.equal(boundaries.at(-1)?.phase, "final");
    assert.equal(new Set(boundaries.map(update => update.id)).size, 1);
    assert.equal(normalize(boundaries.at(-1)!.text!).match(/check the build/g)?.length, 3);
  });
  await t.test("the production Sherpa detector reserves only speech beginning before the deadline over steady background", async t => {
    const { Vad } = await import("sherpa-onnx-node/vad.js");
    const { sherpaRecordingSegments } = await import("../src/voice-listener/sherpa-recording.ts");
    const entry = VOICE_TEST_MODEL.files.find(file => file.path.endsWith("/onnx/model.onnx"));
    assert.ok(entry);
    const detectorModel = join(model, entry.path);
    const quietSamples = 96 * WINDOW;
    const pcm = new Float32Array(quietSamples + phrase.length / 2 + 32 * WINDOW);
    for (let i = 0; i < pcm.length; i++) pcm[i] = 0.008 * Math.sin(2 * Math.PI * 440 * i / 16_000);
    for (let i = 0; i < phrase.length / 2; i++) pcm[quietSamples + i]! += phrase.readInt16LE(i * 2) / 32768;

    // Independently locate the pinned model's first positive speech window.
    // A 1 ms minimum needs the initial positive window, one confirming window,
    // and the v5 overlap from one more input window.
    const reference = new Vad({ sileroVad: { model: detectorModel, windowSize: WINDOW, minSilenceDuration: 0.75,
      minSpeechDuration: 0.001, maxSpeechDuration: 60 }, numThreads: 1, sampleRate: 16_000 }, 60);
    let onsetWindow = -1;
    for (let i = 0; i * WINDOW < pcm.length; i++) {
      reference.acceptWaveform(pcm.subarray(i * WINDOW, (i + 1) * WINDOW));
      if (reference.isDetected()) { onsetWindow = i - 2; break; }
    }
    assert.ok(onsetWindow >= quietSamples / WINDOW, "Silero classifies the background before the recorded phrase as quiet");
    const frameUs = 32_000;
    const originUs = 10_000_000;
    const onsetUs = originUs + (onsetWindow + 1) * frameUs;
    for (const before of [true, false]) {
      await t.test(before ? "onset one half-window before the deadline is reserved" : "onset one half-window after the deadline is excluded", async t => {
        voiceStateStore.reset();
        setVoiceConfig({ listeningMode: "always-on", showTranscript: false, endOfSpeechMs: 5000 });
        let nowUs = originUs;
        t.mock.method(voiceStateStore, "hostNowUs", () => nowUs);
        const events: FormCaptureUpdate[] = [];
        t.after(voiceStateStore.subscribeFormCapture(event => { events.push(event); }));
        const deadlineUs = onsetUs + (before ? frameUs / 2 : -frameUs / 2);
        let result: ReturnType<typeof voiceStateStore.beginFormDeadlineCheck> | undefined;
        let polls = 0;
        let acknowledged = 0;
        const client = new ListenerClient("http://localhost", tokenPath(), async (url, init) => {
          const route = new URL(url).pathname;
          if (route === "/voice/listener/directive" && ++polls === 2) result = voiceStateStore.beginFormDeadlineCheck(deadlineUs);
          const response = await app.request(url, init);
          if (route === "/voice/listener/form-coverage") {
            const report = VoiceFormCoverageSchema.parse(JSON.parse(String(init.body)));
            assert.equal(report.deadlineUs, deadlineUs);
            assert.ok(report.coverage && report.coverage.throughUs >= deadlineUs);
            assert.deepEqual(await response.clone().json(), { accepted: true });
            acknowledged++;
          }
          return response;
        });
        await playRecording(client, signal => sherpaRecordingSegments(pcm, detectorModel, signal, () => {
          nowUs += frameUs;
          return nowUs;
        }), async () => ({ text: "Steve check the build", tokens: [], timestamps: [], durations: [] }));
        assert.equal(acknowledged, 1);
        const starts = events.filter(event => event.phase === "start");
        assert.equal(starts.length, 1);
        assert.equal(starts[0]?.onsetUs, onsetUs);
        assert.ok(result);
        assert.deepEqual(await result, { kind: "confirmed", captureIds: before ? [starts[0]?.id] : [] });
        assert.equal(voiceStateStore.state().transcript, undefined);
      });
    }
  });
});
