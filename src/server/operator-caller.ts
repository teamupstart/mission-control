import type { Context } from "hono";
import { OPERATION_ACTOR_HEADER } from "@shared/telemetry-ingress.ts";
import type { ReviewActor } from "@shared/types.ts";
import { checkToken } from "./auth.ts";
import { isOperatorDashboardRequest, sessionControlActor, sessionControlCallerRefusal } from "./session-control.ts";

/**
 * Who is asking to act on a question or an intent: the operator, a session acting through session
 * control, or null for a caller that is neither. "Human" is never the default. It is granted only
 * when the request carries none of the marks of an agent - the machine token, a signed agent
 * credential, an agent-labelled operation, a page from another origin - which is the same test
 * that guards the operator's session-control grant (`sessionControlCallerRefusal`).
 */
export function reviewOperatorActor(c: Context): ReviewActor | null {
  return sessionControlActor(c.req.raw) ?? (sessionControlCallerRefusal(c) === null ? "human" : null);
}

/**
 * The operator test for an intent operation's `/api` door (docs/plans/editable-intent, contract
 * C9): `reviewOperatorActor` answers `human`, and the request is not one of Foreman's, which labels
 * its own operations. `mctl` carries the harness token, fails this, and has its own door.
 */
export function isIntentOperator(c: Context): boolean {
  return reviewOperatorActor(c) === "human" && c.req.header(OPERATION_ACTOR_HEADER) !== "foreman";
}

/**
 * Whether the request is the Foreman worker's own (docs/plans/editable-intent, contract C9): it
 * labels its operations `foreman` and carries none of an agent's marks. Foreman's mismatch read and
 * filing accept only this caller.
 */
export function isForemanCaller(c: Context): boolean {
  return reviewOperatorActor(c) === "human" && c.req.header(OPERATION_ACTOR_HEADER) === "foreman";
}

/** The sentence a caller hears when it posts an operator answer without being the dashboard. */
export const DASHBOARD_ONLY_ANSWER = "Only the Mission Control dashboard can answer this card.";
/** The sentence a caller hears when it posts a Foreman answer without the machine token. */
export const FOREMAN_ANSWER_NEEDS_TOKEN = "Only Foreman can answer this card as Foreman.";

/**
 * Why `POST /api/reviews/:id/resolve` refuses to record this caller's answer, or null when it may
 * (docs/plans/remote-control-sdk-sessions, section 8.3). Every action counts: a dismissal records
 * who settled the card as surely as an answer does.
 *
 * - `human`: the operator's dashboard (`isOperatorDashboardRequest`) or an answer the voice
 *   router has already bound to this card (`nativeVoice`). A session's shell, a bare curl and a
 *   token-carrying tool are refused.
 * - `foreman`: the machine token, which the Foreman worker sends on this request.
 * - Any other actor passes: `session:<id>` is set only by the verified session-control endpoint,
 *   after its own grant check, and never from the request body.
 *
 * A context check for `human`, not authentication: a local process that forges a same-origin
 * browser request passes, as `docs/security.md` records.
 */
export function reviewResolveRefusal(c: Context, by: ReviewActor, nativeVoice: boolean): string | null {
  if (by === "human") return isOperatorDashboardRequest(c) || nativeVoice ? null : DASHBOARD_ONLY_ANSWER;
  if (by === "foreman") return checkToken(c.req.header("x-harness-token")) ? null : FOREMAN_ANSWER_NEEDS_TOKEN;
  return null;
}
