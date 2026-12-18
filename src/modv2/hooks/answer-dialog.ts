import type { EngineInterface } from "claude-code";
import type { HomeDispatchInbox, HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { createAnswerDialog, type AnswerDialog, type AnswerDialogDeps } from "./answer-dialog-controller.ts";

/**
 * The answer dialog's wiring: the registration and the banner poll's reads in, `/mission-control-answer`,
 * Claude Code's own question dialog (`$.ui.ask`) and a status toast out. It is part of Headless mode,
 * like `/mission-control-dispatch`. Nothing opens by itself; the command, or the banner's Answer
 * button, is the only way in. What it opens lives in `answer-dialog-controller.ts`, what a page shows
 * in `answer-dialog-model.ts`. `register.ts` starts it beside the inbox pane, which stays as it is.
 *
 * Everything handed `$` is a function declared at the top of the module: the engine follows `$`
 * through the source statically.
 */

/**
 * `/mission-control-answer`: opens every question waiting now, oldest first, dismissed ones too.
 * Declared at start with the mod's other commands. Immediate, so it works while Claude is mid-turn.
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
let headless: AnswerDialogSession["headless"] | null = null;

/** A status line names a worker and what it was sent, so it stays up longer than the engine's four seconds. */
const STATUS_TOAST_MS = 8000;

export interface AnswerDialogSession {
  /** `GET /dispatch/inbox` for this session, read when the command runs and between pages. */
  inbox: AnswerDialogDeps["inbox"];
  answer: AnswerDialogDeps["answer"];
  /** An answer was accepted: read the inbox again. */
  answered: () => void;
  /** Registers again, as `/mission-control-dispatch` does: `null` with Headless mode on, else the line saying why not. */
  headless: () => Promise<string | null>;
}

export function startAnswerDialog($: EngineInterface, session: AnswerDialogSession): void {
  dialog?.stop();
  headless = session.headless;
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
  headless = null;
}

/** How many questions a press of the banner's Answer button opens, by the last read; null with no dialog wired. */
export function answerButtonState(): { waiting: number } | null {
  return dialog ? { waiting: dialog.waiting() } : null;
}

/** A registration answered with Headless mode on: where the dashboard is, for the links. */
export function answerDialogRegistered(answer: HomeSessionRegistrationAnswer): void {
  dialog?.setDashboardUrl(answer.dashboardUrl);
}

/** An inbox the banner's poll read, kept for the Answer count. */
export function answerDialogRead(inbox: HomeDispatchInbox): void {
  dialog?.read(inbox);
}

/** `/mission-control-answer`: the lines to print; the dialogs open after them, one at a time. */
export async function answerCommand(): Promise<{ text: string; isTextDisplayOnly: true; exitCode?: number }> {
  const wired = dialog;
  const check = headless;
  if (!wired || !check) return { text: ANSWER_UNAVAILABLE, isTextDisplayOnly: true, exitCode: 1 };
  // Headless mode is read live, so one turned off since the last registration opens nothing.
  const refused = await check();
  if (refused !== null) return { text: refused, isTextDisplayOnly: true, exitCode: 1 };
  if (dialog !== wired) return { text: ANSWER_UNAVAILABLE, isTextDisplayOnly: true, exitCode: 1 };
  return { text: await wired.openAll(), isTextDisplayOnly: true };
}
