import type { Handler } from "hono";
import { streamSSE } from "hono/streaming";
import { EVENT_STREAM_HEARTBEAT_MS } from "@shared/daemon-protocol.ts";
import { RunWatchEventSchema, TimelineGate, type RunWatchEvent } from "@shared/home-dispatch-run-watch.ts";
import type { Task } from "@shared/types.ts";
import { workflowRunIsOpen, workflowRunWaitsOnOperator, type WorkflowRunSummary } from "@shared/workflow.ts";
import { workflowNameOf } from "@shared/workflow-v2/label.ts";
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
  runs: ReadonlyArray<Pick<WorkflowRunSummary, "id" | "workflowId" | "workflowName" | "status" | "phase" | "round" | "maxRepairRounds" | "updatedAt" | "actionWait" | "resumptionPolicy" | "deliveryMode"> & Partial<Pick<WorkflowRunSummary, "label" | "attention">>>;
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
      workflow: workflowNameOf(run),
      status: run.status,
      phase: run.phase || null,
      ...(run.label ? { label: run.label } : {}),
      ...(run.round > 0 ? { step: run.round } : {}),
      ...(run.round > 0 && run.maxRepairRounds > 0 ? { of: run.maxRepairRounds } : {}),
    });
    if (workflowRunWaitsOnOperator(run)) {
      events.push({ key: `attention:run:${run.id}:${run.updatedAt}`, at: run.updatedAt, kind: "attention", run: run.id, title: `${workflowNameOf(run)} is waiting on you` });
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

/** The ending a finished After work run gives the task, when it did not complete: its latest run decides. */
function afterWorkEnding(
  runs: RunWatchFacts["runs"],
  end: (outcome: "failed" | "cancelled", reason: string) => RunWatchEvent,
): RunWatchEvent | null {
  const last = [...runs].sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (last?.status === "failed") return end("failed", `${workflowNameOf(last)} failed${last.phase ? ` (${last.phase})` : ""}`);
  if (last?.status === "cancelled") return end("cancelled", `${workflowNameOf(last)} was ${last.label ? last.label.toLowerCase() : "cancelled"}`);
  return null;
}

function endingOf({ task, session }: RunWatchFacts, runs: RunWatchFacts["runs"]): RunWatchEvent | null {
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
export function liveRunWatchFacts(deps: HomeDispatchDeps, taskId: string): RunWatchFacts | null {
  const task = deps.registry.getTask(taskId);
  if (!task) return null;
  const sessionId = task.sessionId;
  const session = sessionId ? deps.registry.getSession(sessionId) : undefined;
  const started = task.dispatchedAt ?? task.createdAt;
  return {
    task,
    session: session ? { state: session.state, prUrl: session.prUrl, prNumber: session.prNumber } : null,
    reports: sessionId && deps.reports ? deps.reports.listForSession(sessionId).filter((report) => report.createdAt >= started) : [],
    runs: sessionId
      ? (deps.workflowRouter?.runs({ sessionId }) ?? [])
        .filter((run) => run.sessionId === sessionId && (run.startedAt === undefined || run.startedAt >= started))
      : [],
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
    const gate = new TimelineGate();
    let lastWrite = performance.now();
    try {
      while (!stream.aborted) {
        const facts = liveRunWatchFacts(deps, taskId);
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
