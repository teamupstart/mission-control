import type { EngineInterface } from "claude-code";
import type { HomeDispatchInbox, HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { createAnswerDialog, type AnswerDialog, type AnswerDialogDeps } from "./answer-dialog-controller.ts";
import { PREVIEW_OFF } from "./answer-dialog-model.ts";

/**
 * The answer dialog's wiring: the registration's flags and the banner poll's reads in,
 * `/mission-control-answer`, Claude Code's own question dialog (`$.ui.ask`) and a status toast out.
 * Nothing opens by itself; the command is the only way in. What it opens lives in
 * `answer-dialog-controller.ts`, what a page shows in `answer-dialog-model.ts`. `register.ts` starts
 * it beside the inbox pane, which stays as it is.
 *
 * Everything handed `$` is a function declared at the top of the module: the engine follows `$`
 * through the source statically.
 */

/**
 * `/mission-control-answer`: opens every question waiting now, oldest first, dismissed ones too.
 * Declared once the Answer in Claude Code preview is first seen on (`syncAnswerCommand`). Immediate,
 * so it works while Claude is mid-turn.
 */
export const ANSWER_COMMAND = {
  name: "mission-control-answer",
  description: "Answer what needs you in Claude Code's question dialog, oldest first",
  isTerminalOnly: true,
  immediate: true,
} as const;

/** No dialog is wired in this session (not interactive, or the session ended under the command). */
export const ANSWER_UNAVAILABLE = "Answering in Claude Code's dialog needs an interactive Claude Code session.";

/** The session's wiring. Module variables start over on a hot reload, and `session.start` runs again. */
let dialog: AnswerDialog | null = null;
/** The command's declaration, once the preview was on. Kept across a conversation swap, as the mod's other commands are. */
let declared: { dispose: () => Promise<void> } | null = null;
/** One declaration at a time, so two reads in a row never declare it twice. */
let syncing: Promise<void> = Promise.resolve();

/** A status line names a worker and what it was sent, so it stays up longer than the engine's four seconds. */
const STATUS_TOAST_MS = 8000;

export interface AnswerDialogSession {
  /** `GET /dispatch/inbox` for this session, read when the command runs and between pages. */
  inbox: AnswerDialogDeps["inbox"];
  answer: AnswerDialogDeps["answer"];
  /** An answer was accepted: read the inbox again. */
  answered: () => void;
}

export function startAnswerDialog($: EngineInterface, session: AnswerDialogSession): void {
  dialog?.stop();
  dialog = createAnswerDialog({
    ask: (question, options) => $.ui.ask(question, options),
    inbox: session.inbox,
    answer: session.answer,
    notify: (text) => $.ui.toast(text, { timeoutMs: STATUS_TOAST_MS }),
    answered: session.answered,
    log: (line) => $.ui.log(line, { to: "debug" }),
  });
}

export function stopAnswerDialog(): void {
  dialog?.stop();
  dialog = null;
}

/**
 * Whether `/mission-control-answer` is declared in this process. Until it is, a session with the
 * banner hidden keeps reading the inbox slowly, so the preview turning on mid-session declares it.
 */
export function answerCommandDeclared(): boolean {
  return declared !== null;
}

/** The banner's Answer button while the preview is on: how many questions a press opens. Null while it is off. */
export function answerButtonState(): { waiting: number } | null {
  return dialog?.enabled() ? { waiting: dialog.waiting() } : null;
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

/** An inbox the banner's poll read; the flags it carries apply at once. */
export async function answerDialogRead($: EngineInterface, inbox: HomeDispatchInbox): Promise<void> {
  if (!dialog) return;
  dialog.read(inbox);
  await syncAnswerCommand($);
}

/**
 * Declares `/mission-control-answer` once the preview is on. It is not withdrawn when the preview
 * turns off: a withdrawn command still shows in the completion list and runs as an unknown command,
 * so it stays and says the preview is off (`answerCommand`), as the mod's other commands do.
 */
export function syncAnswerCommand($: EngineInterface): Promise<void> {
  syncing = syncing.then(async () => {
    if ((dialog?.enabled() ?? false) && !declared) declared = await $.command.register(ANSWER_COMMAND);
  }).catch((error: unknown) => {
    $.ui.log(`mission-controller answer dialog: declaring /${ANSWER_COMMAND.name} failed: ${error instanceof Error ? error.message : String(error)}`, { to: "debug" });
  });
  return syncing;
}

/** `/mission-control-answer`: the lines to print; the dialogs open after them, one at a time. */
export async function answerCommand(): Promise<{ text: string; isTextDisplayOnly: true; exitCode?: number }> {
  if (!dialog) return { text: ANSWER_UNAVAILABLE, isTextDisplayOnly: true, exitCode: 1 };
  // The flags are read fresh with the inbox, so a preview turned on or off since the last read counts.
  const text = await dialog.openAll();
  return text === PREVIEW_OFF ? { text, isTextDisplayOnly: true, exitCode: 1 } : { text, isTextDisplayOnly: true };
}
