/**
 * The questions `/mission-control-answer` has lined up, oldest first. Pure and immutable, so the
 * rules are tested without the engine; `answer-dialog-controller.ts` holds one.
 *
 * - The dialog opens only from the command, never from a poll. Each run lines up every question
 *   waiting then, dismissed ones too, so Esc leaves a question waiting for the next run.
 * - One dialog at a time, oldest first: the rest wait in line, in the order they joined.
 */

/** Waiting their turn, oldest first, by request id (`reviewId`). */
export type DialogQueue = readonly string[];

export const EMPTY_QUEUE: DialogQueue = [];

/**
 * A run of the command: every request in `waiting` (oldest first) joins the line, less the one
 * whose dialog is open (`open`) and any already in line, which keep their place.
 */
export function lineUp(queue: DialogQueue, waiting: readonly string[], open: string | null): DialogQueue {
  const lined = new Set(queue);
  const joining = waiting.filter((reviewId) => reviewId !== open && !lined.has(reviewId));
  return joining.length === 0 ? queue : [...queue, ...joining];
}

/** The first in line, and the line without it. Null when the line is empty. */
export function takeNext(queue: DialogQueue): { next: string | null; queue: DialogQueue } {
  const [next, ...rest] = queue;
  return { next: next ?? null, queue: rest };
}
