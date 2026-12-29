import { hasForeignWording, isTechnicalToken } from "./english-prose.ts";

/**
 * What a proposed intent changes, computed from the two texts (docs/sessions.md, "Intent cards").
 *
 * The intent card shows this when there is no AI summary to show, and for a draft the operator is
 * editing. Every quoted word comes from one of the two intents, in whatever language it is written,
 * and the framing around it is fixed English, so nothing here is invented. The result is segments
 * rather than markup, so nothing in an intent can be read as formatting.
 */

/** The most characters an intent summary shows, from the model or from here. */
export const INTENT_SUMMARY_MAX = 280;

export interface SummarySegment {
  text: string;
  strong: boolean;
}

type Change =
  | { kind: "added" | "removed"; text: string }
  /** `after` is the sentence it now follows, or null at the start. */
  | { kind: "moved"; text: string; after: string | null }
  | { kind: "replaced"; before: string; after: string }
  | { kind: "reworded"; before: string; after: string; steps: Step[] };

const NO_LITERALS: ReadonlySet<string> = new Set();

/** How much of each change to quote: its most characters, and the unchanged words around a changed one. */
interface QuoteFit {
  max: number;
  context: number;
}

/** Fits to try, roomiest first. All are tried before a change is left out. */
const QUOTE_FITS: readonly QuoteFit[] = [
  { max: 150, context: 3 }, { max: 120, context: 3 }, { max: 100, context: 1 },
  { max: 90, context: 1 }, { max: 80, context: 1 }, { max: 70, context: 1 }, { max: 60, context: 1 }, { max: 50, context: 1 },
];

/** The most sentence pairs compared for one stretch of changes. This runs as the operator types. */
const PAIRS_MAX = 20_000;

/**
 * Text as compared: end punctuation and spacing are never a change of wording. A question mark is,
 * because it turns a statement into a question and one name into a pattern for many.
 */
const comparable = (text: string) => text.replace(/[\s.,;:!。]+$/, "");

// Private-use characters that never reach the card. A code span waits behind a stand-in while its
// line is cleaned and split, one kind for a span that could start a sentence. Punctuation that ends
// a word inside a span is followed by CODE_END, so `a.` never compares equal to `a`.
const SPAN_STARTING = "\uE000";
const SPAN = "\uE001";
const CODE_END = "\uE002";
const withoutMarks = (text: string) => text.replace(/[\uE000-\uE002]/g, "");

/** The sentences of one line as a person reads them, without Markdown markers. Code is kept exactly. */
function lineSentences(line: string): string[] {
  const spans: string[] = [];
  return line
    .replace(/`([^`]+)`/g, (_, code: string) => {
      spans.push(code.replace(/[.,;:!。](?=\s|$)/g, `$&${CODE_END}`));
      return /^[\p{Lu}\d]/u.test(code) ? SPAN_STARTING : SPAN;
    })
    // A checked item keeps its mark, because checking one off changes what the intent says.
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[ \]\s+)?|\d+[.)]\s+)/, "")
    .replace(/^\[X\](?=\s)/, "[x]")
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .split(/(?<=[.!?][)"”']?)\s+(?=[\p{Lu}\d"“'([\uE000])|(?<=[。！？])/u)
    // Symbols alone are a divider, unless they are code ("`*`"). Those still wait behind a stand-in.
    .filter((sentence) => /[\p{L}\p{N}\uE000\uE001]/u.test(sentence))
    .map((sentence) => sentence.replace(/[\uE000\uE001]/g, () => spans.shift()!).replace(/\s+/g, " ").trim());
}

function sentences(text: string): string[] {
  return withoutMarks(text)
    // A line that continues the one above it in lower case is the same sentence, wrapped.
    .replace(/([^\s.!?:])[ \t]*\r?\n[ \t]*(?=\p{Ll}(?!\)))/gu, "$1 ")
    .split(/\r?\n/)
    .flatMap(lineSentences);
}

/** `text` is the item as the second list spells it, and `was` as the first does. */
interface Step {
  op: "keep" | "remove" | "add";
  text: string;
  was?: string;
}

/** Longest common subsequence as one keep, remove or add step per item, in reading order. */
function diff(a: readonly string[], b: readonly string[]): Step[] {
  const left = a.map(comparable);
  const right = b.map(comparable);
  let start = 0;
  while (start < a.length && start < b.length && left[start] === right[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && left[endA - 1] === right[endB - 1]) { endA--; endB--; }
  const rows = endA - start;
  const width = endB - start + 1;
  const lengths = new Uint16Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = width - 2; j >= 0; j--) {
      lengths[i * width + j] = left[start + i] === right[start + j]
        ? lengths[(i + 1) * width + j + 1]! + 1
        : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
    }
  }
  const steps: Step[] = a.slice(0, start).map((was, index) => ({ op: "keep", text: b[index]!, was }));
  let i = 0;
  let j = 0;
  while (i < rows || j < width - 1) {
    if (i < rows && j < width - 1 && left[start + i] === right[start + j]) {
      steps.push({ op: "keep", text: b[start + j]!, was: a[start + i]! });
      i++; j++;
    } else if (j >= width - 1 || (i < rows && lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!)) {
      steps.push({ op: "remove", text: a[start + i++]! });
    } else {
      steps.push({ op: "add", text: b[start + j++]! });
    }
  }
  return [...steps, ...a.slice(endA).map((was, index) => ({ op: "keep" as const, text: b[endB + index]!, was }))];
}

/** The share of words two sentences have in common, from 0 to 1. */
function similarity(a: string, b: string): number {
  const left = a.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const right = b.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const unmatched = [...right];
  let shared = 0;
  for (const word of left) {
    const at = unmatched.indexOf(word);
    if (at >= 0) { unmatched.splice(at, 1); shared++; }
  }
  return left.length + right.length === 0 ? 0 : (2 * shared) / (left.length + right.length);
}

function rewording(before: string, after: string): Change {
  return { kind: "reworded", before, after, steps: diff(before.split(" "), after.split(" ")) };
}

/** Pair each removed sentence with the added one it became. What pairs with nothing stands alone. */
function pairChanges(removed: string[], added: string[]): Change[] {
  if (removed.length === 1 && added.length === 1) {
    const [before, after] = [removed[0]!, added[0]!];
    return [similarity(before, after) >= 0.4 ? rewording(before, after) : { kind: "replaced", before, after }];
  }
  if (removed.length * added.length > PAIRS_MAX) {
    return [...added.map((text): Change => ({ kind: "added", text })), ...removed.map((text): Change => ({ kind: "removed", text }))];
  }
  const changes: Change[] = [];
  const left = [...removed];
  for (const after of added) {
    let best = -1;
    let score = 0.4;
    left.forEach((before, index) => {
      const value = similarity(before, after);
      if (value >= score) { score = value; best = index; }
    });
    if (best < 0) changes.push({ kind: "added", text: after });
    else changes.push(rewording(left.splice(best, 1)[0]!, after));
  }
  return [...changes, ...left.map((text): Change => ({ kind: "removed", text }))];
}

function changesBetween(current: string, proposed: string): Change[] {
  const steps = diff(sentences(current), sentences(proposed));
  // A sentence that leaves one place and arrives in another moved. It was neither added nor removed.
  // Each arrival pairs with one departure, so dropping or adding a repeat still shows.
  const count = (op: Step["op"]) => {
    const counts = new Map<string, number>();
    for (const step of steps) if (step.op === op) counts.set(comparable(step.text), (counts.get(comparable(step.text)) ?? 0) + 1);
    return counts;
  };
  const arrivals = count("add");
  const moves = new Map([...count("remove")].map(([text, gone]) => [text, Math.min(gone, arrivals.get(text) ?? 0)] as const).filter(([, times]) => times > 0));
  const left = { remove: new Map(moves), add: new Map(moves) };
  const changes: Change[] = [];
  let previous: string | null = null;
  let removed: string[] = [];
  let added: string[] = [];
  const flush = () => { changes.push(...pairChanges(removed, added)); removed = []; added = []; };
  for (const { op, text } of steps) {
    const after = previous;
    if (op !== "remove") previous = text;
    if (op === "keep") { flush(); continue; }
    const key = comparable(text);
    const moving = left[op].get(key) ?? 0;
    if (moving > 0) {
      left[op].set(key, moving - 1);
      if (op === "add") changes.push({ kind: "moved", text, after });
    } else (op === "remove" ? removed : added).push(text);
  }
  flush();
  // Different sentences made of the same words differ only in punctuation.
  const worded = changes.filter((change) => change.kind !== "reworded" || change.steps.some((step) => step.op !== "keep"));
  // Moves matter least, so they are the first to be left out.
  return [...worded.filter((change) => change.kind !== "moved"), ...worded.filter((change) => change.kind === "moved")];
}

const plain = (text: string): SummarySegment => ({ text, strong: false });

function clip(segments: SummarySegment[], max: number): SummarySegment[] {
  const out: SummarySegment[] = [];
  let room = max;
  for (const segment of segments) {
    if (segment.text.length <= room) {
      out.push(segment);
      room -= segment.text.length;
      continue;
    }
    // Cut between words. Only a first word too long to fit is cut inside.
    const cut = segment.text.slice(0, Math.max(0, room - 1));
    const space = cut.lastIndexOf(" ");
    const kept = space < 0 && out.length > 0 ? "" : cut.slice(0, space > 0 ? space : undefined);
    if (kept) out.push({ ...segment, text: kept });
    const last = out.at(-1);
    if (last) out[out.length - 1] = { ...last, text: `${last.text.replace(/[\s,;:]+$|[\uD800-\uDBFF]$/, "")}…` };
    break;
  }
  return out;
}

/** Quote source text. Its own closing quote is swapped so it cannot end the quotation early. */
function quoted(segments: SummarySegment[], max: number): SummarySegment[] {
  const inner = segments.map((segment) => ({ ...segment, text: segment.text.replace(/[“”]/g, '"') }));
  const last = inner.at(-1);
  if (last) last.text = comparable(last.text);
  const shown = inner.map((segment) => ({ ...segment, text: withoutMarks(segment.text) }));
  return [plain("“"), ...clip(shown.filter((segment) => segment.text), max), plain("”")];
}

/** One side of a rewording: its changed words with a few either side, and "…" for each longer gap. */
function changedWords(steps: readonly Step[], side: "remove" | "add", strong: boolean, context: number): SummarySegment[] {
  const near = steps.map((_, index) => steps
    .slice(Math.max(0, index - context), index + context + 1)
    .some((step) => step.op !== "keep"));
  // Leaving out one or two words saves nothing and can hide the name a change is about.
  near.forEach((isNear, index) => {
    if (isNear || (index > 0 && !near[index - 1])) return;
    const next = near.indexOf(true, index);
    const end = next < 0 ? near.length : next;
    if (end - index <= 2) near.fill(true, index, end);
  });
  const out: SummarySegment[] = [];
  let gap = false;
  steps.forEach((step, index) => {
    if (step.op !== "keep" && step.op !== side) return;
    if (!near[index]) { gap = true; return; }
    const isStrong = strong && step.op === side;
    const word = side === "remove" ? step.was ?? step.text : step.text;
    const last = out.at(-1);
    const lead = gap ? (last ? " … " : "… ") : last ? " " : "";
    gap = false;
    if (last && last.strong === isStrong) last.text += lead + word;
    else {
      if (lead) { if (last && !last.strong) last.text += lead; else out.push(plain(lead)); }
      out.push({ text: word, strong: isStrong });
    }
  });
  if (gap) out.push(plain(" …"));
  return out;
}

/** The longest word shown whole when a quotation is short of room. */
const LONG_WORD = 40;

/** Two versions of a word, each cut to the part around the first character that differs. */
function aroundDifference(before: string, after: string): [string, string] {
  let same = 0;
  while (same < before.length && before[same] === after[same]) same++;
  // Both start at the same place, so the two never read alike.
  let from = same <= 16 ? 0 : same - 12;
  if (/[\uDC00-\uDFFF]/.test(before[from] ?? "")) from--;
  const cut = (word: string) => word.length <= LONG_WORD ? word
    : `${from > 0 ? "…" : ""}${word.slice(from, from + 28).replace(/[\uD800-\uDBFF]$/, "")}${from + 28 < word.length ? "…" : ""}`;
  return [cut(before), cut(after)];
}

/** Cut the long words of two lists, pairing each with the one in the same place. */
function shortenPairs(before: readonly string[], after: readonly string[]): [string[], string[]] {
  const pairs = Array.from({ length: Math.max(before.length, after.length) }, (_, i) => aroundDifference(before[i] ?? "", after[i] ?? ""));
  return [pairs.slice(0, before.length).map(([word]) => word), pairs.slice(0, after.length).map(([, word]) => word)];
}

/** The same steps with long words cut: changed ones around the difference, unchanged ones in the middle. */
function shortenSteps(steps: readonly Step[]): Step[] {
  const middle = (word: string) => word.length <= LONG_WORD ? word
    : `${word.slice(0, 16).replace(/[\uD800-\uDBFF]$/, "")}…${word.slice(-12).replace(/^[\uDC00-\uDFFF]/, "")}`;
  const out: Step[] = [];
  let removed: string[] = [];
  let added: string[] = [];
  const flush = () => {
    const [before, after] = shortenPairs(removed, added);
    out.push(...before.map((text): Step => ({ op: "remove", text })), ...after.map((text): Step => ({ op: "add", text })));
    removed = []; added = [];
  };
  for (const step of steps) {
    if (step.op === "remove") removed.push(step.text);
    else if (step.op === "add") added.push(step.text);
    else { flush(); out.push({ op: "keep", text: middle(step.text), was: middle(step.was ?? step.text) }); }
  }
  flush();
  return out;
}

/** One side of a rewording within `max`, cutting long words before giving up the words around the change. */
function changedWithin(steps: readonly Step[], side: "remove" | "add", strong: boolean, context: number, max: number): SummarySegment[] {
  const short = shortenSteps(steps);
  for (const near of [context, 1, 0]) {
    for (const from of [steps, short]) {
      const words = changedWords(from, side, strong, near);
      if (lengthOf(words) <= max) return words;
    }
  }
  return changedWords(short, side, strong, context);
}

/** The ids, numbers and acronyms in a text, in order. They read the same in every language. */
function valuesIn(text: string): string[] {
  return text.split(/\s+/)
    .map((token) => withoutMarks(token.replace(/^["'“([]+|["'”)\].,;:!?。]+$/g, "")))
    .filter((token) => /^[\x21-\x7e]+$/.test(token)
      && (isTechnicalToken(token, NO_LITERALS) || /\d/.test(token) || /^[A-Z]{2,6}$/.test(token)));
}

function describe(change: Change, { max, context }: QuoteFit): SummarySegment[] {
  switch (change.kind) {
    case "moved": {
      const place = change.after === null ? [plain(" to the start")]
        : [plain(" to after "), ...quoted([plain(change.after)], Math.max(40, Math.round(max * 0.45)))];
      return [plain("Moves "), ...quoted([plain(change.text)], max), ...place, plain(".")];
    }
    case "added":
    case "removed":
      return [plain(change.kind === "added" ? "Adds " : "Removes "), ...quoted([{ text: change.text, strong: true }], max), plain(".")];
    case "replaced":
    case "reworded": {
      const { before, after } = change;
      // The new wording is what gets decided, so it has more of the room.
      const beforeMax = Math.max(40, Math.round(max * 0.45));
      if (change.kind === "replaced") {
        const [was, now] = before.length <= beforeMax && after.length <= max ? [before, after]
          : shortenPairs(before.split(" "), after.split(" ")).map((words) => words.join(" ")) as [string, string];
        return [plain("Replaces "), ...quoted([plain(was)], beforeMax), plain(" with "), ...quoted([{ text: now, strong: true }], max), plain(".")];
      }
      const { steps } = change;
      const onlyRemoves = steps.every((step) => step.op !== "add");
      return [plain("Changes "), ...quoted(changedWithin(steps, "remove", onlyRemoves, context, onlyRemoves ? max : beforeMax), onlyRemoves ? max : beforeMax),
        plain(" to "), ...quoted(changedWithin(steps, "add", true, context, max), max), plain(".")];
    }
  }
}

function leftOut(changes: Change[]): SummarySegment[] {
  if (changes.length === 0) return [];
  const counts = new Map<string, number>();
  for (const { kind } of changes) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  const parts = [...counts].map(([verb, count]) => `${count} more ${verb}`);
  return [plain(` Also ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]}.`)];
}

const lengthOf = (segments: SummarySegment[]) => segments.reduce((total, segment) => total + segment.text.length, 0);

/**
 * Describe what `proposed` changes about `current`, within `INTENT_SUMMARY_MAX` characters. As many
 * changes as fit are quoted in reading order, and the rest are counted. Null when the texts match.
 */
export function describeIntentChange(current: string | null, proposed: string): SummarySegment[] | null {
  if ((current ?? "").trim() === proposed.trim()) return null;
  const unspaced = (text: string) => text.replace(/\s+/g, " ").trim();
  const changes = unspaced(current ?? "") === unspaced(proposed) ? [] : changesBetween(current ?? "", proposed);
  if (changes.length === 0) return [plain("Changes only spacing, formatting or punctuation. The words stay the same.")];
  for (let shown = Math.min(changes.length, 5); shown > 0; shown--) {
    for (const fit of QUOTE_FITS) {
      const segments = changes.slice(0, shown).flatMap((change, index) => [...(index > 0 ? [plain(" ")] : []), ...describe(change, fit)]);
      segments.push(...leftOut(changes.slice(shown)));
      if (lengthOf(segments) <= INTENT_SUMMARY_MAX) return segments;
    }
  }
  return [plain(changes.length === 1 ? "Changes one sentence." : `Changes ${changes.length} sentences.`)];
}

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
