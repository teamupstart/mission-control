// Who sent a request, as the live achievements ask it at their HTTP hook points.
//
// Option B keeps "you did it" to what a record or request already says about who acted, and adds
// no actor stamp anywhere. A request is the operator's when it carries none of the marks of an
// agent (the test that guards the operator's session-control grant), is not a session driving
// another through session control, did not arrive on an `/mcp/*` route, and is not one Foreman
// declared as its own (`resolveOperationContext`; Foreman's client sends those headers on every
// call it makes to the daemon).

import type { Context } from "hono";
import { resolveOperationContext } from "@shared/telemetry-ingress.ts";
import { sessionControlActor, sessionControlCallerRefusal } from "../session-control.ts";

/** Whether Foreman declared this request as its own operation. */
export function foremanDeclaredRequest(c: Context): boolean {
  return resolveOperationContext(c.req.raw.headers).actor.kind === "foreman";
}

/** Whether this request is the operator acting in the dashboard (or by voice through it). */
export function achievementOperatorRequest(c: Context): boolean {
  if (c.req.path.startsWith("/mcp/")) return false;
  if (sessionControlCallerRefusal(c) !== null) return false;
  if (sessionControlActor(c.req.raw)) return false;
  return !foremanDeclaredRequest(c);
}
