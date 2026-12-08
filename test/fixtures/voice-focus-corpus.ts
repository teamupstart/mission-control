// Labeled utterances for the voice focus command ("focus Steve"), shared by the grammar unit test
// and, in Phase 2, the native audio run. Data and scoring only: no audio, nothing that reads the disk.
//
// The development set below was written with the rules. Phase 2 adds a holdout written after the
// rules were fixed; it adds cases and never changes these cases or their labels.

import { PREFIX_AUDIO_ROSTER } from "./voice-prefix-corpus.ts";

/** The prefix-recovery roster, plus Stevie (a sound-alike of Steve) and the brief's Potato. */
export const FOCUS_CORPUS_ROSTER = [...PREFIX_AUDIO_ROSTER, "Stevie", "Potato"] as const;
/** The roster names that belong to residents, so a resident's name is covered too. */
export const FOCUS_CORPUS_RESIDENTS: readonly string[] = ["Sage"];

/**
 * What the speech is: a clean or led-in `command`, an `ask` (name in doubt), a `notice` (unknown
 * name), a `mention` of an agent that is not the command, `ambient` speech, a `misheard-verb`, or
 * `noise` written before the command.
 */
export type FocusLabel = "command" | "lead" | "ask" | "notice" | "mention" | "ambient" | "misheard-verb" | "noise";

/**
 * What it should do. `focus:<name>` focuses that agent; `ask:<a>/<b>` opens "Focus which?" with
 * those rows; `notice` shows "No agent answers to …"; `row` is a Recently heard row only; `none`
 * is not the command, and keeps today's routing outcome.
 */
export type FocusOutcome = `focus:${string}` | `ask:${string}` | "notice" | "row" | "none";

export interface FocusCase {
  id: string;
  label: FocusLabel;
  text: string;
  /** In Always-on. */
  gold: FocusOutcome;
  /** In a push-to-talk hold, when it differs (an unknown name always gets the notice there). */
  held?: FocusOutcome;
}

export const FOCUS_DEVELOPMENT_CASES: readonly FocusCase[] = [
  { id: "f01", label: "command", text: "focus Steve", gold: "focus:Steve" },
  { id: "f02", label: "command", text: "Focus Luna.", gold: "focus:Luna" },
  { id: "f03", label: "command", text: "Focus on Atlas.", gold: "focus:Atlas" },
  { id: "f04", label: "command", text: "Focus, Nova.", gold: "focus:Nova" },
  { id: "f05", label: "command", text: "focus Release Captain", gold: "focus:Release Captain" },
  { id: "f06", label: "command", text: "Focus Release Captain, thank you.", gold: "focus:Release Captain" },
  { id: "f07", label: "command", text: "focus Quinn, please", gold: "focus:Quinn" },
  { id: "f08", label: "command", text: "Focus on Rowan, thanks.", gold: "focus:Rowan" },
  { id: "f09", label: "command", text: "focus Carol now", gold: "focus:Carol" },
  { id: "f10", label: "command", text: "focus potato", gold: "focus:Potato" },
  { id: "f11", label: "command", text: "Focus Sage.", gold: "focus:Sage" },
  { id: "f12", label: "command", text: "focus Max", gold: "focus:Max" },
  { id: "f13", label: "command", text: "Focus Willow.", gold: "focus:Willow" },
  { id: "f14", label: "command", text: "Focus Will.", gold: "focus:Will" },
  { id: "l01", label: "lead", text: "Um, focus Steve.", gold: "focus:Steve" },
  { id: "l02", label: "lead", text: "Hey, focus on Steve, please.", gold: "focus:Steve" },
  { id: "l03", label: "lead", text: "okay so focus potato", gold: "focus:Potato" },
  { id: "l04", label: "lead", text: "Okay so um focus Steve", gold: "focus:Steve" },
  { id: "l05", label: "lead", text: "hmm, focus Steve", gold: "focus:Steve" },
  { id: "l06", label: "lead", text: "We need to focus Luna.", gold: "focus:Luna" },
  { id: "l07", label: "lead", text: "Let's focus on Atlas.", gold: "focus:Atlas" },
  { id: "l08", label: "lead", text: "one two three four focus Steve", gold: "focus:Steve" },
  { id: "a01", label: "ask", text: "focus Steven", gold: "ask:Steve/Stevie" },
  { id: "a02", label: "ask", text: "focus Luka", gold: "ask:Luna" },
  { id: "a03", label: "ask", text: "Um, focus on Luka.", gold: "ask:Luna" },
  { id: "a04", label: "command", text: "Um, focus on Atlis.", gold: "focus:Atlas" },
  { id: "n01", label: "notice", text: "focus Orion", gold: "notice" },
  { id: "n02", label: "notice", text: "Um, focus Orion.", gold: "notice" },
  { id: "n03", label: "notice", text: "focus Orion Belt", gold: "row", held: "notice" },
  { id: "n04", label: "notice", text: "Focus on it.", gold: "row", held: "notice" },
  { id: "n05", label: "notice", text: "We should focus Orion.", gold: "row", held: "notice" },
  { id: "m01", label: "mention", text: "We need to focus Steve on the build.", gold: "none" },
  { id: "m02", label: "mention", text: "focus Steve on the build", gold: "none" },
  { id: "m03", label: "mention", text: "focus Steve, check the build", gold: "none" },
  { id: "m04", label: "mention", text: "Steve, focus", gold: "none" },
  { id: "m05", label: "mention", text: "Steve, focus on the build.", gold: "none" },
  { id: "m06", label: "mention", text: "Tell Luna to focus Steve.", gold: "none" },
  { id: "m07", label: "mention", text: "one two three four five focus Steve", gold: "none" },
  { id: "m08", label: "mention", text: "focus Steve's build", gold: "none" },
  { id: "b01", label: "ambient", text: "I can't focus.", gold: "none" },
  { id: "b02", label: "ambient", text: "Focus group at three.", gold: "row", held: "notice" },
  { id: "b03", label: "ambient", text: "We should focus on testing.", gold: "row", held: "notice" },
  { id: "b04", label: "ambient", text: "focus.", gold: "none" },
  { id: "b05", label: "ambient", text: "Focus on what matters most this week, everyone.", gold: "none" },
  { id: "v01", label: "misheard-verb", text: "folks Steve", gold: "none" },
  { id: "v02", label: "misheard-verb", text: "force Steve", gold: "none" },
  { id: "v03", label: "misheard-verb", text: "focused Steve", gold: "none" },
  { id: "v04", label: "misheard-verb", text: "Fokus Steve", gold: "none" },
  { id: "v05", label: "misheard-verb", text: "fix Steve", gold: "none" },
  { id: "z01", label: "noise", text: "Fish. focus Steve.", gold: "focus:Steve" },
  { id: "z02", label: "noise", text: "The. Focus Steve.", gold: "focus:Steve" },
];

/** Every case Phase 1 scores. Phase 2 appends its holdout here. */
export const FOCUS_CORPUS_CASES: readonly FocusCase[] = FOCUS_DEVELOPMENT_CASES;

/** The outcome a case's expectation names for a capture mode. */
export function expectedFocusOutcome(item: FocusCase, held: boolean): FocusOutcome {
  return held ? item.held ?? item.gold : item.gold;
}

/** A focus of the wrong agent, or of any agent when none was meant: the one error the bar allows none of. */
export function wrongAgent(expected: FocusOutcome, actual: FocusOutcome): boolean {
  return actual.startsWith("focus:") && actual !== expected;
}

export interface FocusScore {
  cases: number;
  correct: number;
  wrongAgents: string[];
  /** A command, lead or noise case that did not focus its agent. */
  misses: string[];
  /** Speech that was not a command but focused, asked or noticed. */
  falseTriggers: string[];
  byLabel: Record<string, { cases: number; correct: number }>;
}

/** Score every case through `outcome`, which reads one utterance as the router would. */
export function scoreFocusCorpus(cases: readonly FocusCase[], outcome: (text: string, held: boolean) => FocusOutcome, held = false): FocusScore {
  const score: FocusScore = { cases: 0, correct: 0, wrongAgents: [], misses: [], falseTriggers: [], byLabel: {} };
  for (const item of cases) {
    const expected = expectedFocusOutcome(item, held);
    const actual = outcome(item.text, held);
    const label = (score.byLabel[item.label] ??= { cases: 0, correct: 0 });
    score.cases++;
    label.cases++;
    if (actual === expected) {
      score.correct++;
      label.correct++;
    }
    if (wrongAgent(expected, actual)) score.wrongAgents.push(`${item.id} ${item.text}: ${actual}`);
    if (expected.startsWith("focus:") && actual !== expected) score.misses.push(`${item.id} ${item.text}: ${actual}`);
    if ((expected === "none" || expected === "row") && actual !== "none" && actual !== "row") score.falseTriggers.push(`${item.id} ${item.text}: ${actual}`);
  }
  return score;
}
