import assert from "node:assert/strict";
import { execFile, fork, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { supportsSherpaHelpers } from "../src/shared/sherpa-platform.ts";
import { VOICE_SPEECH_MODELS, VOICE_SPEECH_NEURAL_VOICES } from "../src/shared/voice-models.ts";
import { VOICE_SPEECH_DEFAULT_NEURAL } from "../src/shared/voice-speech.ts";
import { NeuralSynthesizer } from "../src/server/voice/synthesizer.ts";
import { ensureCachedModelFile } from "./helpers/voice-test-model.ts";
import { systemTempDir, tempDirAsync } from "./temp-root.mjs";

const require = createRequire(import.meta.url);
const checkout = fileURLToPath(new URL("../", import.meta.url));
const required = process.env.MISSION_VOICE_RECOGNIZER_JOB !== undefined;

/** The pinned model and a freshly built helper, or null when this machine cannot run them. */
async function prepare(t: TestContext): Promise<{ directory: string; helper: string } | null> {
  if (!supportsSherpaHelpers(process.platform, process.arch)) {
    assert.ok(!required, "The dedicated Linux job must support the speech helper");
    t.skip("No sherpa speech helper for this platform");
    return null;
  }
  const model = VOICE_SPEECH_MODELS["supertonic-3"];
  const directory = resolve(process.env.MISSION_VOICE_SPEECH_TEST_MODEL_DIR || join(systemTempDir(), "mission-voice-test-model", model.revision));
  for (const file of model.files) {
    if (!await ensureCachedModelFile(directory, file, required)) {
      assert.ok(!required, "The dedicated Linux voice job requires the pinned speech model");
      t.skip("Pinned Supertonic 3 model is absent from the offline test cache");
      return null;
    }
  }
  const dist = await tempDirAsync("voice-synth-build-");
  t.after(() => rm(dist, { recursive: true, force: true }));
  await promisify(execFile)(process.execPath, ["scripts/build-voice-sherpa.mjs", dist]);
  return { directory, helper: join(dist, "voice-speaker", "synth.mjs") };
}

function wavStats(wav: Uint8Array) {
  const bytes = Buffer.from(wav);
  const rate = bytes.readUInt32LE(24);
  const count = (bytes.length - 44) / 2;
  const threshold = 0.01 * 32768;
  let first = -1;
  let last = -1;
  let peak = 0;
  for (let i = 0; i < count; i++) {
    const abs = Math.abs(bytes.readInt16LE(44 + i * 2));
    if (abs > peak) peak = abs;
    if (abs > threshold) {
      if (first < 0) first = i;
      last = i;
    }
  }
  const tailSamples = Math.min(count, Math.round(rate * 0.02));
  let tailSq = 0;
  for (let i = count - tailSamples; i < count; i++) {
    const s = bytes.readInt16LE(44 + i * 2) / 32768;
    tailSq += s * s;
  }
  const durationMs = count * 1000 / rate;
  const leadSilenceMs = first < 0 ? durationMs : first * 1000 / rate;
  const trailSilenceMs = last < 0 ? durationMs : (count - 1 - last) * 1000 / rate;
  const activeMs = first < 0 ? 0 : (last - first + 1) * 1000 / rate;
  return { durationMs, peak, leadSilenceMs, trailSilenceMs, activeMs, tail20Rms: Math.sqrt(tailSq / Math.max(1, tailSamples)) };
}

function assertSpeech(t: TestContext, name: string, wav: Uint8Array, durationMs: number, bounds = { min: 400, max: 6000 }) {
  const bytes = Buffer.from(wav);
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
  assert.equal(bytes.toString("ascii", 8, 16), "WAVEfmt ");
  assert.equal(bytes.readUInt16LE(20), 1);
  assert.equal(bytes.readUInt16LE(22), 1);
  assert.equal(bytes.readUInt16LE(34), 16);
  assert.equal(bytes.toString("ascii", 36, 40), "data");
  assert.equal(bytes.readUInt32LE(40), bytes.length - 44);
  assert.equal(durationMs, (bytes.length - 44) / 2 * 1000 / bytes.readUInt32LE(24));
  assert.ok(durationMs >= bounds.min && durationMs <= bounds.max, String(durationMs));
  const stats = wavStats(wav);
  assert.ok(stats.peak > 32, String(stats.peak));
  t.diagnostic(`${name}: ${bytes.length} WAV bytes, ${durationMs.toFixed(1)} ms (active ${stats.activeMs.toFixed(1)} ms, trail ${stats.trailSilenceMs.toFixed(1)} ms), PCM peak ${stats.peak}`);
  return stats;
}

test("the published helper synthesizes non-silent PCM for all ten published voices", async t => {
  const built = await prepare(t);
  if (!built) return;
  const { directory, helper } = built;
  const synth = new NeuralSynthesizer(() => directory, dir => fork(helper, [dir],
    { execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "advanced" }));
  t.after(() => synth.stop());
  assert.ok(VOICE_SPEECH_NEURAL_VOICES.some(voice => voice.id === VOICE_SPEECH_DEFAULT_NEURAL));
  for (const voice of VOICE_SPEECH_NEURAL_VOICES) {
    await t.test(voice.id, async t => {
      const { wav, durationMs } = await synth.synthesize("Steve or Stephen?", { engine: "neural", id: voice.id });
      assertSpeech(t, voice.name, wav, durationMs);
    });
  }
  await t.test("faster speeds scale speech proportionally without clipping tails or collapsing short phrases", async t => {
    const voice = { engine: "neural", id: VOICE_SPEECH_DEFAULT_NEURAL } as const;
    const phrases = [
      "I’m on it.",
      "Steve or Stephen?",
      "Finch: CI passed.",
      "The next update is ready for you.",
      "CI passed on the branch. The pull request is ready for your review now.",
    ];
    for (const text of phrases) {
      const normal = await synth.synthesize(text, voice);
      const base = assertSpeech(t, `1x ${text}`, normal.wav, normal.durationMs);
      assert.ok(base.activeMs > 300, `expected audible speech at 1x for "${text}"`);
      for (const speed of [1.25, 1.5, 1.75, 2]) {
        const { wav, durationMs } = await synth.synthesize(text, voice, { speed });
        const fast = assertSpeech(t, `${speed}x ${text}`, wav, durationMs);
        assert.ok(Math.abs(durationMs - normal.durationMs / speed) < 10,
          `${durationMs} ms at ${speed}x vs ${normal.durationMs} ms at 1x for "${text}"`);
        // Active speech must remain substantial rather than collapsing into silence or dropping words.
        // Supertonic 3's 1x phrasing varies slightly across draws, so check the lower bound only.
        const expectedActive = base.activeMs / speed;
        assert.ok(fast.activeMs >= expectedActive * 0.5,
          `active speech ${fast.activeMs.toFixed(1)} ms at ${speed}x vs expected ~${expectedActive.toFixed(1)} ms for "${text}"`);
        // The waveform must settle cleanly into trailing silence rather than clipping mid-word at EOF.
        assert.ok(fast.trailSilenceMs >= 30, `trailing silence ${fast.trailSilenceMs.toFixed(1)} ms clipped at ${speed}x for "${text}"`);
        assert.ok(fast.tail20Rms < 0.01, `final 20 ms RMS ${fast.tail20Rms.toFixed(4)} indicates clipped tail at ${speed}x for "${text}"`);
      }
    }
    await assert.rejects(synth.synthesize("Invalid speed.", voice, { speed: 0 }), /Speech synthesis failed/);
  });
});

// The packaged daemon is an Electron utility process and forks the helper with that runtime.
// Electron's V8 memory cage rejects the external sample buffer sherpa-onnx returns by default,
// so on 2026-11-30 every Mission Control voice sample failed there while plain Node passed.
test("the helper synthesizes every published voice when the daemon and helper run under Electron", async t => {
  const built = await prepare(t);
  if (!built) return;
  const electron = require("electron") as unknown as string;
  assert.ok(existsSync(electron), `Electron is missing at ${electron}; run npm test's pretest`);
  const output = await tempDirAsync("voice-synth-electron-");
  t.after(() => rm(output, { recursive: true, force: true }));
  const worker = spawn(electron, [
    "--import", join(checkout, "test/setup-state.mjs"), "--import", "tsx",
    join(checkout, "test/helpers/voice-speech-electron-worker.ts"), built.helper, built.directory, output,
  ], { cwd: checkout, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, stdio: ["ignore", "inherit", "pipe"] });
  t.after(() => worker.kill("SIGKILL"));
  let stderr = "";
  worker.stderr.on("data", chunk => { stderr += chunk; });
  const [code] = await new Promise<[number | null]>(done => worker.once("close", code => done([code])));
  assert.equal(code, 0, stderr);
  for (const voice of VOICE_SPEECH_NEURAL_VOICES) {
    const wav = await readFile(join(output, `${voice.name}.wav`));
    const { durationMs } = JSON.parse(await readFile(join(output, `${voice.name}.json`), "utf8")) as { durationMs: number };
    assertSpeech(t, `${voice.name} under Electron`, wav, durationMs);
  }
});
