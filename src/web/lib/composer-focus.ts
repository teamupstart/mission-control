import { useEffect, useRef } from "react";

/**
 * "Put the cursor in this session's message box", asked from outside the session's view.
 *
 * The asker is a review answered with "Chat about it": the question moved to the
 * conversation, so the next thing the operator does is type in it. But the review is answered
 * in a modal or the attention inbox, which own no composer, and the session's detail view may
 * not even be mounted yet - selecting the session is what mounts it. So a request is parked
 * here by session id and taken by whichever detail view shows that session, now or once it
 * mounts.
 *
 * A request expires quickly. It answers one click; a detail view that mounts minutes later
 * for some unrelated reason must not steal focus on that click's behalf.
 *
 * A voice focus also needs to know whether the caret really landed: a disabled box takes no
 * focus, and the view reports that through the request's `report`. Callers that pass none are
 * unaffected.
 */

const TTL_MS = 3_000;

/** What the view that took a request found: the box holds the caret, or it could not take it. */
export type ComposerFocusOutcome = { result: "focused" } | { result: "box-unavailable"; reason: string };
export type ComposerFocusReport = (outcome: ComposerFocusOutcome) => void;

const pending = new Map<string, { expires: number; report?: ComposerFocusReport }>();
const listeners = new Map<string, Set<() => void>>();
const anyListeners = new Set<(sessionId: string) => void>();

export function requestComposerFocus(sessionId: string, now: number = Date.now(), report?: ComposerFocusReport): void {
  pending.set(sessionId, { expires: now + TTL_MS, ...(report && { report }) });
  for (const listener of anyListeners) listener(sessionId);
  for (const listener of listeners.get(sessionId) ?? []) listener();
}

/** Hear of every request, whichever session it is for. It is left for the view that takes it. */
export function subscribeAnyComposerFocus(listener: (sessionId: string) => void): () => void {
  anyListeners.add(listener);
  return () => { anyListeners.delete(listener); };
}

/**
 * Take the parked request for `sessionId`, if one is still live. Taking clears it, so one
 * request focuses one view once. Returns the request's `report`, or `true` when it has none.
 */
export function takeComposerFocus(sessionId: string, now: number = Date.now()): ComposerFocusReport | boolean {
  const request = pending.get(sessionId);
  if (request === undefined) return false;
  pending.delete(sessionId);
  if (request.expires <= now) return false;
  return request.report ?? true;
}

export function subscribeComposerFocus(sessionId: string, listener: () => void): () => void {
  let set = listeners.get(sessionId);
  if (!set) listeners.set(sessionId, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0 && listeners.get(sessionId) === set) listeners.delete(sessionId);
  };
}

/**
 * Focus this view's message box whenever a request for its session arrives, including one
 * parked before it mounted. `focus` reports whether it found a box to focus, and passes
 * `report`, when the request has one, to whatever finally focuses the box.
 */
export function useComposerFocusRequest(sessionId: string, focus: (report?: ComposerFocusReport) => boolean): void {
  const focusRef = useRef(focus);
  focusRef.current = focus;
  useEffect(() => {
    const take = () => {
      const taken = takeComposerFocus(sessionId);
      if (!taken) return;
      const report = typeof taken === "function" ? taken : undefined;
      // A frame later, so the modal or inbox that asked has finished unmounting and nothing
      // it owned is left to take focus back. A hidden page runs no frames, so it takes a task.
      const later = document.hidden ? (run: () => void) => setTimeout(run, 0) : requestAnimationFrame;
      later(() => focusRef.current(report));
    };
    take();
    return subscribeComposerFocus(sessionId, take);
  }, [sessionId]);
}
