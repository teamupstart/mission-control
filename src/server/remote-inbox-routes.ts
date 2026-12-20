import type { Context, Hono } from "hono";

import { RemoteInboxAnswerSchema, RemoteInboxListSchema } from "@shared/protocol.ts";
import { parseBody } from "./http-body.ts";
import type { Registry } from "./registry.ts";
import type { RemoteInbox } from "./remote-inbox.ts";

export interface RemoteInboxRouteDeps {
  registry: Registry;
  inbox: RemoteInbox;
  /** The MCP review channel's token guard (`authed` in `routes.ts`). */
  authed: (c: Context) => boolean;
}

/**
 * The phone inbox's routes, called only by the Mission MCP child's `remote_inbox_list` and
 * `remote_inbox_answer` (Phase 5 of docs/plans/remote-control-sdk-sessions). Token-guarded like the
 * MCP review channel, and the caller is the session its MCP child names, found the way
 * `createMcpReview` finds it. A refusal is `{ error }` with one sentence the agent can relay.
 *
 * Never `POST /api/reviews/:id/resolve`: that route takes a human answer only from the dashboard
 * (Phase 2), and this one only under the acceptance rule in `RemoteInbox`.
 */
export function registerRemoteInboxRoutes(app: Hono, deps: RemoteInboxRouteDeps): void {
  const { registry, inbox, authed } = deps;

  app.post("/mcp/remote-inbox/list", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, RemoteInboxListSchema);
    if (!parsed.ok) return parsed.res;
    const session = registry.findSessionByEnv(parsed.data.env, parsed.data.sessionId, parsed.data.cwd);
    if (!session) return c.json({ error: "no matching session" }, 404);
    const listed = inbox.list(session);
    if ("refusal" in listed) return c.json({ error: listed.refusal }, listed.status);
    return c.json(listed);
  });

  app.post("/mcp/remote-inbox/answer", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    const parsed = await parseBody(c, RemoteInboxAnswerSchema);
    if (!parsed.ok) return parsed.res;
    const session = registry.findSessionByEnv(parsed.data.env, parsed.data.sessionId, parsed.data.cwd);
    if (!session) return c.json({ error: "no matching session" }, 404);
    const answered = inbox.answer(session, parsed.data);
    if ("refusal" in answered) return c.json({ error: answered.refusal }, answered.status);
    return c.json({ id: answered.review.id, status: answered.review.status, text: answered.text });
  });
}
