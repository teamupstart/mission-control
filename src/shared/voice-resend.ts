import type { HeardEntry, VoiceCard } from "./voice-routing.ts";
import { editDistance, type SpokenName } from "./voice-names.ts";
import { heardForm, isPrefixFillerOrOpener, matchHeardName, preferRunningName, VOICE_PREFIX_FILLERS } from "./voice-heard-words.ts";

// Resending a lost voice message (docs/voice.md#resending-a-lost-message). "Send that to Luna"
// sends the words of the last voice message nobody received to Luna, through the ordinary spoken
// delivery path. The grammar is deterministic: no model reads the command. The source comes from
// Recently heard in memory only, never from the heard log on disk.

/** A spoken "that" never reaches a message captured longer ago than this before the command. */
export const VOICE_RESEND_MAX_AGE_MS = 2 * 60_000;
/** The resend card always counts down: this long when the Cancel window is Off. */
export const VOICE_RESEND_WINDOW_OFF_MS = 4_000;

/** The verbs that start the command, including the recognizer's spelling "we send". */
export const VOICE_RESEND_VERBS = ["send", "resend", "re-send", "re send", "we send", "forward", "pass"] as const;
/** What "that" can be called. */
export const VOICE_RESEND_OBJECTS = [
  "that", "it", "this", "that message", "that last message", "the last message", "my last message", "my message",
  "the last one", "my last one", "what i just said", "what i said",
] as const;
/** An optional particle before "to": "send that over to Luna", "pass it along to Luna". */
export const VOICE_RESEND_PARTICLES = ["over", "on", "along", "across"] as const;
/** At most this many words may follow the recipient, each from `VOICE_RESEND_TAIL`. */
export const VOICE_RESEND_TAIL_WORDS = 3;
export const VOICE_RESEND_TAIL = ["please", "instead", "now", "again", "too", "as well", "for me", "thanks", "thank you"] as const;
/** Up to this many openers or fillers may come before the verb: "Okay, so send that to Luna." */
export const VOICE_RESEND_OPENER_WORDS = 2;

/** Who a resend command names. */
export type ResendRecipient =
  | { kind: "one"; target: SpokenName; match: "exact" | "phonetic" }
  /** Several agents answer to the name, or it is one letter from exactly one name: the operator picks. */
  | { kind: "ask"; candidates: SpokenName[] }
  /** No agent answers to the words after "to", as heard. */
  | { kind: "none"; heard: string };

export interface ResendCommand { recipient: ResendRecipient }

interface Word { form: string; core: string; raw: string; index: number }

// A word, possibly with internal apostrophes, hyphens or periods ("re-send", "Luna's", "Dr"). Combining
// marks a recognizer leaves decomposed ("Jose\u0301") are part of the word.
const WORD = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:['’.-][\p{L}\p{M}\p{N}]+)*$/u;
const EDGE_MARKS = /^[.!?;:…]+|[.!?;:…]+$/gu;

/** The words of a command, or null when any of them is quoted, bracketed or not a word. */
function wordsOf(text: string): Word[] | null {
  const words: Word[] = [];
  for (const match of text.matchAll(/[^\s,]+/gu)) {
    const core = match[0].replace(EDGE_MARKS, "");
    if (!core) continue;
    // Validate the composed spelling, so "José" and "Jose\u0301" read alike; `raw` and `index` keep the capture's own.
    const composed = core.normalize("NFC");
    if (!WORD.test(composed)) return null;
    words.push({ form: composed.toLowerCase().replaceAll("’", "'"), core, raw: match[0], index: match.index });
  }
  return words;
}

/** How many words the longest of `phrases` takes at `at`, or 0. */
function phraseAt(words: readonly Word[], at: number, phrases: readonly string[]): number {
  let longest = 0;
  for (const phrase of phrases) {
    const parts = phrase.split(" ");
    if (parts.length > longest && parts.every((part, i) => words[at + i]?.form === part)) longest = parts.length;
  }
  return longest;
}

function skipFillers(words: readonly Word[], at: number): number {
  while (at < words.length && VOICE_PREFIX_FILLERS.has(words[at]!.form)) at++;
  return at;
}

/** Whether `words` from `at` are a valid tail: fillers and at most three words from the tail list. */
function validTail(words: readonly Word[], at: number): boolean {
  let counted = 0;
  for (let i = skipFillers(words, at); i < words.length; i = skipFillers(words, i)) {
    const length = phraseAt(words, i, VOICE_RESEND_TAIL);
    if (!length) return false;
    counted += length;
    i += length;
  }
  return counted <= VOICE_RESEND_TAIL_WORDS;
}

/** The heard form of the one or two words from `first`, as the opening-name rule reads a name. */
function spelled(text: string, first: Word, second?: Word): string {
  return heardForm(second ? text.slice(first.index, second.index + second.raw.length) : first.raw);
}

/**
 * Recognize "send that to Luna" and its variants: a whole utterance of up to two openers or
 * fillers, a verb, an object, an optional particle, "to", one recipient of one or two words, and an
 * optional tail of up to three words from a fixed list. Fillers may stand between any two parts;
 * commas and sentence marks between words are ignored. Null when the utterance is anything else:
 * its first word (or first two) is exactly a roster name, so it is a message to that agent; it is
 * quoted; or a word after the recipient is outside the tail list, so no word is dropped silently.
 */
export function recognizeResend(text: string, roster: readonly SpokenName[]): ResendCommand | null {
  const words = wordsOf(text);
  if (!words?.length) return null;
  const adjacent = (a: Word, b: Word | undefined) => !!b && /^\s+$/u.test(text.slice(a.index + a.raw.length, b.index));
  const [first, second] = words;
  const opening = matchHeardName([spelled(text, first!), adjacent(first!, second) ? spelled(text, first!, second) : undefined], roster);
  if (opening?.match === "exact") return null;
  let at = 0;
  while (at < words.length && at < VOICE_RESEND_OPENER_WORDS &&
    isPrefixFillerOrOpener(words[at]!.form)) at++;
  const verb = phraseAt(words, at, VOICE_RESEND_VERBS);
  if (!verb) return null;
  at = skipFillers(words, at + verb);
  const object = phraseAt(words, at, VOICE_RESEND_OBJECTS);
  if (!object) return null;
  at = skipFillers(words, at + object);
  at = skipFillers(words, at + phraseAt(words, at, VOICE_RESEND_PARTICLES));
  if (words[at]?.form !== "to") return null;
  at = skipFillers(words, at + 1);
  const start = words[at];
  if (!start || VOICE_PREFIX_FILLERS.has(start.form)) return null;
  const next = words[at + 1];
  const oneWord = validTail(words, at + 1);
  const twoWords = !!next && adjacent(start, next) && validTail(words, at + 2);
  if (!oneWord && !twoWords) return null;
  const found = matchHeardName([oneWord ? spelled(text, start) : undefined, twoWords ? spelled(text, start, next) : undefined], roster);
  if (found?.candidates.length === 1) return { recipient: { kind: "one", target: found.candidates[0]!, match: found.match } };
  if (found) return { recipient: { kind: "ask", candidates: found.candidates } };
  // One letter from exactly one name ("Bill" with Will on the roster) asks rather than guesses.
  const heard = spelled(text, start);
  const near = roster.filter(target => {
    const name = heardForm(target.name);
    return Math.abs(name.length - heard.length) <= 1 && editDistance(heard, name) === 1;
  });
  if (oneWord && near.length && new Set(near.map(target => heardForm(target.name))).size === 1) {
    return { recipient: { kind: "ask", candidates: preferRunningName(near) } };
  }
  if (!oneWord) {
    // Only the two-word reading left a valid tail, and no agent answers to it. If the first word alone
    // names an agent, the second is a word outside the tail ("send that to Luna tomorrow"), not part of
    // a name, so the utterance is not a command; nor is it when that second word is itself a tail word.
    if (matchHeardName([spelled(text, start)], roster) || phraseAt(words, at + 1, VOICE_RESEND_TAIL)) return null;
  }
  return { recipient: { kind: "none", heard: oneWord ? start.core : start.core + " " + next!.core } };
}

// ---- the source: which message "that" is ----

export type HeardMessageOutcome = VoiceCard["state"] | "ignored";

/** One part of a message entry: the words the operator meant for one recipient, and what became of them. */
export interface HeardMessagePart {
  words: string;
  /** Who the words were for, as cards name them, or null while nobody is chosen. */
  recipient: string | null;
  recipientKey?: string;
  outcome: HeardMessageOutcome;
}

/**
 * The words an entry holds as a message, memory only. The router sets it on every entry it
 * treats as a message or a stop, and on nothing else: an entry without it is never a source.
 */
export interface HeardMessage {
  parts: HeardMessagePart[];
  /** The message is, or includes, an addressed stop. A stop is never resent. */
  stop?: true;
  /** An open card waits for the operator: a recipient ("Who is this for?") or a split choice. */
  choosing?: "recipient" | "split";
}

/** On a source: the resend that is choosing a recipient, counting down, being delivered or delivered. */
export interface ResentBy {
  /** The resend command's capture id, which is also its card's. */
  id: string;
  /** The resend's recipient, or null while its recipient card waits for a pick. */
  recipient: string | null;
  state: "choosing" | "pending" | "delivered";
  /** When the command was heard. */
  at: number;
}

/** On a resend command: the message it resends. */
export interface ResendOf { id: string; heardAt: number; words: string }

/** When Recently heard last started empty, and why. */
export interface VoiceHistoryStart {
  at: number;
  reason: "daemon-start" | "voice-off" | "cleared";
  /** A message entry was recorded since then, so an empty list of them means they were evicted. */
  messageSeen: boolean;
}

/** On a resend card: where its words came from. */
export interface VoiceCardResend {
  sourceId: string;
  heardAt: number;
  /** Who the words were first for, when anyone was. */
  firstRecipient?: string;
  firstOutcome: HeardMessageOutcome;
}

export const VOICE_RESEND_RULES = ["resend-nothing", "resend-stop", "resend-in-flight", "resend-duplicate", "resend-delivered",
  "resend-two-parts", "resend-expired", "resend-no-recipient"] as const;
export type VoiceResendRule = (typeof VOICE_RESEND_RULES)[number];

export type ResendRefusal =
  | { rule: "resend-nothing"; start: VoiceHistoryStart }
  | { rule: "resend-stop"; source: HeardEntry; recipient: string | null }
  | { rule: "resend-in-flight"; source: HeardEntry; state: "pending" | "resolving" | "queued" | "held" | "choosing"; recipient: string | null }
  | { rule: "resend-duplicate"; source: HeardEntry; mark: ResentBy }
  | { rule: "resend-delivered"; source: HeardEntry; recipients: string[] }
  | { rule: "resend-two-parts"; source: HeardEntry }
  | { rule: "resend-expired"; source: HeardEntry; ageMs: number; words: string };

export type ResendSource =
  | { ok: true; source: HeardEntry; part: HeardMessagePart }
  | { ok: false; refusal: ResendRefusal };

const ON_ITS_WAY = new Set<HeardMessageOutcome>(["pending", "resolving", "queued", "held"]);
const UNDELIVERED = new Set<HeardMessageOutcome>(["ignored", "cancelled", "failed", "not-running"]);

/** Whether a part never reached anyone: not routed, cancelled, failed, not running, or waiting on "Who is this for?". */
function undelivered(message: HeardMessage, part: HeardMessagePart): boolean {
  return UNDELIVERED.has(part.outcome) || (part.outcome === "unsure" && message.choosing !== "split");
}

/**
 * Which message "that" is, or why there is none to resend. The source is the latest entry heard
 * at or before the command (capture time, the order "cancel" uses) that carries `message`; an
 * entry without it is passed over, whatever its rule. That entry is then judged in a fixed order,
 * stopping at the first rule that applies, with age last: a delivered, in-flight, stopped or
 * already resent message is never reported as too old.
 *
 * `unreachable` names entries whose card is still counting down to recipients none of whom can
 * receive it: every one is stopped, so the countdown can only end in "isn't running". Their
 * pending parts already reached nobody, so they are judged as not running rather than in flight.
 */
export function resendSource(entries: readonly HeardEntry[], command: Pick<HeardEntry, "id" | "time">, start: VoiceHistoryStart,
  unreachable?: ReadonlySet<string>): ResendSource {
  // Recently heard is newest first. Entries at the command's own time recorded before it follow it.
  const position = entries.findIndex(entry => entry.id === command.id);
  const earlier = position >= 0 ? entries.slice(position + 1) : entries.filter(entry => entry.time <= command.time && entry.id !== command.id);
  const source = earlier.find(entry => entry.time <= command.time && entry.message);
  const message = source?.message && unreachable?.has(source.id)
    ? { ...source.message, parts: source.message.parts.map(part => part.outcome === "pending" ? { ...part, outcome: "not-running" as const } : part) }
    : source?.message;
  if (!source || !message) return { ok: false, refusal: { rule: "resend-nothing", start } };
  if (message.stop) return { ok: false, refusal: { rule: "resend-stop", source, recipient: message.parts.find(part => part.recipient)?.recipient ?? null } };
  const moving = message.parts.find(part => ON_ITS_WAY.has(part.outcome) || (part.outcome === "unsure" && message.choosing === "split"));
  if (moving) {
    const state = moving.outcome === "unsure" ? "choosing" : moving.outcome as "pending" | "resolving" | "queued" | "held";
    return { ok: false, refusal: { rule: "resend-in-flight", source, state, recipient: moving.recipient } };
  }
  if (source.resentBy) return { ok: false, refusal: { rule: "resend-duplicate", source, mark: source.resentBy } };
  const unsent = message.parts.filter(part => undelivered(message, part));
  if (!unsent.length) {
    const recipients = message.parts.flatMap(part => part.recipient ? [part.recipient] : []);
    return { ok: false, refusal: { rule: "resend-delivered", source, recipients } };
  }
  if (unsent.length > 1) return { ok: false, refusal: { rule: "resend-two-parts", source } };
  const ageMs = command.time - source.time;
  if (ageMs > VOICE_RESEND_MAX_AGE_MS) return { ok: false, refusal: { rule: "resend-expired", source, ageMs, words: unsent[0]!.words } };
  return { ok: true, source, part: unsent[0]! };
}

// ---- what the operator reads ----

function seconds(ms: number): number {
  return Math.max(0, Math.floor(ms / 1000));
}

/** "20 seconds", "1 minute", "3 minutes". */
function spokenAge(ms: number): string {
  const s = seconds(ms);
  if (s < 60) return s + (s === 1 ? " second" : " seconds");
  const m = Math.floor(s / 60);
  return m + (m === 1 ? " minute" : " minutes");
}

/** "40 s", "2 min": how long ago a resend card's words were heard. */
function shortAge(ms: number): string {
  const s = seconds(ms);
  return s < 60 ? s + " s" : Math.floor(s / 60) + " min";
}

function listed(names: readonly string[]): string {
  return names.length > 1 ? names.slice(0, -1).join(", ") + " and " + names.at(-1) : names[0] ?? "an agent";
}

/** "14:03": the local time of day, as a notice names when Recently heard was cleared. */
export function voiceClockTime(at: number): string {
  return new Date(at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

/**
 * The notice sentence for a refusal. `recipient` is the agent the command named, when exactly one
 * did; `now` is when the command was heard. `say` puts the
 * wake word in front of a phrase to say next, while one is needed. It is passed in because the wake
 * word module reads this one.
 */
export function resendRefusalText(refusal: ResendRefusal, recipient: string | null, now: number, say = (phrase: string): string => phrase): string {
  switch (refusal.rule) {
    case "resend-nothing": {
      const { start } = refusal;
      if (start.messageSeen) return "Nothing to resend. No unsent voice message in Recently heard.";
      const since = start.reason === "daemon-start" ? "since Mission Control started"
        : start.reason === "voice-off" ? "since Voice was turned on" : "since Recently heard was cleared at " + voiceClockTime(start.at);
      return "Nothing to resend. No unsent voice message " + since + ".";
    }
    case "resend-stop": {
      const agent = refusal.recipient ?? "the agent";
      return `Not resent. Your last message was a stop. Say “${say(`${agent}, stop`)}” to stop ${agent}.`;
    }
    case "resend-in-flight": {
      const agent = refusal.recipient ?? "its recipient";
      const where = refusal.state === "held" ? `is held for ${agent} behind a question. Cancel it on its card first.`
        : refusal.state === "choosing" ? "is waiting for you to choose on its card."
        : refusal.state === "resolving" ? "is still being routed. Say “cancel” first, then send it again."
        : refusal.state === "queued" ? `is queued for ${agent}. Cancel it on its card first.`
        : `is counting down to ${agent}. Say “cancel” first, then send it again.`;
      return "Still on its way. Your last message " + where;
    }
    case "resend-duplicate": {
      const { mark } = refusal;
      if (mark.state === "choosing") return "Already resent. Your resend is waiting for you to choose its recipient on its card.";
      if (mark.state === "pending") return `Already resent. That message is being sent to ${mark.recipient}.`;
      return `Already resent. That message was resent to ${mark.recipient} ${spokenAge(now - mark.at)} ago.`;
    }
    case "resend-delivered":
      return `Already delivered. Your last message went to ${listed(refusal.recipients)}. ` +
        (recipient ? `Nothing was sent to ${recipient}.` : "Nothing was resent.");
    case "resend-two-parts":
      return "Not resent. Your last message had two unsent parts. Say each again.";
    case "resend-expired":
      return `Nothing to resend. Your last unsent message is from ${spokenAge(refusal.ageMs)} ago. Say it again.`;
  }
}

/** The notice for a command whose recipient no agent answers to (push-to-talk only). */
export function resendNoRecipientText(heard: string): string {
  return `Not sent. No agent answers to “${heard}”.`;
}

/** What first became of a resend card's words: "first for Steve, who isn't running", "not routed". */
function firstFate({ firstRecipient, firstOutcome }: VoiceCardResend): string {
  switch (firstOutcome) {
    case "ignored": return "not routed";
    case "unsure": return "no recipient chosen";
    case "cancelled": return firstRecipient ? `first for ${firstRecipient}, cancelled` : "not sent";
    case "failed": return firstRecipient ? `first for ${firstRecipient}, which failed` : "failed";
    case "not-running": return firstRecipient ? `first for ${firstRecipient}, who isn't running` : "not delivered";
    default: return "not delivered";
  }
}

/** The resend card's provenance line: "Heard 40 s ago · first for Steve, who isn't running". */
export function resendProvenance(resend: VoiceCardResend, now: number): string {
  return `Heard ${shortAge(now - resend.heardAt)} ago · ${firstFate(resend)}`;
}
