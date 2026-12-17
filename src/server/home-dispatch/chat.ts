import type { Context, Handler, Hono } from "hono";
import {
  HOME_DISPATCH_SEND_MAX_CHARS,
  HomeDispatchSendRequestSchema,
  HomeDispatchTranscriptQuerySchema,
  type HomeDispatchTranscript,
} from "@shared/home-dispatch.ts";
import type { Session, Task, TranscriptMessage } from "@shared/types.ts";
import { parseBody } from "../http-body.ts";
import { bindLaunchTurnMessage, resolveLaunchMarker } from "../launch-presentation.ts";
import { attributeTranscript } from "../transcript-attribution.ts";
import { isCliRequest, resolveCaller, taskOriginOf, type ResolvedCaller } from "./caller.ts";
import { subagentLinesFor } from "./subagent-state.ts";
import { taskListedInPane, visibleResidents } from "./inbox.ts";
import { type HomeSessionRefusal, canFollowTask, canMessageTask, canReadTask, taskCanMessage } from "./sessions.ts";
import type { HomeDispatchDeps } from "./stub.ts";

// Owner: P9. Chat and follow (spec 7.23). Each route
// resolves who is asking and whether they may read or message the task under the home-session rules
// (`sessions.ts`), then reads or delivers through the existing `/api/sessions/:id/...` handlers, in
// process: the same code the dashboard uses, reached through the app itself rather than a socket.
// Nothing under `src/server/home-dispatch/` imports `focus`, `raiseThrough` or `src/server/terminal/`
// (see test/home-dispatch-guards.test.ts); delivery goes through the session send handler.

type AppHandler = (deps: HomeDispatchDeps, app: Hono) => Handler;

/** Calls an existing `/api/*` route in process. The caller's loopback `Host` goes with it. */
async function inProcess(app: Hono, c: Context, path: string, init?: { method: "POST"; body: unknown }): Promise<Response> {
  const headers: Record<string, string> = { host: c.req.header("host") ?? "127.0.0.1" };
  if (init) headers["content-type"] = "application/json";
  return app.request(path, { method: init?.method ?? "GET", headers, ...(init ? { body: JSON.stringify(init.body) } : {}) });
}

type TaskGate =
  | { ok: true; task: Task; session: Session }
  | { ok: false; status: 403 | 404 | 409; error: string };

/**
 * The task, and its live session, when this caller may reach it. `message` also applies the send
 * rule. A home session follows and messages any task in the global inbox (`canFollowTask`); the
 * worker-id launch-context route passes `narrow` to keep its documented rule, that a home session
 * reads only workers it dispatched, its repository owns or that a resident run it can see started.
 */
export function reach(
  deps: HomeDispatchDeps,
  resolved: ResolvedCaller,
  taskId: string,
  message: boolean,
  options: { narrow?: boolean } = {},
): TaskGate {
  const task = deps.registry.getTask(taskId);
  if (!task) return { ok: false, status: 404, error: `no such task ${taskId}` };
  const { caller } = resolved;
  const origin = taskOriginOf(task.id);
  let denied: HomeSessionRefusal | null;
  if (options.narrow) {
    const residentVisible = caller.surface === "home-session" && visibleResidents(deps, caller).has(task.id);
    denied = canReadTask(caller, origin, { residentVisible });
  } else {
    denied = message ? canMessageTask(caller, origin) : canFollowTask(caller, origin);
    // A home session's wider access covers what the pane lists, not a task the pane hides.
    if (!denied && caller.surface === "home-session" && !taskListedInPane(deps, task)) {
      denied = { status: 403, reason: "this task is not listed in the inbox pane" };
    }
  }
  if (denied) return { ok: false, status: 403, error: denied.reason };
  const session = task.sessionId ? deps.registry.getSession(task.sessionId) : undefined;
  if (!session) return { ok: false, status: 409, error: `no live session for ${taskId}` };
  return { ok: true, task, session };
}

/**
 * The turns as the dashboard's conversation sees them: who typed each user turn (Foreman, a
 * workflow, another session) and the launch turn's presentation, which carries the operator's own
 * request in place of the whole composed prompt. Both are additive fields over the native record.
 *
 * No delegated-conversation record and no spoken read proofs: the pane draws neither, and the
 * session read route it reaches answers its `since` reads undecorated (it decorates only the
 * dashboard's backward pages), so without this every turn read as the person's own.
 */
function attributed(deps: HomeDispatchDeps, sessionId: string, messages: TranscriptMessage[]): HomeDispatchTranscript["messages"] {
  const marker = resolveLaunchMarker(deps.registry, sessionId);
  const turns = attributeTranscript(sessionId, messages, marker, (messageId) => bindLaunchTurnMessage(deps.registry, sessionId, messageId), null, false);
  // The wire schema is the loose form of the same record: every turn it reads is one of these.
  return turns as HomeDispatchTranscript["messages"];
}

/** `GET /dispatch/tasks/{taskId}/transcript?session=&since=` (7.23). */
export const transcriptHandler: AppHandler = (deps, app) => async (c) => {
  const query = HomeDispatchTranscriptQuerySchema.safeParse(c.req.query());
  if (!query.success) return c.json({ error: "invalid query" }, 400);
  const outcome = await resolveCaller(deps, c, { sessionId: query.data.session, repo: query.data.repo });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  const taskId = c.req.param("taskId") ?? "";
  const gate = reach(deps, outcome.resolved, taskId, false);
  if (!gate.ok) return c.json({ error: gate.error }, gate.status);
  const { task, session } = gate;
  const id = encodeURIComponent(session.id);
  // The offset is read first, so a turn written while this one is read is read again next time, never lost.
  const sizeReply = await inProcess(app, c, `/api/sessions/${id}/transcript/size`);
  const next = sizeReply.ok ? ((await sizeReply.json()) as { size: number | null }).size ?? 0 : 0;
  const since = query.data.since;
  const reply = await inProcess(app, c, `/api/sessions/${id}/transcript${since === undefined ? "" : `?since=${since}`}`);
  if (!reply.ok) return c.json({ error: "the transcript could not be read" }, 409);
  const read = (await reply.json()) as { messages?: TranscriptMessage[] };
  const now = Date.now();
  const body: HomeDispatchTranscript = {
    sessionId: session.id,
    messages: attributed(deps, session.id, read.messages ?? []),
    next,
    canMessage: outcome.resolved.caller.surface === "home-session" && taskCanMessage(outcome.resolved.caller, taskOriginOf(task.id), session),
    state: task.status,
    elapsedMs: Math.max(0, (task.completedAt ?? now) - (task.dispatchedAt ?? task.createdAt)),
    costUsd: session.cost?.costUsd ?? null,
    subagents: subagentLinesFor(session, now),
  };
  return c.json(body);
};

/** `GET /dispatch/tasks/{taskId}/transcript/stream?repo=&from=`: the read-only live form, for `mctl logs -f`. */
export const transcriptStreamHandler: AppHandler = (deps, app) => async (c) => {
  const outcome = await resolveCaller(deps, c, { repo: c.req.query("repo"), sessionId: c.req.query("session") });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  const gate = reach(deps, outcome.resolved, c.req.param("taskId") ?? "", false);
  if (!gate.ok) return c.json({ error: gate.error }, gate.status);
  const from = c.req.query("from");
  return inProcess(app, c, `/api/sessions/${encodeURIComponent(gate.session.id)}/transcript/stream${from ? `?from=${encodeURIComponent(from)}` : ""}`);
};

/** `POST /dispatch/tasks/{taskId}/send` (7.23): the person's words, unchanged, to the worker. Home sessions only. */
export const sendHandler: AppHandler = (deps, app) => async (c) => {
  // Before the body is read: `mctl` sends no session, and its answer is the same whatever it sends.
  if (isCliRequest(c)) return c.json({ error: "mctl does not message sessions" }, 403);
  const parsed = await parseBody(c, HomeDispatchSendRequestSchema);
  if (!parsed.ok) return parsed.res;
  const outcome = await resolveCaller(deps, c, { sessionId: parsed.data.sessionId });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  if (outcome.resolved.caller.surface === "cli") return c.json({ error: "mctl does not message sessions" }, 403);
  const taskId = c.req.param("taskId") ?? "";
  const gate = reach(deps, outcome.resolved, taskId, true);
  if (!gate.ok) return c.json({ error: gate.error }, gate.status);
  if (parsed.data.text.length > HOME_DISPATCH_SEND_MAX_CHARS) return c.json({ error: "message too long" }, 400);
  if (!taskCanMessage(outcome.resolved.caller, taskOriginOf(gate.task.id), gate.session)) return c.json({ error: `${taskId} cannot take a message now` }, 409);
  const reply = await inProcess(app, c, `/api/sessions/${encodeURIComponent(gate.session.id)}/send`, {
    method: "POST",
    body: { text: parsed.data.text, submit: true, origin: "human" },
  });
  const result = (await reply.json().catch(() => ({}))) as { ok?: boolean; error?: string };
  if (!reply.ok || result.ok === false) return c.json({ error: result.error ?? `${taskId} cannot take a message now` }, 409);
  return c.json({ ok: true as const, at: Date.now() });
};
