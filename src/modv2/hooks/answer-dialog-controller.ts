import type { HomeDispatchInbox, HomeDispatchReceipt } from "@shared/home-dispatch.ts";
import type { DaemonResult } from "../../mod/client.ts";
import { refusalText } from "../../mod/pane/controller.ts";
import {
  DIRECT_ANSWERS_OFF,
  FIRST_PAGE,
  NOT_READ_YET,
  askOptionsOf,
  dashboardLine,
  interpret,
  openingLine,
  pageOf,
  routeOf,
  sentLine,
  waitingItems,
  type DialogAnswer,
  type DialogQuestion,
  type PageState,
} from "./answer-dialog-model.ts";
import { EMPTY_QUEUE, markOffered, offerAll, offerFresh, takeNext, type DialogQueue, type QueuedQuestion } from "./answer-dialog-queue.ts";
import type { InboxAnswerRequest } from "./inbox-controller.ts";

/**
 * The answer dialog's one stateful piece: it reads every inbox the poller reads, opens Claude Code's
 * own question dialog for a question newly waiting, one at a time, pages a question with many
 * options, and sends the answer the person gives. Everything it does to the outside world is
 * injected, so a test drives it with fakes; `answer-dialog.ts` wires these to `$`.
 *
 * It opens nothing unless the Answer in Claude Code preview is on, and opens nothing by itself while
 * Direct decision answers is off: the dialog always offers Other, and only that flag makes every
 * question take the words typed there. The daemon's refusal is the safety net either way.
 */
export interface AnswerDialogDeps {
  /** `$.ui.ask`: resolves to the label picked (comma-joined for several) or the text typed; rejects when dismissed. */
  ask: (question: string, options: { options: string[]; header: string; multiSelect?: true }) => Promise<string>;
  /** `POST /dispatch/answers`, through the same client the inbox pane answers with. */
  answer: (request: InboxAnswerRequest) => Promise<DaemonResult<HomeDispatchReceipt>>;
  /** One status line for the person: what was sent, or why nothing was. */
  notify: (text: string) => void;
  /** The prompt box's draft as it stands now; `""` where there is none. */
  draft: () => Promise<string>;
  after: (ms: number, fn: () => void) => { cancel: () => void };
  /** An answer was accepted: read the inbox again so every surface shows the worker moving on. */
  answered?: () => void;
  log: (line: string) => void;
}

export interface AnswerDialogFlags {
  /** The Answer in Claude Code preview, read from a registration or an inbox. */
  answerDialog?: boolean;
  /** Direct decision answers, its prerequisite. */
  directAnswers?: boolean;
  /** Where the dashboard is, from a registration. */
  dashboardUrl?: string;
}

export interface AnswerDialog {
  /** Every inbox the poller reads, with the flags it carries. */
  read: (inbox: HomeDispatchInbox) => void;
  /** The flags as a registration answered them. */
  setFlags: (flags: AnswerDialogFlags) => void;
  /** Whether the preview is on, as last read. */
  enabled: () => boolean;
  /** `/mission-control-answer`: queues every question waiting now and returns the line to print. */
  openAll: () => string;
  stop: () => void;
}

/**
 * How long the prompt's draft must stay the same before a question opens by itself, so keys the
 * person is typing never land in a dialog that appeared under them (R9). The command does not wait.
 */
export const TYPING_IDLE_MS = 2_000;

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
  /** Whether this session has said Direct decision answers is off since it last was. */
  let directOffSaid = false;
  let timer: { cancel: () => void } | null = null;

  function setFlags(flags: AnswerDialogFlags): void {
    if (flags.dashboardUrl !== undefined) dashboardUrl = flags.dashboardUrl;
    if (flags.directAnswers !== undefined) {
      directAnswers = flags.directAnswers;
      if (directAnswers) directOffSaid = false;
    }
    if (flags.answerDialog !== undefined && flags.answerDialog !== on) {
      on = flags.answerDialog;
      // Turned off, everything offered is forgotten, so turning it on again opens only what is new.
      if (!on) queue = EMPTY_QUEUE;
    }
  }

  const waitingIds = (inbox: HomeDispatchInbox): string[] => waitingItems(inbox).map((item) => item.pending!.reviewId);

  function itemFor(reviewId: string) {
    return latest ? waitingItems(latest).find((item) => item.pending?.reviewId === reviewId) : undefined;
  }

  const stillWaiting = (reviewId: string): boolean => on && !stopped && itemFor(reviewId) !== undefined;

  function wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      timer = deps.after(ms, () => {
        timer = null;
        resolve();
      });
    });
  }

  /** Waits until the person is not typing: an empty draft, or one that did not change for `TYPING_IDLE_MS`. */
  async function quietPrompt(): Promise<void> {
    for (;;) {
      const before = await deps.draft().catch(() => "");
      if (before === "" || stopped) return;
      await wait(TYPING_IDLE_MS);
      if (stopped) return;
      const after = await deps.draft().catch(() => "");
      if (after === before) return;
    }
  }

  async function send(question: DialogQuestion, answer: DialogAnswer): Promise<void> {
    const request: InboxAnswerRequest = { action: "answer", taskId: question.taskId, reviewId: question.reviewId, ...answer };
    try {
      const result = await deps.answer(request);
      if (result.kind === "ok") {
        deps.notify(sentLine(question.worker, result.value.sent));
        deps.answered?.();
      } else {
        // Nothing was sent: the question stays in the inbox, and the daemon's reason is the line.
        deps.notify(refusalText(result, [question.taskId]));
      }
    } catch (error) {
      deps.log(`mission-controller answer dialog: sending failed: ${error instanceof Error ? error.message : String(error)}`);
      deps.notify("Mission Control could not send that answer. Nothing was sent.");
    }
  }

  /** Asks one question, page by page, and sends what the person chose. A dismissal sends nothing. */
  async function ask(question: DialogQuestion): Promise<void> {
    let state: PageState = FIRST_PAGE;
    for (;;) {
      const page = pageOf(question, state);
      let raw: string;
      try {
        raw = await deps.ask(page.prompt, askOptionsOf(page));
      } catch (error) {
        deps.log(`mission-controller answer dialog: ${question.reviewId} dismissed (${error instanceof Error ? error.message : String(error)})`);
        return;
      }
      if (stopped) return;
      const outcome = interpret(question, state, raw);
      switch (outcome.kind) {
        case "next":
          state = outcome.state;
          continue;
        case "skip":
          return;
        case "dashboard":
          deps.notify(dashboardLine(question.title, question.link));
          return;
        case "send":
          await send(question, outcome.answer);
          return;
      }
    }
  }

  async function present(entry: QueuedQuestion): Promise<void> {
    const item = itemFor(entry.reviewId);
    if (!item) return;
    const route = routeOf(item, dashboardUrl);
    if (!route) return;
    if (route.kind === "dashboard") {
      deps.notify(dashboardLine(route.title, route.link));
      return;
    }
    if (entry.by === "poll") await quietPrompt();
    // Answered elsewhere, or the preview turned off, while the person was typing.
    if (!stillWaiting(entry.reviewId)) return;
    open = entry.reviewId;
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
        const taken = takeNext(queue, stillWaiting);
        queue = taken.queue;
        if (!taken.next) return;
        await present(taken.next);
      }
    } catch (error) {
      deps.log(`mission-controller answer dialog: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
    }
  }

  return {
    read: (inbox) => {
      if (stopped) return;
      setFlags({
        ...(inbox.answerDialog !== undefined ? { answerDialog: inbox.answerDialog } : {}),
        ...(inbox.directAnswers !== undefined ? { directAnswers: inbox.directAnswers } : {}),
      });
      latest = inbox;
      if (!on) return;
      const ids = waitingIds(inbox);
      if (!directAnswers) {
        // A question that would have opened is said once to be held, and counted as offered.
        const wouldOpen = queue.seeded && offerFresh(queue, ids).waiting.length > queue.waiting.length;
        if (wouldOpen && !directOffSaid) {
          directOffSaid = true;
          deps.notify(DIRECT_ANSWERS_OFF);
        }
        queue = markOffered(queue, ids);
        return;
      }
      queue = offerFresh(queue, ids);
      void pump();
    },
    setFlags,
    enabled: () => on,
    openAll: () => {
      if (!latest) return NOT_READ_YET;
      const asked: string[] = [];
      const dashboard: string[] = [];
      for (const item of waitingItems(latest)) {
        const route = routeOf(item, dashboardUrl);
        if (route?.kind === "ask") asked.push(route.question.reviewId);
        else if (route) dashboard.push(dashboardLine(route.title, route.link));
      }
      queue = offerAll(queue, asked, open);
      void pump();
      return openingLine(asked.length, dashboard);
    },
    stop: () => {
      stopped = true;
      timer?.cancel();
      timer = null;
    },
  };
}
