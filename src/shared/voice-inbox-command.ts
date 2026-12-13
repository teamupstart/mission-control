import { VOICE_PREFIX_FILLERS, VOICE_PREFIX_NOISE_WORDS } from "./voice-heard-words.ts";
import { normalizeSpokenName } from "./voice-names.ts";

export const VOICE_INBOX_COMMAND = "inbox";

// Match the same whitespace in JavaScript and the native listener's ICU regex engine.
const SPACE = String.raw`\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff`;
const MARK = String.raw`[\p{P}\p{S}${SPACE}]`;
const END_OF_INPUT = String.raw`(?![\s\S])`;
const LEADING_MARKS = String.raw`(?:(?!\[noise\])${MARK})*`;
const FILLER = [...VOICE_PREFIX_FILLERS].join("|");
const PAUSED_NOISE = String.raw`(?:${[...VOICE_PREFIX_NOISE_WORDS].join("|")})(?=[.!?…][${SPACE}])`;
const SHORT_NOISE = "bz{2,}t?|z{2,}t|sh{2,}|ps{2,}t";
const CONSONANT = "[bcdfghjklmnpqrstvwxz]";
const REPEATED_NOISE = String.raw`(?=${CONSONANT}*([a-z])\1{2})${CONSONANT}+`;
// Keep internal hyphens, apostrophes and connector punctuation inside the word.
const WORD_CONNECTOR = String.raw`(?:[-'\u2010\u2011\u2019]|\p{Pc}+)`;
const LEXICAL_END = String.raw`(?!${WORD_CONNECTOR}(?:\p{L}+${WORD_CONNECTOR})*\p{L}+(?=${MARK}|${END_OF_INPUT}))`;
const PREFIX = String.raw`(?:\[noise\]|(?:${FILLER}|${PAUSED_NOISE}|${SHORT_NOISE}|${REPEATED_NOISE})${LEXICAL_END})(?=${MARK})`;

/** The native listener embeds this pattern through scripts/voice-inbox-grammar.ts. */
export const VOICE_INBOX_PATTERN =
  String.raw`^${LEADING_MARKS}(?:${PREFIX}${LEADING_MARKS}){0,2}${VOICE_INBOX_COMMAND}[\p{P}${SPACE}]*${END_OF_INPUT}`;
const inboxPattern = new RegExp(VOICE_INBOX_PATTERN, "u");

export function isVoiceInboxName(name: string): boolean {
  return normalizeSpokenName(name) === VOICE_INBOX_COMMAND;
}

export function voiceInboxNameRefusal(name: string, field: "call sign" | "reference name"): string {
  return `${name.trim()} is reserved for the voice command that opens the Inbox. Choose another ${field}.`;
}

/** The whole phrase must be Inbox, optionally after up to two hesitation or noise tokens. */
export function matchesVoiceInboxCommand(text: string): boolean {
  return inboxPattern.test(text.normalize("NFC").toLowerCase());
}
