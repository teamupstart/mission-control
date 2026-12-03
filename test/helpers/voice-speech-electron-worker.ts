// Runs under Electron's Node (`ELECTRON_RUN_AS_NODE=1`), as the daemon's utility process does.
// Launched by `test/voice-speech-synth.test.ts` with the test preload. It forks the built speech
// helper with the daemon's own runtime resolution, so the helper also runs inside Electron, where
// V8's memory cage rejects external ArrayBuffers that plain Node accepts.
//
// argv: <helper synth.mjs> <model directory> <output directory>. Writes one WAV per voice, with
// the duration the synthesizer reported beside it.
import { fork } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveOwnedRuntime } from "../../src/shared/owned-runtime.mjs";
import { VOICE_SPEECH_NEURAL_VOICES } from "../../src/shared/voice-models.ts";
import { currentOwnedRuntime } from "../../src/server/owned-runtime.ts";
import { NeuralSynthesizer } from "../../src/server/voice/synthesizer.ts";

const [helper, model, output] = process.argv.slice(2);
if (!helper || !model || !output) throw new Error("usage: <helper synth.mjs> <model directory> <output directory>");
if (!process.versions.electron) throw new Error("this worker must run under Electron's Node");

const runtime = resolveOwnedRuntime(currentOwnedRuntime());
const synth = new NeuralSynthesizer(() => model, dir => fork(helper, [dir], {
  execPath: runtime.command, env: runtime.env, execArgv: [], serialization: "advanced",
  stdio: ["ignore", "ignore", "ignore", "ipc"],
}));
try {
  for (const voice of VOICE_SPEECH_NEURAL_VOICES) {
    const { wav, durationMs } = await synth.synthesize("Steve or Stephen?", { engine: "neural", id: voice.id });
    writeFileSync(join(output, `${voice.name}.wav`), wav);
    writeFileSync(join(output, `${voice.name}.json`), JSON.stringify({ durationMs }));
  }
} finally {
  synth.stop();
}
