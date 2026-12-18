/**
 * Which waiting questions the dialog has offered this session, and which wait their turn. Pure and
 * immutable, so the rules are tested without the engine; `answer-dialog-controller.ts` holds one.
 *
 * - The first read seeds `offered` with what is already waiting, so starting a session (or turning
 *   the preview on) opens nothing by itself: `/mission-control-answer` opens those. This is the rule
 *   the inbox pane keeps for opening itself (`freshAsks`).
 * - A request (`reviewId`) is offered once per session. Dismissing it leaves it in the inbox, and
 *   only the command opens it again.
 * - One dialog at a time, oldest first: the rest wait in `waiting`, in the order they arrived.
 */

/** Why a question is in line: a read found it new, or the person asked with the command. */
export type QueuedBy = "poll" | "command";

export interface QueuedQuestion {
  reviewId: string;
  by: QueuedBy;
}

export interface DialogQueue {
  /** False until the first read, which offers nothing and records what was already waiting. */
  seeded: boolean;
  /** Every request offered this session, opened or pointed at the dashboard. */
  offered: ReadonlySet<string>;
  /** Waiting their turn, oldest first. */
  waiting: readonly QueuedQuestion[];
}

export const EMPTY_QUEUE: DialogQueue = { seeded: false, offered: new Set(), waiting: [] };

/**
 * After a read that found `waiting` (request ids, oldest first): what is new joins the line, once.
 * On the first read nothing joins; everything already waiting counts as offered.
 */
export function offerFresh(queue: DialogQueue, waiting: readonly string[]): DialogQueue {
  if (!queue.seeded) return { seeded: true, offered: new Set([...queue.offered, ...waiting]), waiting: queue.waiting };
  const fresh = waiting.filter((reviewId) => !queue.offered.has(reviewId));
  if (fresh.length === 0) return queue;
  return {
    seeded: true,
    offered: new Set([...queue.offered, ...fresh]),
    waiting: [...queue.waiting, ...fresh.map((reviewId) => ({ reviewId, by: "poll" as const }))],
  };
}

/**
 * Records `waiting` as offered without opening any: what a read does while the dialog may not open
 * by itself (Direct decision answers off), so turning it on later does not open them all at once.
 */
export function markOffered(queue: DialogQueue, waiting: readonly string[]): DialogQueue {
  return { ...queue, seeded: true, offered: new Set([...queue.offered, ...waiting]) };
}

/**
 * `/mission-control-answer`: every request waiting now, dismissed ones too, joins the line in the
 * order given, less the one open (`open`) and any already in line. Ones in line keep their place.
 */
export function offerAll(queue: DialogQueue, waiting: readonly string[], open: string | null): DialogQueue {
  const lined = new Set(queue.waiting.map((entry) => entry.reviewId));
  const joining = waiting.filter((reviewId) => reviewId !== open && !lined.has(reviewId));
  return {
    seeded: true,
    offered: new Set([...queue.offered, ...waiting]),
    waiting: [...queue.waiting, ...joining.map((reviewId) => ({ reviewId, by: "command" as const }))],
  };
}

/**
 * The next question to open, the first in line still waiting (`stillWaiting`), and the line without
 * it and without those answered or withdrawn meanwhile. Null when none is left.
 */
export function takeNext(queue: DialogQueue, stillWaiting: (reviewId: string) => boolean): { next: QueuedQuestion | null; queue: DialogQueue } {
  const live = queue.waiting.filter((entry) => stillWaiting(entry.reviewId));
  const [next, ...rest] = live;
  return { next: next ?? null, queue: { ...queue, waiting: rest } };
}
