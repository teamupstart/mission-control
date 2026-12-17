import type { Context } from "hono";
import { SCOUT_SUBMISSION_CREDENTIAL_HEADER } from "@shared/harness-runtime.mjs";
import { OPERATION_ACTOR_HEADER } from "@shared/telemetry-ingress.ts";

/**
 * Whether this HTTP request comes from a non-operator caller (an agent using the machine token,
 * a signed agent credential, or an agent/Foreman-attributed request).
 *
 * Returns a refusal message when the caller may not act for the operator, or null when the
 * request is allowed. Routes supply their own endpoint-specific message or response status.
 */
export function operatorRefusal(
  c: Context,
  message = "Only the operator can perform this action",
): string | null {
  const actor = c.req.header(OPERATION_ACTOR_HEADER);
  if (
    c.req.header("x-harness-token")
    || c.req.header(SCOUT_SUBMISSION_CREDENTIAL_HEADER)
    || actor === "agent"
    || actor === "foreman"
  ) {
    return message;
  }
  return null;
}
