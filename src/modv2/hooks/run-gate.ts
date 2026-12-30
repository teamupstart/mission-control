import { callsOff, followUpTiming, startTimingFor, type StartTiming } from "@shared/home-dispatch.ts";
import {
  DISPATCH_BACKLOG_LINE,
  RUN_BACKLOG_LINE,
  RUN_BASH_LINE,
  RUN_NOT_ASKED_LINE,
  RUN_NOW_LINE,
  asksToFinish,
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
 * neither opens the gate nor cancels a pending request, and it closes an open gate so its turn cannot
 * use it. Claude's shell call to `mctl`'s run subcommand
 * is refused outright. Pure state, no engine import, so a test drives it directly.
 */
interface GateState {
  /** The turn may start work. */
  open: boolean;
  /** Something is still needed to finish the request, so the operator's next typed reply continues it. */
  pending: boolean;
  /** When the tasks start, as the operator asked. */
  startMode: StartTiming;
  /** A task was filed or started under the open gate. */
  filed: boolean;
}

const INITIAL: Readonly<GateState> = { open: false, pending: false, startMode: "now", filed: false };

let g: GateState = { ...INITIAL };

/** Forgets everything: a new conversation starts closed. */
export function resetRunGate(): void {
  g = { ...INITIAL };
}

/**
 * A prompt entered the session. Returns the timing the matcher found when the operator typed a new request,
 * so the caller can attach the hint, or `null`.
 */
export function runGatePrompt(prompt: SubmittedPrompt & { text: string }): StartTiming | null {
  if (!isPersonReply(prompt)) {
    // Delivered into the operator's turn: what follows is partly its doing. An unfinished request waits for them.
    if (g.open) g = { ...g, open: false, pending: !g.filed };
    return null;
  }
  // A prompt that calls the request off ends it, whatever else the matcher reads in it.
  if (callsOff(prompt.text, g.pending)) {
    g = { ...INITIAL };
    return null;
  }
  const matched = startTimingFor(prompt.text);
  const startMode = g.pending ? followUpTiming(g.startMode, prompt.text) : (matched ?? "now");
  g = { open: matched !== null || g.pending, pending: false, startMode, filed: false };
  return matched;
}

/** A call under the open gate filed or started a task. */
export function runGateFiled(): void {
  if (g.open) g = { ...g, filed: true };
}

/** A turn of the main conversation ended. A turn the operator did not open leaves a pending request as it was. */
export function runGateTurnComplete(answer: string, agentId: string | undefined): void {
  if (agentId !== undefined || !g.open) return;
  g = { ...g, open: false, pending: asksToFinish(answer, g.filed) };
}

/** The sentence a `run_task` call is refused with, or `null` when it may run. */
export function runGateTaskRefusal(call: Record<string, unknown>): string | null {
  if (!g.open) return RUN_NOT_ASKED_LINE;
  if (call.dryRun === true || g.startMode === "each") return null;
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
