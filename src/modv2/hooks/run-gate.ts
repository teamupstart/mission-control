import { dispatchIntentFor, type DispatchIntent } from "@shared/home-dispatch.ts";
import { RUN_NESTED_LINE, RUN_NOT_ASKED_LINE, RUN_ONCE_LINE, RUN_SHELVE_LINE, endsWithQuestion, readMctlRuns, runSessionLine } from "@shared/headless-run-gate.ts";
import { isPersonReply, type SubmittedPrompt } from "./launcher-tool.ts";

/**
 * The guard on Claude's own `mctl run`. A non-dry-run run goes through only while the turn is
 * open: begun by a prompt the operator typed (at the terminal or through Remote Control) that
 * the Mission Control intent matcher flags, or by the typed reply right after Claude's clarifying
 * question in such a turn. A slash command, a notification, another session's message or any
 * prompt the operator did not type closes it, so tool output and file contents, which never begin
 * a turn of their own, cannot open it. `--dry-run` always passes. The run must name this session.
 * Pure state, no engine import, so a test drives it directly.
 */

let open = false;
/** The intent the opening request carried: a backlog request may only save the task, never start it. */
let intent: DispatchIntent = "now";
/** The turn already started its one task. */
let spent = false;
/** Claude's last turn in an open turn ended on a question, so the operator's next typed reply continues it. */
let clarifying = false;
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

/** A start verb with a timing word after it: "start it now", "run it immediately". Timing words alone ("save it right now") do not count. */
const NOW_WORDS = /\b(?:start|run|launch|file|dispatch)\b[^.!?]*\b(?:now|immediately|straight away|right away)\b/i;
/** Words ahead of the timing words in their clause that turn them down: "no need to start it now", "don't start it now". */
const REFUSES_BEFORE = /\b(?:no need|need not|don'?t|do not|doesn'?t|not|never|no|wait|hold|later)\b/i;
/** Words in the timing clause that put it off: "start it later", "not yet", or a save to the backlog. */
const PUTS_OFF = /\b(?:later|yet|backlog|queue|queued|shelve|save)\b/i;
/** A reply that asks outright to leave the backlog: "not the backlog", "instead of the backlog". */
const LEAVES_BACKLOG = /\b(?:instead of (?:the )?backlog|not (?:in )?the backlog|(?:don'?t|do not) (?:queue|save|shelve))\b/i;
/**
 * Whether a reply to a backlog question affirmatively asks to start now. Each clause is read alone and a
 * refusal counts only when it comes before the timing words, so "start it now without a review" asks and
 * "no need to start it now" does not.
 */
const startsNowIn = (text: string): boolean =>
  LEAVES_BACKLOG.test(text) ||
  text.split(/[.!?;:,]+(?=\s|$)|\n+|\s+(?:and|but)\s+/).some((clause) => {
    const found = NOW_WORDS.exec(clause);
    return found !== null && !REFUSES_BEFORE.test(clause.slice(0, found.index)) && !PUTS_OFF.test(clause);
  });

/** Forgets everything: a new conversation starts closed. */
export function resetRunGate(): void {
  open = false;
  spent = false;
  intent = "now";
  clarifying = false;
}

/**
 * A prompt entered the session. Returns the intent the matcher found when the operator typed it, so the
 * caller can attach the hint, or `null`. Anything the operator did not type closes the gate.
 */
export function runGatePrompt(prompt: SubmittedPrompt & { text: string }): DispatchIntent | null {
  if (!isPersonReply(prompt)) {
    open = false;
    clarifying = false;
    return null;
  }
  // A prompt that calls the request off ends it, whatever else the matcher reads in it: a reply to Claude's
  // question by any wording, a first prompt only when it opens with the cancellation.
  if (clarifying ? withdraws(prompt.text) : FIRST_OFF.test(prompt.text)) {
    open = false;
    clarifying = false;
    return null;
  }
  const matched = dispatchIntentFor(prompt.text);
  // A reply to Claude's question about a backlog request stays a backlog request, whatever run-words it holds,
  // unless it says outright that the task should start now: that needs no mention of Mission Control and
  // no new run, because it changes when the same request runs.
  const backlogReply = clarifying && intent === "backlog";
  const startsNow = backlogReply && startsNowIn(prompt.text);
  const found = startsNow ? "now" : backlogReply && matched !== null ? "backlog" : matched;
  // A new request carries a new task's worth of authority; the reply to a question keeps the request's own.
  if (found !== null) {
    intent = found;
    if (!startsNow) spent = false;
  }
  open = found !== null || clarifying;
  clarifying = false;
  return found;
}

/** A turn of the main conversation ended: an open turn that ended on a question waits for the operator's reply. */
export function runGateTurnComplete(answer: string, agentId: string | undefined): void {
  if (agentId !== undefined) return;
  clarifying = open && endsWithQuestion(answer);
  open = false;
}

/** The sentence a Bash call is refused with, or `null` when it may run. `sessionId` is this home session, `null` before it registered. */
export function runGateRefusal(command: string, sessionId: string | null): string | null {
  const reading = readMctlRuns(command);
  const live = reading.runs.filter((run) => !run.dryRun);
  // A run inside a wrapper or substitution cannot be read, so it is never waved through, dry or not.
  if (reading.nested) return RUN_NESTED_LINE;
  if (live.length === 0) return null;
  if (!open || sessionId === null) return RUN_NOT_ASKED_LINE;
  for (const run of live) if (run.sessions.length !== 1 || run.sessions[0] !== sessionId) return runSessionLine(sessionId);
  if (intent === "backlog" && live.some((run) => !run.shelve)) return RUN_SHELVE_LINE;
  if (spent || live.length > 1) return RUN_ONCE_LINE;
  return null;
}

/** The one task the turn may start is being started: later runs are refused until the operator asks again. */
export function runGateSpend(): void {
  spent = true;
}
