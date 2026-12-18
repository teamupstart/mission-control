import type { EngineInterface } from "claude-code";
import type { HomeDispatchInbox, HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { createAnswerDialog, type AnswerDialog, type AnswerDialogDeps } from "./answer-dialog-controller.ts";

/**
 * The answer dialog's wiring: the poller's reads and the registration's flags in, Claude Code's own
 * question dialog (`$.ui.ask`), a status toast and `/mission-control-answer` out. What to open and
 * when lives in `answer-dialog-controller.ts`, what a page shows in `answer-dialog-model.ts`.
 * `register.ts` starts it beside the inbox pane, which stays as it is.
 *
 * Everything handed `$` is a function declared at the top of the module: the engine follows `$`
 * through the source statically.
 */

/**
 * `/mission-control-answer`: opens every question waiting now, oldest first, dismissed ones too.
 * Declared only while the Answer in Claude Code preview is on (`syncAnswerCommand`). Immediate, so
 * it works while Claude is mid-turn, as the dialog itself does.
 */
export const ANSWER_COMMAND = {
  name: "mission-control-answer",
  description: "Answer what needs you in Claude Code's question dialog, oldest first",
  isTerminalOnly: true,
  immediate: true,
} as const;

/** No dialog is wired in this session (not interactive, or the session ended under the command). */
export const ANSWER_UNAVAILABLE = "Answering in Claude Code's dialog needs an interactive Claude Code session.";
/** The preview turned off between the command's declaration and its run. */
export const ANSWER_FLAG_OFF =
  "Answer in Claude Code is a preview that is turned off. Turn it on in Mission Control under Settings > Feature flags, then try again.";

/** The session's wiring. Module variables start over on a hot reload, and `session.start` runs again. */
let dialog: AnswerDialog | null = null;
/** The command's declaration while the preview is on. Kept across a conversation swap, as the mod's other commands are. */
let declared: { dispose: () => Promise<void> } | null = null;
/** One declaration or withdrawal at a time, so two reads in a row never declare it twice. */
let syncing: Promise<void> = Promise.resolve();

/** A status line names a worker and what it was sent, so it stays up longer than the engine's four seconds. */
const STATUS_TOAST_MS = 8000;

export interface AnswerDialogSession {
  answer: AnswerDialogDeps["answer"];
  /** An answer was accepted: read the inbox again. */
  answered: () => void;
}

export function startAnswerDialog($: EngineInterface, session: AnswerDialogSession): void {
  dialog?.stop();
  dialog = createAnswerDialog({
    ask: (question, options) => $.ui.ask(question, options),
    answer: session.answer,
    notify: (text) => $.ui.toast(text, { timeoutMs: STATUS_TOAST_MS }),
    draft: () => $.prompt.read().then((box) => box.text),
    after: (ms, fn) => $.clock.after(ms, fn),
    answered: session.answered,
    log: (line) => $.ui.log(line, { to: "debug" }),
  });
}

export function stopAnswerDialog(): void {
  dialog?.stop();
  dialog = null;
}

/** Whether the preview is on, as the last registration or read said: the poller keeps reading for it. */
export function answerDialogOn(): boolean {
  return dialog?.enabled() ?? false;
}

/**
 * A registration answered: `null` when the daemon refused it with Headless mode off, which turns the
 * dialog off with it.
 */
export async function answerDialogRegistered($: EngineInterface, answer: HomeSessionRegistrationAnswer | null): Promise<void> {
  if (!dialog) return;
  dialog.setFlags(answer
    ? { answerDialog: answer.answerDialog === true, directAnswers: answer.directAnswers === true, dashboardUrl: answer.dashboardUrl }
    : { answerDialog: false });
  await syncAnswerCommand($);
}

/** The person edited the prompt: a question about to open by itself waits for them to stop. */
export function answerDialogTyped(): void {
  dialog?.typed();
}

/** Every inbox the poller reads; the flags it carries apply at once. */
export function answerDialogRead($: EngineInterface, inbox: HomeDispatchInbox): void {
  if (!dialog) return;
  dialog.read(inbox);
  void syncAnswerCommand($);
}

/** Declares `/mission-control-answer` while the preview is on and withdraws it once it is off. */
export function syncAnswerCommand($: EngineInterface): Promise<void> {
  syncing = syncing.then(async () => {
    const want = answerDialogOn();
    if (want && !declared) declared = await $.command.register(ANSWER_COMMAND);
    else if (!want && declared) {
      const was = declared;
      declared = null;
      await was.dispose();
    }
  }).catch((error: unknown) => {
    $.ui.log(`mission-controller answer dialog: declaring /${ANSWER_COMMAND.name} failed: ${error instanceof Error ? error.message : String(error)}`, { to: "debug" });
  });
  return syncing;
}

/** `/mission-control-answer`: the line to print; the dialogs open after it, one at a time. */
export function answerCommand(): { text: string; isTextDisplayOnly: true; exitCode?: number } {
  if (!dialog) return { text: ANSWER_UNAVAILABLE, isTextDisplayOnly: true, exitCode: 1 };
  if (!dialog.enabled()) return { text: ANSWER_FLAG_OFF, isTextDisplayOnly: true, exitCode: 1 };
  return { text: dialog.openAll(), isTextDisplayOnly: true };
}
