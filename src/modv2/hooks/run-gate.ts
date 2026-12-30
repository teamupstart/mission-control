import { asksPreview, callsOff, followUpTiming, releasesStart, revisesPlan, startTimingFor, type StartTiming } from "@shared/home-dispatch.ts";
import {
  DISPATCH_BACKLOG_LINE,
  RUN_BACKLOG_LINE,
  RUN_BASH_LINE,
  RUN_NOT_ASKED_LINE,
  RUN_NOW_LINE,
  RUN_PREVIEW_LINE,
  RUN_UNPREVIEWED_LINE,
  asksToFinish,
  namesMctlRun,
} from "@shared/headless-run-gate.ts";
import { matchesPreview, previewedArguments, type PreviewedTask } from "@shared/home-dispatch-run-task.ts";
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
  /** The operator asked to see a preview before anything starts. */
  previewFirst: boolean;
  /** The tasks previewed that the operator has not yet answered. */
  shown: PreviewedTask[];
  /** The previewed tasks their go-ahead covers, or `null` when this request has had none. */
  approved: PreviewedTask[] | null;
  /** Counts typed prompts, so a late tool result cannot mark a newer request. */
  turn: number;
}

const INITIAL: Readonly<GateState> = { open: false, pending: false, startMode: "now", filed: false, previewFirst: false, shown: [], approved: null, turn: 0 };

let g: GateState = { ...INITIAL };

/** Forgets everything: a new conversation starts closed. */
export function resetRunGate(): void {
  g = { ...INITIAL };
}

/**
 * A prompt entered the session. Returns the timing now in force when the operator's prompt asks for work,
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
    g = { ...INITIAL, turn: g.turn + 1 };
    return null;
  }
  const matched = startTimingFor(prompt.text);
  const startMode = g.pending ? followUpTiming(g.startMode, prompt.text) : (matched ?? "now");
  // Asked for, a preview is still owed through any clarification until one has been shown and answered,
  // and only a clear go-ahead releases it: a deferral or a status question keeps it. A later change to
  // what was approved owes a preview again.
  const asked = asksPreview(prompt.text);
  const released = g.pending && (g.previewFirst || g.approved !== null) && g.shown.length > 0 && releasesStart(prompt.text);
  const revised = g.pending && revisesPlan(prompt.text);
  const fresh = !g.pending || asked;
  const approved = fresh ? null : released ? [...(g.approved ?? []), ...g.shown] : revised ? null : g.approved;
  const previewFirst = asked || (g.pending && !released && (g.previewFirst || (revised && g.approved !== null)));
  const shown = fresh || released || revised ? [] : g.shown;
  g = { open: matched !== null || g.pending, pending: false, startMode, filed: false, previewFirst, shown, approved, turn: g.turn + 1 };
  // The hint says what the gate will allow, which a clarification can leave different from the reply's own words.
  return matched === null ? null : startMode;
}

/** The typed prompt a call is let through under, for `runGateFiled`. */
export const runGateTurn = (): number => g.turn;

/** Whether the standing request asked for a preview first. */
export const runGatePreviewFirst = (): boolean => g.previewFirst;

/** A dry run let through under `turn` showed its preview. */
export function runGatePreviewShown(turn: number, call: Record<string, unknown>): void {
  if (g.open && g.turn === turn) g = { ...g, shown: [...g.shown, previewedArguments(call)] };
}

/** A call let through under `turn` filed or started a task. */
export function runGateFiled(turn: number): void {
  if (g.open && g.turn === turn) g = { ...g, filed: true };
}

/** A turn of the main conversation ended. A turn the operator did not open leaves a pending request as it was. */
export function runGateTurnComplete(answer: string, agentId: string | undefined): void {
  if (agentId !== undefined || !g.open) return;
  g = { ...g, open: false, pending: g.previewFirst ? !g.filed : (g.approved !== null && g.shown.length > 0) || asksToFinish(answer, g.filed) };
}

/** The sentence a `run_task` call is refused with, or `null` when it may run. */
export function runGateTaskRefusal(call: Record<string, unknown>): string | null {
  if (!g.open) return RUN_NOT_ASKED_LINE;
  if (call.dryRun === true) return null;
  if (g.previewFirst) return RUN_PREVIEW_LINE;
  if (g.approved && !matchesPreview(g.approved, previewedArguments(call))) return RUN_UNPREVIEWED_LINE;
  if (g.startMode === "each") return null;
  if (g.startMode === "backlog") return call.shelve === true ? null : RUN_BACKLOG_LINE;
  return call.shelve === true ? RUN_NOW_LINE : null;
}

/** The sentence a `dispatch_task` call is refused with, or `null` when it may run. */
export function runGateDispatchRefusal(): string | null {
  if (!g.open) return RUN_NOT_ASKED_LINE;
  if (g.previewFirst) return RUN_PREVIEW_LINE;
  return g.startMode === "backlog" ? DISPATCH_BACKLOG_LINE : null;
}

/** The sentence a Bash call is refused with, or `null` when it may run. */
export function runGateBashRefusal(command: string): string | null {
  return namesMctlRun(command) ? RUN_BASH_LINE : null;
}
