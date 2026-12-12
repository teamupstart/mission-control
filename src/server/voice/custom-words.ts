import { applyCustomWords, applyCustomWordsToTranscript, VOICE_CUSTOM_WORDS_FLAG, type CustomWordTiming, type VoiceCustomWord } from "@shared/voice-custom-words.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { getVoiceConfig } from "./config.ts";

// Where the daemon applies custom words: every listener transcript before anything reads it.
//
// - `POST /voice/utterances`: a final transcript, its text and word timings, before the router
//   splits, routes, records it in Recently heard or types it into a focused field (dictation).
// - `POST /voice/listener/speech` with `phase: "preview"`: the live words typed into a focused
//   field while a phrase is still being spoken.
// - `POST /voice/listener/transcript` with `phase: "words"`: the live transcript card.
// - `POST /voice/listener/dictation` carries only counts of open dictation phrases, never words,
//   so it has nothing to correct.
//
// The list itself is read here and nowhere else in the daemon's speech path: it is never sent
// to a decision model, telemetry or an issue report. A decision model sees only corrected text.

/** The custom words in force: none while the preview is off. */
export function activeCustomWords(): readonly VoiceCustomWord[] {
  return featureEnabled(VOICE_CUSTOM_WORDS_FLAG) ? getVoiceConfig().customWords : [];
}

export function correctHeardText(text: string): string {
  return applyCustomWords(text, activeCustomWords());
}

export function correctHeardTranscript<T extends { text: string; words: readonly CustomWordTiming[] }>(transcript: T): T {
  return applyCustomWordsToTranscript(transcript, activeCustomWords());
}
