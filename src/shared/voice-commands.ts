import type { SpokenName } from "./voice-names.ts";
import { VOICE_COMMON_WORDS } from "./voice-common-words.ts";
import { heardForm, matchHeardName, nearHeardNames, VOICE_PREFIX_FILLERS, VOICE_PREFIX_OPENERS } from "./voice-heard-words.ts";
import { relayedAt, spokenWords, VOICE_ADDRESS_WINDOW_WORDS } from "./voice-routing.ts";

/**
 * Verb-first voice commands: speech that starts (after up to four lead words) with a command verb
 * and names an agent after it, such as "focus Steve" or "switch to Steve". The router reads this
 * registry once, at the top of routing, before the opening-name rule and the address window.
 * Everything that does not have a command's shape falls through to today's routing unchanged.
 *
 * Each entry's `couldStart` reads only the words heard so far, for the live-preview hold; `parse`
 * reads the final phrase against the roster the capture was authorized against.
 */
export interface VoiceVerbCommand<Parse> {
  id: string;
  couldStart(text: string): boolean;
  parse(text: string, roster: readonly SpokenName[]): Parse | null;
}

/** How many words a focus command's name can have. */
export const VOICE_FOCUS_NAME_WORDS = 4;
/** The closing words a focus command can end with: "focus Steve, please". */
const COURTESY = [["thank", "you"], ["please"], ["thanks"], ["now"]] as const;
/** At most a four-word name and "thank you" after the verb. */
const FOCUS_TAIL_WORDS = VOICE_FOCUS_NAME_WORDS + 2;

/** How speech-to-text writes the "to" of "switch to": "switch two Steve", "swap 2 Steve". */
const TO_FORMS = ["to", "two", "too", "2"] as const;

/**
 * The focus command's verbs, by first word, and the word that may or must follow it as part of the
 * verb. "focus" takes an optional "on". "switch" and "swap" need "to", and are ordinary speech
 * ("switch to the main branch"), so with them a name nobody answers to is not the command and falls
 * through to ordinary routing. An exact, sound-alike or near-miss name works as it does after "focus".
 */
interface FocusVerb { word: string; next: readonly string[]; nextRequired: boolean; namesOnly: boolean }
const FOCUS_VERBS: readonly FocusVerb[] = [
  { word: "focus", next: ["on"], nextRequired: false, namesOnly: false },
  { word: "switch", next: TO_FORMS, nextRequired: true, namesOnly: true },
  { word: "swap", next: TO_FORMS, nextRequired: true, namesOnly: true },
];

export type VoiceFocusMatch =
  | { kind: "exact" | "phonetic"; target: SpokenName }
  /** A one-edit near miss of a name, or a name several agents share with no sole running owner. */
  | { kind: "ask"; candidates: SpokenName[] }
  | { kind: "unknown" };

export interface VoiceFocusParse {
  command: "focus";
  /** The lead words before the verb, verbatim from the start of the capture. Empty when none. */
  prefix: string;
  /** Every lead word is a filler or an opener ("um", "hey"), or there is none. */
  leadOnlyFillers: boolean;
  /** The name as said, without the verb or the closing words. */
  nameText: string;
  match: VoiceFocusMatch;
}

interface Located { word: string; index: number; normalized: string }

function located(text: string): Located[] {
  return spokenWords(text).map((w) => ({ ...w, normalized: heardForm(w.word) }));
}

interface VerbAt { at: number; length: 1 | 2; verb: FocusVerb }

/**
 * The verbs within the window, in order, each with its word position and how many words it takes
 * ("focus", "focus on", "switch to"). A "switch" or "swap" without its "to" is not a verb. The list
 * ends at the first "focus": the grammar never reads past it, as before the other verbs existed.
 * A "switch to" that is not the command leaves the next verb to be tried, so "switch to main,
 * focus Steve" still focuses Steve. `pending`: the words so far end with a verb word whose "to"
 * may still come.
 */
function verbsAt(words: readonly Located[], pending = false): VerbAt[] {
  const verbs: VerbAt[] = [];
  for (let at = 0; at < Math.min(words.length, VOICE_ADDRESS_WINDOW_WORDS); at++) {
    const verb = FOCUS_VERBS.find((candidate) => candidate.word === words[at]!.normalized);
    if (!verb) continue;
    const next = words[at + 1]?.normalized;
    if (next !== undefined && verb.next.includes(next)) verbs.push({ at, length: 2, verb });
    else if (!verb.nextRequired || (pending && next === undefined)) verbs.push({ at, length: 1, verb });
    else continue;
    if (!verb.namesOnly) break;
  }
  return verbs;
}

/**
 * The verb a parse of `text` reads, without a roster: the first one, unless it is a "switch to"
 * or "swap to" with another verb after it, which a name nobody answers to would hand on to.
 */
function verbAt(words: readonly Located[]): VerbAt | null {
  const verbs = verbsAt(words);
  return verbs.find((verb, i) => !verb.verb.namesOnly || i === verbs.length - 1) ?? null;
}

/** Whether only spacing, and at most one comma, separates two words: "Focus, Steve". */
function plainGap(text: string, from: number, to: number): boolean {
  const gap = text.slice(from, to);
  return /^\s*,?\s*$/u.test(gap) && gap.length > 0;
}

function endOf(word: Located): number {
  return word.index + word.word.length;
}

/** The closing words at the end of `tail`, as a word count, or 0. */
function courtesyLength(tail: readonly Located[]): number {
  for (const phrase of COURTESY) {
    if (tail.length < phrase.length) continue;
    const end = tail.slice(tail.length - phrase.length).map((w) => w.normalized);
    if (end.every((word, i) => word === phrase[i])) return phrase.length;
  }
  return 0;
}

type NameMatch = { kind: "exact" | "phonetic" | "near"; candidates: SpokenName[] } | { kind: "none" };

/**
 * A roster name spelled across `words`, as the opening rule reads it (`matchHeardName`, shared with
 * routing and resend): exact, or by sound; failing both, the names one edit away (`nearHeardNames`).
 */
function nameSpelled(text: string, words: readonly Located[], roster: readonly SpokenName[], possessiveTalksAbout = true): NameMatch {
  const spoken = heardForm(text.slice(words[0]!.index, endOf(words.at(-1)!)));
  // Only the whole span is a name: `heard[i]` is a name of `i + 1` words, so the shorter lengths stay out.
  const heard: (string | undefined)[] = Array.from({ length: words.length });
  heard[words.length - 1] = spoken;
  const found = matchHeardName(heard, roster, { possessiveTalksAbout });
  if (found) return { kind: found.match, candidates: found.candidates };
  const near = nearHeardNames(spoken, roster);
  return near.length ? { kind: "near", candidates: near } : { kind: "none" };
}

/**
 * Whether an exact roster name is spelled anywhere in the lead words: then the lead addresses it.
 * Each span is read from the text itself, so a name with its own punctuation ("Dr. Ada") matches.
 */
function leadNamesAnAgent(text: string, words: readonly Located[], roster: readonly SpokenName[]): boolean {
  const names = new Set(roster.map((target) => heardForm(target.name)));
  for (let start = 0; start < words.length; start++) {
    for (let end = start + 1; end <= words.length; end++) {
      if (names.has(heardForm(text.slice(words[start]!.index, endOf(words[end - 1]!))))) return true;
    }
  }
  return false;
}

function parseFocus(text: string, roster: readonly SpokenName[]): VoiceFocusParse | null {
  const words = located(text);
  for (const verb of verbsAt(words)) {
    const parsed = parseFocusAt(text, words, verb, roster);
    if (parsed) return parsed;
  }
  return null;
}

/** The command read from one verb candidate, or null when it is not the command there. */
function parseFocusAt(text: string, words: readonly Located[], verb: VerbAt, roster: readonly SpokenName[]): VoiceFocusParse | null {
  // A call sign spelled like the verb addresses its agent, as a call sign spelled like the separator does.
  if (roster.some((target) => heardForm(target.name) === verb.verb.word)) return null;
  const verbWord = words[verb.at]!;
  // "Tell Luna to focus Steve" relays speech: it is not the command.
  if (relayedAt(text, verbWord.index)) return null;
  const lead = words.slice(0, verb.at);
  // "Steve, focus on the build" is a message to Steve, as the address window reads it.
  if (leadNamesAnAgent(text, lead, roster)) return null;
  const lastVerbWord = words[verb.at + verb.length - 1]!;
  if (verb.length === 2 && !/^\s+$/u.test(text.slice(endOf(verbWord), lastVerbWord.index))) return null;
  const after = words.slice(verb.at + verb.length);
  if (!after.length || !plainGap(text, endOf(lastVerbWord), after[0]!.index)) return null;
  // Only sentence punctuation may follow the last word.
  if (!/^[\p{P}\s]*$/u.test(text.slice(endOf(after.at(-1)!)))) return null;
  // A roster name that ends in a closing word ("Now") keeps it; otherwise the closing words are dropped.
  const whole = after.length <= VOICE_FOCUS_NAME_WORDS && nameSpelled(text, after, roster);
  const closing = whole && whole.kind !== "none" && whole.kind !== "near" ? 0 : courtesyLength(after);
  const name = after.slice(0, after.length - closing);
  if (!name.length || name.length > VOICE_FOCUS_NAME_WORDS) return null;
  if (closing) {
    const last = name.at(-1)!;
    const first = after[name.length]!;
    if (!plainGap(text, endOf(last), first.index)) return null;
    for (let i = name.length; i < after.length - 1; i++) if (!/^\s+$/u.test(text.slice(endOf(after[i]!), after[i + 1]!.index))) return null;
  }
  const match = nameSpelled(text, name, roster);
  if (match.kind === "none" || match.kind === "near") {
    // A name followed by more words carries more than a name: "focus Steve on the build", and
    // "focus Steve's build" talks about Steve.
    for (let length = 1; length < name.length; length++) {
      if (nameSpelled(text, name.slice(0, length), roster, false).kind !== "none") return null;
    }
    // Words that a comma or a sentence mark splits are not one name: "focus Steve, check the build".
    for (let i = 0; i + 1 < name.length; i++) {
      if (!/^\s+$/u.test(text.slice(endOf(name[i]!), name[i + 1]!.index))) return null;
    }
  }
  // "switch to the main branch" is ordinary speech: a name nobody answers to is not the command.
  if (verb.verb.namesOnly && match.kind === "none") return null;
  const nameText = text.slice(name[0]!.index, endOf(name.at(-1)!));
  return {
    command: "focus",
    prefix: text.slice(0, verbWord.index),
    leadOnlyFillers: lead.every((w) => VOICE_PREFIX_FILLERS.has(w.normalized) || VOICE_PREFIX_OPENERS.has(w.normalized)),
    nameText,
    match: match.kind === "none" ? { kind: "unknown" }
      : match.kind === "near" || match.candidates.length > 1 ? { kind: "ask", candidates: match.candidates }
      : { kind: match.kind, target: match.candidates[0]! },
  };
}

/**
 * While the words so far could still become a focus command: the verb is within the first five
 * words, and no more words follow it than a four-word name and "thank you". A dictated phrase that
 * starts like the command therefore shows its later words a pass late, or only at the final.
 * A last word "switch" or "swap" holds too, since its "to" may be the next word heard.
 */
function couldStartFocus(text: string): boolean {
  const words = located(text);
  // "on" or "to" right after the verb is part of it. Before the next word arrives "on" could be either.
  return verbsAt(words, true).some((verb) => words.length - verb.at - verb.length <= FOCUS_TAIL_WORDS);
}

export const VOICE_FOCUS_COMMAND: VoiceVerbCommand<VoiceFocusParse> = {
  id: "focus",
  couldStart: couldStartFocus,
  parse: parseFocus,
};

/** Every verb-first command, in the order the router tries them. */
export const VOICE_VERB_COMMANDS = [VOICE_FOCUS_COMMAND] as const;
export type VoiceVerbParse = NonNullable<ReturnType<(typeof VOICE_VERB_COMMANDS)[number]["parse"]>>;

/** The first verb-first command `text` has the shape of, or null for ordinary routing. */
export function parseVoiceVerbCommand(text: string, roster: readonly SpokenName[]): VoiceVerbParse | null {
  for (const command of VOICE_VERB_COMMANDS) {
    const parsed = command.parse(text, roster);
    if (parsed) return parsed;
  }
  return null;
}

/** Whether the live words could still become a verb-first command: the preview hold. */
export function voiceVerbCommandCouldStart(text: string): boolean {
  return VOICE_VERB_COMMANDS.some((command) => command.couldStart(text));
}

/**
 * Whether an unknown name gets a notice (D10 and reading 5 of the plan). A push-to-talk hold
 * always does: the operator meant it for someone. In Always-on only a single word that is not an
 * everyday word, after nothing but fillers and openers: "focus Orion", never "Focus on it." or
 * "We should focus on testing.", which stay rows in Recently heard.
 */
export function focusUnknownNameNotice(parse: VoiceFocusParse, localHold: boolean): boolean {
  if (localHold) return true;
  const words = located(parse.nameText);
  return parse.leadOnlyFillers && words.length === 1 && !VOICE_COMMON_WORDS.has(words[0]!.normalized);
}

/**
 * How long a focus request waits for its window: for the claim after the event, then for the
 * result after the claim, as an inbox action does. An unanswered request settles as unconfirmed.
 */
export const VOICE_FOCUS_REQUEST_TIMEOUT_MS = 5000;

/**
 * What a dashboard window reports for a focus request. `focused`: the caret is in the box, in a
 * window in front. `background`: the same, prepared behind another app or browser tab. The rest
 * moved nothing to type into: an open dialog, a leave dialog that held navigation, a disabled
 * box (with its reason), or a session the window does not have.
 */
export const VOICE_FOCUS_RESULTS = ["focused", "background", "dialog-open", "stayed", "box-unavailable", "unavailable"] as const;
export type VoiceFocusResult = (typeof VOICE_FOCUS_RESULTS)[number];

/**
 * Where the spoken name starts in a focus command's text: the first word after "focus",
 * "focus on", "switch to" or "swap to", read with the grammar's own verb rule. Null when the text
 * has no verb in the window. Recently heard uses it to mark the name, so the UI never re-derives
 * the grammar.
 */
export function voiceFocusNameOffset(text: string): number | null {
  const words = located(text);
  const verb = verbAt(words);
  return verb ? words[verb.at + verb.length]?.index ?? null : null;
}

const BY_SOUND = ", by sound";

/** The Recently heard detail of a focus that reached its box: "Focused Steve in the background, by sound". */
export function voiceFocusedDetail(name: string, options: { background: boolean; bySound: boolean }): string {
  return `Focused ${name}${options.background ? " in the background" : ""}${options.bySound ? BY_SOUND : ""}`;
}

/** Whether a focus detail records a match by sound. The heard log has no column for it, so the detail carries it. */
export function voiceFocusedBySound(detail: string): boolean {
  return detail.startsWith("Focused ") && detail.endsWith(BY_SOUND);
}
