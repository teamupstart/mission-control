import type { HomeDispatchInbox, HomeDispatchReceipt } from "@shared/home-dispatch.ts";
import { HOME_DISPATCH_ALREADY_SETTLED } from "@shared/home-dispatch-inbox.ts";
import type { DaemonResult } from "../../mod/client.ts";
import { refusalText } from "../../mod/pane/controller.ts";
import {
  DIRECT_ANSWERS_OFF,
  FIRST_PAGE,
  NOT_READ,
  PREVIEW_OFF,
  askOptionsOf,
  dashboardLine,
  interpret,
  openingLine,
  pageOf,
  routeOf,
  sentLine,
  settledLine,
  waitingItems,
  type DialogAnswer,
  type DialogQuestion,
  type PageState,
} from "./answer-dialog-model.ts";
import { EMPTY_QUEUE, lineUp, takeNext, type DialogQueue } from "./answer-dialog-queue.ts";
import type { InboxAnswerRequest } from "./inbox-controller.ts";

/**
 * The answer dialog's one stateful piece. `/mission-control-answer` reads the inbox and lines up
 * every question waiting; each opens in Claude Code's own question dialog, one at a time, oldest
 * first, page by page, and the answer the person gives is sent. Nothing opens by itself: the
 * banner's count says something is waiting, and the command is how the person answers it.
 * Everything it does to the outside world is injected, so a test drives it with fakes;
 * `answer-dialog.ts` wires these to `$`.
 */
export interface AnswerDialogDeps {
  /** `$.ui.ask`: resolves to the label picked (comma-joined for several) or the text typed; rejects when dismissed. */
  ask: (question: string, options: { options: string[]; header: string; multiSelect?: true }) => Promise<string>;
  /** `GET /dispatch/inbox`: read when the command runs, and again before each question and each page is acted on. */
  inbox: () => Promise<DaemonResult<HomeDispatchInbox>>;
  /** `POST /dispatch/answers`, through the same client the inbox pane answers with. */
  answer: (request: InboxAnswerRequest) => Promise<DaemonResult<HomeDispatchReceipt>>;
  /** One status line for the person: what was sent, or why nothing was. */
  notify: (text: string) => void;
  /** An answer was accepted: read the inbox again so every surface shows the worker moving on. */
  answered?: () => void;
  log: (line: string) => void;
}

export interface AnswerDialogFlags {
  /** The Answer in Claude Code preview, read from a registration or an inbox. */
  answerDialog?: boolean;
  /** Direct decision answers, which makes every question take typed words. */
  directAnswers?: boolean;
  /** Where the dashboard is, from a registration. */
  dashboardUrl?: string;
}

export interface AnswerDialog {
  /** An inbox another reader fetched (the banner's poll): the flags it carries apply at once. */
  read: (inbox: HomeDispatchInbox) => void;
  /** The flags as a registration answered them. */
  setFlags: (flags: AnswerDialogFlags) => void;
  /** Whether the preview is on, as last read. */
  enabled: () => boolean;
  /** How many questions the command would open, by the last read: the banner's Answer count. */
  waiting: () => number;
  /** `/mission-control-answer`: reads the inbox, lines up every question waiting, and returns the lines to print. */
  openAll: () => Promise<string>;
  stop: () => void;
}

export function createAnswerDialog(deps: AnswerDialogDeps): AnswerDialog {
  let on = false;
  let directAnswers = false;
  let dashboardUrl: string | null = null;
  let latest: HomeDispatchInbox | null = null;
  let queue: DialogQueue = EMPTY_QUEUE;
  /** The request whose dialog is open now; one at a time. */
  let open: string | null = null;
  let running = false;
  let stopped = false;
  /** Whether this session has said typed answers may be refused, since Direct decision answers last turned off. */
  let directOffSaid = false;

  function setFlags(flags: AnswerDialogFlags): void {
    if (flags.dashboardUrl !== undefined) dashboardUrl = flags.dashboardUrl;
    if (flags.directAnswers !== undefined) {
      directAnswers = flags.directAnswers;
      if (directAnswers) directOffSaid = false;
    }
    if (flags.answerDialog !== undefined && flags.answerDialog !== on) {
      on = flags.answerDialog;
      // Turned off, what was lined up does not open.
      if (!on) queue = EMPTY_QUEUE;
    }
  }

  function read(inbox: HomeDispatchInbox): void {
    if (stopped) return;
    setFlags({
      ...(inbox.answerDialog !== undefined ? { answerDialog: inbox.answerDialog } : {}),
      ...(inbox.directAnswers !== undefined ? { directAnswers: inbox.directAnswers } : {}),
    });
    latest = inbox;
  }

  /** Reads the inbox now. A read that fails keeps the last one, which the daemon's refusal still guards. */
  async function refresh(): Promise<boolean> {
    try {
      const result = await deps.inbox();
      if (result.kind !== "ok") return false;
      read(result.value);
      latest = result.value;
      return true;
    } catch (error) {
      deps.log(`mission-controller answer dialog: reading the inbox failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** The request ids the dialog can ask, oldest first, and a dashboard line for each it cannot. */
  function sorted(inbox: HomeDispatchInbox): { asked: string[]; dashboard: string[] } {
    const asked: string[] = [];
    const dashboard: string[] = [];
    for (const item of waitingItems(inbox)) {
      const route = routeOf(item, dashboardUrl);
      if (route?.kind === "ask") asked.push(route.question.reviewId);
      else if (route) dashboard.push(dashboardLine(route.title, route.link));
    }
    return { asked, dashboard };
  }

  function itemFor(reviewId: string) {
    return latest ? waitingItems(latest).find((item) => item.pending?.reviewId === reviewId) : undefined;
  }

  /** Whether the question still waits, read again now: one answered elsewhere or withdrawn does not. */
  async function stillWaiting(reviewId: string): Promise<boolean> {
    await refresh();
    return itemFor(reviewId) !== undefined;
  }

  async function send(question: DialogQuestion, answer: DialogAnswer): Promise<void> {
    const request: InboxAnswerRequest = { action: "answer", taskId: question.taskId, reviewId: question.reviewId, ...answer };
    try {
      const result = await deps.answer(request);
      if (result.kind === "ok") {
        deps.notify(sentLine(question.worker, result.value.sent));
        deps.answered?.();
      } else if (result.kind === "error" && result.status === 409 && result.message === HOME_DISPATCH_ALREADY_SETTLED) {
        // Another session or the dashboard answered first, after this session last read the inbox.
        deps.notify(settledLine(question.title));
      } else {
        // Nothing was sent: the question stays in the inbox, and the daemon's reason is the line.
        deps.notify(refusalText(result, [question.taskId]));
      }
    } catch (error) {
      deps.log(`mission-controller answer dialog: sending failed: ${error instanceof Error ? error.message : String(error)}`);
      deps.notify("Mission Control could not send that answer. Nothing was sent.");
    }
  }

  /**
   * Asks one question, page by page, and sends what the person chose. A dismissal sends nothing and
   * leaves the question waiting for the next run of the command.
   *
   * A dialog cannot be closed once open, so the question is read again after each page: one answered
   * elsewhere or withdrawn meanwhile sends nothing. A pick is the person's answer and is sent even
   * when the session moved on under the dialog (a `/clear`, a `/resume` or a reload stopped this
   * controller); paging on is not, and ends there.
   */
  async function ask(question: DialogQuestion): Promise<void> {
    let state: PageState = FIRST_PAGE;
    for (;;) {
      const page = pageOf(question, state);
      let raw: string;
      try {
        raw = await deps.ask(page.prompt, askOptionsOf(page));
      } catch (error) {
        // Claude Code rejects a dismissal and a dialog it could not draw alike, so both are a dismissal.
        deps.log(`mission-controller answer dialog: ${question.reviewId} dismissed (${error instanceof Error ? error.message : String(error)})`);
        return;
      }
      const outcome = interpret(question, state, raw);
      if (stopped && outcome.kind !== "send") return;
      if (outcome.kind === "skip") return;
      if (outcome.kind === "dashboard") {
        deps.notify(dashboardLine(question.title, question.link));
        return;
      }
      if (!(await stillWaiting(question.reviewId))) {
        deps.notify(settledLine(question.title));
        return;
      }
      if (outcome.kind === "next") {
        state = outcome.state;
        continue;
      }
      await send(question, outcome.answer);
      return;
    }
  }

  /** Opens one lined-up question, if it still waits and the dialog can ask it. */
  async function present(reviewId: string): Promise<void> {
    if (!(await stillWaiting(reviewId)) || !on || stopped) return;
    const route = routeOf(itemFor(reviewId)!, dashboardUrl);
    // One the dashboard keeps was listed in the command's output instead.
    if (route?.kind !== "ask") return;
    open = reviewId;
    try {
      await ask(route.question);
    } finally {
      open = null;
    }
  }

  /** Opens what is in line, one dialog at a time, until the line is empty. */
  async function pump(): Promise<void> {
    if (running || stopped) return;
    running = true;
    try {
      for (;;) {
        const taken = takeNext(queue);
        queue = taken.queue;
        if (taken.next === null) return;
        await present(taken.next);
      }
    } catch (error) {
      deps.log(`mission-controller answer dialog: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
    }
  }

  return {
    read,
    setFlags,
    enabled: () => on,
    waiting: () => (latest ? sorted(latest).asked.length : 0),
    openAll: async () => {
      const fresh = await refresh();
      if (!fresh && !latest) return NOT_READ;
      if (!on) return PREVIEW_OFF;
      const { asked, dashboard } = sorted(latest!);
      queue = lineUp(queue, asked, open);
      const lines = [openingLine(asked.length, dashboard)];
      // Every question offers the dialog's free-text choice, which only Direct decision answers makes every question take.
      if (asked.length > 0 && !directAnswers && !directOffSaid) {
        directOffSaid = true;
        lines.push(DIRECT_ANSWERS_OFF);
      }
      void pump();
      return lines.join("\n");
    },
    stop: () => {
      stopped = true;
    },
  };
}
