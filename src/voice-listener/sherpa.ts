import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { OfflineRecognizer, Vad } from "sherpa-onnx-node";
import { playRecording } from "./playback.ts";
import { recordingSegments, WINDOW } from "./segments.ts";
import { readRecording } from "./recording.ts";
import { loadVoiceHostClock } from "../server/voice/native-clock.ts";
import { VOICE_MODELS, VOICE_TEST_MODEL, VoiceModelManifestSchema } from "../shared/voice-models.ts";
import { ListenerClient } from "./client.ts";
import { listenerHotwords } from "./words.ts";
import type { VoiceListenerVocabulary } from "../shared/voice-custom-words.ts";

const { values } = parseArgs({ options: { "input-file": { type: "string" }, "test-model": { type: "boolean" } } });
const file = values["input-file"];
if (!file) throw new Error("Sherpa currently requires --input-file <16 kHz mono WAV>. Live capture is unverified.");
if (process.versions.electron || realpathSync(fileURLToPath(import.meta.url)).includes(".app/Contents/")) {
  throw new Error("File input is available only from a development checkout.");
}
const { MISSION_VOICE_DAEMON_URL: url, MISSION_VOICE_TOKEN_FILE: token, MISSION_VOICE_MODEL_DIR: directory } = process.env;
if (!url || !token || !directory) throw new Error("Missing voice listener connection settings");
const client = new ListenerClient(url, token);
client.trackProcess(fileURLToPath(new URL("../native/state-lock.node", import.meta.url)));
const mono = readRecording(file);
const launchedManifest = process.env.MISSION_VOICE_LISTENER_MANIFEST;
const manifest = values["test-model"] ? VOICE_TEST_MODEL : launchedManifest
  ? VoiceModelManifestSchema.parse(JSON.parse(launchedManifest)) : VOICE_MODELS["sherpa-onnx"]!;
function modelFile(...names: string[]) {
  const file = manifest.files.find(file => names.some(name => file.path.endsWith("/" + name)));
  if (!file) throw new Error("Missing model file " + names.join(" or "));
  return join(directory!, file.path);
}
const tokens = modelFile("tokens.txt");
const vocabulary = new Set(readFileSync(tokens, "utf8").split(/\r?\n/u).map(row => row.split(" ")[0]!));
const recognizer = new OfflineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: { transducer: { encoder: modelFile("encoder.int8.onnx", "encoder.onnx"),
    decoder: modelFile("decoder.int8.onnx", "decoder.onnx"), joiner: modelFile("joiner.int8.onnx", "joiner.onnx") },
    tokens, numThreads: 2, provider: "cpu", modelType: "nemo_transducer" },
  decodingMethod: "modified_beam_search",
});
const detectorModel = modelFile("onnx/model.onnx");
const createVad = (endOfSpeechMs: number) => new Vad({
  // recordingSegments enforces the 30-second cap before Silero can shorten the selected pause.
  sileroVad: { model: detectorModel, windowSize: WINDOW, minSilenceDuration: endOfSpeechMs / 1000,
    minSpeechDuration: 0.15, maxSpeechDuration: 60 },
  numThreads: 1, sampleRate: 16000,
}, 60);

const hostNowUs = loadVoiceHostClock(fileURLToPath(new URL("../native/state-lock.node", import.meta.url)));
function decode(samples: Float32Array, roster: string[], words: VoiceListenerVocabulary = []) {
  const stream = recognizer.createStream(listenerHotwords(roster, words, vocabulary));
  stream.acceptWaveform({ samples, sampleRate: 16000 });
  return recognizer.decodeAsync(stream);
}
await playRecording(client, signal => recordingSegments(mono, createVad, signal, hostNowUs), decode, (samples, words) => decode(samples, [], words));
