import { setImmediate } from "node:timers/promises";
import type { Vad } from "sherpa-onnx-node";
import type { RecordingFormObserver, RecordingSegments } from "./playback.ts";
import { VOICE_CONFIG_DEFAULTS, VOICE_END_OF_SPEECH_MS, VOICE_FORM_COVERAGE_ACK_TIMEOUT_MS } from "../shared/voice.ts";

export const WINDOW = 512;
const SAMPLE_RATE = 16_000;
const MAX_SEGMENT = 30 * SAMPLE_RATE;
// Half a second covers Silero's 150 ms onset confirmation and its overlapping analysis windows.
const LEAD = 16 * WINDOW;
const DISCARD_LOOKBACK = LEAD + Math.ceil(Math.max(...VOICE_END_OF_SPEECH_MS) * 16 / WINDOW) * WINDOW;
const BATCH = 64 * WINDOW;
const PREVIEW_INTERVAL = 0.75 * SAMPLE_RATE;
const FORM_PAUSE_MS = 750;

/** A second Silero decision window owns form pauses. Its clock advances only when PCM is read. */
class RecordingFormActivity {
  private readonly windows: { start: number; atUs: number }[] = [];
  private detectorStart?: number;
  private fromUs?: number;
  private captureStart?: number;
  private lastPrefix = -Infinity;
  private speaking = false;
  onsetUs?: number;
  throughUs?: number;

  constructor(readonly stream: string, private readonly detector: Vad, private readonly onsetDelayWindows: number) {}

  private report(form: RecordingFormObserver, phase: "start" | "pause" | "invalidated", atUs: number) {
    if (this.onsetUs !== undefined) form.activity(phase, this.onsetUs, atUs);
  }

  frame(form: RecordingFormObserver, pcm: Float32Array, start: number, end: number, hostUs: number) {
    this.detectorStart ??= start;
    this.fromUs ??= hostUs;
    this.throughUs = hostUs;
    const current = { start, atUs: hostUs };
    this.windows.push(current);
    const oldest = this.windows.length > LEAD / WINDOW ? this.windows.shift() : undefined;
    this.detector.acceptWaveform(pcm.subarray(start, end));
    if (this.detector.isDetected() && !this.speaking) {
      // Backdate only over the detector's own confirmation delay. Raw
      // amplitude does not identify which windows the detector classified as speech.
      const onsetStart = Math.max(this.detectorStart, start - this.onsetDelayWindows * WINDOW);
      const onset = this.windows.find(window => window.start === onsetStart) ?? current;
      this.onsetUs ??= onset.atUs;
      this.captureStart ??= onset.start;
      this.report(form, "start", onset.atUs);
      this.speaking = true;
      this.lastPrefix = start - PREVIEW_INTERVAL;
    }
    if (!this.detector.isEmpty()) {
      this.detector.pop();
      if (this.speaking && this.onsetUs !== undefined) {
        this.report(form, "pause", hostUs);
        form.prefix(this.onsetUs, hostUs, pcm.subarray(this.captureStart ?? start, end));
      }
      this.speaking = false;
    } else if (this.speaking && this.onsetUs !== undefined && end - this.lastPrefix >= PREVIEW_INTERVAL) {
      this.lastPrefix = end;
      // A growing cumulative prefix is optional. A blocked decode never stalls the detector.
      form.prefix(this.onsetUs, hostUs, pcm.subarray(this.captureStart ?? start, end));
    }
    for (const check of form.checks.values()) {
      if (hostUs >= check.deadlineUs + VOICE_FORM_COVERAGE_ACK_TIMEOUT_MS * 1000) {
        form.cover(check, null);
      } else if (oldest !== undefined && oldest.atUs >= check.deadlineUs) {
        if (this.fromUs > check.openedUs) form.cover(check, null);
        else form.cover(check, { fromUs: this.fromUs, throughUs: oldest.atUs });
      }
    }
  }

  finish(form: RecordingFormObserver, dropped: boolean) {
    if (dropped && this.throughUs !== undefined) this.report(form, "invalidated", this.throughUs);
    this.detector.reset();
    this.onsetUs = undefined;
    this.detectorStart = undefined;
    this.captureStart = undefined;
    this.speaking = false;
    if (dropped) { this.fromUs = undefined; this.windows.length = 0; }
  }

  closingPause(form: RecordingFormObserver, pcm: Float32Array, offset: number, ordinaryMs: number, hostNowUs: () => number) {
    if (!this.speaking || ordinaryMs >= FORM_PAUSE_MS) return;
    return () => {
      // Consult only the frames needed to distinguish the two endpoints, with
      // two extra detector windows for rounding. New captures, the WAV read
      // position and the deadline watermark still belong to the ordinary scan.
      const tail = Math.ceil((FORM_PAUSE_MS - ordinaryMs) * 16 / WINDOW) + 2;
      const end = Math.min(pcm.length, offset + tail * WINDOW);
      for (let at = offset; at < end; at += WINDOW) {
        this.detector.acceptWaveform(pcm.subarray(at, Math.min(at + WINDOW, end)));
        if (!this.detector.isEmpty()) {
          this.report(form, "pause", hostNowUs());
          break;
        }
      }
    };
  }
}

/** One capture directive authorizes at most one batch. A null result asks playback to poll again. */
export function recordingSegments(samples: Float32Array, createVad: (endOfSpeechMs: number) => Vad, signal: AbortSignal,
  hostNowUs: () => number, formOnsetDelayWindows = 0) {
  let speechStartUs: number | undefined;
  let vad: Vad | undefined;
  let duration: number | undefined;
  let offset = 0;
  let captureRevision: string | undefined;
  let pendingStart = 0;
  let readThrough = 0;
  let detectorBase = 0;
  let discardedThrough = 0;
  let previewOnset: number | undefined;
  let previewThrough = 0;
  let lastReady = -Infinity;
  let formActivity: RecordingFormActivity | undefined;
  let resetFormActivity = false;
  // The WAV has no host clock. Date each 512-sample window when playback feeds it to the detector.
  // VAD segment indices start at zero again on reset. Ordinary playback needs no timestamp table.
  const windowTimes: number[] = [];
  return {
    hostNowUs,
    get exhausted() { return offset === samples.length && (vad?.isEmpty() ?? true); },
    async next({ revision, captureRevision: current = revision, endOfSpeechMs, held, preview, observe, form }: Parameters<RecordingSegments["next"]>[0]) {
      await setImmediate(undefined, { signal });
      const ms = endOfSpeechMs ?? (held ? 800 : VOICE_CONFIG_DEFAULTS.endOfSpeechMs);
      if (current !== captureRevision) {
        formActivity = undefined;
        // Even a missed mute/unmute revokes every sample seen under the old capture.
        previewOnset = undefined;
        speechStartUs = undefined;
        previewThrough = readThrough;
        lastReady = -Infinity;
        offset = readThrough;
        pendingStart = readThrough;
        detectorBase = readThrough;
        windowTimes.length = 0;
        vad?.reset();
        captureRevision = current;
      }
      if (formActivity?.stream !== form?.stream) {
        formActivity = form ? new RecordingFormActivity(form.stream, createVad(FORM_PAUSE_MS), formOnsetDelayWindows) : undefined;
      } else if (resetFormActivity && form) {
        formActivity?.finish(form, false);
      }
      resetFormActivity = false;
      if (!vad || ms !== duration) {
        vad = createVad(ms);
        duration = ms;
        // The recording owns its PCM. Re-feed only the unfinished portion to the new
        // detector in normal, interruptible batches, including speech before VAD onset.
        offset = pendingStart;
        detectorBase = offset;
        windowTimes.length = 0;
      }
      const end = Math.min(offset + BATCH, samples.length);
      while (offset < end && vad.isEmpty()) {
        const next = Math.min(offset + WINDOW, end);
        const stamp = held || (form && next > readThrough) ? hostNowUs() : undefined;
        if (held) windowTimes.push(stamp!);
        if (form && next > readThrough && stamp !== undefined) formActivity?.frame(form, samples, offset, next, stamp);
        vad.acceptWaveform(samples.subarray(offset, next));
        offset = next;
        const detected = vad.isDetected();
        if (!detected) pendingStart = Math.max(pendingStart, offset - LEAD);
        if (offset === samples.length) vad.flush();
        if ((preview || observe) && pendingStart >= discardedThrough && offset - pendingStart <= MAX_SEGMENT) {
          if ((detected || !vad.isEmpty()) && (previewOnset === undefined || (vad.isEmpty() && offset - previewThrough >= PREVIEW_INTERVAL))) {
            previewOnset ??= windowTimes.at(-1) ?? hostNowUs();
            previewThrough = offset;
            // At the endpoint, playback already has the complete segment to decode.
            if (preview && detected) {
              speechStartUs = previewOnset;
              await preview.update(speechStartUs, samples.subarray(pendingStart, offset), formActivity?.onsetUs);
            }
            observe?.({ preview: "audio", onset: previewOnset,
              samples: vad.isEmpty() ? samples.subarray(pendingStart, offset) : undefined });
          }
          if (observe && !detected && previewOnset === undefined && performance.now() - lastReady >= 2000) {
            lastReady = performance.now();
            observe({ preview: "ready" });
          }
        }
      }
      readThrough = Math.max(readThrough, offset);
      if (!vad.isEmpty()) {
        pendingStart = offset;
        const { start, samples: phrase } = vad.front();
        vad.pop();
        const onset = detectorBase + start;
        const transcriptOnset = previewOnset;
        const speechOnset = speechStartUs;
        speechStartUs = undefined;
        previewOnset = undefined;
        lastReady = -Infinity;
        if (onset < discardedThrough || offset - onset > MAX_SEGMENT) {
          if (form) formActivity?.finish(form, true);
          await preview?.finish();
          return { done: false, value: null };
        }
        resetFormActivity = formActivity !== undefined;
        const formOnset = formActivity?.onsetUs;
        const formPause = !held && form ? formActivity?.closingPause(form, samples, offset, ms, hostNowUs) : undefined;
        if (!held && speechOnset === undefined) return { done: false, value: { samples: phrase, onset: transcriptOnset, formOnset, formPause } };
        const startUs = held ? windowTimes[Math.floor(start / WINDOW)] : speechOnset;
        const lastUs = held ? windowTimes[Math.floor((start + phrase.length - 1) / WINDOW)] : hostNowUs();
        if (startUs === undefined || lastUs === undefined) throw new Error("Missing playback time for a held speech segment");
        // A delay edit can replay the first window after we already reported onset.
        const capture = { startUs: Math.min(startUs, speechOnset ?? startUs), speechStartUs: speechOnset,
          endMs: Math.ceil((lastUs + 1) / 1000) };
        return { done: false, value: { samples: phrase, onset: transcriptOnset, capture, formOnset, formPause } };
      }
      // Bound the native buffer while an overlong command is still in progress.
      // Replay enough context to recognize even the longest allowed pause. A segment
      // starting in the discarded command is ineligible, including after another delay edit.
      if (offset - pendingStart > MAX_SEGMENT + LEAD) {
        if (form) formActivity?.finish(form, true);
        await preview?.finish();
        speechStartUs = undefined;
        previewOnset = undefined;
        discardedThrough = offset;
        pendingStart = offset - DISCARD_LOOKBACK;
        offset = pendingStart;
        detectorBase = pendingStart;
        vad.reset();
        windowTimes.length = 0;
      }
      return offset === samples.length ? { done: true, value: undefined } : { done: false, value: null };
    },
  } satisfies RecordingSegments;
}
