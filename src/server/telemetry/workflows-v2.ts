import {
  WORKFLOW_FINDING_EVENT, WORKFLOW_REVIEW_EVENT, WORKFLOW_RUN_EVENT, WORKFLOW_SUBMISSION_EVENT, workflowModel,
} from "@shared/telemetry-sources/workflows.ts";
import { v2RunIsOpen, type V2RunState } from "@shared/workflow-v2/lists.ts";
import { V2_SUMMARY_STATUS } from "@shared/workflow-v2/summary.ts";
import { openDb } from "../db.ts";
import type { BindingRow, ResultRow, RoundRow, RunRow } from "../workflows-v2/store.ts";
import { workflowAuthorContext } from "./sessions.ts";
import { readSourceState, writeSourceState } from "./source-state.ts";
import { emit, observeWorkflowWrite, unknownAuthor, type Author, type Context, type WorkflowObservationScope } from "./workflows.ts";

// V2's runs as the workflow events V1 reports: runs, rounds, reviews and findings, with
// `engine: "v2"`. Observations only. Nothing here decides anything, and a failure here costs an event.

export interface V2Observed { run: RunRow; binding: BindingRow; workflowId: string | null; builtin: boolean | null }

interface RunState { state: V2RunState; since: number; start: number | null; revision: number; from: number }

const WAIT: Record<V2RunState, "none" | "agent" | "human"> = {
  working: "agent", step: "agent", judging: "none", asking: "human", finished: "none", stopped: "none",
};

const authorKey = (runId: string, round: number) => `v2-author:${runId}:${round}`;

function contextOf(scope: WorkflowObservationScope, { run, binding, workflowId, builtin }: V2Observed, now: number): Context {
  const author = readSourceState<Author>(scope.namespace, authorKey(run.id, run.round), now);
  return {
    facts: { ...(author?.facts ?? unknownAuthor), workflow: builtin === null ? "unknown" : builtin ? "builtin" : "custom", engine: "v2" },
    refs: {
      ...author?.refs, run_id: run.id, binding_id: binding.id, version_id: run.workflowVersionId,
      ...(workflowId ? { workflow_id: workflowId } : {}),
      submission_id: `${run.id}:${run.round}`,
    },
  };
}

/** In the write that starts a round, so who does the work is read while it is certain. */
export function observeV2Round(of: V2Observed, by: RoundRow["startedBy"], now: number): void {
  const { run, binding } = of;
  observeWorkflowWrite(openDb(), (scope) => {
    const author = binding.sessionId ? workflowAuthorContext(binding.sessionId) : { facts: unknownAuthor, refs: {} };
    writeSourceState(scope.namespace, authorKey(run.id, run.round), {
      ...author, refs: { ...author.refs, ...(binding.sessionId ? { session_id: binding.sessionId } : {}) },
    }, now);
    emit(scope, WORKFLOW_SUBMISSION_EVENT, `v2-round:${run.id}:${run.round}`, contextOf(scope, of, now), {
      round: run.round, segment: 0, repair_round: run.round > 1, trigger: by === "operator" ? "manual" : "automatic", pickup: "unknown",
    }, now);
    observeRun(scope, of, now, run.round === 1);
  });
}

/** Whenever a run changed: where it stands now, and what its judges have said since. */
export function observeV2Run(of: V2Observed, results: readonly ResultRow[], now: number): void {
  observeWorkflowWrite(openDb(), (scope) => {
    const from = observeRun(scope, of, now, false);
    for (const row of results) if (row.round === of.run.round) observeReview(scope, of, row, from, now);
  });
}

/** Answers with the moment this audience began to follow the run. What happened before isn't reported. */
function observeRun(scope: WorkflowObservationScope, of: V2Observed, now: number, created: boolean): number {
  const { run, binding } = of;
  const key = `v2-run:${run.id}`;
  const previous = readSourceState<RunState>(scope.namespace, key, now);
  if (previous?.state === run.state) return previous.from;
  const ended = !v2RunIsOpen(run.state);
  const from = previous?.from ?? now;
  // An old run that is looked at again after a restart has nothing new to say.
  if (!previous && ended && (run.endedAt ?? 0) < now) return from;
  const start = previous?.start ?? (created ? run.createdAt : null);
  const revision = (previous?.revision ?? 0) + 1;
  const wait = WAIT[run.state];
  const before = previous ? WAIT[previous.state] : null;
  const at = ended ? run.endedAt ?? now : now;
  emit(scope, WORKFLOW_RUN_EVENT, ended ? `${key}:finished` : `${key}:${from}:${revision}`, contextOf(scope, of, now), {
    observation: ended ? "finished" : created ? "started" : "changed", status: V2_SUMMARY_STATUS[run.state],
    automation_eligibility: binding.deliveryMode === "live" ? "eligible" : "human_gate",
    wait, previous_wait: before ?? "unknown",
    wait_ms: previous && before !== wait ? Math.max(0, now - previous.since) : null,
    duration_ms: ended && start !== null ? Math.max(0, at - start) : null,
    time_quality: start === null ? "unknown" : "wall_clock",
  }, now);
  writeSourceState(scope.namespace, key, {
    state: run.state, since: before === wait ? previous!.since : now, start, revision, from,
  } satisfies RunState, now);
  return from;
}

function observeReview(scope: WorkflowObservationScope, of: V2Observed, row: ResultRow, from: number, now: number): void {
  // A judge that passed earlier and wasn't asked again gave no new review.
  if (row.kind !== "judge" || row.state !== "done" || row.reusedRound !== null || (row.finishedAt ?? 0) < from) return;
  if (row.outcome !== "passed" && row.outcome !== "failed") return;
  const key = `v2-review:${row.id}`;
  if (readSourceState(scope.namespace, key, now)) return;
  const context = contextOf(scope, of, now);
  const refs = { attempt_id: row.id, node_id: row.nodeId };
  const reviewer = { reviewer_model: workflowModel(row.model), reviewer_runner: row.runner ?? "unknown", reviewer_effort: "unknown" };
  emit(scope, WORKFLOW_REVIEW_EVENT, key, context, {
    ...reviewer, verdict: row.outcome === "passed" ? "pass" : "fail", directive: Boolean(of.run.members[row.nodeId]?.feedback),
  }, now, refs);
  // V2's judges don't sort their findings into topics.
  if (row.outcome === "failed") row.findings.forEach((_finding, index) => {
    emit(scope, WORKFLOW_FINDING_EVENT, `v2-finding:${row.id}:${index}`, context, {
      category: "unknown", category_version: 1, category_source: "unknown", basis: "unknown", reviewer_model: reviewer.reviewer_model,
    }, now, refs);
  });
  writeSourceState(scope.namespace, key, true, now);
}
