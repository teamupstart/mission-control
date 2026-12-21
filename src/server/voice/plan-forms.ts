import { MAX_PLAN_DECISIONS_WITH_APPROVAL } from "@shared/protocol.ts";
import type { PlanDecisionAnswer, ReviewItem } from "@shared/types.ts";
import { ordinal, spokenOrdinal, type VoiceFormFill } from "@shared/voice-answers.ts";
import { decisionField } from "@shared/voice-form-inbox.ts";
import type { VoiceFormPatch, VoiceFormSnapshot } from "@shared/voice-form-fill.ts";
import { explicitAnswerText, matchAnswer, requestedChoice, spokenIndex } from "./questions.ts";
import { badgeLetters, badgeSelection, isBadge, isBadgeList, modelCardFill } from "./card-fill.ts";
import { isPrefixFillerOrOpener } from "@shared/voice-heard-words.ts";
import type { VoiceDecider } from "./decide.ts";
import type { SpokenName } from "@shared/voice-names.ts";

// The display order includes the daemon-appended approval. Use the same labels the
// dashboard prints to recognize punctuation-free transcripts and compound ordinals.
const positions = new Map<string, number>();
for (let i = 1; i <= MAX_PLAN_DECISIONS_WITH_APPROVAL; i++) {
  for (const label of [ordinal(i), spokenOrdinal(i), String(i)]) positions.set(label, i - 1);
}
const positionPattern = [...positions.keys()].sort((a, b) => b.length - a.length).join("|").replaceAll(" ", "[ -]");
const clause = new RegExp("(?:^|(?:,\\s*|\\s+)(?:and\\s+)?)(" + positionPattern + ")(\\s+one)?\\s+", "giu");
const answerText = (text: string) => text.trim().replace(/[.!?]+$/u, "");

/**
 * Where each decision's answer starts. "Second one" always counts. A bare ordinal such as
 * "third A" counts only before option badges, so "first one the second option" stays one answer.
 */
function clauses(words: string) {
  const found = [...words.matchAll(clause)];
  return found.filter((match, i) => match[2] || (!/^\d+$/u.test(match[1]!) &&
    isBadgeList(answerText(words.slice(match.index + match[0].length, found[i + 1]?.index)))));
}

/** Fixed shortcuts share the legacy ordinal and badge grammar. A partial or
 * invalid fixed command never guesses an option or promotes a recommendation. */
export function fixedInboxPatch(review: ReviewItem, snapshot: VoiceFormSnapshot, words: string) {
  const decisions = review.decisions;
  if (!decisions?.length) return;
  const cleaned = cardFillText(words);
  // Strip speech before an unpositioned pick/choose/select list only for a single checkbox decision.
  const singleCheckbox = decisions.length === 1 && decisions[0]?.multiSelect;
  if (cleaned?.fixed && (singleCheckbox || !Array.isArray(requestedChoice(cleaned.text)))) words = cleaned.text;
  const starts = clauses(words);
  const parts = starts[0]?.index === 0 ? starts.map((start, i) => ({
    index: positions.get(start[1]!.toLowerCase().replaceAll("-", " "))!,
    answer: answerText(words.slice(start.index + start[0].length, starts[i + 1]?.index)),
  })) : [{ index: decisions.length === 1 ? 0 : -1, answer: answerText(words) }];
  const set: VoiceFormPatch["set"] = {};
  const unsure = new Set<string>();
  for (const { index, answer } of parts) {
    const d = decisions[index];
    const parsedChoice = isBadge(answer) ? spokenIndex(answer, true) : requestedChoice(answer);
    const choice = Array.isArray(parsedChoice) && !d?.multiSelect ? undefined : parsedChoice;
    const badges = Array.isArray(choice) ? choice : badgeLetters(answer);
    const exact = d?.options.filter(o => answerText(o.label).toLowerCase() === answer.toLowerCase());
    if (!badges && choice === undefined && !exact?.length) return;
    const field = d && decisionField(d);
    if (!d || !field || !snapshot.fields.some(f => f.id === field)) {
      return { set: {}, unsure: snapshot.fields.filter(f => f.type !== "text").map(f => f.id) };
    }
    const recommended = d.options.filter(o => o.recommended);
    const option = choice === "recommended" ? (recommended.length === 1 ? recommended[0] : undefined)
      : typeof choice === "number" ? d.options[choice]
      : exact?.length === 1 ? exact[0] : undefined;
    const ids = badges && badges.length > 1 ? badgeSelection(d, badges)?.selected : option && [option.id];
    if (!ids || Object.hasOwn(set, field) || unsure.has(field)) {
      delete set[field];
      unsure.add(field);
    } else set[field] = d.multiSelect ? d.options.filter(o => ids.includes(o.id)).map(o => o.id) : ids[0]!;
  }
  return { set, unsure: [...unsure] };
}

export function isFormChoice(words: string) {
  return clauses(words)[0]?.index === 0;
}

/**
 * The fills for a spoken plan command. Position clauses ("first one B") are read directly.
 * With `modelFallback`, speech without them is read by the decision model against the whole form,
 * keeping what `current` already selected where the speech is unsure. A plan with one decision
 * also takes a choice phrase without a position ("option B", "pick B"); with several, that
 * phrase names no decision.
 */
export async function formChoices(review: ReviewItem, words: string, decider: VoiceDecider, target: SpokenName | null,
  signal: AbortSignal, modelFallback = false, current: readonly PlanDecisionAnswer[] = []) {
  const starts = clauses(words);
  if (starts[0]?.index !== 0) {
    if (modelFallback) {
      const filled = await modelCardFill(review.decisions ?? [], words, decider, target, signal, current);
      return filled === "failed" || !filled.length ? null : filled;
    }
    if (review.decisions?.length !== 1 || !choiceLike(words)) return null;
    const result = await matchAnswer(review, words, false, decider, target, signal);
    return !result || result === "matcher-failed" || !result.selections ? null : result.selections;
  }
  const selections: PlanDecisionAnswer[] = [];
  for (const [i, start] of starts.entries()) {
    const index = positions.get(start[1]!.toLowerCase().replaceAll("-", " "))!;
    const decision = review.decisions?.[index];
    if (!decision || signal.aborted) return null;
    const answer = answerText(words.slice(start.index + start[0].length, starts[i + 1]?.index));
    if (!answer) return null;
    const badges = badgeLetters(answer);
    if (badges && badges.length > 1) {
      // Several badges choose several options, which only a checkbox decision accepts.
      const selection = badgeSelection(decision, badges);
      if (!selection) return null;
      selections.push(selection);
      continue;
    }
    // One badge selects by position. Any other word, "no" included, matches a label or goes to the model.
    const choice = isBadge(answer) ? "option " + answer : answer;
    const result = await matchAnswer({ ...review, decisions: [decision] }, choice, false, decider, target, signal);
    if (!result || result === "matcher-failed" || !result.selections) return null;
    selections.push(...result.selections);
  }
  return selections;
}

export const choiceLike = (text: string) => isFormChoice(text) || requestedChoice(text) !== undefined || explicitAnswerText(text) !== undefined;
const submitLike = (text: string) => /^submit[.!?]*$/iu.test(text);
// "first one ..." at the start, whatever follows. A bare "first" is an ordinary word here.
const positionStart = (text: string) => {
  const match = text.matchAll(clause).next().value;
  return match?.index === 0 && !!match[2];
};
// A card command at the start of the words, even with more after it ("submit yet").
const commandStart = (text: string) => choiceLike(text) || positionStart(text) ||
  /^(?:(?:submit|option|pick|choose|select|go with|my answer)\b|answer\s*:)/iu.test(text);

/**
 * Unnamed speech for the focused card, without the fillers and stray sounds a recognizer puts
 * in front of it: "Yeah. First one A" and "S option A" fill the card like "first one A".
 * Known fillers and openers always go. Before a choice phrase, up to two single-letter sounds
 * also go ("S option A"); other words never do, so "I will submit" is not "submit". A
 * negated card command ("don't submit yet", "not option B", "never first one A") is null: it
 * never acts on the card. Other speech that opens with a negation ("No, keep SQLite", "Not
 * yet") is an ordinary answer for the label matcher or the model. `fixed` says a fixed
 * phrase matched; otherwise the decision model reads the words, and the model only fills,
 * never submits.
 */
export function cardFillText(text: string): { text: string; fixed: boolean } | null {
  let words = text.trim().split(/\s+/u);
  const plain = (word: string) => word.toLowerCase().replace(/^\p{P}+|\p{P}+$/gu, "");
  while (words.length > 1 && isPrefixFillerOrOpener(plain(words[0]!))) words = words.slice(1);
  const [first, second] = words.map(plain);
  const negation = /^(?:not|don['’]?t|never|no)$/u.test(first!) ? 1 : first === "do" && second === "not" ? 2 : 0;
  if (negation && words.length > negation && commandStart(words.slice(negation).join(" "))) return null;
  const rest = words.join(" ");
  if (submitLike(rest) || choiceLike(rest)) return { text: rest, fixed: true };
  for (const skip of [1, 2]) {
    if (words.length <= skip || !words.slice(0, skip).every(word => /^\p{L}$/u.test(plain(word)))) break;
    const shorter = words.slice(skip).join(" ");
    if (choiceLike(shorter)) return { text: shorter, fixed: true };
  }
  return { text: rest, fixed: false };
}

/**
 * A call sign heard twice ("Saffron Saffron, first one A") leaves the repeat at the start of
 * the message. It is dropped only when a card command follows it, so "Deploy, deploy to
 * staging" keeps its verb and reaches Deploy as written.
 */
export function withoutRepeatedCallSign(body: string, name: string): string {
  const plain = (word: string) => word.toLowerCase().replace(/^[.,!?]+|[.,!?]+$/gu, "");
  const nameWords = name.trim().split(/\s+/u).map(plain);
  const words = body.trim().split(/\s+/u);
  if (words.length <= nameWords.length || !nameWords.every((word, i) => plain(words[i]!) === word)) return body;
  const rest = words.slice(nameWords.length).join(" ");
  return submitLike(rest) || choiceLike(rest) ? rest : body;
}

const SUBMIT_TIMEOUT_MS = 5000;
type SubmitRefusal = (reason?: number | "matching") => void;

export class VoicePlanForms {
  private readonly fills = new Map<string, VoiceFormFill>();
  private readonly observations = new Map<string, {
    timer: NodeJS.Timeout;
    latest: Map<string, { capture: number; sequence: number }>;
    matching: Set<number>;
  }>();
  private sequence = 0;
  private readonly submits = new Map<string, {
    reviewId: string;
    capture: number;
    expiresAt: number;
    timer: NodeJS.Timeout;
    refuse: SubmitRefusal;
    claim?: string;
  }>();

  observed(reviewId: string) {
    const previous = this.observations.get(reviewId);
    clearTimeout(previous?.timer);
    const timer = setTimeout(() => {
      this.fills.delete(reviewId);
      this.observations.delete(reviewId);
    }, 600_000).unref();
    this.observations.set(reviewId, { timer, latest: previous?.latest ?? new Map(), matching: previous?.matching ?? new Set() });
  }

  isMatching(reviewId: string) { return !!this.observations.get(reviewId)?.matching.size; }

  /** Bind an asynchronous option lookup to this form's lifetime and the order of speech.
   * An older lookup may still fill a different decision, but cannot undo a newer pick. */
  beginFill(reviewId: string, capture: number) {
    // A transcript can arrive out of capture order while the dashboard is sending its draft.
    for (const [id, submit] of this.submits) {
      if (submit.reviewId === reviewId && capture <= submit.capture) this.refuse(id, "matching");
    }
    const observation = this.observations.get(reviewId);
    const latest = observation?.latest;
    const sequence = ++this.sequence;
    observation?.matching.add(sequence);
    const apply = (selections: PlanDecisionAnswer[]) => {
      if (!latest || this.observations.get(reviewId)?.latest !== latest) return null;
      const merged = new Map(this.fills.get(reviewId)?.selections.map(s => [s.decisionId, s]));
      const changes: PlanDecisionAnswer[] = [];
      for (const selection of selections) {
        const previous = latest.get(selection.decisionId);
        if (previous && (capture < previous.capture || (capture === previous.capture && sequence < previous.sequence))) continue;
        latest.set(selection.decisionId, { capture, sequence });
        merged.set(selection.decisionId, selection);
        changes.push(selection);
      }
      this.fills.set(reviewId, { reviewId, selections: [...merged.values()] });
      return changes;
    };
    return { apply, finish: () => observation?.matching.delete(sequence) };
  }

  get(reviewId: string) { return this.fills.get(reviewId); }

  submitting(reviewId: string) {
    return [...this.submits.values()].some(p => p.reviewId === reviewId);
  }

  request(reviewId: string, capture: number, refuse: SubmitRefusal, claim?: string) {
    const id = crypto.randomUUID();
    const expiresAt = performance.now() + SUBMIT_TIMEOUT_MS;
    const timer = setTimeout(() => this.refuse(id), SUBMIT_TIMEOUT_MS).unref();
    this.submits.set(id, { reviewId, capture, expiresAt, timer, refuse, claim });
    return id;
  }

  take(id: string, reviewId: string, claim?: string) {
    const pending = this.submits.get(id);
    if (!pending || pending.reviewId !== reviewId || pending.claim !== claim) return false;
    clearTimeout(pending.timer);
    this.submits.delete(id);
    if (performance.now() >= pending.expiresAt) {
      pending.refuse();
      return false;
    }
    return true;
  }

  refuse(id: string, reason?: number | "matching") {
    const pending = this.submits.get(id);
    if (!pending || !this.take(id, pending.reviewId, pending.claim)) return false;
    pending.refuse(reason);
    return true;
  }

  settled(reviewId: string) {
    this.fills.delete(reviewId);
    clearTimeout(this.observations.get(reviewId)?.timer);
    this.observations.delete(reviewId);
    for (const [id, pending] of this.submits) {
      if (pending.reviewId !== reviewId) continue;
      clearTimeout(pending.timer);
      this.submits.delete(id);
    }
  }

  clear() {
    for (const reviewId of this.observations.keys()) this.settled(reviewId);
    for (const pending of this.submits.values()) clearTimeout(pending.timer);
    this.submits.clear();
    this.fills.clear();
  }
}
