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

/** The preview flag. Off by default; it also needs `voice` and Speak replies aloud. */
export const VOICE_SPOKEN_REPLIES_FLAG = "voice-spoken-replies" as const;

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
