import type { Handler } from "hono";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import { sessionCallSign } from "@shared/display-name.ts";
import {
  NOT_IN_REPOSITORY_CODE,
  SessionListQuerySchema,
  compareSessionRows,
  type SessionList,
  type SessionListQuery,
  type SessionRow,
  type SessionRowKind,
  type SessionRowState,
} from "@shared/home-dispatch-sessions.ts";
import { sessionModelLabel } from "@shared/model.ts";
import { taskHasRepository } from "@shared/task.ts";
import type { Session } from "@shared/types.ts";
import { resolveRepoRoot } from "../repos.ts";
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
  /** Ids of sessions holding an open attention-inbox item. */
  needsYou: ReadonlySet<string>;
}

function kindOf(session: Session, residentName: string | null): SessionRowKind {
  if (residentName !== null || session.task?.kind === "resident") return "resident";
  return session.task ? "task" : "ad-hoc";
}

/** One session as a row. Pure, so a test shapes rows from fixtures without a daemon. */
export function sessionRow(session: Session, inputs: SessionRowInputs): SessionRow {
  const task = session.task;
  const residentName = task ? inputs.residentName(task.id) : null;
  const kind = kindOf(session, residentName);
  const callSign = sessionCallSign({ task: task ?? null });
  const model = sessionModelLabel(session);
  // A resident without a repository runs in a workspace directory, which is not a repository.
  const repoRoot = (task && !taskHasRepository(task) ? null : session.repoRoot ?? session.gitRoot) ?? null;
  const repoName = repoNameOf(repoRoot);
  const taskLabel = kind === "resident" ? residentName ?? task?.title ?? null : kind === "task" ? task?.title ?? null : null;
  const effort = session.meta?.thinkingLevel ?? session.meta?.nativeEffort ?? null;
  const costUsd = session.cost?.costUsd ?? null;
  const contextPct = session.meta?.contextPct ?? null;
  const lastActivityAt = session.lastActivity ?? session.lastSeen;
  const startedAt = session.startedAt ?? session.firstSeen;
  return {
    sessionId: session.id,
    ...(task ? { taskId: task.id } : {}),
    kind,
    name: callSign ?? session.name,
    ...(callSign ? { callSign } : {}),
    state: sessionRowState(session),
    agent: session.agent,
    provider: AGENT_IDENTITY[session.agent].label,
    runtime: session.runtime,
    ...(model ? { model } : {}),
    ...(taskLabel ? { task: taskLabel } : {}),
    ...(repoRoot ? { repoRoot } : {}),
    ...(repoName ? { repoName } : {}),
    ...(session.gitBranch ? { branch: session.gitBranch } : {}),
    ...(effort ? { effort } : {}),
    ...(costUsd !== null ? { costUsd } : {}),
    ...(contextPct !== null ? { contextPct } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(lastActivityAt ? { lastActivityAt } : {}),
    needsYou: inputs.needsYou.has(session.id),
  };
}

/** The same repository: equal as written, or the same directory once symlinks are followed. */
function sameRoot(a: string | null | undefined, b: string | null): boolean {
  return a != null && b !== null && (a === b || sameRepo(a, b));
}

/** A `--repo` value that names a path rather than a repository's short name. */
function looksLikePath(value: string): boolean {
  return /[\\/]/.test(value) || value.startsWith(".") || value.startsWith("~");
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
): SessionRow[] {
  return rows.filter((row) => {
    if (!query.all && (row.state === "ended" || row.state === "recoverable")) return false;
    if (query.state && !query.state.includes(row.state)) return false;
    if (query.provider && !query.provider.includes(row.agent)) return false;
    if (hereRoot !== null && !sameRoot(row.repoRoot, hereRoot)) return false;
    if (repoFilters) {
      const named = row.repoName !== undefined && repoFilters.names.includes(row.repoName.toLowerCase());
      const pathed = repoFilters.roots.some((root) => sameRoot(row.repoRoot, root));
      if (!named && !pathed) return false;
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
    ...(c.req.query("here") ? { here: c.req.query("here") } : {}),
    ...(many("repo") ? { repo: many("repo") } : {}),
    ...(many("state") ? { state: many("state") } : {}),
    ...(many("provider") ? { provider: many("provider") } : {}),
  });
}

/** `GET /dispatch/sessions?all=&here=&repo=&state=&provider=`. */
export const sessionListHandler: HomeDispatchHandler = (deps: HomeDispatchDeps): Handler => async (c) => {
  const query = queryOf(c);
  if (!query.success) return c.json({ error: "invalid query" }, 400);
  const filters = query.data;

  let hereRoot: string | null = null;
  if (filters.here !== undefined) {
    hereRoot = await resolveRepoRoot(filters.here);
    if (hereRoot === null) {
      return c.json({ error: "the working directory is not inside a repository", code: NOT_IN_REPOSITORY_CODE }, 400);
    }
  }
  let repoFilters: { names: string[]; roots: string[] } | null = null;
  if (filters.repo) {
    repoFilters = { names: [], roots: [] };
    for (const value of filters.repo) {
      if (!looksLikePath(value)) {
        repoFilters.names.push(value.toLowerCase());
        continue;
      }
      repoFilters.roots.push((await resolveRepoRoot(value)) ?? value);
    }
  }

  const { registry } = deps;
  const runs = new Map(registry.listResidentRuns().map((run) => [run.taskId, run]));
  const residentName = (taskId: string): string | null => {
    const run = runs.get(taskId);
    if (!run) return null;
    return registry.getResidentProfile(run.profileId)?.name ?? run.personaName ?? run.profileId;
  };
  const needsYou = registry.sessionsNeedingYou();
  const rows = registry.sessionList().map((session) => sessionRow(session, { residentName, needsYou }));
  const body: SessionList = { sessions: orderRows(filterRows(rows, filters, repoFilters, hereRoot)) };
  return c.json(body);
};
