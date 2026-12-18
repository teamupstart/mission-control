import { setTimeout as sleep } from "node:timers/promises";
import { transcriptTail, VOICE_FOCUS_UNCONFIRMED_HEADER, VOICE_HELLO_INTERVAL_MS, type VoiceFormActivity,
  type VoiceFormCheck, type VoiceFormCoverage } from "../shared/voice.ts";
import { ListenerClient, type CaptureBounds } from "./client.ts";
import { tokenWords, type Recognition } from "./words.ts";
import type { VoiceListenerVocabulary } from "../shared/voice-custom-words.ts";

type Segment = { samples: Float32Array; capture?: CaptureBounds; onset?: number; formOnset?: number; formPause?: () => void };
type Preview = { preview: "ready" } | { preview: "audio"; onset: number; samples?: Float32Array };
type FormCapture = { sequence: number; sentSequence?: number; decoding: boolean; reportFailed: boolean };
type FormInvalidation = Pick<VoiceFormActivity, "onsetUs" | "atUs" | "sequence">;
type FormChannel = { stream: string; revision: string; pending: number; drained: Promise<void>; closed: boolean;
  unprovenThroughUs: number; checks: Map<string, VoiceFormCheck>; captures: Map<number, FormCapture>;
  pendingInvalidations: number; failedInvalidations: Map<number, FormInvalidation> };
export type ObserveRecording = (sample: Preview) => void;
type Step = IteratorResult<Segment | null, void>;
interface SpeechPreview {
  update(speechStartUs: number, samples: Float32Array, formOnset?: number): Promise<void>;
  finish(): Promise<void>;
}

export interface RecordingFormObserver {
  stream: string;
  checks: ReadonlyMap<string, VoiceFormCheck>;
  activity(phase: "start" | "pause" | "invalidated", onsetUs: number, atUs: number): void;
  prefix(onsetUs: number, atUs: number, samples: Float32Array): void;
  cover(check: VoiceFormCheck, coverage: VoiceFormCoverage["coverage"]): void;
}

export interface RecordingSegments {
  /** EOF can be checked while muted without reading more audio. */
  readonly exhausted: boolean;
  readonly hostNowUs?: () => number;
  next(directive: { revision: string; captureRevision?: string; endOfSpeechMs?: number; held?: true; preview?: SpeechPreview;
    observe?: ObserveRecording; form?: RecordingFormObserver }): Step | Promise<Step>;
  return?(): unknown;
}

/** File playback is a finite listener session. A changed directive invalidates only the segment decoded under it. */
export async function playRecording(client: ListenerClient,
  open: (signal: AbortSignal) => RecordingSegments,
  decode: (samples: Float32Array, roster: string[], vocabulary?: VoiceListenerVocabulary) => Promise<Recognition>,
  decodePreview?: (samples: Float32Array, vocabulary?: VoiceListenerVocabulary) => Promise<Recognition>): Promise<void> {
  const lifetime = new AbortController();
  const segments = open(lifetime.signal);
  async function hello() {
    const response = await client.hello({ reportsSpeechOnset: true, boostsVocabulary: true }, lifetime.signal);
    await response.body?.cancel();
    if (!response.ok) throw new Error("Listener hello refused: " + response.status);
  }
  async function heartbeat() {
    for (;;) {
      await sleep(VOICE_HELLO_INTERVAL_MS, undefined, { signal: lifetime.signal });
      await hello();
    }
  }
  let speech: { revision: string; onset: number; dictating: boolean } | undefined;
  async function finishSpeech() {
    if (!speech) return;
    const { revision, onset } = speech;
    speech = undefined;
    await client.speech(revision, onset, { phase: "finish" }, AbortSignal.timeout(1500));
  }

  // A detector batch may offer many growing prefixes. Keep only the newest waiting
  // prefix and at most one active decode, even across a final or a capture change.
  let pending: { sample: Preview; revision: string; signal: AbortSignal; vocabulary?: VoiceListenerVocabulary } | undefined;
  let previewRunning = false;
  let previewCapture: AbortController | undefined;
  let previewRevision: string | undefined;
  let formChannel: FormChannel | undefined;
  function noteReportGap(feed: FormChannel, capture: FormCapture | undefined) {
    feed.unprovenThroughUs = Math.max(feed.unprovenThroughUs, segments.hostNowUs?.() ?? Infinity);
    if (capture) capture.reportFailed = true;
  }
  async function sendFormInvalidation(feed: FormChannel, { onsetUs, atUs, sequence }: FormInvalidation, signal = lifetime.signal) {
    if (await client.formReport({ stream: feed.stream, onsetUs, atUs, phase: "invalidated", sequence }, feed.revision, signal)) {
      feed.failedInvalidations.delete(onsetUs);
    } else {
      // The daemon may still reserve this capture even after local retirement.
      feed.failedInvalidations.set(onsetUs, { onsetUs, atUs, sequence });
      noteReportGap(feed, undefined);
    }
  }
  function retireFormCapture(feed: FormChannel | undefined, onsetUs: number) {
    const capture = feed?.captures.get(onsetUs);
    if (feed && capture?.reportFailed) noteReportGap(feed, capture);
    feed?.captures.delete(onsetUs);
    return capture?.sequence;
  }
  async function drainFormReports() {
    if (formChannel?.pending) await Promise.race([formChannel.drained, sleep(1000, undefined, { ref: false })]);
  }
  function discardPreviews() {
    pending = undefined;
    previewCapture?.abort();
    previewCapture = undefined;
  }
  async function drainPreviews() {
    if (previewRunning || !decodePreview) return;
    previewRunning = true;
    try {
      while (pending) {
        const { sample, revision, signal, vocabulary } = pending;
        pending = undefined;
        try {
          if (sample.preview === "ready") {
            await client.transcript({ phase: "ready" }, revision, signal);
          } else if (await client.transcript({ phase: "audio", onset: sample.onset }, revision, signal)
              && sample.samples && !signal.aborted) {
            const words = await decodePreview(sample.samples, vocabulary);
            if (words.text.trim() && !signal.aborted) {
              await client.transcript({ phase: "words", onset: sample.onset, text: transcriptTail(words.text) }, revision, signal);
            }
          }
        } catch {
          // Revocation, a refused preview or an undecodable prefix cannot interrupt addressing.
        }
      }
    } finally {
      previewRunning = false;
    }
  }
  async function play() {
    while (!segments.exhausted) {
      let directive = await client.poll(undefined, lifetime.signal);
      while (!directive.capture) {
        discardPreviews();
        if (formChannel) formChannel.closed = true;
        formChannel = undefined;
        await finishSpeech();
        directive = await client.poll(directive.revision, lifetime.signal, directive.formCapture?.stream);
      }
      const captureRevision = directive.captureRevision ?? directive.revision;
      if (speech && speech.revision !== captureRevision) await finishSpeech();
      const preview: SpeechPreview = {
        finish: finishSpeech,
        async update(onset, samples, formOnset) {
          if (!speech || speech.onset !== onset) {
            await finishSpeech();
            speech = { revision: captureRevision, onset, dictating: false };
            speech.dictating = await client.speech(captureRevision, onset, { phase: "start" }, lifetime.signal, formOnset);
          } else if (!speech.dictating) {
            speech.dictating = await client.speech(captureRevision, onset, { phase: "focus" }, lifetime.signal, formOnset);
          }
          if (speech.dictating) {
            let result: Recognition;
            try {
              // A focused field takes no roster names, but the custom words still apply there.
              result = await decode(samples, [], directive.vocabulary);
            } catch {
              lifetime.signal.throwIfAborted();
              // A partial prefix can be undecodable even when the full utterance is valid.
              return;
            }
            if (result.text.trim()) {
              // Unchanged words can belong to a newly focused field.
              try {
                speech.dictating = await client.speech(captureRevision, onset, { phase: "preview", text: result.text }, lifetime.signal, formOnset);
              } catch {
                lifetime.signal.throwIfAborted();
                console.warn("Voice listener could not deliver a dictation preview.");
              }
            }
          }
        },
      };
      if (captureRevision !== previewRevision) discardPreviews();
      previewRevision = captureRevision;
      const observe: ObserveRecording | undefined = decodePreview && (sample => {
        previewCapture ??= new AbortController();
        pending = { sample, revision: captureRevision, signal: previewCapture.signal, vocabulary: directive.vocabulary };
        void drainPreviews();
      });
      const channel = directive.formCapture;
      if (formChannel?.stream !== channel?.stream || formChannel?.revision !== captureRevision) {
        if (formChannel) formChannel.closed = true;
        formChannel = channel ? { stream: channel.stream, revision: captureRevision, pending: 0, drained: Promise.resolve(),
          unprovenThroughUs: -Infinity, closed: false, checks: new Map(), captures: new Map(),
          pendingInvalidations: 0, failedInvalidations: new Map() } : undefined;
      }
      const feed = formChannel;
      let form: RecordingFormObserver | undefined;
      if (feed) {
        if (channel?.check) feed.checks.set(channel.check.id, channel.check);
        const enqueue = (send: () => Promise<unknown>, invalidates = false) => {
          feed.pending++;
          if (invalidates) feed.pendingInvalidations++;
          feed.drained = feed.drained.then(async () => {
            try {
              if (!feed.closed) await send();
            } finally {
              feed.pending--;
              if (invalidates) feed.pendingInvalidations--;
            }
          });
        };
        const push = (report: VoiceFormActivity | VoiceFormCoverage) => {
          if (feed.closed) return;
          const capture = "phase" in report ? feed.captures.get(report.onsetUs) : undefined;
          if (feed.pending >= 64) {
            if ("phase" in report) {
              const sequence = capture?.reportFailed ? undefined : capture?.sentSequence;
              noteReportGap(feed, capture);
              // Reserve one cleanup per capture that may have reached the daemon.
              // The failed flag suppresses its remaining queued activity.
              if (sequence !== undefined) {
                const { onsetUs } = report;
                enqueue(() => sendFormInvalidation(feed, { onsetUs, atUs: onsetUs, sequence: sequence + 1 }), true);
              }
            }
            return;
          }
          enqueue(async () => {
            if (capture?.reportFailed) return;
            if ("coverage" in report) {
              // Retry cleanup when a fresh window would otherwise prove coverage.
              // Give the whole batch the same time budget as one form report.
              if (!feed.pendingInvalidations && report.coverage && report.openedUs > feed.unprovenThroughUs &&
                  feed.failedInvalidations.size) {
                const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(1000)]);
                for (const invalidation of feed.failedInvalidations.values()) {
                  if (signal.aborted || feed.closed) break;
                  await sendFormInvalidation(feed, invalidation, signal);
                }
                noteReportGap(feed, undefined);
              }
              const gap = feed.pendingInvalidations > 0 || feed.failedInvalidations.size > 0 || report.openedUs <= feed.unprovenThroughUs ||
                [...feed.captures.values()].some(item => item.reportFailed);
              const coverage = !gap && report.coverage ? { ...report.coverage,
                fromUs: Math.max(report.coverage.fromUs, feed.unprovenThroughUs + 1) } : null;
              await client.formReport({ ...report, coverage }, captureRevision, lifetime.signal);
              return;
            }
            if (capture) capture.sentSequence = report.sequence;
            if (report.phase === "invalidated") {
              await sendFormInvalidation(feed, report);
              return;
            }
            if (!await client.formReport(report, captureRevision, lifetime.signal)) {
              const overflowed = capture?.reportFailed;
              noteReportGap(feed, capture);
              if (!overflowed) {
                // The next sequence invalidates whether the daemon received
                // the failed report or detects a sequence gap.
                const { onsetUs } = report;
                await sendFormInvalidation(feed, { onsetUs, atUs: onsetUs, sequence: report.sequence + 1 });
              }
            }
          }, "phase" in report && report.phase === "invalidated");
        };
        const number = (sample: VoiceFormActivity) => {
          const capture = feed.captures.get(sample.onsetUs) ?? { sequence: 0, decoding: false, reportFailed: false };
          capture.sequence++;
          feed.captures.set(sample.onsetUs, capture);
          return { ...sample, sequence: capture.sequence };
        };
        form = {
          stream: feed.stream,
          checks: feed.checks,
          activity(phase, onsetUs, atUs) {
            push(number({ stream: feed.stream, phase, onsetUs, atUs, sequence: 1 }));
            if (phase === "invalidated") retireFormCapture(feed, onsetUs);
          },
          prefix(onsetUs, atUs, samples) {
            // A private preview belongs to one capture. Its native decode can
            // outlive the final, but its completion cannot publish or block later words.
            const capture = feed.captures.get(onsetUs);
            if (!decodePreview || !capture || capture.decoding || capture.reportFailed) return;
            capture.decoding = true;
            void Promise.resolve().then(() => decodePreview(samples, directive.vocabulary)).then(({ text }) => {
              if (!feed.closed && feed.captures.get(onsetUs) === capture && text.trim() && text.length <= 16_384) {
                push(number({ stream: feed.stream, phase: "words", onsetUs, atUs, sequence: 1, text }));
              }
            }).catch(() => {}).finally(() => { capture.decoding = false; });
          },
          cover(check, coverage) {
            feed.checks.delete(check.id);
            push({ ...check, stream: feed.stream, coverage });
          },
        };
      }
      const segment = await segments.next({ ...directive, preview, observe, form });
      if (segment.done) {
        await drainFormReports();
        return;
      }
      if (segment.value === null) continue;
      lifetime.signal.throwIfAborted();
      // The final starts immediately. A short recording can still have its first
      // audio report in flight, so let that preview publish until the final supersedes it.
      const capturedAt = Date.now();
      const { formOnset, formPause } = segment.value;
      const formCapture = formOnset === undefined ? undefined : feed?.captures.get(formOnset);
      const pause = formPause && setImmediate(formPause);
      let formSequence: number | undefined;
      const drainCapture = async () => {
        if (formOnset !== undefined) await drainFormReports();
        if (feed && formCapture && formCapture.sentSequence === undefined && !formCapture.reportFailed) {
          // A private backlog cannot delay ordinary settlement indefinitely.
          // A start still queued after the drain must never reach the daemon.
          noteReportGap(feed, formCapture);
        }
      };
      const invalidateForm = async () => {
        if (!feed || formOnset === undefined || formSequence === undefined) return;
        feed.pendingInvalidations++;
        try {
          await drainCapture();
          if (formCapture?.sentSequence !== undefined) {
            await sendFormInvalidation(feed, { onsetUs: formOnset, atUs: formOnset, sequence: formSequence + 1 });
          }
        } finally {
          feed.pendingInvalidations--;
        }
      };
      let result: Recognition | undefined;
      try {
        result = await decode(segment.value.samples, speech?.dictating ? [] : directive.roster, directive.vocabulary);
      } finally {
        if (pause) clearImmediate(pause);
        if (formOnset !== undefined) formSequence = retireFormCapture(feed, formOnset);
        if (!result) await invalidateForm();
      }
      lifetime.signal.throwIfAborted();
      if (!result.text.trim()) {
        await invalidateForm();
        await finishSpeech();
        discardPreviews();
        continue;
      }
      if (formOnset !== undefined) await drainCapture();
      let response: Response | null;
      try {
        response = await client.utterance(result.text, tokenWords(result), captureRevision, capturedAt, lifetime.signal,
          segment.value.capture, segment.value.formOnset);
      } catch (error) {
        await invalidateForm();
        // Preserve the upload error if the connection also dropped before cleanup.
        await finishSpeech().catch(() => {});
        throw error;
      }
      discardPreviews();
      if (!response) {
        await invalidateForm();
        await finishSpeech();
        console.warn("Voice listener dropped one segment after waiting for push-to-talk release.");
        continue;
      }
      if (!response.ok) {
        await invalidateForm();
        await response.body?.cancel();
        throw new Error("Utterance HTTP " + response.status);
      }
      const acknowledgment = await response.json().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      if (typeof acknowledgment?.accepted !== "boolean") throw new Error("Invalid voice utterance acknowledgment");
      if (acknowledgment.accepted) {
        if (segment.value.onset !== undefined) await client.transcript({ phase: "words", onset: segment.value.onset, text: transcriptTail(result.text), final: true },
          captureRevision, lifetime.signal);
        speech = undefined; // The final utterance closes its onset on the daemon.
      } else {
        await invalidateForm();
        await finishSpeech();
        if (response.headers.get(VOICE_FOCUS_UNCONFIRMED_HEADER) === "1") {
          console.warn("Voice listener skipped one phrase because editor focus could not be confirmed.");
          continue;
        }
        const current = await client.poll(undefined, lifetime.signal);
        if ((current.captureRevision ?? current.revision) === captureRevision) throw new Error("Daemon refused the capture");
        // Capture changed during decoding. Discard this segment and continue from the next one.
      }
    }
  }
  try {
    if (segments.exhausted) return;
    await hello();
    await Promise.race([heartbeat(), play()]);
  } finally {
    discardPreviews();
    lifetime.abort();
    try { await finishSpeech(); } finally { await segments.return?.(); }
  }
}
