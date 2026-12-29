import { changesBetween, withoutMarks, type Change } from "@shared/intent-change.ts";
import { hasForeignWording, isTechnicalToken } from "./english-lexicon.ts";

const NO_LITERALS: ReadonlySet<string> = new Set();

// Words a summary can be made of without saying anything about the change.
const GENERIC_WORDS: ReadonlySet<string> = new Set([
  "a", "about", "all", "also", "an", "and", "are", "as", "at", "be", "been", "being", "better", "both", "but", "by",
  "for", "from", "has", "have", "in", "instead", "into", "is", "it", "its", "more", "of", "on", "one", "or",
  "other", "now", "several", "so", "some", "than", "that", "the", "their", "them", "these", "this", "to", "various",
  "was", "were", "which", "will", "with",
  "add", "added", "adding", "adds", "adjust", "adjusts", "align", "aligns", "amend", "amends", "change", "changed", "changes",
  "clarified", "clarifies", "clarify", "edit", "edits", "expand", "expands", "improve", "improves", "make", "makes",
  "match", "matches", "modified", "modifies", "modify", "move", "moves", "propose", "proposed", "proposes", "refine", "refines",
  "reflect", "reflects", "remove", "removed", "removes", "replace", "replaced", "replaces", "revise", "revised", "revises",
  "reword", "rewords", "rewrite", "rewrites", "update", "updated", "updates",
  "clearer", "current", "different", "existing", "new", "old", "original", "previous", "specific", "additional",
  "description", "detail", "details", "goal", "goals", "information", "instructions", "intent", "language", "objective", "objectives",
  "proposal", "requirement", "requirements", "scope", "sentence", "sentences", "session", "statement", "task", "text", "version",
  "word", "wording", "words",
  "accuracy", "accurate", "clarity", "clear", "concise", "consistency", "consistent", "overall", "precise", "precision", "quality",
  "readability", "slight", "slightly", "minor", "style", "tone",
]);

/** Whether two words are the same or share a stem, as "notify" and "notifying" do. Numbers and ids must match. */
function sameStem(a: string, b: string): boolean {
  const shorter = Math.min(a.length, b.length);
  const stem = Math.max(4, shorter - 2);
  if (/\d/.test(a + b)) return a === b;
  return a === b || (shorter >= 4 && a.slice(0, stem) === b.slice(0, stem));
}

const NEGATIONS: ReadonlySet<string> = new Set(["no", "never", "cannot", "without", "nor", "neither"]);

/** Words as compared: lower case, with every way of saying "not" read as the same word. */
function comparedWords(text: string): string[] {
  return (text.toLowerCase().replace(/n['’]t\b/g, " not").match(/[\p{L}\p{N}]+/gu) ?? [])
    .map((word) => NEGATIONS.has(word) ? "not" : word);
}

// Words that say something in the old wording goes away. "longer" is from "no longer".
const TAKEN_AWAY_WORDS: ReadonlySet<string> = new Set([
  "not", "longer", "instead", "rather", "away", "remove", "removes", "removed", "removing", "drop", "drops", "dropped", "dropping",
  "delete", "deletes", "deleted", "omit", "omits", "exclude", "excludes", "stop", "stops", "replace", "replaces", "replaced", "replacing",
]);

/** The ids, numbers and acronyms in a text, in order. They read the same in every language. */
function valuesIn(text: string): string[] {
  return text.split(/\s+/)
    .map((token) => withoutMarks(token.replace(/^["'“([]+|["'”)\].,;:!?。]+$/g, "")))
    .filter((token) => /^[\x21-\x7e]+$/.test(token)
      && (isTechnicalToken(token, NO_LITERALS) || /\d/.test(token) || /^[A-Z]{2,6}$/.test(token)));
}

/** The text a change adds, or the text it takes away, without the words a reworded sentence keeps. */
function changedText(change: Change, side: "add" | "remove"): string {
  switch (change.kind) {
    case "reworded": return change.steps.filter((step) => step.op === side).map((step) => step.text).join(" ");
    case "replaced": return side === "add" ? change.after : change.before;
    // A moved sentence is still there, so naming it is enough.
    case "added": case "moved": return side === "add" ? change.text : "";
    case "removed": return side === "remove" ? change.text : "";
  }
}

/**
 * Whether a model's summary says what changed, rather than only that something did. It must use a
 * word the change adds, or name one it takes away and say that it goes: the old wording alone
 * describes the intent as it was, and the subject of a reworded sentence is in both versions. A
 * summary of wording in another language shares few words with it, so there two specific words will
 * do, unless an id or number changed: those read the same in both, so it has to give one. Refusing
 * a fair paraphrase is cheap, because the card then describes the change itself.
 */
export function namesIntentChange(summary: string, current: string, proposed: string): boolean {
  const changes = changesBetween(current, proposed);
  if (!changes) return false;
  const said = comparedWords(summary);
  const saidSpecific = said.filter((word) => !GENERIC_WORDS.has(word));
  // "Update the session intent with the proposed wording" says nothing, whatever words changed.
  if (saidSpecific.length === 0) return false;
  const [afterText, beforeText] = (["add", "remove"] as const)
    .map((side) => changes.map((change) => changedText(change, side)).join(" ")) as [string, string];
  const after = comparedWords(afterText);
  const before = comparedWords(beforeText);
  const [afterWords, beforeWords] = [new Set(after), new Set(before)];
  const added = [...afterWords].filter((word) => !beforeWords.has(word));
  const removed = [...beforeWords].filter((word) => !afterWords.has(word));
  // "all" to "some" changes no specific word, so then any changed word counts.
  const anySpecific = [...added, ...removed].some((word) => !GENERIC_WORDS.has(word));
  const uses = (changed: string[]) => (anySpecific ? saidSpecific : said)
    .some((word) => changed.some((other) => (!anySpecific || !GENERIC_WORDS.has(other)) && sameStem(word, other)));
  if (uses(added)) return true;
  // "not" says nothing about the change when the old wording already had it.
  const old = new Set(comparedWords(current));
  if (uses(removed) && said.some((word) => TAKEN_AWAY_WORDS.has(word) && !old.has(word))) return true;
  if (valuesIn(afterText).join(" ") !== valuesIn(beforeText).join(" ")) return false;
  const texts = changes.flatMap((change) => "text" in change ? [change.text] : [change.before, change.after]);
  return texts.some(hasForeignWording) && new Set(saidSpecific).size >= 2;
}
