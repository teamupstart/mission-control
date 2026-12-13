import type { Context } from "hono";
import { OPERATION_ACTOR_HEADER } from "@shared/telemetry-ingress.ts";
import type { ReviewActor } from "@shared/types.ts";
import { sessionControlActor, sessionControlCallerRefusal } from "./session-control.ts";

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
