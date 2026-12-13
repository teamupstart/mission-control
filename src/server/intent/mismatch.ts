import { isOutstandingReview } from "@shared/async-input.ts";
import { EDITABLE_INTENT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { resolvedSessionIntent, sessionIntentMatches } from "@shared/goal.ts";
import type { IntentMismatchRead, IntentMismatchState } from "@shared/intent.ts";
import type { FileIntentMismatch } from "@shared/protocol.ts";
import type { ReviewItem } from "@shared/types.ts";
import { loadForemanIntentProposal } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import type { ReviewManager } from "../reviews.ts";
import { fileIntentProposal, openIntentProposal } from "./proposals.ts";

/**
 * Foreman's mismatch card (docs/plans/editable-intent, plan section 4c; phase 4).
 *
 * The Foreman worker never opens SQLite, so it learns an episode's mismatch state and files its card
 * through the two routes these functions answer. At most one Foreman card is filed per intent
 * episode (the unique index on `intent_proposals`), and none while any intent card is open for the
 * conversation. The episode key is `intent:<objectiveVersion>:<promptRevision>`, so a new version or
 * a newly accepted instruction is a new episode, and Foreman may ask again there.
 */

export type IntentMismatchLookup =
  | { kind: "ok"; read: IntentMismatchRead }
  | { kind: "refused"; status: 403 | 404 | 409; error: string };

export const INTENT_MISMATCH_ERRORS = {
  noSession: "No such session.",
  notInvited: "Foreman is not invited into this session.",
  noEpisode: "This session has no resolved intent, so it has no intent episode.",
  stale: "The intent changed since Foreman judged it.",
  exists: "Foreman already asked about this intent episode, or an intent card is open.",
} as const;

/** The state of one episode, given its conversation (see `IntentMismatchState`). */
function episodeState(registry: Registry, noteKey: string, episodeKey: string): Omit<IntentMismatchRead, "episodeKey"> {
  if (openIntentProposal(registry, noteKey)) return { state: "open", answeredAt: null };
  const card = loadForemanIntentProposal(noteKey, episodeKey);
  if (!card) return { state: "none", answeredAt: null };
  // An open Foreman card that is not active (stale, or the preview was off when it was read) and a
  // review settled without an outcome both read as closed: the episode's question was asked.
  const state: IntentMismatchState = card.outcome === "kept" ? "kept" : "closed";
  const settledReview = card.reviewStatus !== null && !isOutstandingReview({ status: card.reviewStatus as ReviewItem["status"] });
  return { state, answeredAt: card.answeredAt ?? (settledReview ? card.createdAt : null) };
}

/**
 * `GET /api/sessions/:id/intent/mismatch`: the Goal's current episode and its mismatch state. A
 * session with no resolved intent has no episode (409).
 */
export function readIntentMismatch(registry: Registry, sessionId: string): IntentMismatchLookup {
  const session = registry.getSession(sessionId);
  if (!session) return { kind: "refused", status: 404, error: INTENT_MISMATCH_ERRORS.noSession };
  if (session.foremanInvite === null) return { kind: "refused", status: 403, error: INTENT_MISMATCH_ERRORS.notInvited };
  const intent = resolvedSessionIntent(registry.getGoal(sessionId));
  if (!intent) return { kind: "refused", status: 409, error: INTENT_MISMATCH_ERRORS.noEpisode };
  return { kind: "ok", read: { episodeKey: intent.episodeKey, ...episodeState(registry, noteKeyFor(session), intent.episodeKey) } };
}

export type IntentMismatchFiling =
  | { kind: "filed"; reviewId: string }
  | { kind: "refused"; status: 403 | 404 | 409; error: string; state?: IntentMismatchState };

/**
 * `POST /api/sessions/:id/intent/mismatch`: file Foreman's card for the episode it judged. Refused
 * when that intent is no longer the Goal's, and when the episode's state is anything but `none`.
 * The stop-asking grant does not apply: a Foreman card always asks (plan D7).
 */
export function fileIntentMismatch(registry: Registry, reviews: ReviewManager, sessionId: string, body: FileIntentMismatch,
  now = Date.now()): IntentMismatchFiling {
  if (!featureEnabled(EDITABLE_INTENT_FLAG_ID)) return { kind: "refused", status: 404, error: "The editable intent preview is off." };
  const lookup = readIntentMismatch(registry, sessionId);
  if (lookup.kind === "refused") {
    return lookup.status === 409 ? { kind: "refused", status: 409, error: INTENT_MISMATCH_ERRORS.stale } : lookup;
  }
  if (!sessionIntentMatches(registry.getGoal(sessionId), body.expectedIntent)) {
    return { kind: "refused", status: 409, error: INTENT_MISMATCH_ERRORS.stale };
  }
  if (lookup.read.state !== "none") return { kind: "refused", status: 409, error: INTENT_MISMATCH_ERRORS.exists, state: lookup.read.state };
  let filing: ReturnType<typeof fileIntentProposal>;
  try {
    filing = fileIntentProposal(registry, reviews, {
      sessionId,
      source: "foreman",
      proposed: body.proposedIntent,
      instruction: body.reason,
      objectiveVersion: body.expectedIntent.objectiveVersion,
      episodeKey: body.expectedIntent.episodeKey,
      mismatchTrigger: body.trigger,
      gaps: body.gaps,
    }, now);
  } catch (error) {
    // The unique index: another filing for this episode committed first.
    if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
      const again = readIntentMismatch(registry, sessionId);
      return { kind: "refused", status: 409, error: INTENT_MISMATCH_ERRORS.exists, ...(again.kind === "ok" ? { state: again.read.state } : {}) };
    }
    throw error;
  }
  if (filing.kind === "refused") return { kind: "refused", status: 409, error: filing.reason };
  return { kind: "filed", reviewId: filing.reviewId };
}
