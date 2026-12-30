import { dispatchIntentFor, startModeIn, type DispatchIntent } from "@shared/home-dispatch.ts";
import {
  DISPATCH_BACKLOG_LINE,
  RUN_BACKLOG_LINE,
  RUN_BASH_LINE,
  RUN_NOT_ASKED_LINE,
  RUN_NOW_LINE,
  endsWithQuestion,
  namesMctlRun,
} from "@shared/headless-run-gate.ts";
import { isPersonReply, type SubmittedPrompt } from "./launcher-tool.ts";

/**
 * The guard on Claude's `run_task` and `dispatch_task` calls. The gate opens only for a prompt the
 * operator typed (at the terminal or through Remote Control) that names Mission Control as where the
 * work goes, and then covers everything that request names, with no preview or approval. When the turn
 * ends on a question, the operator's typed answer continues the same request.
 *
 * A prompt the operator did not type (a slash command, a notification, another session's message)
 * neither opens the gate nor cancels a pending request. Claude's shell call to `mctl`'s run subcommand
 * is refused outright. Pure state, no engine import, so a test drives it directly.
 */
interface GateState {
  /** The turn may start work. */
  open: boolean;
  /** Claude ended an open turn on a question, so the operator's next typed reply continues the request. */
  pending: boolean;
  /** When the tasks start, as the operator asked. */
  startMode: DispatchIntent;
}

const INITIAL: Readonly<GateState> = { open: false, pending: false, startMode: "now" };

let g: GateState = { ...INITIAL };

/** A prompt that calls the request off. A substantive answer that also declines an option ("No, use backend", "don't run a review") is not one. */
const OFF_WORDS = String.raw`cancel|never\s*mind|nevermind|forget (?:it|that)|abort|scrap (?:it|that)|call it off`;
const NEGATED_RUN = String.raw`(?:don'?t|do not|never)\s+(?:run|start|file|dispatch|launch|send|do)\s+(?:it|that|this|anything|the task|a task)\b`;
/** What opens a prompt that cancels: it holds for a first prompt as well as for a reply. */
const OPENS_OFF = new RegExp(String.raw`^\W*(?:actually|ok|okay|no|wait)?\W*(?:${OFF_WORDS}|${NEGATED_RUN})`, "i");
/** A reply to Claude's question may also cancel further in ("use backend, but don't run it"). */
const CALLS_OFF = new RegExp(String.raw`${OPENS_OFF.source}|\b${NEGATED_RUN}`, "i");
/** What opens a first prompt that withdraws the dispatch itself; a task that merely starts with "cancel" or "abort" is a request. */
const FIRST_OFF = new RegExp(String.raw`^\W*(?:actually|ok|okay|no|wait)?\W*(?:cancel (?:it|that|this|the (?:task|request|dispatch))\b|never\s*mind|nevermind|forget (?:it|that)|abort (?:it|that|this)\b|scrap (?:it|that)|call it off|${NEGATED_RUN})`, "i");
const BARE_NO = /^\W*(no|nope|nah|stop|cancel|no thanks)\W*$/i;
const withdraws = (text: string): boolean => CALLS_OFF.test(text) || BARE_NO.test(text);

/** Forgets everything: a new conversation starts closed. */
export function resetRunGate(): void {
  g = { ...INITIAL };
}

/**
 * A prompt entered the session. Returns the intent the matcher found when the operator typed a new request,
 * so the caller can attach the hint, or `null`.
 */
export function runGatePrompt(prompt: SubmittedPrompt & { text: string }): DispatchIntent | null {
  if (!isPersonReply(prompt)) return null;
  // A prompt that calls the request off ends it, whatever else the matcher reads in it: a reply to a question
  // by any wording, a first prompt only when it opens with the cancellation.
  if (g.pending ? withdraws(prompt.text) : FIRST_OFF.test(prompt.text)) {
    g = { ...INITIAL };
    return null;
  }
  const matched = dispatchIntentFor(prompt.text);
  const startMode = matched ?? (g.pending ? (startModeIn(prompt.text) ?? g.startMode) : "now");
  g = { open: matched !== null || g.pending, pending: false, startMode };
  return matched;
}

/** A turn of the main conversation ended. A turn the operator did not open leaves a pending request as it was. */
export function runGateTurnComplete(answer: string, agentId: string | undefined): void {
  if (agentId !== undefined || !g.open) return;
  g = { ...g, open: false, pending: endsWithQuestion(answer) };
}

/** The sentence a `run_task` call is refused with, or `null` when it may run. */
export function runGateTaskRefusal(call: Record<string, unknown>): string | null {
  if (!g.open) return RUN_NOT_ASKED_LINE;
  if (call.dryRun === true) return null;
  if (g.startMode === "backlog") return call.shelve === true ? null : RUN_BACKLOG_LINE;
  return call.shelve === true ? RUN_NOW_LINE : null;
}

/** The sentence a `dispatch_task` call is refused with, or `null` when it may run. */
export function runGateDispatchRefusal(): string | null {
  if (!g.open) return RUN_NOT_ASKED_LINE;
  return g.startMode === "backlog" ? DISPATCH_BACKLOG_LINE : null;
}

/** The sentence a Bash call is refused with, or `null` when it may run. */
export function runGateBashRefusal(command: string): string | null {
  return namesMctlRun(command) ? RUN_BASH_LINE : null;
}
