import type { Handler } from "hono";
import { streamSSE } from "hono/streaming";
import { EVENT_STREAM_HEARTBEAT_MS } from "@shared/daemon-protocol.ts";
import { RunWatchEventSchema, TimelineGate, type RunWatchEvent } from "@shared/home-dispatch-run-watch.ts";
import type { Task } from "@shared/types.ts";
import { workflowRunIsOpen, workflowRunWaitsOnOperator, type WorkflowRunSummary } from "@shared/workflow.ts";
import { endedOnShutdown } from "../http-shutdown.ts";
import { unref } from "../util/timers.ts";
import { reviewBelongsTo } from "./approval.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";

// `GET /dispatch/runs/:taskId/events`: the compact timeline `mctl run --watch` prints. It is a
// projection of what the daemon already holds for one task (the task, its session, the reports the
// agent posted, its After work run, its pull request and the questions that wait on the operator),
// so no second source of truth exists. Every event has a stable key: a client that reconnects is
// sent the whole timeline again and prints each key once.

/** The facts one projection reads, as plain values, so a test can answer from fixtures and run the real rules. */
export interface RunWatchFacts {
  task: Pick<Task, "workflowId" | "status" | "error" | "updatedAt" | "createdAt" | "dispatchedAt" | "completedAt" | "outcomeUrl">;
  /** The session's state, or null when the task has none (yet). */
  session: { state: string; prUrl: string | null; prNumber: number | null } | null;
  reports: ReadonlyArray<{ id: string; title: string; body: string; createdAt: number }>;
  runs: ReadonlyArray<Pick<WorkflowRunSummary, "id" | "workflowId" | "workflowName" | "status" | "phase" | "round" | "maxRepairRounds" | "updatedAt" | "actionWait" | "resumptionPolicy" | "deliveryMode" | "repoRoot">>;
  /**
   * The time the facts were read. A done task whose armed After work has no run yet is held open for
   * `AFTER_WORK_GRACE_MS` after it completed; a caller that leaves this out has no such wait.
   */
  now?: number;
  /** Questions and reviews the task's session has open, which only the operator can answer. */
  pending: ReadonlyArray<{ id: string; title: string; createdAt: number }>;
}

const firstLine = (text: string): string | undefined => {
  const line = text.split("\n").find((candidate) => candidate.trim() !== "")?.trim();
  return line ? line.slice(0, 200) : undefined;
};

/** The pull request number a GitHub link ends in, when it is one. */
const prNumberOf = (url: string): number | undefined => {
  const match = /\/pull\/(\d+)(?:[/?#].*)?$/.exec(url);
  return match ? Number(match[1]) : undefined;
};

/**
 * The task's timeline so far, oldest first. The last event is the ending, and only once the task
 * and its After work are both over: a task that is `done` while its workflow still runs is still
 * being watched.
 */
export function projectRunWatch(facts: RunWatchFacts): RunWatchEvent[] {
  const { task, session } = facts;
  const events: RunWatchEvent[] = [{ key: `state:${task.status}`, at: task.updatedAt, kind: "state", state: task.status }];

  for (const report of facts.reports) {
    const body = firstLine(report.body);
    events.push({ key: `report:${report.id}`, at: report.createdAt, kind: "report", title: report.title, ...(body ? { body } : {}) });
  }
  // Only the After work this task armed counts. Another workflow bound to the same session later
  // (or any, for a task started with no After work) is not this task's to wait for or fail on.
  const runs = afterWorkRuns(facts);
  for (const run of runs) {
    // Keyed by the run's last update, so each transition is its own occurrence and a replay is not.
    events.push({
      key: `workflow:${run.id}:${run.status}:${run.phase}:${run.round}:${run.updatedAt}`,
      at: run.updatedAt,
      kind: "workflow",
      run: run.id,
      workflow: run.workflowName,
      status: run.status,
      phase: run.phase || null,
      ...(run.round > 0 ? { step: run.round } : {}),
      ...(run.round > 0 && run.maxRepairRounds > 0 ? { of: run.maxRepairRounds } : {}),
    });
    if (workflowRunWaitsOnOperator(run)) {
      events.push({ key: `attention:run:${run.id}:${run.updatedAt}`, at: run.updatedAt, kind: "attention", run: run.id, title: `${run.workflowName} is waiting on you` });
    }
  }
  const prUrl = session?.prUrl ?? (task.outcomeUrl && prNumberOf(task.outcomeUrl) ? task.outcomeUrl : null);
  if (prUrl) {
    const number = session?.prUrl ? (session.prNumber ?? prNumberOf(prUrl)) : prNumberOf(prUrl);
    events.push({ key: `pr:${prUrl}`, at: task.updatedAt, kind: "pr", url: prUrl, ...(number ? { number } : {}) });
  }
  for (const question of facts.pending) {
    events.push({ key: `attention:${question.id}`, at: question.createdAt, kind: "attention", title: question.title });
  }

  const ending = endingOf(facts, runs);
  events.sort((a, b) => a.at - b.at);
  if (ending) events.push(ending);
  return events;
}

/** The runs of the workflow this task armed, which is none for a task that armed none. */
function afterWorkRuns({ task, runs }: RunWatchFacts): RunWatchFacts["runs"] {
  return task.workflowId ? runs.filter((run) => run.workflowId === task.workflowId) : [];
}

/** How long a done task waits for its armed After work to create a run before the watch ends as done. */
export const AFTER_WORK_GRACE_MS = 30_000;

/**
 * The ending a finished After work gives the task, when it did not complete. One run reviews one
 * repository, so the latest run of each repository is read and a failure in any of them counts: a
 * later success in one repository does not hide a failure in another.
 */
function afterWorkEnding(
  runs: RunWatchFacts["runs"],
  end: (outcome: "failed" | "cancelled", reason: string) => RunWatchEvent,
): RunWatchEvent | null {
  const latest = new Map<string, RunWatchFacts["runs"][number]>();
  for (const run of runs) {
    const key = run.repoRoot ?? "";
    const held = latest.get(key);
    if (!held || run.updatedAt > held.updatedAt) latest.set(key, run);
  }
  const lasts = [...latest.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  const failed = lasts.find((run) => run.status === "failed");
  if (failed) return end("failed", `${failed.workflowName} failed${failed.phase ? ` (${failed.phase})` : ""}`);
  const cancelled = lasts.find((run) => run.status === "cancelled");
  if (cancelled) return end("cancelled", `${cancelled.workflowName} was cancelled`);
  return null;
}

function endingOf({ task, session, now }: RunWatchFacts, runs: RunWatchFacts["runs"]): RunWatchEvent | null {
  const at = task.completedAt ?? task.updatedAt;
  const end = (outcome: "done" | "failed" | "killed" | "cancelled", reason?: string): RunWatchEvent => ({
    key: `end:${outcome}`,
    at,
    kind: "end",
    outcome,
    ...(reason ? { reason } : {}),
  });
  switch (task.status) {
    case "failed":
      return end("failed", task.error ?? "the task failed");
    case "cancelled":
      return end("cancelled", task.error ?? "the task was cancelled");
    case "done": {
      if (runs.some((run) => workflowRunIsOpen(run.status))) return null;
      // An armed After work that has not created its run yet (the task was completed by hand, or the run
      // is a moment away) is waited for, so exit 0 still means the After work finished.
      if (task.workflowId && runs.length === 0 && now !== undefined && now - at < AFTER_WORK_GRACE_MS) return null;
      return afterWorkEnding(runs, end) ?? end("done");
    }
    case "running":
    case "dispatching":
      // A delivery workflow that failed or was cancelled before the pull request merged can leave the
      // task running for good, so the After work's own ending is read while the task is still active.
      if (!runs.some((run) => workflowRunIsOpen(run.status))) {
        const ended = afterWorkEnding(runs, end);
        if (ended) return ended;
      }
      return session?.state === "exited" ? end("killed", "the agent's session ended before the task finished") : null;
    default:
      return null;
  }
}

/** The facts as the daemon holds them right now, or null when there is no such task. */
export function liveRunWatchFacts(deps: HomeDispatchDeps, taskId: string, knownRuns: Set<string> = new Set()): RunWatchFacts | null {
  const task = deps.registry.getTask(taskId);
  if (!task) return null;
  const sessionId = task.sessionId;
  const session = sessionId ? deps.registry.getSession(sessionId) : undefined;
  const started = task.dispatchedAt ?? task.createdAt;
  // A run outlives its session: `orphanBinding` clears the run's sessionId and blocks it. A run this watch
  // has already matched to the task stays matched by id, so an orphaned After work still holds the ending.
  const runs = (deps.workflows?.runs() ?? []).filter((run) => {
    const mine = knownRuns.has(run.id) || (Boolean(sessionId) && run.sessionId === sessionId && (run.startedAt === undefined || run.startedAt >= started));
    if (mine) knownRuns.add(run.id);
    return mine;
  });
  return {
    task,
    session: session ? { state: session.state, prUrl: session.prUrl, prNumber: session.prNumber } : null,
    reports: sessionId && deps.reports ? deps.reports.listForSession(sessionId).filter((report) => report.createdAt >= started) : [],
    runs,
    now: Date.now(),
    pending: sessionId ? deps.registry.actionablePendingReviews(sessionId).filter((review) => reviewBelongsTo(task, review.createdAt)) : [],
  };
}

/** How often the projection is re-read while no registry event wakes it (workflow runs have their own manager). */
const REFRESH_MS = 1000;

export const runWatchHandler: HomeDispatchHandler = (deps): Handler => (c) => {
  const taskId = c.req.param("taskId") ?? "";
  if (!liveRunWatchFacts(deps, taskId)) return c.json({ error: "no such task" }, 404);
  return streamSSE(c, endedOnShutdown(async (stream) => {
    let wake: (() => void) | null = null;
    const unsubscribe = deps.registry.subscribe(() => wake?.());
    stream.onAbort(() => {
      unsubscribe();
      wake?.();
    });
    const sent = new Set<string>();
    const knownRuns = new Set<string>();
    const gate = new TimelineGate();
    let lastWrite = performance.now();
    try {
      while (!stream.aborted) {
        const facts = liveRunWatchFacts(deps, taskId, knownRuns);
        // A task deleted while watched ends the stream; the client reports that it is gone.
        if (!facts) return;
        let ended = false;
        for (const event of projectRunWatch(facts)) {
          if (sent.has(event.key)) continue;
          sent.add(event.key);
          if (!gate.admit(event)) continue;
          await stream.writeSSE({ data: JSON.stringify(RunWatchEventSchema.parse(event)) });
          lastWrite = performance.now();
          if (event.kind === "end") ended = true;
        }
        if (ended) return;
        if (performance.now() - lastWrite >= EVENT_STREAM_HEARTBEAT_MS) {
          await stream.writeSSE({ event: "ping", data: "" });
          lastWrite = performance.now();
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          unref(setTimeout(resolve, REFRESH_MS));
        });
        wake = null;
      }
    } finally {
      unsubscribe();
    }
  }));
};
