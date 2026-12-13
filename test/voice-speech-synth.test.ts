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

function assertSpeech(t: TestContext, name: string, wav: Uint8Array, durationMs: number) {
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
  assert.ok(durationMs >= 500 && durationMs <= 4000, String(durationMs));
  let peak = 0;
  for (let i = 44; i < bytes.length; i += 2) peak = Math.max(peak, Math.abs(bytes.readInt16LE(i)));
  assert.ok(peak > 32, String(peak));
  t.diagnostic(`${name}: ${bytes.length} WAV bytes, ${durationMs} ms, PCM peak ${peak}`);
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
  await t.test("the same sentence generates shorter, non-silent audio at 1.25x and 2x", async t => {
    const text = "The next update is ready for you.";
    const voice = { engine: "neural", id: VOICE_SPEECH_DEFAULT_NEURAL } as const;
    const normal = await synth.synthesize(text, voice);
    assertSpeech(t, "1x", normal.wav, normal.durationMs);
    for (const speed of [1.25, 2]) {
      const { wav, durationMs } = await synth.synthesize(text, voice, { speed });
      assertSpeech(t, `${speed}x`, wav, durationMs);
      assert.ok(Math.abs(durationMs - normal.durationMs / speed) < 10, `${durationMs} ms at ${speed}x vs ${normal.durationMs} ms at 1x`);
    }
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
