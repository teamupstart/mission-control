// The model half of hybrid card fill: unnamed speech for a focused card that no fixed phrase
// matched. Fixed phrases ("first one A", "option two", "submit") never reach this module.
import type { PlanDecision, PlanDecisionAnswer } from "@shared/types.ts";
import { spokenOrdinal } from "@shared/voice-answers.ts";
import type { VoiceQuestion } from "@shared/voice-decide.ts";
import type { SpokenName } from "@shared/voice-names.ts";
import type { VoiceDecider } from "./decide.ts";

/**
 * One option badge as spoken: a single letter, or two capitals ("AA") past Z. A lowercase
 * pair is an ordinary word ("no", "it", "an", "up"), never a badge. Every voice route reads
 * badges through this one predicate.
 */
export function isBadge(word: string): boolean {
  return /^(?:[a-zA-Z]|[A-Z]{2})$/u.test(word);
}

/** The badges in "A", "B C" or "A, B and D", or null when any word is not a badge. */
export function badgeLetters(answer: string): string[] | null {
  const words = answer.split(/[\s,]+/u).filter(word => word && word.toLowerCase() !== "and");
  return words.length && words.every(isBadge) ? words : null;
}

export function isBadgeList(answer: string): boolean {
  return badgeLetters(answer) !== null;
}

/** "A C" or "A, B and D" on a checkbox decision. Null when it names a missing option or the decision is a radio. */
export function badgeSelection(decision: PlanDecision, answer: string): PlanDecisionAnswer | null {
  const letters = badgeLetters(answer) ?? [];
  // Badges count A to Z, then AA: the same letters `optionLetter` prints.
  const index = (letter: string) => [...letter.toLowerCase()].reduce((n, c) => n * 26 + c.charCodeAt(0) - 96, 0) - 1;
  const chosen = letters.map(letter => decision.options[index(letter)]);
  if (!decision.multiSelect || !chosen.length || chosen.some(option => !option)) return null;
  return { decisionId: decision.id, selected: [...new Set(chosen.map(option => option!.id))], other: null };
}

const CHOSEN = { id: "chosen", label: "Chosen", detail: "The speaker selects this option." };
const NOT_CHOSEN = { id: "not-chosen", label: "Not chosen", detail: "The speaker leaves this option out." };

function decisionPrompt(decision: PlanDecision, index: number, count: number): string {
  return count > 1 ? `Decision ${index + 1} of ${count}, the "${spokenOrdinal(index + 1)} one": ${decision.question}` : decision.question;
}

/**
 * One model call for the whole card. A radio decision is one option question. A checkbox
 * decision asks once per option whether the speaker chose it, so several can be ticked.
 * Decisions the speech does not settle come back "not sure" and keep their draft. A checkbox
 * answer replaces the decision's choices, so an option the speech leaves unsure keeps the
 * state `current` gives it: only "Not chosen" removes an option already selected.
 */
export async function modelCardFill(decisions: readonly PlanDecision[], words: string, decider: VoiceDecider,
  target: SpokenName | null, signal: AbortSignal,
  current: readonly PlanDecisionAnswer[] = []): Promise<PlanDecisionAnswer[] | "failed"> {
  const asked: { decision: PlanDecision; option?: string }[] = [];
  const questions: VoiceQuestion[] = [];
  for (const [index, decision] of decisions.entries()) {
    const prompt = decisionPrompt(decision, index, decisions.length);
    const options = decision.options.map(o => ({ id: o.id, label: o.label, detail: o.detail ?? "" }));
    if (!decision.multiSelect) {
      asked.push({ decision });
      questions.push({ kind: "option", text: words, prompt, options });
      continue;
    }
    for (const option of decision.options) {
      asked.push({ decision, option: option.id });
      questions.push({ kind: "option", text: words, prompt: `${prompt} (several may be chosen). Does the speaker choose ${JSON.stringify(option.label)}?`,
        options: [CHOSEN, NOT_CHOSEN] });
    }
  }
  if (!questions.length) return [];
  const result = await decider.ask(questions, { agents: target ? [target.agent] : [], signal }).catch(() => null);
  if (!result || result.failed) return "failed";
  const selections = new Map<string, PlanDecisionAnswer>();
  const chose = new Set<string>();
  for (const [i, { decision, option }] of asked.entries()) {
    const choice = result.answers[i]?.choice ?? null;
    if (!option) {
      if (choice !== null) selections.set(decision.id, { decisionId: decision.id, selected: [choice], other: null });
      continue;
    }
    const answer = selections.get(decision.id) ?? { decisionId: decision.id, selected: [], other: null };
    const kept = choice === null && !!current.find(s => s.decisionId === decision.id)?.selected.includes(option);
    if (choice === CHOSEN.id || kept) answer.selected = [...answer.selected, option];
    if (choice === CHOSEN.id) chose.add(decision.id);
    selections.set(decision.id, answer);
  }
  // A checkbox decision the speech chose nothing in is not an answer, so its draft stays.
  return [...selections.values()].filter(s => decisions.find(d => d.id === s.decisionId)?.multiSelect ? chose.has(s.decisionId) : true);
}
