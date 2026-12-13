import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FocusCase, FocusOutcome } from "../../test/fixtures/voice-focus-corpus.ts";
import type { PrefixNoise } from "../../test/fixtures/voice-prefix-corpus.ts";
import { mixPlaylist, roomNoise, speechLevel, type PlaylistItem, type PlaylistWindow } from "./voice-prefix-fixtures.ts";
import { RATE, readWav, reseed, speech } from "./voice-preview-fixtures.ts";

/**
 * Audio for the focus command's measurement, built as the prefix-recovery playlists are: each labeled
 * case is one window of a 16 kHz playlist the release listener hears at microphone pace. The written
 * cases are spoken by macOS voices. The operator's own recording, when supplied, is a third set.
 * Nothing here writes outside the daemon's temporary home.
 */
export type FocusWindow = PlaylistWindow<FocusCase & { noise?: PrefixNoise; voice: string }>;
export interface FocusPlaylist { wav: string; windows: FocusWindow[] }

/** The four voices the prefix-recovery development set and the first-preview hold used. */
const DEVELOPMENT_VOICES = ["Samantha", "Daniel", "Karen", "Moira"];
/** Eight other voices for the holdout, the ones the prefix-recovery holdout used. */
const HOLDOUT_VOICES = ["Shelley (English (US))", "Eddy (English (US))", "Flo (English (UK))", "Reed (English (UK))", "Tessa",
  "Sandy (English (US))", "Kathy", "Rishi"];

/**
 * The room noises the prefix-recovery holdout used, each placed 80 to 200 ms before one holdout
 * command. The written "noise" cases speak their noise word instead; these put real sound there.
 */
export const FOCUS_HOLDOUT_NOISE: Readonly<Record<string, { noise: PrefixNoise; gapMs: number }>> = {
  hf01: { noise: "knock", gapMs: 120 },
  hf02: { noise: "cough", gapMs: 200 },
  hf03: { noise: "breath", gapMs: 80 },
  hf04: { noise: "clicks", gapMs: 150 },
  hf07: { noise: "typing", gapMs: 150 },
  hf09: { noise: "thump", gapMs: 180 },
  hf12: { noise: "double-knock", gapMs: 120 },
  hl01: { noise: "tap", gapMs: 100 },
};

/**
 * Written misspellings of the verb that a voice says exactly as the verb. The corpus spells them to test
 * the grammar on what a recognizer might write; spoken, they are the command, and the audio run scores
 * them as the command they sound like. Every other case is scored by its corpus label.
 */
export const FOCUS_AUDIO_SAID_AS: Readonly<Record<string, FocusOutcome>> = {
  v04: "focus:Steve", // "Fokus Steve"
  // "Fogus Max": not a word anyone says; a voice says it as "focus Max". Moved here after the first run.
  hv03: "focus:Max",
};

export type FocusSet = "dev" | "holdout" | "human";

/**
 * The operator's recording for the focus command (`MISSION_FOCUS_COMMAND_HUMAN_WAV`): a 16 kHz mono
 * WAV with a cue sheet beside it, the same path ending in `.json`, mapping corpus case ids to the
 * seconds `[from, to]` where that case is said. Only the cued cases are played, in the operator's voice.
 */
export function operatorFocusClips(wav: string | undefined, cases: readonly FocusCase[]): Map<string, Float32Array> | null {
  if (!wav) return null;
  const cues = wav.replace(/\.wav$/iu, "") + ".json";
  if (!existsSync(cues)) throw new Error(`MISSION_FOCUS_COMMAND_HUMAN_WAV needs a cue sheet at ${cues}`);
  const recording = readWav(wav);
  const sheet = JSON.parse(readFileSync(cues, "utf8")) as Record<string, [number, number]>;
  const known = new Set(cases.map(item => item.id));
  const unknown = Object.keys(sheet).filter(id => !known.has(id));
  if (unknown.length) throw new Error(`The cue sheet names cases the corpus does not have: ${unknown.join(", ")}`);
  return new Map(Object.entries(sheet).map(([id, [from, to]]) => [id, recording.slice(Math.round(from * RATE), Math.round(to * RATE))]));
}

/**
 * Build one set's playlist. `clips` are the operator's and play only in the `human` set: the
 * development set and the holdout are always spoken by macOS voices, so their numbers stay
 * comparable from run to run whether or not a recording is supplied.
 */
export function focusPlaylist(directory: string, set: FocusSet, cases: readonly FocusCase[], clips?: Map<string, Float32Array>): FocusPlaylist {
  reseed(23);
  const voices = set === "dev" ? DEVELOPMENT_VOICES : HOLDOUT_VOICES;
  const items: PlaylistItem<FocusWindow["case"]>[] = [];
  for (const [index, item] of cases.entries()) {
    const clip = set === "human" ? clips?.get(item.id) : undefined;
    if (set === "human" && !clip) continue;
    const voice = clip ? "operator" : voices[index % voices.length]!;
    const spoken = clip ?? speech(directory, voice, item.text);
    const noise = set === "holdout" ? FOCUS_HOLDOUT_NOISE[item.id] : undefined;
    items.push({ case: { ...item, voice, ...(noise && { noise: noise.noise }) }, spoken, recorded: !!clip,
      ...(noise && { noise: roomNoise(noise.noise, speechLevel(spoken)), gapMs: noise.gapMs }) });
  }
  const wav = join(directory, `focus-${set}.wav`);
  return { wav, windows: mixPlaylist(wav, items) };
}
