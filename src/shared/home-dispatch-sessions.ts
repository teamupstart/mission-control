import { z } from "zod";
import { TERMINAL_TASK_STATUSES } from "./task-status.ts";
import { AGENT_TYPES, SESSION_RUNTIMES } from "./types.ts";

/**
 * Wire contract of `GET /dispatch/sessions`, the read behind `mctl ls`: one row per session the
 * daemon holds. The daemon builds the rows and their order, `mctl` filters nothing and ranks
 * nothing, so no surface keeps a second copy of what a name, a state or "needs you" means.
 * Browser safe: no `node:` imports. A later change only adds optional fields.
 */

/**
 * What a row's state reads. The harness states of a live session, plus the two a session reaches
 * once it left the fleet: `ended` (the harness exited) and `recoverable` (its managed episode can
 * still be resumed). `ended` and `recoverable` appear only when the request asks for `all`, or names one of them in `state` together with `kind`.
 * `backlog` is a task that has no session yet (saved, or waiting on another task) and appears only
 * when the request asks for `tasks`, or for a `kind` that includes `task`.
 */
export const SESSION_ROW_STATES = [
  "starting", "idle", "working", "awaiting_input", "awaiting_review", "stopping", "ended", "recoverable", "backlog",
] as const;
export type SessionRowState = (typeof SESSION_ROW_STATES)[number];

/** The states of a session that is still in the fleet, which a bare `mctl ls` lists. */
export const LIVE_SESSION_ROW_STATES: readonly SessionRowState[] = SESSION_ROW_STATES.filter(
  (state) => state !== "ended" && state !== "recoverable",
);

/**
 * How a session relates to Mission Control: task-backed, a resident's run, ad hoc (discovered, no
 * task), or a copilot (a shipped helper: Copilot and Sidekick). Append-only.
 */
export const SESSION_ROW_KINDS = ["task", "resident", "ad-hoc", "copilot"] as const;
export type SessionRowKind = (typeof SESSION_ROW_KINDS)[number];

/** One session. Optional fields are absent, never null, when the daemon does not know them. */
export const SessionRowSchema = z.object({
  sessionId: z.string().min(1),
  /** The task this session works for; absent for an ad-hoc session. */
  taskId: z.string().min(1).optional(),
  kind: z.enum(SESSION_ROW_KINDS),
  /** The call sign when the session has one, else the session's own name. */
  name: z.string().min(1),
  callSign: z.string().min(1).optional(),
  /** The session's own name, which a target may be given by even when a call sign names the row. */
  sessionName: z.string().min(1).optional(),
  state: z.enum(SESSION_ROW_STATES),
  /** The harness id (`claude`, `codex`, ...); `provider` is what a person reads. */
  agent: z.enum(AGENT_TYPES),
  /** The harness display name, such as `Claude Code`. */
  provider: z.string().min(1),
  /** Absent for a task that has no session yet. */
  runtime: z.enum(SESSION_RUNTIMES).optional(),
  model: z.string().optional(),
  /** The task title for a task-backed session, the profile name for a resident; absent when ad hoc. */
  task: z.string().optional(),
  /** Present when Work streams is enabled: the stream's name, or null for Default. */
  stream: z.string().nullable().optional(),
  /** Present when Work streams is enabled: the stream's id (`ws_...`), or null for Default. */
  workStreamId: z.string().nullable().optional(),
  /** The repository's full path; absent when the session has no repository. */
  repoRoot: z.string().optional(),
  /** The repository's short name (its last path segment). */
  repoName: z.string().optional(),
  branch: z.string().optional(),
  effort: z.string().optional(),
  costUsd: z.number().nonnegative().optional(),
  /** Share of the context window in use, 0 to 100. */
  contextPct: z.number().min(0).max(100).optional(),
  startedAt: z.number().int().nonnegative().optional(),
  /** Epoch ms of the last activity the daemon saw. */
  lastActivityAt: z.number().int().nonnegative().optional(),
  /** True while the session holds an open attention-inbox item. */
  needsYou: z.boolean(),
  /** Whether the dashboard offers Complete & close, and Kill, for this session. Absent from an older daemon. */
  canComplete: z.boolean().optional(),
  canKill: z.boolean().optional(),
  /** Why one is not offered, in words that end the sentence "<name> ...". */
  completeRefusal: z.string().optional(),
  killRefusal: z.string().optional(),
  /** The outcome and settlement time of an ended task whose session is absent. */
  taskSettlement: z.object({
    status: z.enum(TERMINAL_TASK_STATUSES),
    endedAt: z.number().int().nonnegative(),
  }).optional(),
});
export type SessionRow = z.infer<typeof SessionRowSchema>;

/** The answer: rows in display order (see `compareSessionRows`). */
export const SessionListSchema = z.object({
  sessions: z.array(SessionRowSchema),
});
export type SessionList = z.infer<typeof SessionListSchema>;

/**
 * The query of `GET /dispatch/sessions`. Filters combine as AND; a repeated key is an OR within
 * its own filter. `here` carries the caller's working directory, which the daemon resolves to a
 * repository; `repo` is a name or a path.
 */
export const SessionListQuerySchema = z.object({
  all: z.boolean().optional(),
  /**
   * Narrows to these kinds (a repeated key is an OR). Absent keeps every row the request would
   * otherwise list. A `kind` that includes `task` also lists tasks that have no session yet, and a
   * `state` naming `ended` or `recoverable` lifts the live-only filter for the request.
   */
  kind: z.array(z.enum(SESSION_ROW_KINDS)).optional(),
  /** Also list tasks that have no session yet, one row each, with the task's id as `sessionId`. */
  tasks: z.boolean().optional(),
  here: z.string().min(1).optional(),
  repo: z.array(z.string().min(1)).optional(),
  state: z.array(z.enum(SESSION_ROW_STATES)).optional(),
  provider: z.array(z.enum(AGENT_TYPES)).optional(),
  /** Filter by work stream (`"default"`, an open/known id `ws_...`, or a stream name). */
  stream: z.array(z.string().min(1)).optional(),
});
export type SessionListQuery = z.infer<typeof SessionListQuerySchema>;

/**
 * One frame of `GET /dispatch/sessions/stream`, the live form of the list that `mctl ls --watch`
 * reads. The first frame is a `snapshot`, so a (re)connect is a fresh read with no gap to a later
 * change. After it, `upsert` carries a whole row that was added or changed, `remove` says the daemon
 * dropped the session (its single eviction path), and `leave` says a row stopped matching the
 * request's filters while the session lives on. An `ended` state alone is an `upsert`, never a
 * removal. Rows are the same `SessionRowSchema` the list returns.
 */
export const SessionStreamEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("snapshot"), sessions: z.array(SessionRowSchema) }),
  z.object({ type: z.literal("upsert"), session: SessionRowSchema }),
  z.object({ type: z.literal("remove"), sessionId: z.string().min(1) }),
  z.object({ type: z.literal("leave"), sessionId: z.string().min(1) }),
]);
export type SessionStreamEvent = z.infer<typeof SessionStreamEventSchema>;

/**
 * What `mctl ls --watch --json` writes, one object per line: every stream frame, plus
 * `reconnecting` when the stream dropped (the rows last written are stale until the next `snapshot`),
 * and `heartbeat` every few seconds so a reader that has gone away is noticed while the fleet is idle
 * (the write to its closed pipe fails). A heartbeat is not a change; a reader ignores it.
 */
export const SessionWatchEventSchema = z.discriminatedUnion("type", [
  ...SessionStreamEventSchema.options,
  z.object({ type: z.literal("heartbeat") }),
  z.object({ type: z.literal("reconnecting"), attempt: z.number().int().positive(), retryInMs: z.number().int().nonnegative() }),
]);
export type SessionWatchEvent = z.infer<typeof SessionWatchEventSchema>;

/** The code a 400 carries when `here` is not inside a repository, so `mctl` can tell it from other refusals. */
export const NOT_IN_REPOSITORY_CODE = "not-in-repository";
/** The code a 400 carries when `--stream` names an unknown or invalid work stream. */
export const INVALID_WORK_STREAM_CODE = "invalid-work-stream";

/**
 * Display order: rows that need you, then working rows, then the rest; each group by most recent
 * activity first. Ties keep the session id order so the answer is stable between polls.
 */
export function compareSessionRows(a: SessionRow, b: SessionRow): number {
  const rank = (row: SessionRow): number => (row.needsYou ? 0 : row.state === "working" ? 1 : 2);
  return rank(a) - rank(b)
    || (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)
    || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0);
}

/**
 * Whether a `repo` filter value names a path (it has a separator, or starts with `.` or `~`)
 * rather than a repository's short name. One rule for `mctl`, which resolves a path against its own
 * working directory before sending it, and the daemon, which resolves the path to a repository.
 */
export function repoFilterIsPath(value: string): boolean {
  return /[\\/]/.test(value) || value.startsWith(".") || value.startsWith("~");
}
