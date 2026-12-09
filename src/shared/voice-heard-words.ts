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

/**
 * An identical spoken name identifies its sole running owner, else the owners that can take a message
 * (`canTakeSpokenMessage`), else all of them. Sound-alikes stay distinct.
 */
export function preferRunningName(candidates: SpokenName[]): SpokenName[] {
  if (candidates.length < 2) return candidates;
  const name = normalizeSpokenName(candidates[0]!.name);
  if (!candidates.every(candidate => normalizeSpokenName(candidate.name) === name)) return candidates;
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
  let found: HeardNameMatch | null = null;
  for (const kind of ["exact", "phonetic"] as const) {
    for (const [index, words] of heard.entries()) {
      if (words === undefined) continue;
      const length = index + 1;
      // Internal punctuation may belong to a literal roster name such as "Dr. Ada".
      // A phonetic key would erase it and could cross a sentence boundary.
      if (kind === "phonetic" && /\p{P} | \p{P}/u.test(words)) continue;
      const heardKey = kind === "phonetic" ? phoneticKey(words) : "";
      const matches = names.filter(({ name }) => {
        // "Bug fix" spells Bugfix in two heard words: an exact name need not split where the roster's does.
        if (kind === "exact") return sameHeardName(words, name);
        if (name.split(" ").length !== length) return false;
        // Will and Willow can even have identical phonetic keys. A partial name is
        // never an address, but the complete "Steven" may still sound like Steve.
        const nameKey = phoneticKey(name);
        const possessive = words.replace(/[’']s$/u, "");
        if (options.possessiveTalksAbout && possessive !== words) return false;
        if (possessive === name) return true;
        if (name.startsWith(possessive) || (heardKey === nameKey && possessive.startsWith(name))) return false;
        return keysSoundAlike(heardKey, nameKey);
      }).map(({ target }) => target);
      if (matches.length) {
        found = { candidates: preferRunningName(matches), length, match: kind };
        if (kind === "exact") break;
      }
    }
    if (found) break;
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
