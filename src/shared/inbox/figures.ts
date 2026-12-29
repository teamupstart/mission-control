// The inbox's figures and the Board's column counts, derived from the one inbox fold and the one
// Board ordering. Today the Board header reads its column count through `boardColumnCount` (in
// `columns.ts`), the rule `boardColumnCounts` here applies to every column. The title bar, the
// Needs you header's per-session dots and the desktop tray are their planned consumers
// (docs/plans/inbox-title-bar/), not yet wired.
//
// Browser-safe and React-free, so the daemon can compute the same numbers from the same code.

import type { Session } from "../types.ts";
import {
  blockedDrawingOf,
  boardColumnCount,
  orderBoard,
  type BoardColumnCount,
  type BoardOrderInputs,
  type FleetColumnId,
} from "./columns.ts";
import type { AttentionFold } from "./fold.ts";
import { questionWait } from "./questions.ts";
import type { Tone } from "./tone.ts";

/** One session's share of the counted asks: the input the planned Needs you header dots read. */
export interface SessionAsks {
  /** This session's blocking asks, as `InboxFigures.blocking` defines them. */
  blocking: number;
  /** This session's message-mode questions its agent is still working past. */
  stillWorking: number;
}

export interface InboxFigures {
  /**
   * One per counted action: the `total` of the fold the caller built. Every question and plan
   * form counts 1, and every other non-report row counts 1.
   */
  asks: number;
  /**
   * `asks - stillWorking`: every counted ask except the message-mode questions whose agent is
   * still working past them. So it includes a question its agent waits on inside its tool call
   * and a filed plan form, even while that session is confirmed working, a message-mode question
   * whose agent has stopped, and every ask that is not a question.
   */
  blocking: number;
  /** Questions whose agent keeps working past them (`questionWait` reads `working`). */
  stillWorking: number;
  /** Agent reports waiting to be read: the fold's `toRead`. Never part of `asks`. */
  unreadReports: number;
  /**
   * Snoozed asks, which `asks` never counts: the snoozed questions the caller passes, plus the
   * Stuck rows, workflow runs and system alerts a snooze is holding back, which the fold lists
   * only while their category is on.
   */
  snoozed: number;
  /**
   * The asks each session holds, by session id. Only sessions holding at least one ask are
   * present. A row with no session of its own (an ensemble gate, a system alert) is in `asks`
   * and in no session's share. A pipeline lifecycle row is in the share of every session of its
   * task, so the shares are a per-session reading, not a partition of `asks`.
   */
  bySession: ReadonlyMap<string, SessionAsks>;
}

export interface InboxFiguresOptions {
  /** How many questions are snoozed, reported as `snoozed`. */
  snoozedQuestions?: number;
}

/**
 * The inbox's figures from a fold the caller already built. `asks` is that fold's `total`, so
 * whatever the fold left out (a dismissal, a category that is off) is left out here too, and
 * `blocking + stillWorking === asks` always holds. Everything else is read from the fold's rows as
 * the fold resolved them: a question row's `residentPaused` and a pipeline row's `sessionIds`, so
 * no caller can hand the figures a different fleet or pause than the fold was built from.
 */
export function inboxFigures(fold: AttentionFold, options: InboxFiguresOptions = {}): InboxFigures {
  const bySession = new Map<string, SessionAsks>();
  const add = (sessionId: string, working: boolean) => {
    const share = bySession.get(sessionId) ?? { blocking: 0, stillWorking: 0 };
    if (working) share.stillWorking += 1;
    else share.blocking += 1;
    bySession.set(sessionId, share);
  };
  let stillWorking = 0;
  for (const item of fold.items) {
    switch (item.kind) {
      case "session_reviews": {
        // The pause the fold ordered this row by, so a question reads here as it was ordered.
        const agent = { ...item.session, residentPaused: item.residentPaused };
        for (const review of item.reviews) {
          const working = questionWait(review, agent) === "working";
          if (working) stillWorking += 1;
          add(item.session.id, working);
        }
        break;
      }
      case "workflow_run":
      case "session_control_request":
      case "session_dialog":
      case "session_blocked":
      case "session_stuck":
      case "session_context":
        add(item.session.id, false);
        break;
      case "pipeline_commission":
        for (const sessionId of item.sessionIds) add(sessionId, false);
        break;
      case "authoring_card":
        // Counted in `asks` and `blocking`, and in no session's share: its requester is settling or gone.
        break;
      case "ensemble_decision":
      case "pipeline_halt":
      case "parked_finalization":
      case "worktree_cleanup":
      case "system_alert":
      case "launch_failure":
      case "voice_replies":
      case "agent_reports":
        break;
    }
  }
  return {
    asks: fold.total,
    blocking: fold.total - stillWorking,
    stillWorking,
    unreadReports: fold.toRead,
    snoozed: (options.snoozedQuestions ?? 0) + (fold.snoozedStuck?.length ?? 0) + (fold.snoozedWorkflowRuns?.length ?? 0)
      + (fold.snoozedSystemAlerts?.length ?? 0),
    bySession,
  };
}

/** The title bar's session bubbles under the preview, exact to the Board's columns. */
export interface TitleBarBubbles {
  /** The Needs you column's own session cards: its header pill, never its Blocked lane. */
  needYou: number;
  /** The Working column's session cards, frozen sessions included. */
  working: number;
  /** The sessions `needYou` counts, for the tooltip's causes. */
  needYouIds: readonly string[];
}

/**
 * The `need you` and `working` bubbles, from the Board's own column assignment over `sessions`.
 * The caller passes the whole fleet, unfiltered and with drawer residents in it, so the bubbles
 * are whole-fleet counts whatever the Board is filtered to. Equal to `boardColumnCounts`' Needs
 * you and Working session counts for the same input, by the same `boardColumnCount` rule.
 */
export function titleBarBubbles(sessions: readonly Session[], inputs: BoardOrderInputs = {}): TitleBarBubbles {
  const order = orderBoard(sessions, inputs);
  const needs = order.columns.find((column) => column.id === "attention");
  const working = order.columns.find((column) => column.id === "working");
  const needYouIds = !needs
    ? []
    : (blockedDrawingOf(needs, order.blockedPlacement) === "lane" ? needs.group!.sessions : needs.sessions).map((s) => s.id);
  return {
    needYou: needs ? boardColumnCount(needs, order.blockedPlacement).sessions : 0,
    working: working ? boardColumnCount(working, order.blockedPlacement).sessions : 0,
    needYouIds,
  };
}

/** Count each visible workflow once, replacing the first amber session it represents. */
export function workflowNeedYou(fold: AttentionFold, sessionIds: readonly string[]): number {
  const remaining = new Set(sessionIds);
  let runs = 0;
  for (const item of fold.items) {
    if (item.kind !== "workflow_run") continue;
    remaining.delete(item.session.id);
    runs++;
  }
  return remaining.size + runs;
}

/** Every tone column, and the Blocked column when the placement gives it a column of its own. */
export type BoardColumnCounts = Record<Tone, BoardColumnCount> & { blocked?: BoardColumnCount };

/**
 * Each Board column's counts over `sessions`, placed exactly as the Board places them
 * (`orderSessions`). The caller decides which sessions to pass: the whole placed fleet gives
 * whole-fleet counts whatever the Board is filtered to. `sessions + blockedLane` is always the
 * column's length in the order.
 */
export function boardColumnCounts(
  sessions: readonly Session[],
  orderInputs: BoardOrderInputs = {},
): BoardColumnCounts {
  const order = orderBoard(sessions, orderInputs);
  const counts: Partial<Record<FleetColumnId, BoardColumnCount>> = {};
  for (const column of order.columns) counts[column.id] = boardColumnCount(column, order.blockedPlacement);
  // `orderSessions` returns a column for every tone, empty ones included (`groupByTone`), so
  // every tone key is set above.
  return counts as BoardColumnCounts;
}
