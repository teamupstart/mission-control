// Spoken announcements from sessions and residents (`voice-spoken-replies` preview), Phase 1 of
// `docs/plans/session-and-resident-spoken-replies/phased-plan.md`: speaker identity, inbox
// announcement wording, the spoken-line budget and the producer-neutral event keys.
//
// Browser-safe: no `node:` import may reach this module. The daemon renders and validates every
// line with these functions before synthesis, and the dashboard reads the same voice list and
// labels, so neither side can disagree about which voices exist or what a line may say.

import { z } from "zod";
import { VOICE_SPEECH_NEURAL_VOICES } from "./voice-models.ts";
import { normalizeSpokenName, residentSpokenNameKey, type SpokenName } from "./voice-names.ts";
import type { SpokenAnswerLevel } from "./voice.ts";

/** The preview flag. Off by default; it also needs `voice` and Speak replies aloud. */
export const VOICE_SPOKEN_REPLIES_FLAG = "voice-spoken-replies" as const;
export const VOICE_SPEAKER_OVERLAY_FLAG = "voice-speaker-overlay" as const;
/** In prerequisite order so a rejected settings write identifies the first missing preview. */
export const SPEAKER_OVERLAY_FLAGS = [VOICE_SPOKEN_REPLIES_FLAG, VOICE_SPEAKER_OVERLAY_FLAG] as const;

/**
 * Spoken answer length (`voice-answer-length` preview), Phase 3 of
 * `docs/plans/spoken-replies-inbox-and-answer-length/phased-plan.md`. Off by default; effective
 * only while `voice` and `voice-spoken-replies` are on. Independent of `voice-inbox-replies`.
 */
export const VOICE_ANSWER_LENGTH_FLAG = "voice-answer-length" as const;

/** The ten built-in Supertonic 3 voices a speaker can be assigned, in catalog order. */
export const SPEAKER_VOICE_IDS = VOICE_SPEECH_NEURAL_VOICES.map(voice => voice.id) as readonly string[];
export const SpeakerVoiceIdSchema = z.string().refine(id => SPEAKER_VOICE_IDS.includes(id), "not a built-in voice");

/** The short name a voice is shown by: `supertonic-3/M3` reads as `M3`. */
export function speakerVoiceName(id: string): string {
  return VOICE_SPEECH_NEURAL_VOICES.find(voice => voice.id === id)?.name ?? id;
}

/**
 * Who speaks, and whose mute silences it. A resident is muted by profile (live) while its voice
 * comes from the revision its run pinned; any other session is both muted and voiced by itself.
 * The same keys reports use for their authors, so an inbox item and its speaker agree.
 */
export const SpeakerSourceKeySchema = z.string().regex(/^(?:session|resident):[^\s]{1,256}$/u);
export function sessionSpeakerKey(sessionId: string): string { return `session:${sessionId}`; }
export function residentSpeakerKey(profileId: string): string { return `resident:${profileId}`; }

/** What `GET /api/voice/speakers` answers for one source. */
export interface SpeakerSummary {
  sourceKey: string;
  /** The built-in voice this source speaks in. Assigned once; never a system voice. */
  voiceId: string;
  muted: boolean;
  /** Why this voice cannot be heard right now, or null when it can. Identity is kept either way. */
  unavailable: string | null;
  /** Availability at queue admission, which can defer playback until push-to-talk ends. */
  directAnswerUnavailable?: string | null;
  directAnswersOff?: boolean;
}

export const SpeakerMuteRequestSchema = z.object({ sourceKey: SpeakerSourceKeySchema, muted: z.boolean() }).strict();

// ---- events ----

/** The inbox announcement categories an operator switches independently. */
export const ANNOUNCEMENT_CATEGORIES = ["inbox-question", "report"] as const;
export type AnnouncementCategory = (typeof ANNOUNCEMENT_CATEGORIES)[number];

/**
 * Durable logical event keys. One key is heard at most once. A question is keyed by the review
 * that asks for a decision (a revision that asks again is a new review); a report by the root of
 * its replacement chain. A direct answer claims the final slot for its recipient and originating
 * request. A completion acknowledgment shares that slot, so only one can speak. A start
 * acknowledgment has a separate slot for the same recipient and request.
 */
export const announcementKey = {
  question: (reviewId: string) => `question:${reviewId}`,
  report: (rootId: string) => `report:${rootId}`,
  start: (recipient: string, requestId: string) => `start:${recipient}:${requestId}`,
  final: (recipient: string, requestId: string) => `final:${recipient}:${requestId}`,
} as const;

/** How long an inbox announcement stays worth hearing after it was filed. */
export const ANNOUNCEMENT_FRESH_MS = 2 * 60_000;

// ---- wording ----

/** Every new spoken line: at most two sentences and 25 words in total. */
export const SPOKEN_LINE_LIMITS = { sentences: 2, words: 25 } as const;

export function spokenWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/u).length : 0;
}

export function spokenSentences(text: string): number {
  return text.split(/[.!?]+["'”’»)\]}]*(?=\s|$)/u).filter(part => part.trim() !== "").length;
}

/** The whole rendered line within budget, or null. A line is never cropped mid-claim. */
export function boundedSpokenLine(text: string): string | null {
  const line = text.replace(/\s+/gu, " ").trim();
  if (!line || spokenWords(line) > SPOKEN_LINE_LIMITS.words || spokenSentences(line) > SPOKEN_LINE_LIMITS.sentences) return null;
  return line;
}

// ---- spoken answer length (`voice-answer-length`) ----

/**
 * The budget of each answer length. Brief is today's `SPOKEN_LINE_LIMITS`; Detailed and Extended
 * are the longer answers an agent writes for listening, spoken in parts, one sentence at a time.
 */
export const SPOKEN_LENGTH_BUDGETS: Record<SpokenAnswerLevel, { sentences: number; words: number }> = {
  brief: SPOKEN_LINE_LIMITS,
  detailed: { sentences: 5, words: 90 },
  extended: { sentences: 10, words: 160 },
};

const SENTENCE_END = /[.!?]+["'”’»)\]}]*(?=\s|$)/gu;
// Words whose closing full stop never ends a sentence: "e.g. CI" is one sentence, as is "Dr. Lee".
const ABBREVIATIONS = new Set(["e.g", "i.e", "etc", "vs", "mr", "mrs", "ms", "dr"]);
// A single initial ("J. Smith") or an initialism written with stops ("the U.S. team").
const INITIALS = /^(?:\p{Lu}\.)*\p{Lu}$/u;

/**
 * The sentences of a spoken line, in order, with whitespace collapsed. Abbreviation-aware: a full
 * stop after "e.g.", "i.e.", "etc.", "vs.", a title such as "Dr.", or a single initial does not end a
 * sentence, and neither does a dot between digits ("v2.3", "1.5"). Used for every level only while
 * `voice-answer-length` is on; with it off the Brief counter (`spokenSentences`) is unchanged.
 */
export function spokenSentenceList(text: string): string[] {
  const line = text.replace(/\s+/gu, " ").trim();
  const sentences: string[] = [];
  let start = 0;
  for (const match of line.matchAll(SENTENCE_END)) {
    if (match[0].startsWith(".") && !match[0].startsWith("..")) {
      const word = /(?:^|[\s("'“‘])([\p{L}.]+)$/u.exec(line.slice(start, match.index))?.[1];
      if (word && (ABBREVIATIONS.has(word.toLowerCase()) || INITIALS.test(word))) continue;
    }
    const end = match.index + match[0].length;
    const sentence = line.slice(start, end).trim();
    if (sentence) sentences.push(sentence);
    start = end;
  }
  const rest = line.slice(start).trim();
  if (rest) sentences.push(rest);
  return sentences;
}

/**
 * Maximum words and characters per spoken synthesis chunk when splitting overly long sentences
 * before neural synthesis. Chosen so each chunk stays well under five seconds at 1x synthesis cost
 * on an idle machine while keeping natural clause boundaries.
 */
export const SPEECH_PART_MAX_WORDS = 35;
export const SPEECH_PART_MAX_CHARS = 220;

const LEADING_OPENERS = /^["'“‘([{]+/u;
const TRAILING_CLOSERS = /["'”’»)\]}]+$/u;
const CLAUSE_CONJUNCTIONS = new Set([
  "and", "but", "or", "so", "yet", "because", "while", "although", "though",
  "since", "unless", "until", "whereas", "which", "when", "where", "after",
  "before", "however", "therefore", "instead", "otherwise",
]);

function endsWithAbbreviation(token: string): boolean {
  const cleaned = token.replace(TRAILING_CLOSERS, "").replace(/[,;:]$/u, "");
  if (!cleaned.endsWith(".") || cleaned.endsWith("..")) return false;
  const stem = cleaned.slice(0, -1).replace(LEADING_OPENERS, "");
  return Boolean(stem) && (ABBREVIATIONS.has(stem.toLowerCase()) || INITIALS.test(stem));
}

function splitBoundaryTier(words: readonly string[], index: number): number {
  const prev = words[index - 1]!;
  const next = words[index]!;
  if (endsWithAbbreviation(prev)) return 6;
  const prevCore = prev.replace(TRAILING_CLOSERS, "");
  const nextWord = next.replace(LEADING_OPENERS, "").replace(/[^\p{L}]+$/gu, "").toLowerCase();
  if (prevCore.endsWith(";")) return 1;
  // Never split right after a short leading speaker call sign such as "Finch:".
  if (prevCore.endsWith(":") && index > 3) return 1;
  if (prevCore.endsWith(",")) return CLAUSE_CONJUNCTIONS.has(nextWord) ? 2 : 3;
  if (CLAUSE_CONJUNCTIONS.has(nextWord)) return 4;
  return 5;
}

function safeCharBoundary(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index);
  const prev = text.charCodeAt(index - 1);
  if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
    return index - 1;
  }
  return index;
}

function splitOverlongToken(token: string, maxChars: number): string[] {
  const parts: string[] = [];
  let remaining = token;
  while (remaining.length > maxChars) {
    const chunkCount = Math.ceil(remaining.length / maxChars);
    const target = Math.ceil(remaining.length / chunkCount);
    const maxRemaining = (chunkCount - 1) * maxChars;
    const minBalanced = Math.min(20, Math.floor(remaining.length / 4));
    const minCut = Math.max(minBalanced, remaining.length - maxRemaining);
    const maxCut = Math.min(maxChars, remaining.length - minBalanced);

    let bestCut = -1;
    let bestTier = Number.POSITIVE_INFINITY;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let i = minCut; i <= maxCut; i++) {
      const ch = remaining[i - 1]!;
      const tier = ch === ";" || ch === ":" ? 1 : ch === "," ? 2 : ch === "-" || ch === "\u2013" || ch === "\u2014" ? 3 : 0;
      if (tier === 0) continue;
      if (ch === "," && i >= 2 && /\d/u.test(remaining[i - 2]!) && /\d/u.test(remaining[i]!)) continue;
      const distance = Math.abs(i - target);
      if (tier < bestTier || (tier === bestTier && distance < bestDistance)) {
        bestTier = tier;
        bestDistance = distance;
        bestCut = i;
      }
    }

    let cut = bestCut !== -1 ? bestCut : safeCharBoundary(remaining, Math.min(target, maxChars));
    if (cut < 1) cut = Math.min(2, remaining.length);
    parts.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining) parts.push(remaining);
  return parts;
}

function splitLongSpeechSentence(sentence: string, maxWords: number, maxChars: number): string[] {
  const parts: string[] = [];
  let remaining = sentence;
  while (remaining) {
    const words = remaining.split(" ");
    if (words.length <= maxWords && remaining.length <= maxChars) {
      parts.push(remaining);
      break;
    }
    const overlongIndex = words.findIndex(word => word.length > maxChars);
    if (overlongIndex === 0) {
      parts.push(...splitOverlongToken(words[0]!, maxChars));
      remaining = words.slice(1).join(" ");
      continue;
    }
    if (overlongIndex > 0) {
      const prefix = words.slice(0, overlongIndex).join(" ");
      if (overlongIndex <= maxWords && prefix.length <= maxChars) {
        parts.push(prefix);
        remaining = words.slice(overlongIndex).join(" ");
        continue;
      }
    }
    const chunkCount = Math.max(Math.ceil(words.length / maxWords), Math.ceil(remaining.length / maxChars), 2);
    const targetWords = words.length / chunkCount;
    const targetChars = remaining.length / chunkCount;
    const minWords = Math.min(8, Math.max(1, Math.floor(words.length / 3)));
    const maxRemainingWords = (chunkCount - 1) * maxWords;
    const maxRemainingChars = (chunkCount - 1) * maxChars;

    let leftChars = 0;
    const candidates: Array<{ index: number; tier: number; balanced: boolean; distance: number }> = [];
    for (let i = 1; i < words.length; i++) {
      leftChars += (i === 1 ? 0 : 1) + words[i - 1]!.length;
      if (i > maxWords || leftChars > maxChars) break;
      const rightWords = words.length - i;
      const rightChars = remaining.length - leftChars - 1;
      const balanced = i >= minWords && rightWords >= minWords
        && rightWords <= maxRemainingWords && rightChars <= maxRemainingChars;
      const wordDist = Math.abs(i - targetWords) / Math.max(1, targetWords);
      const charDist = Math.abs(leftChars - targetChars) / Math.max(1, targetChars);
      candidates.push({ index: i, tier: splitBoundaryTier(words, i), balanced, distance: wordDist + charDist });
    }

    const pool = candidates.some(candidate => candidate.balanced)
      ? candidates.filter(candidate => candidate.balanced)
      : candidates;
    pool.sort((a, b) => a.tier - b.tier || a.distance - b.distance);
    const chosen = pool[0]!.index;
    parts.push(words.slice(0, chosen).join(" "));
    remaining = words.slice(chosen).join(" ");
  }
  return parts;
}

/**
 * Synthesis-sized speech parts for multi-part playback. Preserves `spokenSentenceList`'s
 * punctuation and abbreviation boundaries for sentence counting, then splits any sentence longer
 * than `maxWords` words or `maxChars` characters into balanced clause chunks (semicolons/colons,
 * commas, conjunctions, whitespace fallback, or internal punctuation/character boundaries for a
 * single overlong token) without dropping or altering characters.
 */
export function spokenSpeechParts(
  text: string,
  options: { maxWords?: number; maxChars?: number } = {},
): string[] {
  const maxWords = Math.max(2, options.maxWords ?? SPEECH_PART_MAX_WORDS);
  const maxChars = Math.max(20, options.maxChars ?? SPEECH_PART_MAX_CHARS);
  return spokenSentenceList(text).flatMap(sentence => splitLongSpeechSentence(sentence, maxWords, maxChars));
}

/** The whole line within the level's budget, counted with `spokenSentenceList`, or null. Never cropped. */
export function boundedSpokenAnswer(text: string, level: SpokenAnswerLevel): string | null {
  const line = text.replace(/\s+/gu, " ").trim();
  const budget = SPOKEN_LENGTH_BUDGETS[level];
  if (!line || spokenWords(line) > budget.words || spokenSentenceList(line).length > budget.sentences) return null;
  return line;
}

/**
 * Plain-speech spellings of the symbols an agent's spoken answer commonly carries, applied while
 * `voice-answer-length` is on before the sensitive checks run on each sentence: "PR #2075" is said
 * "PR number 2075", a dash between words is a pause, "40%" is "40 percent", an ellipsis is a full
 * stop, "pass/fail" is "pass or fail" and "R&D" is "R and D". Paths, links, code, credentials and long
 * digit runs are left as they are, so they still fail the checks.
 *
 * A rule rewrites only where the spoken form keeps the meaning; anywhere else the symbol stays and
 * the sentence fails safe, so the answer falls back to the takeaway. A dash between numbers is a
 * range ("10–20 seconds"), never a pause. A slash is read as "or" only in a recognized pair of
 * alternatives (`SLASH_ALTERNATIVES`): "CI/CD" and "TCP/IP" are names and "docs/readme" is a path,
 * so they stay as written.
 */
/** The slash pairs read as alternatives ("pass/fail" is "pass or fail"), in either order, any case. */
const SLASH_ALTERNATIVES = new Set([
  "and/or", "either/or", "pass/fail", "yes/no", "on/off", "true/false", "read/write", "start/stop", "open/closed",
  "enable/disable", "enabled/disabled", "success/failure", "input/output", "before/after", "push/pull", "up/down",
  "in/out", "his/her", "he/she", "win/loss",
].flatMap(pair => [pair, pair.split("/").reverse().join("/")]));

export function normalizeSpokenSymbols(text: string): string {
  return text
    .replace(/#(?=\d)/gu, "number ")
    // A pause beside a word ("merged — 84 percent"), never between two numbers, which is a range.
    .replace(/(?<=\p{L})\s*[—–]\s*(?=[\p{L}\p{N}])|(?<=\p{N})\s*[—–]\s*(?=\p{L})/gu, ", ")
    .replace(/(?<=\d)\s?%/gu, " percent")
    .replace(/\s*(?:…|\.{3,})/gu, ".")
    // A sentence's own closing stop may follow ("pass/fail."); a dot inside the token ("a/b.ts") may not.
    .replace(/(?<![\p{L}\p{N}_./\\-])(\p{L}+)\/(\p{L}+)(?![\p{L}\p{N}_/\\-]|\.[\p{L}\p{N}_])/gu,
      (pair, first: string, second: string) => SLASH_ALTERNATIVES.has(pair.toLowerCase()) && pair === pair.toLowerCase() ? `${first} or ${second}` : pair)
    .replace(/(?<=[\p{L}\p{N}])\s*&\s*(?=[\p{L}\p{N}])/gu, " and ");
}

/**
 * An answer the agent wrote for listening, as it may be said at `level`, or null when it may not:
 * symbols normalized, within the level's budget, and every sentence plain enough to say aloud
 * (`speechSafeTopic`). A caller falls back to a shorter version on null; nothing is cropped.
 */
export function speakableAnswer(text: string | null | undefined, level: SpokenAnswerLevel): string | null {
  if (!text?.trim()) return null;
  const line = boundedSpokenAnswer(normalizeSpokenSymbols(text), level);
  if (!line) return null;
  const words = SPOKEN_LENGTH_BUDGETS[level].words;
  return spokenSentenceList(line).every(sentence => speechSafeTopic(sentence, words) !== null) ? line : null;
}

// A conservative allowlist: plain words and light punctuation. Anything else (code, markup,
// links, paths, addresses) makes the topic unsafe to say aloud.
const PLAIN_TOPIC = /^[\p{L}\p{N} .,'’"“”!?:;()&-]+$/u;
// Words that look like a secret or an identifier rather than speech: long unbroken runs of
// letters and digits, or the prefixes common credentials carry.
const TOKEN_LIKE = /(?<![\p{L}\p{N}-])(?=[\p{L}\p{N}-]*\p{N})[\p{L}\p{N}-]{16,}|\b(?:sk|pk|ghp|gho|ghs|xox[abp]|AKIA|AIza)[-_]?[A-Za-z0-9]{6,}/u;
// A title that labels a secret ("Password hunter2", "API key rotated") is visibly sensitive even
// when the value itself looks like an ordinary word, so the label alone keeps it generic.
const CREDENTIAL_LABEL = /\b(?:pass(?:word|wd|phrase|code)s?|secrets?|tokens?|api[\s-]?keys?|apikeys?|credentials?|private[\s-]?keys?|access[\s-]?keys?|auth(?:entication)?[\s-]?codes?|one[\s-]?time[\s-]?codes?|otps?|2fa|mfa|ssh[\s-]?keys?|pins?)\b/iu;
// Personal and account identifiers, by label or by shape: a run of six or more digits (allowing
// spaces and dashes between them) reads as an account, card, phone or ID number, never a topic.
const SENSITIVE_LABEL = /\b(?:ssns?|social[\s-]?security|tax[\s-]?id|tins?|eins?|account[\s-]?(?:numbers?|nos?)|routing[\s-]?numbers?|iban|swift|credit[\s-]?cards?|debit[\s-]?cards?|card[\s-]?numbers?|cvv|cvc|passports?|driver'?s?[\s-]?licen[cs]es?|licen[cs]e[\s-]?numbers?|dob|date[\s-]?of[\s-]?birth|phone[\s-]?numbers?|medical[\s-]?record)\b/iu;
const IDENTIFIER_DIGITS = /\d(?:[\s-]?\d){5,}/u;
// A link without its scheme: dotted labels ending in a name of two or more letters
// ("internal.example.com", "docs.site.io"). Version numbers such as 12.3 do not match.
const DOMAIN = /[\p{L}\p{N}-]+\.(?:[\p{L}\p{N}-]+\.)*\p{L}{2,}(?![\p{L}\p{N}])/u;
// A physical address, by label or by shape: a house number followed by a street name and type.
const ADDRESS_LABEL = /\b(?:(?:home|mailing|street|shipping|billing|postal|delivery|residential)[\s-]?address(?:es)?|zip[\s-]?codes?|post[\s-]?codes?|postal[\s-]?codes?|apartment|apt)\b/iu;
const STREET = /\b\d+[a-z]?\s+(?:[\p{L}'’-]+\s+){1,3}(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|way|place|pl|terrace|parkway|pkwy|highway|hwy|circle|cir|square|sq)\b/iu;
const TOPIC_WORDS = 14;

/**
 * A topic or title that may be said aloud, or null for generic wording: short plain text with no
 * code, link (with or without its scheme), path, email or street address, credential-like word or label, sensitive identifier label, or a long
 * run of digits that reads as an account, card, phone or ID number.
 */
export function speechSafeTopic(raw: string | null | undefined, maxWords = TOPIC_WORDS): string | null {
  if (!raw) return null;
  const topic = raw.replace(/\s+/gu, " ").trim().replace(/[\s.!?:;,]+$/u, "");
  if (!topic || !PLAIN_TOPIC.test(topic) || TOKEN_LIKE.test(topic) || CREDENTIAL_LABEL.test(topic) ||
    SENSITIVE_LABEL.test(topic) || IDENTIFIER_DIGITS.test(topic) || DOMAIN.test(topic) ||
    ADDRESS_LABEL.test(topic) || STREET.test(topic) || spokenWords(topic) > maxWords) return null;
  return topic;
}

export type InboxAnnouncementKind = "question" | "decisions" | "report";

const GENERIC: Record<InboxAnnouncementKind, string> = {
  question: "I need your answer in the inbox.",
  decisions: "I need your decisions in the inbox.",
  report: "I published a report in your inbox.",
};

/**
 * The line an inbox announcement speaks. Private mode, an unsafe topic or a line over budget all
 * fall back to the generic wording, which never names the item. Form choices, answers, report
 * bodies and attachments are never inputs.
 */
export function inboxAnnouncementLine(kind: InboxAnnouncementKind, topic: string | null, privateMode: boolean): string {
  const safe = privateMode ? null : speechSafeTopic(topic);
  if (!safe) return GENERIC[kind];
  const line = kind === "report" ? `I published “${safe}” in your inbox.`
    : kind === "decisions" ? `I need your decisions in the inbox: ${safe}.`
    : `I need your answer in the inbox: ${safe}.`;
  return boundedSpokenLine(line) ?? GENERIC[kind];
}

// ---- the speaker's call sign ----

/**
 * The name a speaker answers to on the voice roster, or null when it has none: a resident's
 * reference name or else its profile name, or the call sign of the task a session runs. A task
 * title is never a spoken name, so a session whose task has no call sign, or whose call sign
 * another agent now answers to, has no name to say and none is invented.
 */
export function speakerCallSign(sourceKey: string,
  roster: readonly Pick<SpokenName, "key" | "kind" | "name" | "sessionId" | "state">[]): string | null {
  const split = sourceKey.indexOf(":");
  const kind = sourceKey.slice(0, split);
  const id = sourceKey.slice(split + 1);
  if (split < 1 || !id) return null;
  if (kind === "resident") return roster.find(entry => entry.kind === "resident" && entry.key === residentSpokenNameKey(id))?.name ?? null;
  if (kind !== "session") return null;
  const named = roster.filter(entry => entry.kind === "session" && entry.sessionId === id);
  // A session runs one task: an entry that only remembers it as a last session never outranks the running one.
  return (named.find(entry => entry.state === "running") ?? named[0])?.name ?? null;
}

/**
 * The line as heard with the speaker's call sign first: "Finch: CI passed on the branch." The
 * colon form adds no word but the name, a speech voice reads it as a short pause, and unlike
 * "Finch, CI passed" it cannot be heard as the operator addressing Finch. A line that already
 * starts with the name as a whole word, in any case and after an opening quote, is left alone,
 * so it is never said twice. With no name the line is unchanged. The spoken-line budget is
 * applied to the line before this, so the name never counts against it.
 */
export function withCallSign(line: string, callSign: string | null | undefined): string {
  const name = callSign?.replace(/\s+/gu, " ").trim().normalize("NFC");
  if (!name) return line;
  const spoken = normalizeSpokenName(name);
  const startsWithName = (text: string) => {
    const said = normalizeSpokenName(text);
    return said.startsWith(spoken) && !/^[\p{L}\p{N}]/u.test(said.slice(spoken.length));
  };
  // As written first, so a name that itself opens with punctuation, such as "(Finch)", still matches.
  const already = startsWithName(line) || startsWithName(line.replace(/^[\s"“'‘(]+/u, ""));
  return already ? line : `${name}: ${line}`;
}

export const SPOKEN_REPLIES_PRIVACY_NOTE =
  "Question topics and report titles are spoken aloud and may be heard by people nearby. " +
  "Private inbox announcements says only that something arrived.";
