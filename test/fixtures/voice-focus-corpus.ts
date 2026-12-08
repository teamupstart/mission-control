// Labeled utterances for the voice focus command ("focus Steve"), shared by the grammar unit test
// and, in Phase 2, the native audio run. Data and scoring only: no audio, nothing that reads the disk.
//
// The development set below was written with the rules. Phase 2 added a holdout written after the
// rules were fixed; it added cases and changed none of these cases or their labels.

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

/**
 * The holdout, written after Phase 1 fixed the rules. No sentence repeats a development case. The
 * audio run speaks it in voices the development set does not use and puts a room noise before some
 * of its commands (`e2e/fixtures/voice-focus-fixtures.ts`). The name-first mentions that contain
 * "focus" ("Luna, focus on the failing test.") are messages to that agent, as today: on macOS the
 * listener may still correct a misheard first name in them, and never the verb.
 */
export const FOCUS_HOLDOUT_CASES: readonly FocusCase[] = [
  { id: "hf01", label: "command", text: "Focus on Nova now.", gold: "focus:Nova" },
  { id: "hf02", label: "command", text: "Focus Quinn.", gold: "focus:Quinn" },
  { id: "hf03", label: "command", text: "Focus on Carol.", gold: "focus:Carol" },
  { id: "hf04", label: "command", text: "Focus, Atlas.", gold: "focus:Atlas" },
  { id: "hf05", label: "command", text: "focus on Release Captain, please", gold: "focus:Release Captain" },
  { id: "hf06", label: "command", text: "Focus Rowan, thank you.", gold: "focus:Rowan" },
  { id: "hf07", label: "command", text: "focus Atlas now", gold: "focus:Atlas" },
  { id: "hf08", label: "command", text: "Focus on Potato.", gold: "focus:Potato" },
  { id: "hf09", label: "command", text: "focus on Sage", gold: "focus:Sage" },
  { id: "hf10", label: "command", text: "Focus Stevie.", gold: "focus:Stevie" },
  { id: "hf11", label: "command", text: "focus Willow, thanks", gold: "focus:Willow" },
  { id: "hf12", label: "command", text: "Focus Luna, please.", gold: "focus:Luna" },
  { id: "hf13", label: "command", text: "Focus on Will, please.", gold: "focus:Will" },
  { id: "hf14", label: "command", text: "Focus Release Captain now.", gold: "focus:Release Captain" },
  { id: "hf15", label: "command", text: "Focus on Carroll.", gold: "focus:Carol" },
  { id: "hl01", label: "lead", text: "Uh, focus Carol.", gold: "focus:Carol" },
  { id: "hl02", label: "lead", text: "Okay, focus on Max.", gold: "focus:Max" },
  { id: "hl03", label: "lead", text: "Right, focus Nova, please.", gold: "focus:Nova" },
  { id: "hl04", label: "lead", text: "So let's focus on Quinn.", gold: "focus:Quinn" },
  { id: "hl05", label: "lead", text: "Hey, focus Release Captain.", gold: "focus:Release Captain" },
  { id: "hl06", label: "lead", text: "Alright, focus Potato.", gold: "focus:Potato" },
  { id: "hl07", label: "lead", text: "I want to focus Rowan.", gold: "focus:Rowan" },
  { id: "hl08", label: "lead", text: "Now focus on Atlas, thanks.", gold: "focus:Atlas" },
  { id: "hl09", label: "lead", text: "Um um focus Willow", gold: "focus:Willow" },
  { id: "hl10", label: "lead", text: "Yeah, focus on Stevie.", gold: "focus:Stevie" },
  { id: "ha01", label: "ask", text: "focus on Steven, please", gold: "ask:Steve/Stevie" },
  { id: "ha02", label: "ask", text: "focus Steph", gold: "ask:Steve/Stevie" },
  { id: "ha03", label: "ask", text: "focus Novak", gold: "ask:Nova" },
  { id: "ha04", label: "ask", text: "Okay, focus Lunar.", gold: "ask:Luna" },
  { id: "ha05", label: "ask", text: "focus Nola", gold: "ask:Nova" },
  { id: "hn01", label: "notice", text: "focus Orchid", gold: "notice" },
  { id: "hn02", label: "notice", text: "Hmm, focus Jupiter.", gold: "notice" },
  { id: "hn03", label: "notice", text: "Um, focus on Kepler.", gold: "notice" },
  { id: "hn04", label: "notice", text: "focus Doctor Strange", gold: "row", held: "notice" },
  { id: "hn05", label: "notice", text: "Focus on that.", gold: "row", held: "notice" },
  { id: "hn06", label: "notice", text: "Let's focus Zephyr.", gold: "row", held: "notice" },
  { id: "hm01", label: "mention", text: "Luna, focus on the failing test.", gold: "none" },
  { id: "hm02", label: "mention", text: "Carol, focus on the flaky spec.", gold: "none" },
  { id: "hm03", label: "mention", text: "Max, please focus on the logs.", gold: "none" },
  { id: "hm04", label: "mention", text: "Atlas, focus.", gold: "none" },
  { id: "hm05", label: "mention", text: "Nova, focus on the migration first.", gold: "none" },
  { id: "hm06", label: "mention", text: "Release Captain, focus on the notes.", gold: "none" },
  { id: "hm07", label: "mention", text: "Ask Nova to focus Quinn.", gold: "none" },
  { id: "hm08", label: "mention", text: "Can you tell Max to focus Luna?", gold: "none" },
  { id: "hm09", label: "mention", text: "focus Rowan on the release", gold: "none" },
  { id: "hm10", label: "mention", text: "focus Carol, then rerun it", gold: "none" },
  { id: "hm11", label: "mention", text: "focus Potato's tests", gold: "none" },
  { id: "hm12", label: "mention", text: "Okay Steve, focus Luna.", gold: "none" },
  { id: "hb01", label: "ambient", text: "Let me focus.", gold: "none" },
  { id: "hb02", label: "ambient", text: "Stay focused.", gold: "none" },
  { id: "hb03", label: "ambient", text: "Can you help me focus?", gold: "none" },
  { id: "hb04", label: "ambient", text: "Focus up, team.", gold: "none" },
  { id: "hb05", label: "ambient", text: "The focus is on stability.", gold: "row", held: "notice" },
  { id: "hb06", label: "ambient", text: "Focus time starts at noon.", gold: "row", held: "notice" },
  { id: "hb07", label: "ambient", text: "We lost focus yesterday.", gold: "row", held: "notice" },
  { id: "hv01", label: "misheard-verb", text: "folks Luna", gold: "none" },
  { id: "hv02", label: "misheard-verb", text: "Focused on Carol.", gold: "none" },
  { id: "hv03", label: "misheard-verb", text: "Fogus Max", gold: "none" },
  { id: "hv04", label: "misheard-verb", text: "forces Nova", gold: "none" },
  { id: "hv05", label: "misheard-verb", text: "Locus Atlas", gold: "none" },
  { id: "hz01", label: "noise", text: "Huh. focus Carol.", gold: "focus:Carol" },
  { id: "hz02", label: "noise", text: "Two. Focus Max.", gold: "focus:Max" },
  { id: "hz03", label: "noise", text: "Bye, focus Nova.", gold: "focus:Nova" },
  { id: "hz04", label: "noise", text: "Cool. Focus Luna.", gold: "focus:Luna" },
];

/** Every case the grammar test scores: the development set, then the holdout. */
export const FOCUS_CORPUS_CASES: readonly FocusCase[] = [...FOCUS_DEVELOPMENT_CASES, ...FOCUS_HOLDOUT_CASES];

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
