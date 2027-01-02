import { startModeIn, startTimingFor, type DispatchIntent, type StartTiming } from "@shared/home-dispatch.ts";
import {
  RUN_APPROVAL_LINE,
  RUN_BACKLOG_LINE,
  RUN_BASH_LINE,
  RUN_MISMATCH_LINE,
  RUN_NOT_ASKED_LINE,
  RUN_NOW_LINE,
  RUN_ONCE_LINE,
  RUN_PREVIEW_FIRST_LINE,
  RUN_UNKNOWN_LINE,
  approvesPreview,
  endsWithQuestion,
  filedATask,
  namesMctlRun,
  previewConfirmFrom,
  sameValues,
} from "@shared/headless-run-gate.ts";
import { isPersonReply, type SubmittedPrompt } from "./launcher-tool.ts";

/**
 * The guard on Claude's `run_task` calls. The gate opens only for a prompt the operator typed (at the
 * terminal or through Remote Control) that the Mission Control matcher flags: one that names Mission
 * Control as where the work goes. A slash command, a notification, another session's message or any
 * prompt the operator did not type closes it, so tool output and file contents, which never begin a
 * turn of their own, cannot open it.
 *
 * Inside an open gate a preview (`dryRun`) is allowed. The turn that previewed ends, and the operator's
 * typed reply continues it (`clarifying`): a change request allows another preview, a withdrawal closes
 * the gate, a revision or a question keeps it open without approving, and only an affirmative reply approves. After an approving reply exactly one real call is allowed, and
 * only with the values of the last preview. The call spends the request only when its result says it
 * filed a task, so a call another hook vetoed or the operator declined at a permission prompt keeps it.
 * Claude's `mctl run` in Bash is refused outright. Pure state, no engine import, so a test drives it directly.
 */

/** Everything the gate remembers. One object with one initial state, so a reset cannot miss a field. */
interface GateState {
  /** The turn may preview or call `run_task`. */
  open: boolean;
  /** The turn already filed its one task. */
  spent: boolean;
  /** Claude's last turn in an open turn ended on a question or on a preview, so the operator's next typed reply continues it. */
  clarifying: boolean;
  /** A preview ran in the current turn: the turn is waiting on the operator whether or not it ended on a question. */
  previewedThisTurn: boolean;
  /** The operator's last typed prompt answered a pending preview without approving it: the turn that answers it keeps the request pending. */
  answeredPreview: boolean;
  /** The values the last preview resolved, which the real call must repeat. `null` before a preview or when it was not ready. */
  confirm: Record<string, unknown> | null;
  /** The operator's typed reply came after the last preview, and approved it: a revision or a question does not. */
  approved: boolean;
  /** When the task starts, as the operator asked. */
  startMode: DispatchIntent;
  /** The last real call failed having created nothing, so a typed "try again" approves the same values. */
  retryable: boolean;
  /** A real call ended with no answer, so a task may exist: nothing is retried without a fresh preview and reply. */
  unknownOutcome: boolean;
}

const INITIAL: Readonly<GateState> = {
  open: false,
  spent: false,
  clarifying: false,
  previewedThisTurn: false,
  answeredPreview: false,
  confirm: null,
  approved: false,
  startMode: "now",
  retryable: false,
  unknownOutcome: false,
};

let g: GateState = { ...INITIAL };

/** The one rule tying a preview to the request: it starts the task exactly when the operator asked, and shelves it exactly when they asked. */
const agreesWithStartMode = (confirm: Record<string, unknown>, mode: DispatchIntent): boolean => (confirm.shelve === true) === (mode === "backlog");

/** The preview the real call may repeat: the last one, if it agrees with the start mode. Nothing else is approvable. */
const approvablePreview = (): Record<string, unknown> | null => (g.confirm !== null && agreesWithStartMode(g.confirm, g.startMode) ? g.confirm : null);

/** A prompt that calls the request off. A substantive answer that also declines an option ("No, use backend", "don't run a review") is not one. */
const OFF_WORDS = String.raw`cancel|never\s*mind|nevermind|forget (?:it|that)|abort|scrap (?:it|that)|call it off`;
const NEGATED_RUN = String.raw`(?:don'?t|do not|never)\s+(?:run|start|file|dispatch|launch|send|do)\s+(?:it|that|this|anything|the task|a task)\b`;
/** What opens a prompt that cancels: it holds for a first prompt as well as for a reply. */
const OPENS_OFF = new RegExp(String.raw`^\W*(?:actually|ok|okay|no|wait)?\W*(?:${OFF_WORDS}|${NEGATED_RUN})`, "i");
/** A reply to Claude's question may also cancel further in ("use backend, but don't run it"). */
const CALLS_OFF = new RegExp(String.raw`${OPENS_OFF.source}|\b${NEGATED_RUN}`, "i");
/** What opens a first prompt that withdraws the dispatch itself; a task that merely starts with "cancel" or "abort" is a request. */
const FIRST_OFF = new RegExp(String.raw`^\W*(?:actually|ok|okay|no|wait)?\W*(?:cancel (?:it|that|this|the (?:task|request|dispatch))\b|never\s*mind|nevermind|forget (?:it|that)|abort (?:it|that|this)\b|scrap (?:it|that)|call it off|${NEGATED_RUN})`, "i");
/** A reply that asks for the failed call again. Read as "yes", so "try again with opus" is still a change. */
const RETRY = /^\W*(?:(?:ok|okay|please)\W+)?(?:retry|try(?: it| that)? again)\b/i;
const BARE_NO = /^\W*(no|nope|nah|stop|cancel|no thanks)\W*$/i;
const withdraws = (text: string): boolean => CALLS_OFF.test(text) || BARE_NO.test(text);

/** Words that ask for another task rather than answer the question: "another task", "create a task". */
const SEPARATE_TASK = /\b(?:another|separate|new|second|different)\s+(?:task|one)\b|\b(?:create|add|file|open|make|raise|log)\s+(?:a|an|another|the)\s+(?:\w+\s+)?(?:task|ticket|job)\b/i;

/** Forgets everything: a new conversation starts closed. */
export function resetRunGate(): void {
  g = { ...INITIAL };
}

/** Closes the gate and drops the preview, so nothing approved before it can be used. */
function close(): void {
  g = { ...g, open: false, clarifying: false, approved: false, confirm: null, unknownOutcome: false };
}

/**
 * A prompt entered the session. Returns the intent the matcher found when the operator typed a new request,
 * so the caller can attach the hint, or `null`. Anything the operator did not type closes the gate. A typed
 * reply to a preview is the operator's answer to it, not a new request, and carries no hint of its own.
 */
export function runGatePrompt(prompt: SubmittedPrompt & { text: string }): StartTiming | null {
  if (!isPersonReply(prompt)) {
    close();
    return null;
  }
  // A prompt that calls the request off ends it, whatever else the matcher reads in it: a reply to a preview
  // or a question by any wording, a first prompt only when it opens with the cancellation.
  if (g.clarifying ? withdraws(prompt.text) : FIRST_OFF.test(prompt.text)) {
    close();
    return null;
  }
  const matched = startTimingFor(prompt.text);
  // The reply to a preview that names Mission Control again ("yes, run it in Mission Control") still answers it.
  // While Claude waits on an answer, a prompt that names Mission Control is still the answer ("Use backend when you run it in
  // Mission Control") unless it changes the timing or asks for a separate task. Only then is it a fresh request.
  const answering = g.clarifying && !g.spent;
  const fresh = matched !== null && (!answering || (!approvesPreview(prompt.text) && (startModeIn(prompt.text) !== null || SEPARATE_TASK.test(prompt.text))));
  if (answering && g.confirm !== null && !fresh) {
    // The operator may change when it starts, in words; a preview that no longer agrees stops being approvable.
    const startMode = startModeIn(prompt.text) ?? g.startMode;
    const approved = approvesPreview(g.retryable ? prompt.text.replace(RETRY, "yes") : prompt.text);
    // A reply that is not an approval (a change, a question) leaves the preview it answered behind: only a new preview can be approved.
    g = { ...g, startMode, approved, retryable: false, confirm: approved || startMode !== g.startMode ? g.confirm : null, open: true, clarifying: false, answeredPreview: !approved };
    return null;
  }
  // A new request carries a new task's worth of authority and starts without a preview.
  // A reply to a question that is not about a preview keeps the request's own authority, and approves nothing.
  const answered = answering && !fresh && !approvesPreview(prompt.text);
  // A mixed request saves with `create_task`, so whatever reaches `run_task` is one to start.
  g = fresh && matched !== null
    ? { ...g, answeredPreview: false, spent: false, confirm: null, approved: false, retryable: false, startMode: matched === "backlog" ? "backlog" : "now", unknownOutcome: false, open: true, clarifying: false }
    : { ...g, startMode: g.clarifying ? (startModeIn(prompt.text) ?? g.startMode) : g.startMode, open: g.clarifying, clarifying: false, answeredPreview: answered };
  return fresh ? matched : null;
}

/** A turn of the main conversation ended: an open turn that previewed or ended on a question waits for the operator's reply. */
export function runGateTurnComplete(answer: string, agentId: string | undefined): void {
  if (agentId !== undefined) return;
  // An approval covers the turn that follows it and no other.
  g = { ...g, clarifying: g.open && (g.previewedThisTurn || g.answeredPreview || endsWithQuestion(answer)), open: false, previewedThisTurn: false, answeredPreview: false, approved: false };
}

/** The arguments of a `run_task` call as the operator's preview stood for them: everything but the call's own bookkeeping. */
function valuesOf(call: Record<string, unknown>): Record<string, unknown> {
  const { tool: _tool, tool_use_id: _id, consent: _consent, dryRun: _dryRun, ...values } = call;
  return values;
}

/** The sentence a `run_task` call is refused with, or `null` when it may run. */
export function runGateTaskRefusal(call: Record<string, unknown>): string | null {
  if (!g.open) return RUN_NOT_ASKED_LINE;
  if (g.spent) return RUN_ONCE_LINE;
  if (call.dryRun === true) return null;
  const preview = approvablePreview();
  if (preview === null) {
    if (g.unknownOutcome) return RUN_UNKNOWN_LINE;
    if (g.confirm !== null) return g.startMode === "backlog" ? RUN_BACKLOG_LINE : RUN_NOW_LINE;
    return RUN_PREVIEW_FIRST_LINE;
  }
  if (!g.approved) return RUN_APPROVAL_LINE;
  return sameValues(valuesOf(call), preview) ? null : RUN_MISMATCH_LINE;
}

/**
 * A `run_task` call that was let through has answered. `text` is its result, or `null` when a hook vetoed it
 * or the operator declined it, which leaves the gate as it was. A preview stores the values it resolved and
 * withdraws any approval; a real call spends the request only when the result says it filed a task.
 */
export function runGateTaskResult(call: Record<string, unknown>, text: string | null, isError: boolean): void {
  if (text === null) return;
  if (isError) {
    if (call.dryRun === true) return;
    // Declined at the permission prompt: the call never ran, so the gate stays as it was.
    if (text.startsWith("The user doesn't want to proceed with this tool use")) return;
    // Only the tool saying it created nothing keeps the values: the turn then waits for the operator, who may
    // just say to try again. Any other error (a timeout, a dropped MCP connection, the harness's own wording)
    // may have filed a task, and the approval must not file it twice.
    if (/nothing was created/i.test(text) && !/may already exist/i.test(text)) g = { ...g, previewedThisTurn: true, retryable: true };
    else g = { ...g, confirm: null, approved: false, retryable: false, unknownOutcome: true };
    return;
  }
  if (call.dryRun === true) {
    const confirm = previewConfirmFrom(text);
    g = { ...g, confirm, approved: false, retryable: false, previewedThisTurn: true, unknownOutcome: confirm !== null && agreesWithStartMode(confirm, g.startMode) ? false : g.unknownOutcome };
    return;
  }
  if (filedATask(text)) g = { ...g, spent: true };
}

/** The sentence a Bash call is refused with, or `null` when it may run: every `mctl run` is, dry run or not. */
export function runGateBashRefusal(command: string): string | null {
  return namesMctlRun(command) ? RUN_BASH_LINE : null;
}
