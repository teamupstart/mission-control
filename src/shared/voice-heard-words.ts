import { canTakeSpokenMessage, editDistance, keysSoundAlike, normalizeSpokenName, phoneticKey, type SpokenName } from "./voice-names.ts";

// How routing reads heard words: their compared form, the words a recognizer writes for noise and
// hesitation, and the opening-name matcher. Both the opening-name rule (`voice-routing.ts`) and the
// resend grammar (`voice-resend.ts`) read words this way, so it lives in neither.

const BOUNDARY_PUNCTUATION = /^[\p{P}\s]+|[\p{P}\s]+$/gu;

/** Heard words as names are compared: normalized, with punctuation at either end dropped. */
export function heardForm(text: string): string {
  return normalizeSpokenName(text).replace(BOUNDARY_PUNCTUATION, "").trim();
}

/**
 * Whether heard words spell a roster name, both in `heardForm`, ignoring the spaces between words: a
 * recognizer writes the call sign Bugfix as "Bug fix" as readily as "Bugfix", and either spelling is
 * the name said exactly, not a sound-alike of it.
 */
export function sameHeardName(heard: string, name: string): boolean {
  return heard === name || heard.replace(/\s+/gu, "") === name.replace(/\s+/gu, "");
}

/** The most heard words the opening rule reads as one name: one, or two separated only by spaces (`namesStartingAt` in `voice-routing.ts`). */
export const HEARD_NAME_WORDS = 2;

/**
 * How many heard words spell `name` exactly, spaces ignored (`sameHeardName`), shortest first:
 * `heard[i]` is the first i + 1 words in `heardForm`, undefined where they cannot be one name.
 * Null when no reading does. The router and the heard log both read an exact name this way.
 */
export function exactHeardLength(heard: readonly (string | undefined)[], name: string): number | null {
  const index = heard.findIndex((words) => words !== undefined && sameHeardName(words, name));
  return index < 0 ? null : index + 1;
}

/** Non-lexical fillers: "Um, cancel." */
export const VOICE_PREFIX_FILLERS: ReadonlySet<string> = new Set([
  "um", "umm", "uh", "uhh", "er", "erm", "ah", "hmm", "hm", "mm", "mmm", "mhm", "mm-hmm", "uh-huh", "huh", "eh",
]);
/** Discourse openers: "Okay, cancel." */
export const VOICE_PREFIX_OPENERS: ReadonlySet<string> = new Set([
  "oh", "okay", "ok", "so", "hey", "hi", "hello", "yo", "yeah", "right", "well", "and", "alright",
]);
/** A filler or an opener, in `heardForm`: the known words the Cancel rule and the focus command look past. */
export function isPrefixFillerOrOpener(word: string): boolean {
  return VOICE_PREFIX_FILLERS.has(word) || VOICE_PREFIX_OPENERS.has(word);
}
/** Function words a recognizer writes for a cough or a knock: "The. Cancel." */
export const VOICE_PREFIX_NOISE_WORDS: ReadonlySet<string> = new Set(["the", "a", "an", "you", "i"]);

/** A heard possessive, with any marks after it: “Steve's”. */
export const POSSESSIVE = /[’']s[\p{P}]*$/u;
export const SPOKEN_WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu;

/** The spoken words of `text`, each with its offset, as the address window counts them. */
export function spokenWords(text: string): { word: string; index: number }[] {
  return Array.from(text.matchAll(SPOKEN_WORD), (match) => ({ word: match[0], index: match.index }));
}

/** Before a name in its own phrase these report or relay speech ("Tell Steve, check the build"): never an address. */
const RELAY_WORDS: ReadonlySet<string> = new Set([
  "tell", "told", "ask", "asked", "say", "said", "says", "let", "have", "get", "make", "ping", "message", "remind",
  "call", "text", "email", "show", "give", "send", "thank", "thanks", "dear",
]);

/**
 * A relay word earlier in the name's own phrase, which a comma or a sentence or clause mark ends:
 * "Tell Steve", "I told Steve", "Tell Steve and Luna". "Let me think. Sidekick, ..." still addresses.
 */
export function relayedAt(text: string, at: number): boolean {
  const phrase = text.slice(0, at).split(/[,\p{Sentence_Terminal};:…]/u).at(-1) ?? "";
  return Array.from(phrase.matchAll(SPOKEN_WORD), (word) => heardForm(word[0])).some((word) => RELAY_WORDS.has(word));
}

/**
 * An identical spoken name identifies its sole running owner, else the owners that can take a message
 * (`canTakeSpokenMessage`), else all of them. Names that differ only by spacing (Anna, Ann A) sound
 * identical and count as one (`sameHeardName`). Sound-alikes stay distinct.
 */
export function preferRunningName(candidates: SpokenName[]): SpokenName[] {
  if (candidates.length < 2) return candidates;
  const name = heardForm(candidates[0]!.name);
  if (!candidates.every(candidate => sameHeardName(heardForm(candidate.name), name))) return candidates;
  const running = candidates.filter(candidate => candidate.state === "running");
  if (running.length === 1) return running;
  const reachable = candidates.filter(canTakeSpokenMessage);
  return reachable.length ? reachable : candidates;
}

export interface HeardNameMatch {
  candidates: SpokenName[];
  /** How many heard words the name took. */
  length: number;
  match: "exact" | "phonetic";
}

/**
 * The roster entries one or two heard words name: `heard[0]` is the first word in `heardForm`,
 * `heard[1]` the first two (left out, or undefined, when they cannot be one name). The first exact
 * match wins, shortest first, spaces ignored (`sameHeardName`); otherwise the longest sound-alike. An identical name shared by
 * several agents resolves to its sole running owner. A partial name never matches, and with
 * `possessiveTalksAbout` a possessive ("Steve's") is about the agent, not addressed to it.
 */
export function matchHeardName(heard: readonly (string | undefined)[], roster: readonly SpokenName[],
  options: { possessiveTalksAbout?: boolean } = {}): HeardNameMatch | null {
  const names = roster.map((target) => ({ target, name: heardForm(target.name) }));
  // "Bug fix" spells Bugfix in two heard words: an exact name need not split where the roster's does.
  const exact = names.map(({ target, name }) => ({ target, length: exactHeardLength(heard, name) }));
  const shortest = Math.min(...exact.flatMap(({ length }) => length ?? []));
  if (Number.isFinite(shortest)) {
    return { candidates: preferRunningName(exact.filter(({ length }) => length === shortest).map(({ target }) => target)), length: shortest, match: "exact" };
  }
  let found: HeardNameMatch | null = null;
  for (const [index, words] of heard.entries()) {
    if (words === undefined) continue;
    const length = index + 1;
    // Internal punctuation may belong to a literal roster name such as "Dr. Ada".
    // A phonetic key would erase it and could cross a sentence boundary.
    if (/\p{P} | \p{P}/u.test(words)) continue;
    const possessive = words.replace(/[’']s$/u, "");
    const owners = possessive === words ? [] : names.filter(({ name }) => sameHeardName(possessive, name)).map(({ target }) => target);
    if (owners.length) {
      // "Bug fix's build broke" names Bugfix however it is split, so no sound-alike of "Bug" (Buck) under it wins.
      // With `possessiveTalksAbout` it is only about Bugfix; otherwise it reaches Bugfix by sound, as "Bugfix's" does.
      found = options.possessiveTalksAbout ? null : { candidates: preferRunningName(owners), length, match: "phonetic" };
      continue;
    }
    const heardKey = phoneticKey(words);
    const matches = names.filter(({ name }) => {
      if (name.split(" ").length !== length) return false;
      // Will and Willow can even have identical phonetic keys. A partial name is
      // never an address, but the complete "Steven" may still sound like Steve.
      const nameKey = phoneticKey(name);
      if (options.possessiveTalksAbout && possessive !== words) return false;
      if (name.startsWith(possessive) || (heardKey === nameKey && possessive.startsWith(name))) return false;
      return keysSoundAlike(heardKey, nameKey);
    }).map(({ target }) => target);
    // The longest sound-alike wins.
    if (matches.length) found = { candidates: preferRunningName(matches), length, match: "phonetic" };
  }
  return found;
}

/**
 * The roster entries one edit away from a heard name (`heardForm`), when nothing matched it exactly
 * or by sound: a near miss such as "Luka" for Luna. A near miss is only ever offered, never sent.
 */
export function nearHeardNames(heard: string, roster: readonly SpokenName[]): SpokenName[] {
  return roster.filter((target) => {
    const name = heardForm(target.name);
    return Math.abs(name.length - heard.length) <= 1 && editDistance(heard, name) === 1;
  });
}
