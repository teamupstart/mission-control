import { z } from "zod";
import type { VoiceConfig, VoiceModelState, VoiceState } from "./voice.ts";

export const VOICE_SPEECH_DEFAULT_NEURAL = "supertonic-3/F4";
export const VOICE_SPEECH_SPEED_INCREASE = { min: 0, max: 100, default: 25 } as const;
export const SpeechSpeedIncreaseSchema = z.int().min(VOICE_SPEECH_SPEED_INCREASE.min).max(VOICE_SPEECH_SPEED_INCREASE.max);
export const VOICE_SPEECH_PREPARE_LIMIT_MS = 15_000;
/** Floor, ceiling and length scaling for one neural synthesis request at 1x synthesis cost. */
export const VOICE_SYNTHESIS_TIMEOUT_MIN_MS = VOICE_SPEECH_PREPARE_LIMIT_MS;
export const VOICE_SYNTHESIS_TIMEOUT_MAX_MS = 30_000;
export const VOICE_SYNTHESIS_TIMEOUT_BASE_CHARS = 200;
export const VOICE_SYNTHESIS_TIMEOUT_MS_PER_EXTRA_CHAR = 50;

/**
 * Per-request neural synthesis timeout in milliseconds. Supertonic 3 always synthesizes at 1x
 * before WSOLA time-stretching, so this scales only with input length and never shrinks at
 * faster playback speeds.
 */
export function synthesisTimeoutMs(text: string): number {
  const extraChars = Math.max(0, text.trim().length - VOICE_SYNTHESIS_TIMEOUT_BASE_CHARS);
  return Math.min(
    VOICE_SYNTHESIS_TIMEOUT_MAX_MS,
    VOICE_SYNTHESIS_TIMEOUT_MIN_MS + extraChars * VOICE_SYNTHESIS_TIMEOUT_MS_PER_EXTRA_CHAR,
  );
}
/**
 * How long a listener has to report `started` after handoff or part advance.
 * Sized to absorb transient 2-5 s daemon stalls without masking a wedged listener.
 */
export const VOICE_SPEECH_START_LIMIT_MS = 6_000;
/**
 * Margin beyond WAV duration before a playing audio part times out. Accounts for
 * `Playback.swift`'s 250 ms decay sleep (4,750 ms net margin).
 */
export const VOICE_SPEECH_END_MARGIN_MS = 5_000;
export const VOICE_SPEECH_SYSTEM_LIMIT_MS = 10_000;
/** How long the daemon waits for `ended` after requesting Stop before reporting `speech_stop_unconfirmed`. */
export const VOICE_SPEECH_CONFIRM_LIMIT_MS = 10_000;
/** Minimum daemon event-loop stall or timer overshoot that qualifies for one-shot deadline grace. */
export const VOICE_SPEECH_STALL_THRESHOLD_MS = 1_500;
/** One-shot grace extension after a detected daemon stall so queued callbacks and retries can drain. */
export const VOICE_SPEECH_STALL_GRACE_MS = 3_000;
export const SPEAKER_HOLD_MS = 800;
export const SPEAKER_FADE_MS = 200;
export const VOICE_INSTANCE_HEADER = "x-mission-voice-instance";
export const SpeechInstanceSchema = z.string().min(22).max(256).regex(/^[A-Za-z0-9_+/=-]+$/u);
export const SpeechVoiceSchema = z.object({ engine: z.enum(["neural", "system"]), id: z.string().min(1).max(256) }).strict();
export type VoiceSpeechVoice = z.infer<typeof SpeechVoiceSchema>;
export const SpeechHelloSchema = z.object({
  audio: z.boolean(),
  systemVoices: z.array(z.object({ id: z.string().min(1).max(256), name: z.string().min(1).max(256),
    language: z.string().max(64), quality: z.enum(["premium", "enhanced", "default"]) })).max(256),
  /**
   * The listener plays one job as ordered parts under a single capture pause (`voice-answer-length`):
   * it reads `part` and `last` on an `audio` directive, fetches `?part=`, and posts `part-ended`
   * between parts. Absent means false: such a listener only ever receives single-part jobs.
   */
  audioParts: z.boolean().optional(),
});
type Entry = { id: string; name: string; detail: string };
export interface VoiceSpeechCatalog { neural: Entry[]; system: Entry[] }
/**
 * What a spoken line is for. `ask` asks a routing question, `audition` plays a sample,
 * `announcement` is a session's or resident's own line, `confirmation` says who a voice focus
 * opened, and `reply` replays a stored inbox Reply on the operator's Play. All but `announcement`
 * and `reply` use Mission Control's own voice at interactive priority; those two speak in the
 * speaker's own voice. Append-only: a recovered hold names its purpose.
 */
export const VOICE_SPEECH_PURPOSES = ["ask", "audition", "announcement", "confirmation", "reply"] as const;
export type VoiceSpeechPurpose = (typeof VOICE_SPEECH_PURPOSES)[number];
export interface VoiceSpeechJob {
  id: string; purpose: VoiceSpeechPurpose; text: string; voice: VoiceSpeechVoice | null; cardId: string | null;
  state: "preparing" | "ready" | "speaking" | "stopping" | "finished" | "stopped" | "failed" | "timed-out";
  /** The current part's duration: the whole line's for a single-part job. */
  durationMs: number | null; holder: string | null;
  /** A multi-part job's current part (1-based) and how many it has. Absent on a single-part job. */
  part?: number; parts?: number;
}
export interface SpeechPartId {
  jobId: string;
  /** One-based, including 1 for a single-part job. */
  part: number;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/** Slice the original text at spoken words only. Standalone punctuation
 * stays in the preceding slice, or with the first word at the start. */
export function captionWordOffsets(text: string) {
  const starts: number[] = [];
  for (const token of text.matchAll(/\S+/gu)) {
    let first = true;
    for (const word of segmenter.segment(token[0])) {
      if (!word.isWordLike || !/[\p{L}\p{N}]/u.test(word.segment)) continue;
      starts.push(starts.length === 0 ? 0 : first ? token.index : token.index + word.index);
      first = false;
    }
  }
  return starts;
}

/** Live reveals and interruption cutoffs use the same playback cues.
 * A burst already reached by the listener's prefix cannot time another word. */
export function captionTiming(wordStartsMs: number[] = [], pcmStartsMs: number[] = []) {
  const matched = wordStartsMs.length;
  const lastMatch = wordStartsMs.at(-1) ?? -1;
  const times = wordStartsMs.concat(pcmStartsMs.slice(matched).filter(time => time > lastMatch));
  return {
    matched, times,
    countAt(elapsed: number) {
      const next = times.findIndex(time => time > elapsed);
      return next < 0 ? times.length : next;
    },
  };
}

export function sameSpeechPart(a: SpeechPartId, b: SpeechPartId): boolean {
  return a.jobId === b.jobId && a.part === b.part;
}

/** Only the currently playing part can carry words, and only while captions are enabled. */
export interface SpeakerOverlayState {
  /** Orders listener starts and stops across progress reads and the event stream on this daemon. */
  playbackRevision: number;
  captions: boolean;
  /** Daemon monotonic time when the outgoing part finished or was interrupted. */
  stoppedAt?: number;
  /** Identifies the outgoing part even on interruption, without retaining its text. */
  stoppedPart?: SpeechPartId & {
    completed: boolean;
    /** Listener and fallback cues reached by the original stop time. */
    spokenWords?: number;
    /** Length of the listener's matched prefix, including onsets past the stop. */
    matchedWords?: number;
  };
  /** The call sign belongs to a specific part even when caption text is withheld. */
  current: SpeechPartId & {
    name: string;
    caption?: SpeechPartId & {
      text: string;
      /** Monotonic daemon time, meaningful only on that daemon. */
      startedAt: number;
      /** Playback progress at publication, including for a mid-part reconnect. */
      elapsedMs: number;
      durationMs: number;
      /** Speech activity in the WAV, used only beyond the matched prefix. */
      pcmStartsMs?: number[];
      /** Confirmed word onsets relative to this WAV. Empty while alignment is pending. */
      wordStartsMs?: number[];
    };
  } | null;
}
export interface VoiceSpeechState {
  /** Orders display preference changes even when the overlay itself is absent. */
  overlaySettingsRevision?: number;
  /** Absent when disabled, so even a fading line can be removed immediately. */
  overlay?: SpeakerOverlayState;
  voice: VoiceSpeechVoice | null; reason: string | null; catalog: VoiceSpeechCatalog; model: VoiceModelState;
  job: Pick<VoiceSpeechJob, "id" | "purpose" | "state" | "cardId"> | null;
  lastAudition: { id: string; state: "finished" | "stopped" | "failed" | "timed-out" } | null;
}
/** How many attempts the daemon allows when synthesizing a later part of a multi-part job. */
export const VOICE_SPEECH_PART_SYNTHESIS_ATTEMPTS = 2;
/** How long the daemon gives each attempt to synthesize a later part of a multi-part job. */
export const VOICE_SPEECH_PART_SYNTHESIS_LIMIT_MS = VOICE_SPEECH_PREPARE_LIMIT_MS;
/**
 * The longest a listener waits after one part ends for the directive that names the next.
 * Budgets each synthesis attempt for both length-scaled timeout and a transient daemon stall
 * (`VOICE_SPEECH_PART_SYNTHESIS_LIMIT_MS + VOICE_SPEECH_START_LIMIT_MS` per attempt), plus
 * `VOICE_SPEECH_START_LIMIT_MS` for part-ended and directive handoff (48 s total).
 */
export const VOICE_SPEECH_PART_WAIT_MS =
  VOICE_SPEECH_START_LIMIT_MS +
  (VOICE_SPEECH_PART_SYNTHESIS_LIMIT_MS + VOICE_SPEECH_START_LIMIT_MS) * VOICE_SPEECH_PART_SYNTHESIS_ATTEMPTS;
export const SpeakDirectiveSchema = z.union([
  z.object({ id: z.string(), stop: z.literal(true) }),
  /**
   * `part` (1-based) and `last` are present only on a multi-part job, and only for a listener that
   * advertised `audioParts`. Each part's audio is fetched with `?part=`; every part but the last
   * ends with a `part-ended` event, and the last with `ended`, which releases the hold.
   */
  z.object({ id: z.string(), kind: z.literal("audio"), durationMs: z.number().nonnegative(),
    part: z.int().min(1).optional(), last: z.boolean().optional() }),
  z.object({ id: z.string(), kind: z.literal("system"), voiceId: z.string(), text: z.string() }),
]);
export type SpeakDirective = z.infer<typeof SpeakDirectiveSchema>;

export function resolveSpeechVoice(config: VoiceConfig, catalog: VoiceSpeechCatalog,
  defaults = { neural: VOICE_SPEECH_DEFAULT_NEURAL }): Pick<VoiceSpeechState, "voice" | "reason"> {
  const selected = config.speech.voice;
  if (selected) return catalog[selected.engine].some(v => v.id === selected.id)
    ? { voice: selected, reason: null } : { voice: null, reason: "The selected voice is unavailable." };
  if (catalog.neural.some(v => v.id === defaults.neural)) return { voice: { engine: "neural", id: defaults.neural }, reason: null };
  for (const quality of ["premium", "enhanced", "default"]) {
    const system = catalog.system.find(v => v.detail === quality);
    if (system) return { voice: { engine: "system", id: system.id }, reason: null };
  }
  return { voice: null, reason: "No voice is ready." };
}

export function askSentence(names: readonly string[]): string | null {
  if (names.length === 2) return `${names[0]} or ${names[1]}?`;
  if (names.length === 3) return `${names[0]}, ${names[1]} or ${names[2]}?`;
  return null;
}

export function askAloudPossible(config: VoiceConfig, state: VoiceState): boolean {
  return config.whenUnsure === "ask" && state.mode === "listening" && state.capabilities["speech-output"]?.available === true;
}

/**
 * Whether a voice focus may say who it focused: "Say who you focused" and Speak replies aloud on,
 * a listener that can play speech, and a mode that is listening, muted, or waiting for the talk
 * key, so not auto-muted or holding the key, with no call detected. A focus decided at a
 * push-to-talk release therefore speaks after the release.
 */
export function focusLinePossible(config: VoiceConfig, state: VoiceState, callActive: boolean): boolean {
  return config.focusSpoken && config.speech.playback && !callActive &&
    (state.mode === "listening" || state.mode === "muted" || state.mode === "waiting-for-key") && state.capabilities["speech-output"]?.available === true;
}
