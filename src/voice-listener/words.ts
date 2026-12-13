import type { VoiceUtterance } from "../shared/voice-routing.ts";
import type { VoiceCustomWordBoost, VoiceListenerVocabulary } from "../shared/voice-custom-words.ts";

export interface Recognition {
  text: string;
  tokens: string[];
  timestamps: number[];
  durations: number[];
}

export function tokenWords(result: Recognition): VoiceUtterance["words"] {
  const words: VoiceUtterance["words"] = [];
  let boundary = true;
  for (const [i, token] of result.tokens.entries()) {
    if (/^[ ▁]/u.test(token)) boundary = true;
    const text = token.replace(/^[ ▁]+/u, "");
    if (!text) continue;
    const start = result.timestamps[i], duration = result.durations[i];
    if (start === undefined || duration === undefined || !Number.isFinite(start + duration) || start < 0 || duration < 0) return [];
    const startMs = Math.round(start * 1000), endMs = Math.round((start + duration) * 1000);
    const previous = words.at(-1);
    if (boundary || !previous) words.push({ text, startMs, endMs });
    else {
      previous.text += text;
      previous.endMs = Math.max(previous.endMs, endMs);
    }
    boundary = false;
  }
  return words;
}

/** One phrase as SentencePiece tokens separated by spaces, or nothing when the vocabulary cannot spell it. */
function encodePhrase(text: string, vocabulary: Set<string>): string | undefined {
  const phrase = "▁" + text.trim().replace(/\s+/gu, "▁");
  const suffixes = new Map<number, string[]>([[phrase.length, []]]);
  for (let start = phrase.length - 1; start >= 0; start--) {
    for (let end = phrase.length; end > start; end--) {
      const token = phrase.slice(start, end);
      const rest = suffixes.get(end);
      if (rest && vocabulary.has(token)) {
        suffixes.set(start, [token, ...rest]);
        break;
      }
    }
  }
  return suffixes.get(0)?.join(" ");
}

/** Encode each complete roster phrase in SentencePiece vocabulary, omitting unrepresentable names. */
export function rosterHotwords(names: string[], vocabulary: Set<string>): string | undefined {
  return names.flatMap(name => encodePhrase(name.toLowerCase(), vocabulary) ?? []).join("/") || undefined;
}

/**
 * The per-phrase score each boost adds while the beam search decodes. Roster names use the
 * recognizer's default of 1.5, so Normal favors a custom word as much as a name, Gentle less
 * and Strong more. A score only biases the search: the audio still has to support the word.
 */
export const HOTWORD_SCORE: Record<VoiceCustomWordBoost, number> = { gentle: 1, normal: 1.5, strong: 2 };

/**
 * The custom words as scored hotwords: each word as written, lowercased, and with its first letter
 * in either case, so the model can reach it at the start of a sentence or inside one. A heard-as
 * form is never boosted, since that would favor the mishearing.
 */
export function customWordHotwords(words: VoiceListenerVocabulary, vocabulary: Set<string>): string[] {
  const phrases: string[] = [];
  const seen = new Set<string>();
  for (const { word, boost } of words) {
    const first = word.slice(0, 1), rest = word.slice(1);
    for (const variant of [word, word.toLowerCase(), first.toUpperCase() + rest, first.toLowerCase() + rest]) {
      const tokens = encodePhrase(variant, vocabulary);
      if (!tokens || seen.has(tokens)) continue;
      seen.add(tokens);
      phrases.push(`${tokens} :${HOTWORD_SCORE[boost].toFixed(1)}`);
    }
  }
  return phrases;
}

/** The hotword string for one decode: roster names, then custom words not already among them. */
export function listenerHotwords(names: string[], words: VoiceListenerVocabulary, vocabulary: Set<string>): string | undefined {
  const roster = rosterHotwords(names, vocabulary)?.split("/") ?? [];
  const custom = customWordHotwords(words, vocabulary).filter(phrase => !roster.includes(phrase.replace(/ :[\d.]+$/u, "")));
  return [...roster, ...custom].join("/") || undefined;
}
