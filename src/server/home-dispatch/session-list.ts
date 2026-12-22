import type { Handler } from "hono";
import { streamSSE } from "hono/streaming";
import { EVENT_STREAM_HEARTBEAT_MS } from "@shared/daemon-protocol.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { sessionCallSign } from "@shared/display-name.ts";
import {
  INVALID_WORK_STREAM_CODE,
  NOT_IN_REPOSITORY_CODE,
  SessionListQuerySchema,
  compareSessionRows,
  repoFilterIsPath,
  type SessionList,
  type SessionListQuery,
  type SessionRow,
  type SessionRowKind,
  type SessionRowState,
  type SessionStreamEvent,
} from "@shared/home-dispatch-sessions.ts";
import { WORK_STREAMS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { isCopilotResident } from "@shared/residents.ts";
import { sessionEndEligibility } from "@shared/session-end-actions.ts";
import { disabledFeatureResponse, featureEnabled, onFeatureFlagsChanged } from "../feature-flags/index.ts";
import { listWorkStreamNameMap, resolveWorkStreamSelector } from "../work-streams/store.ts";
import { taskHasRepository } from "@shared/task.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import type { Session, Task } from "@shared/types.ts";
import { isCliRequest, resolveCaller } from "./caller.ts";
import { endedOnShutdown } from "../http-shutdown.ts";
import { resolveRepoRoot } from "../repos.ts";
import { unref } from "../util/timers.ts";
import { catalogModelLabel, modelChoicesSnapshot, type ModelChoice } from "./catalog.ts";
import { repoNameOf, sameRepo } from "./inbox.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";

// `GET /dispatch/sessions`: the read behind `mctl ls`. It lists the sessions the registry holds,
// one row each, in display order. Nothing here writes.

/**
 * The state a row reads. A recoverable managed episode wins over `exited`, because that session
 * can be resumed and "ended" would say it cannot.
 */
export function sessionRowState(session: Pick<Session, "state" | "managedEpisode">): SessionRowState {
  const episode = session.managedEpisode?.state;
  if (episode === "recoverable") return "recoverable";
  return episode === "ended" || session.state === "exited" ? "ended" : session.state;
}

/** What a row needs from the registry beyond the session itself. */
export interface SessionRowInputs {
  /** The profile name of the resident run behind a task id, when there is one. */
  residentName: (taskId: string) => string | null;
  /** Whether the resident run behind a task id is a copilot (Copilot or Sidekick). */
  residentIsCopilot?: (taskId: string) => boolean;
  /** The effort stored on the session's task, if it has one. */
  taskEffort?: Task["effort"];
  /** Ids of sessions holding an open attention-inbox item. */
  needsYou: ReadonlySet<string>;
  /** Whether the `managed-session-completion` flag is on, which the end commands' eligibility reads. */
  managedCompletion?: boolean;
  /** The catalog choices for the session's provider. */
  modelChoices?: readonly ModelChoice[];
  /** Present when Work streams is enabled: resolves a stream id to its display name. */
  workStreams?: { nameFor: (id: string) => string | null };
}

function kindOf(session: Session, residentName: string | null, copilot: boolean): SessionRowKind {
  if (copilot) return "copilot";
  if (residentName !== null || session.task?.kind === "resident") return "resident";
  return session.task ? "task" : "ad-hoc";
}

function endFields(session: Session, preview: boolean): Pick<SessionRow, "canComplete" | "canKill" | "completeRefusal" | "killRefusal"> {
  const e = sessionEndEligibility(session, preview);
  return {
    canComplete: e.canComplete,
    canKill: e.canKill,
    ...(e.completeRefusal ? { completeRefusal: e.completeRefusal } : {}),
    ...(e.killRefusal ? { killRefusal: e.killRefusal } : {}),
  };
}

/** One session as a row. Pure, so a test shapes rows from fixtures without a daemon. */
export function sessionRow(session: Session, inputs: SessionRowInputs): SessionRow {
  const task = session.task;
  const residentName = task ? inputs.residentName(task.id) : null;
  const kind = kindOf(session, residentName, task ? inputs.residentIsCopilot?.(task.id) === true : false);
  const callSign = sessionCallSign({ task: task ?? null });
  const reportedLabel = session.meta?.model;
  const modelId = session.meta?.modelId ?? (reportedLabel == null ? session.configuredModel : null);
  const model = catalogModelLabel(modelId, inputs.modelChoices ?? [], reportedLabel ?? undefined);
  // A resident without a repository runs in a workspace directory, which is not a repository.
  const repoRoot = (task && !taskHasRepository(task) ? null : session.repoRoot ?? session.gitRoot) ?? null;
  const repoName = repoNameOf(repoRoot);
  const taskLabel = kind === "resident" || kind === "copilot" ? residentName ?? task?.title ?? null : kind === "task" ? task?.title ?? null : null;
  const effort = session.meta?.thinkingLevel ?? session.meta?.nativeEffort ?? inputs.taskEffort;
  const costUsd = session.cost?.costUsd ?? null;
  const contextPct = session.meta?.contextPct ?? null;
  const lastActivityAt = session.lastActivity ?? session.lastSeen;
  const startedAt = session.startedAt ?? session.firstSeen;
  const streamFields = inputs.workStreams
    ? (() => {
        const wsId = kind === "task" ? (task?.workStreamId ?? null) : null;
        return {
          stream: wsId ? (inputs.workStreams.nameFor(wsId) ?? wsId) : null,
          workStreamId: wsId,
        };
      })()
    : {};
  return {
    sessionId: session.id,
    ...(task ? { taskId: task.id } : {}),
    kind,
    name: callSign ?? session.name,
    ...(callSign ? { callSign } : {}),
    ...(session.name ? { sessionName: session.name } : {}),
    state: sessionRowState(session),
    agent: session.agent,
    provider: AGENT_IDENTITY[session.agent].label,
    runtime: session.runtime,
    ...(model ? { model } : {}),
    ...(taskLabel ? { task: taskLabel } : {}),
    ...streamFields,
    ...(repoRoot ? { repoRoot } : {}),
    ...(repoName ? { repoName } : {}),
    ...(session.gitBranch ? { branch: session.gitBranch } : {}),
    ...(effort ? { effort } : {}),
    ...(costUsd !== null ? { costUsd } : {}),
    ...(contextPct !== null ? { contextPct } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(lastActivityAt ? { lastActivityAt } : {}),
    needsYou: inputs.needsYou.has(session.id),
    ...endFields(session, inputs.managedCompletion === true),
  };
}

/**
 * A task with no session as a row. Dependencies can name saved or waiting tasks, and end commands
 * can report settled tasks after their sessions leave the list. The task's id is the row's session id.
 */
export function taskRow(
  task: Task,
  workStreams?: { nameFor: (id: string) => string | null },
): SessionRow {
  const callSign = task.callSign;
  const repoName = repoNameOf(task.repoRoot);
  const { status } = task;
  const terminal = isTerminalTask(status);
  const wsId = task.workStreamId ?? null;
  const streamFields = workStreams
    ? { stream: wsId ? (workStreams.nameFor(wsId) ?? wsId) : null, workStreamId: wsId }
    : {};
  return {
    sessionId: task.id,
    taskId: task.id,
    kind: "task",
    name: callSign ?? task.title,
    ...(callSign ? { callSign } : {}),
    state: status === "backlog" ? "backlog" : terminal ? "ended" : "starting",
    ...(terminal ? { taskSettlement: { status, endedAt: task.completedAt ?? task.updatedAt } } : {}),
    agent: task.agent,
    provider: AGENT_IDENTITY[task.agent].label,
    task: task.title,
    ...streamFields,
    ...(task.repoRoot ? { repoRoot: task.repoRoot } : {}),
    ...(repoName ? { repoName } : {}),
    ...(task.branch ? { branch: task.branch } : {}),
    needsYou: false,
  };
}

/** The same repository: equal as written, or the same directory once symlinks are followed. */
function sameRoot(a: string | null | undefined, b: string | null): boolean {
  return a != null && b !== null && (a === b || sameRepo(a, b));
}

/**
 * Narrows rows by the query. Filters combine as AND, and a repeated value within one filter is an
 * OR. `repoFilters` and `hereRoot` are the query's `repo` and `here` values, already resolved.
 */
export function filterRows(
  rows: readonly SessionRow[],
  query: SessionListQuery,
  repoFilters: { names: readonly string[]; roots: readonly string[] } | null,
  hereRoot: string | null,
  streamFilters: ReadonlySet<string | null> | null = null,
): SessionRow[] {
  // A request that names `kind` and also names an ended state asked for those rows, so the live-only
  // filter yields. A request with no `kind` keeps today's answer, where only `all` lifts it.
  const namesEnded = query.kind !== undefined && query.state?.some((state) => state === "ended" || state === "recoverable") === true;
  return rows.filter((row) => {
    if (!query.all && !namesEnded && (row.state === "ended" || row.state === "recoverable")) return false;
    if (query.kind && !query.kind.includes(row.kind)) return false;
    if (query.state && !query.state.includes(row.state)) return false;
    if (query.provider && !query.provider.includes(row.agent)) return false;
    if (hereRoot !== null && !sameRoot(row.repoRoot, hereRoot)) return false;
    if (repoFilters) {
      const named = row.repoName !== undefined && repoFilters.names.includes(row.repoName.toLowerCase());
      const pathed = repoFilters.roots.some((root) => sameRoot(row.repoRoot, root));
      if (!named && !pathed) return false;
    }
    if (streamFilters !== null) {
      // Fail closed when stream metadata is omitted (for example, while the preview flag is off):
      // never interpret `undefined` as Default (`null`).
      if (row.workStreamId === undefined) return false;
      if (!streamFilters.has(row.workStreamId)) return false;
    }
    return true;
  });
}

/** Sorts a copy of `rows` into display order. */
export function orderRows(rows: readonly SessionRow[]): SessionRow[] {
  return [...rows].sort(compareSessionRows);
}

/** Reads the query's repeated keys, so `?state=idle&state=working` is two values. */
function queryOf(c: Parameters<Handler>[0]): ReturnType<typeof SessionListQuerySchema.safeParse> {
  const many = (key: string): string[] | undefined => {
    const values = c.req.queries(key);
    return values && values.length > 0 ? values : undefined;
  };
  const all = c.req.query("all");
  return SessionListQuerySchema.safeParse({
    ...(all === "1" || all === "true" ? { all: true } : {}),
    ...(c.req.query("tasks") === "1" ? { tasks: true } : {}),
    ...(c.req.query("here") !== undefined ? { here: c.req.query("here") } : {}),
    ...(many("repo") ? { repo: many("repo") } : {}),
    ...(many("kind") ? { kind: many("kind") } : {}),
    ...(many("state") ? { state: many("state") } : {}),
    ...(many("provider") ? { provider: many("provider") } : {}),
    ...(many("stream") ? { stream: many("stream") } : {}),
  });
}

/** A request's filters with the repository names and paths resolved, ready for `filterRows`. */
export interface ResolvedQuery {
  filters: SessionListQuery;
  repoFilters: { names: string[]; roots: string[] } | null;
  hereRoot: string | null;
  streamFilters?: ReadonlySet<string | null> | null;
}

/** Reads and resolves the query shared by the list and its stream; a refusal is the response to send. */
async function resolveQuery(c: Parameters<Handler>[0], deps: HomeDispatchDeps): Promise<{ ok: true; query: ResolvedQuery } | { ok: false; res: Response }> {
  const parsed = queryOf(c);
  if (!parsed.success) return { ok: false, res: c.json({ error: "invalid query" }, 400) };
  const filters = parsed.data;

  // `mctl` reads every repository. Any other caller must be a registered home session and sees only
  // the repository it is registered in, like every other /dispatch read.
  let scopeRoot: string | null | undefined;
  if (!isCliRequest(c)) {
    const outcome = await resolveCaller(deps, c, { sessionId: c.req.query("session") });
    if (!outcome.ok) return { ok: false, res: c.json({ error: outcome.error }, outcome.status) };
    scopeRoot = outcome.resolved.caller.repoRoot;
  }

  let hereRoot: string | null = null;
  if (scopeRoot !== undefined) {
    // A home session with no repository sees no rows: "" matches no row's repository.
    hereRoot = scopeRoot ?? "";
  } else if (filters.here !== undefined) {
    hereRoot = await resolveRepoRoot(filters.here);
    if (hereRoot === null) {
      return { ok: false, res: c.json({ error: "the working directory is not inside a repository", code: NOT_IN_REPOSITORY_CODE }, 400) };
    }
  }
  let repoFilters: { names: string[]; roots: string[] } | null = null;
  if (filters.repo) {
    repoFilters = { names: [], roots: [] };
    for (const value of filters.repo) {
      if (!repoFilterIsPath(value)) {
        repoFilters.names.push(value.toLowerCase());
        continue;
      }
      repoFilters.roots.push((await resolveRepoRoot(value)) ?? value);
    }
  }
  let streamFilters: Set<string | null> | null = null;
  if (filters.stream) {
    const disabled = disabledFeatureResponse(c, WORK_STREAMS_FLAG_ID);
    if (disabled) return { ok: false, res: disabled };
    deps.workStreams?.ensureReady();
    streamFilters = new Set();
    for (const raw of filters.stream) {
      const resolved = resolveWorkStreamSelector(raw, { allowArchived: true });
      if (!resolved.ok) {
        return {
          ok: false,
          res: c.json({ error: resolved.error, code: INVALID_WORK_STREAM_CODE }, 400),
        };
      }
      streamFilters.add(resolved.id);
    }
  }
  return { ok: true, query: { filters, repoFilters, hereRoot, streamFilters } };
}

function workStreamLookup(deps: HomeDispatchDeps): { nameFor: (id: string) => string | null } | undefined {
  if (!featureEnabled(WORK_STREAMS_FLAG_ID)) return undefined;
  deps.workStreams?.ensureReady();
  const names = listWorkStreamNameMap();
  return { nameFor: (id: string) => names.get(id) ?? null };
}

/** Every session the registry holds as a row, unfiltered and unordered. */
function allRows(
  deps: HomeDispatchDeps,
  filters: SessionListQuery,
  workStreams?: { nameFor: (id: string) => string | null },
): SessionRow[] {
  const { registry } = deps;
  const runs = new Map(registry.listResidentRuns().map((run) => [run.taskId, run]));
  const residentName = (taskId: string): string | null => {
    const run = runs.get(taskId);
    if (!run) return null;
    return registry.getResidentProfile(run.profileId)?.name ?? run.personaName ?? run.profileId;
  };
  // The profile's current revision first: a run pinned before the category shipped still reads right.
  // A request with no `kind` is a legacy read: an older client's schema rejects a `copilot` row, so
  // there Copilot and Sidekick keep reading `resident`, as they did before the kind existed.
  const residentIsCopilot = (taskId: string): boolean => {
    if (filters.kind === undefined) return false;
    const run = runs.get(taskId);
    if (!run) return false;
    const profile = registry.getResidentProfile(run.profileId);
    return isCopilotResident(profile ?? run);
  };
  const needsYou = registry.sessionsNeedingYou();
  const managedCompletion = featureEnabled("managed-session-completion");
  const choices = modelChoicesSnapshot(deps);
  return registry.sessionList().map((session) => {
    const taskEffort = session.task ? registry.getTask(session.task.id)?.effort ?? null : null;
    return sessionRow(session, { residentName, residentIsCopilot, taskEffort, needsYou, managedCompletion, modelChoices: choices[session.agent], workStreams });
  });
}

/**
 * Tasks that have no session yet, as rows. A request that names `tasks` gets every one, because a
 * command that names a task must find a settled one too. A request that only asks for kind `task`
 * gets the work still to start (backlog, or dispatching), so a finished or hibernated task whose
 * session was evicted never reads as work that is waiting.
 */
function sessionlessTaskRows(
  registry: HomeDispatchDeps["registry"],
  rows: readonly SessionRow[],
  filters: SessionListQuery,
  workStreams?: { nameFor: (id: string) => string | null },
): SessionRow[] {
  const seen = new Set(rows.flatMap((row) => (row.taskId ? [row.taskId] : [])));
  const waiting = (status: Task["status"]): boolean => filters.tasks === true || status === "backlog" || status === "dispatching";
  return registry.listTasks().filter((task) => !seen.has(task.id) && task.kind !== "resident" && waiting(task.status)).map((task) => taskRow(task, workStreams));
}

/** Whether the request lists tasks that have no session yet: it asked for `tasks`, or for a kind that includes `task`. */
function wantsSessionlessTasks(filters: SessionListQuery): boolean {
  return filters.tasks === true || filters.kind?.includes("task") === true;
}

/** `GET /dispatch/sessions?all=&tasks=&kind=&here=&repo=&state=&provider=&stream=`. */
export const sessionListHandler: HomeDispatchHandler = (deps: HomeDispatchDeps): Handler => async (c) => {
  const resolved = await resolveQuery(c, deps);
  if (!resolved.ok) return resolved.res;
  const { filters, repoFilters, hereRoot, streamFilters } = resolved.query;
  const workStreams = workStreamLookup(deps);
  const rows = allRows(deps, filters, workStreams);
  if (wantsSessionlessTasks(filters)) rows.push(...sessionlessTaskRows(deps.registry, rows, filters, workStreams));
  const body: SessionList = { sessions: orderRows(filterRows(rows, filters, repoFilters, hereRoot, streamFilters ?? null)) };
  return c.json(body);
};

/** The rows a stream filters: the sessions, plus tasks with no session when the request lists them. */
function streamRows(deps: HomeDispatchDeps, query: ResolvedQuery): SessionRow[] {
  const workStreams = workStreamLookup(deps);
  const rows = allRows(deps, query.filters, workStreams);
  if (wantsSessionlessTasks(query.filters)) rows.push(...sessionlessTaskRows(deps.registry, rows, query.filters, workStreams));
  return rows;
}

/** Changes arriving together are shown together: one diff per burst, not one per event. */
export const SESSION_STREAM_COALESCE_MS = 100;

/**
 * The registry events that can change a row. `needsYou` follows the attention inbox, which also
 * changes when an ask is dismissed; that event is listed here because report-counts invalidation
 * reports it only while the `inbox-title-bar` flag is on. Feature flags can change which model
 * choices the snapshot exposes.
 */
const ROW_EVENTS: ReadonlySet<string> = new Set([
  "session_upsert", "session_remove", "attention_dismissals_changed", "feature_flags", "task_upsert", "task_remove",
  "work_stream_upsert", "work_stream_remove",
]);

/**
 * What one connection sends next, given what it has sent. Pure, so a test drives it without a
 * server. `sent` maps a session id to the row JSON the connection last showed; it is updated.
 *
 * A row the request would list is sent when new or changed. A row already shown stays shown while
 * it matches the filters even when it ended (`all` is waived for it), so a session that exits
 * remains listed until the daemon drops it. A row shown that no longer matches is `leave`; one the
 * registry no longer holds is `remove`.
 */
export function diffSessionStream(
  rows: readonly SessionRow[],
  query: ResolvedQuery,
  sent: Map<string, string>,
): SessionStreamEvent[] {
  const events: SessionStreamEvent[] = [];
  const held = new Set<string>();
  for (const row of rows) {
    held.add(row.sessionId);
    const shown = sent.has(row.sessionId);
    const request = shown ? { ...query.filters, all: true } : query.filters;
    if (filterRows([row], request, query.repoFilters, query.hereRoot, query.streamFilters ?? null).length === 0) {
      if (shown) {
        sent.delete(row.sessionId);
        events.push({ type: "leave", sessionId: row.sessionId });
      }
      continue;
    }
    const json = JSON.stringify(row);
    if (sent.get(row.sessionId) === json) continue;
    sent.set(row.sessionId, json);
    events.push({ type: "upsert", session: row });
  }
  for (const id of sent.keys()) {
    if (held.has(id)) continue;
    sent.delete(id);
    events.push({ type: "remove", sessionId: id });
  }
  return events;
}

/**
 * `GET /dispatch/sessions/stream?all=&tasks=&kind=&here=&repo=&state=&provider=`: the list, then every change to
 * it as server-sent events (`SessionStreamEventSchema`). The same query, rows and filters as the
 * list, so `mctl ls --watch` keeps no rule of its own. Subscribes before it reads the first
 * snapshot, so no change falls between the two.
 */
export const sessionStreamHandler: HomeDispatchHandler = (deps: HomeDispatchDeps): Handler => async (c) => {
  const resolved = await resolveQuery(c, deps);
  if (!resolved.ok) return resolved.res;
  const { query } = resolved;
  const { registry } = deps;
  return streamSSE(c, endedOnShutdown(async (stream) => {
    const sent = new Map<string, string>();
    let dirty = false;
    let wake: (() => void) | undefined;
    const mark = (): void => { dirty = true; wake?.(); };
    const subscriptions = [
      registry.subscribe((event) => { if (ROW_EVENTS.has(event.type)) mark(); }),
      registry.onReportCountsInvalidated(mark),
      deps.modelCatalogs?.onModelChoicesChanged(mark),
      onFeatureFlagsChanged(mark),
    ];
    const unsubscribe = (): void => { for (const stop of subscriptions) stop?.(); };
    stream.onAbort(() => { unsubscribe(); wake?.(); });
    try {
      if (query.streamFilters && !featureEnabled(WORK_STREAMS_FLAG_ID)) return;
      const first = orderRows(filterRows(streamRows(deps, query), query.filters, query.repoFilters, query.hereRoot, query.streamFilters ?? null));
      for (const row of first) sent.set(row.sessionId, JSON.stringify(row));
      await stream.writeSSE({ data: JSON.stringify({ type: "snapshot", sessions: first } satisfies SessionStreamEvent) });
      let nextPingAt = performance.now() + EVENT_STREAM_HEARTBEAT_MS;
      while (!stream.aborted) {
        if (dirty) {
          // Let a burst of events settle so one set of frames covers it.
          await new Promise<void>((resolve) => unref(setTimeout(resolve, SESSION_STREAM_COALESCE_MS)));
          dirty = false;
          // If Work streams was turned off while watching a stream-filtered view, close the stream
          // immediately rather than emitting rows without stream metadata; the client's reconnect
          // receives the standard 404 feature-disabled refusal.
          if (query.streamFilters && !featureEnabled(WORK_STREAMS_FLAG_ID)) return;
          for (const event of diffSessionStream(streamRows(deps, query), query, sent)) {
            await stream.writeSSE({ data: JSON.stringify(event) });
            nextPingAt = performance.now() + EVENT_STREAM_HEARTBEAT_MS;
          }
          continue;
        }
        const untilPing = nextPingAt - performance.now();
        if (untilPing <= 0) {
          await stream.writeSSE({ event: "ping", data: "" });
          nextPingAt = performance.now() + EVENT_STREAM_HEARTBEAT_MS;
          continue;
        }
        await new Promise<void>((resolve) => {
          const timer = unref(setTimeout(resolve, untilPing));
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = undefined;
      }
    } finally {
      unsubscribe();
    }
  }));
};
