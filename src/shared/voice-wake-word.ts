import { z } from "zod";
import { VOICE_COMMON_WORDS } from "./voice-common-words.ts";
import { VOICE_FOCUS_VERB_WORDS } from "./voice-focus-verbs.ts";
import { heardForm, isPrefixFillerOrOpener, POSSESSIVE, relayedAt, spokenWords, VOICE_PREFIX_FILLERS } from "./voice-heard-words.ts";
import { VOICE_INBOX_COMMAND } from "./voice-inbox-command.ts";
import { editDistance, phoneticKey } from "./voice-names.ts";
import { VOICE_PRACTICE_RESERVED_CALL_SIGNS } from "./voice-practice-names.ts";
import { separatorWordProblem, VOICE_SEPARATOR_RESERVED, type SeparatorTiming } from "./voice-separator.ts";

/**
 * The wake word: with it required, Always-on speech does nothing until one special word is heard in
 * the first three words of a phrase. “Houston, Steve, check the build” is a message to Steve;
 * “Steve, check the build” is not heard at all. This module is the only matching rule. Whether the
 * word is needed right now is `VoiceStateStore.wakeWordGate()`.
 */
export const VOICE_WAKE_WORD_FLAG = "voice-wake-word" as const;
export const VOICE_WAKE_WORD_DEFAULT = "Houston";
/** How many spoken words at the start of a phrase are searched. */
export const VOICE_WAKE_WORD_WINDOW = 3;

/**
 * Words that start a command without the wake word. One of these as the wake word would turn the
 * command into a wake word and lose it. The form keywords are written out because the form registry
 * imports far more than this rule needs; `test/voice-wake-word.test.ts` holds the two together.
 */
const COMMAND_WORDS: readonly string[] = [...VOICE_SEPARATOR_RESERVED, ...VOICE_FOCUS_VERB_WORDS,
  VOICE_INBOX_COMMAND, "dispatch", "settings", "achievements", "talk"];

/** The same word: the same spelling, ignoring case and accents, or the same sound. Never one sound apart. */
function sameWord(a: string, b: string): boolean {
  const first = heardForm(a);
  const second = heardForm(b);
  if (first === second) return true;
  const key = phoneticKey(first);
  return key !== "" && key === phoneticKey(second);
}

/** Why `word` cannot be the wake word whatever else is configured, or null when it can. */
function wakeWordShapeProblem(word: string): string | null {
  const format = separatorWordProblem(word);
  if (format) return format;
  const trimmed = word.trim();
  if (POSSESSIVE.test(trimmed.toLowerCase())) return "Choose a word that does not end in an apostrophe and s.";
  if (isPrefixFillerOrOpener(heardForm(trimmed))) {
    return `“${trimmed}” is a word people say before anything else. Choose another word.`;
  }
  const command = COMMAND_WORDS.find((candidate) => sameWord(candidate, trimmed));
  if (!command) return null;
  return heardForm(command) === heardForm(trimmed)
    ? `“${trimmed}” is already a voice command. Choose another word.`
    : `“${trimmed}” sounds like the voice command “${command}”. Choose another word.`;
}

/** The setting's own check. What it may not clash with elsewhere is `wakeWordProblem`. */
export const WakeWordSchema = z.string().trim().superRefine((word, ctx) => {
  const problem = wakeWordShapeProblem(word);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

/**
 * Why `word` cannot be the wake word beside this separator word and these agent names, or null.
 * A name of several words is compared by its first word too, since that is where speech to it starts.
 */
export function wakeWordProblem(word: string, others: { separator: string; names: readonly string[] }): string | null {
  const shape = wakeWordShapeProblem(word);
  if (shape) return shape;
  const trimmed = word.trim();
  if (sameWord(trimmed, others.separator)) {
    return `“${trimmed}” sounds the same as the separator word “${others.separator}”. Choose another word.`;
  }
  const name = [...others.names, ...VOICE_PRACTICE_RESERVED_CALL_SIGNS].find((candidate) =>
    sameWord(candidate, trimmed) || sameWord(spokenWords(candidate)[0]?.word ?? "", trimmed));
  return name ? `“${trimmed}” sounds the same as the agent name “${name}”. Choose another word.` : null;
}

/**
 * Why a voice settings change would leave the wake word unusable, or null. Both ways of saving voice
 * settings ask this. It speaks only for a change to the wake word, to the switch, or to the separator
 * word while the word is required, so an unrelated save never fails over a clash that was already there.
 */
export function wakeWordChangeProblem(
  current: { wakeWord: string; wakeWordRequired: boolean; separatorWord: string },
  patch: { wakeWord?: string; wakeWordRequired?: boolean; separatorWord?: string },
  names: readonly string[],
): string | null {
  const required = patch.wakeWordRequired ?? current.wakeWordRequired;
  const word = patch.wakeWord ?? current.wakeWord;
  const separator = patch.separatorWord ?? current.separatorWord;
  if (patch.wakeWord !== undefined || (required && !current.wakeWordRequired)) return wakeWordProblem(word, { separator, names });
  if (required && separator !== current.separatorWord && sameWord(word, separator)) {
    return `“${separator}” sounds the same as the wake word “${word}”. Choose another word.`;
  }
  return null;
}

/**
 * Why an agent cannot be given `name` while `wakeWord` is required, or null. The mirror of the check
 * `wakeWordProblem` makes the other way round. Asked only when a name changes, so one saved before the
 * word was required keeps working: the wake word is matched before any name.
 */
export function wakeWordNameRefusal(name: string, wakeWord: string | undefined, noun: "call sign" | "reference name"): string | null {
  const trimmed = name.trim();
  if (wakeWord === undefined || !(sameWord(trimmed, wakeWord) || sameWord(spokenWords(trimmed)[0]?.word ?? "", wakeWord))) return null;
  return `“${trimmed}” sounds the same as the wake word “${wakeWord}”. Choose another ${noun}, or change the wake word in Settings > Voice > Listening.`;
}

/** An example of Always-on speech with the wake word in front, or as it is while none is needed. */
export function withWakeWord(example: string, wakeWord: string | undefined): string {
  return wakeWord === undefined ? example : `${wakeWord}, ${example}`;
}

const commonWordsByKey = new Map<string, string>();
for (const word of VOICE_COMMON_WORDS) {
  const key = phoneticKey(word);
  if (key && !commonWordsByKey.has(key)) commonWordsByKey.set(key, word);
}

/** A caution about a word that is allowed: everyday speech that sounds the same would wake voice. */
export function wakeWordWarning(word: string): string | null {
  const form = heardForm(word);
  const common = VOICE_COMMON_WORDS.has(form) ? form : commonWordsByKey.get(phoneticKey(form));
  if (!common) return null;
  return common === form
    ? `“${word.trim()}” is an everyday word, so ordinary talk can wake voice.`
    : `“${word.trim()}” sounds like the everyday word “${common}”, so ordinary talk can wake voice.`;
}

export type WakeWordMatch<W extends SeparatorTiming = SeparatorTiming> =
  /** `text` and `words` are what follows the word. */
  | { kind: "heard" | "near"; text: string; words: W[] }
  | { kind: "none" };

/** Marks left between the wake word and what follows it. A quote that opens the next word is kept. */
const AFTER_WORD = /^(?:[\s.,;:!?…\u2010-\u2015)\]}”»-]|["'’](?![\p{L}\p{N}]))+/u;

function letters(text: string): string {
  return text.normalize("NFC").toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]/gu, "");
}

/** The timings of the words after `end`, or none when the timings do not spell the text. */
function timingsAfter<W extends SeparatorTiming>(text: string, end: number, words: readonly W[]): W[] {
  const before = letters(text.slice(0, end));
  let heard = "";
  let at = 0;
  while (at < words.length && heard.length < before.length) heard += letters(words[at++]!.text);
  // A decoder can time a bare comma on its own: it belongs to the wake word.
  while (at < words.length && !letters(words[at]!.text)) at++;
  const rest = words.slice(at);
  return heard === before && letters(rest.map((word) => word.text).join("")) === letters(text.slice(end)) ? rest : [];
}

/**
 * Look for the wake word in the first three spoken words. A match is looked for in all three before
 * a near miss (one letter away), which is only ever listed, never acted on. “Houston's” and “tell
 * Houston” talk about the word and are neither.
 */
export function matchWakeWord<W extends SeparatorTiming>(text: string, words: readonly W[], wakeWord: string): WakeWordMatch<W> {
  const target = heardForm(wakeWord);
  const opening = spokenWords(text).slice(0, VOICE_WAKE_WORD_WINDOW)
    .filter(({ word, index }) => !POSSESSIVE.test(word) && !relayedAt(text, index));
  const heard = opening.find(({ word }) => sameWord(word, target));
  const near = heard ? undefined : opening.find(({ word }) => editDistance(heardForm(word), target) === 1);
  const found = heard ?? near;
  if (!found) return { kind: "none" };
  const end = found.index + found.word.length;
  return { kind: heard ? "heard" : "near", text: text.slice(end).replace(AFTER_WORD, "").trim(), words: timingsAfter(text, end, words) };
}

/**
 * A later message of the same phrase without a wake word that opens it: “…, bagel, Houston, Carol,
 * report status”. Only fillers may come first, so “Carol, Houston is down” keeps every word.
 */
export function withoutOpeningWakeWord<W extends SeparatorTiming>(
  text: string, words: readonly W[], wakeWord: string,
): { text: string; words: W[] } | null {
  const opening = spokenWords(text);
  const at = opening.findIndex(({ word }) => !isPrefixFillerOrOpener(heardForm(word)));
  if (at < 0 || POSSESSIVE.test(opening[at]!.word) || !sameWord(opening[at]!.word, wakeWord)) return null;
  const end = opening[at]!.index + opening[at]!.word.length;
  return { text: text.slice(end).replace(AFTER_WORD, "").trim(), words: timingsAfter(text, end, words) };
}

/** Whether nothing was said after the wake word: silence, hesitation, or only the word again. */
export function nothingAfterWakeWord(text: string, wakeWord: string): boolean {
  return spokenWords(text).every(({ word }) => VOICE_PREFIX_FILLERS.has(heardForm(word)) || sameWord(word, wakeWord));
}
