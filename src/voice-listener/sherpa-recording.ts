import { Vad } from "sherpa-onnx-node/vad.js";
import { recordingSegments, WINDOW } from "./segments.ts";

const sampleRate = 16_000;
const minSpeechSeconds = 0.15;
// Sherpa waits minSpeechDuration after the first positive Silero window.
// The pinned Silero v5 model needs 64 overlapping samples from the next input window.
const formOnsetDelayWindows = Math.ceil(minSpeechSeconds * sampleRate / WINDOW) + 1;

export function sherpaRecordingSegments(samples: Float32Array, detectorModel: string, signal: AbortSignal, hostNowUs: () => number) {
  const createVad = (endOfSpeechMs: number) => new Vad({
    // recordingSegments enforces the 30-second cap before Silero can shorten the selected pause.
    sileroVad: { model: detectorModel, windowSize: WINDOW, minSilenceDuration: endOfSpeechMs / 1000,
      minSpeechDuration: minSpeechSeconds, maxSpeechDuration: 60 },
    numThreads: 1, sampleRate,
  }, 60);
  return recordingSegments(samples, createVad, signal, hostNowUs, formOnsetDelayWindows);
}
