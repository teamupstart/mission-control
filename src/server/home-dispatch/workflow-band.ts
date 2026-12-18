import type { Handler } from "hono";
import { HEADLESS_WORKFLOW_BAND_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  WORKFLOW_BAND_HISTORY_DEFAULT,
  HomeDispatchWorkflowBandQuerySchema,
  HomeDispatchWorkflowBandViewQuerySchema,
  workflowBandPullRequest,
  type HomeDispatchWorkflowBandRow,
  type HomeDispatchWorkflowBandRun,
  type HomeDispatchWorkflowBandRuns,
  type HomeDispatchWorkflowBandView,
} from "@shared/home-dispatch-workflow-band.ts";
import { workflowRunIsOpen, type WorkflowRunDetail, type WorkflowRunSummary, type WorkflowSubmission } from "@shared/workflow.ts";
import {
  orderedSubmissions,
  walkWorkflowStages,
  workflowStageProgress,
  type PipelineStatusTone,
  type StageWalkMember,
} from "@shared/workflow-stage-status.ts";
import { disabledFeatureResponse, featureEnabled } from "../feature-flags/index.ts";
import { redactUnverifiedForSession } from "../workflows/session-redaction.ts";
import { resolveCaller } from "./caller.ts";
import { sameRepo } from "./inbox.ts";
import type { HomeDispatchHandler } from "./stub.ts";

// `GET /dispatch/workflow-runs` and `GET /dispatch/workflow-runs/:id`: what the workflow band above the
// Claude Code prompt draws (`/mission-control-workflows`). Pure reads. Behind Headless mode, as every
// `/dispatch` route is, and behind the band's own preview flag, read per request so it applies live.

/**
 * The runs worth a tab: open, and bound to a session that is alive now. A run whose session has gone
 * stays open on the dashboard until someone resolves it, but nothing in it will move, so the band
 * leaves it out. The caller's repository first, each group newest first.
 */
export function workflowBandRuns(
  summaries: readonly WorkflowRunSummary[],
  liveSessionIds: ReadonlySet<string>,
  inThisRepo: (repoRoot: string | null) => boolean,
): HomeDispatchWorkflowBandRun[] {
  return bandOrder(summaries.filter((run) => workflowRunIsOpen(run.status) && run.sessionId !== null && liveSessionIds.has(run.sessionId)), inThisRepo);
}

/**
 * The band's history: the newest `count` finished runs (completed, failed or cancelled), whether or not
 * their session is still open, ordered as the live runs are and counted after that ordering.
 */
export function workflowBandHistory(
  summaries: readonly WorkflowRunSummary[],
  count: number,
  inThisRepo: (repoRoot: string | null) => boolean,
): HomeDispatchWorkflowBandRun[] {
  return bandOrder(summaries.filter((run) => !workflowRunIsOpen(run.status)), inThisRepo).slice(0, count);
}

/** The caller's repository first, each group newest first. */
function bandOrder(summaries: readonly WorkflowRunSummary[], inThisRepo: (repoRoot: string | null) => boolean): HomeDispatchWorkflowBandRun[] {
  return summaries
    .map((run) => ({
      id: run.id,
      status: run.status,
      workflowName: run.workflowName,
      sessionName: run.sessionName ?? null,
      repoRoot: run.repoRoot ?? null,
      inThisRepo: inThisRepo(run.repoRoot ?? null),
      round: run.round,
      maxRepairRounds: run.maxRepairRounds,
      updatedAt: run.updatedAt,
    }))
    .sort((a, b) => Number(b.inThisRepo) - Number(a.inThisRepo) || b.updatedAt - a.updatedAt);
}

/**
 * The submission the band walks for one round: its newest that runs the graph, else its newest. A
 * round's later segments carry its earlier passes, so the newest is where the round stands.
 */
function submissionForRound(submissions: readonly WorkflowSubmission[], round: number): WorkflowSubmission | undefined {
  const inRound = submissions.filter((sub) => sub.round === round);
  return inRound.findLast((sub) => sub.mode !== "inspector_only") ?? inRound.at(-1);
}

/**
 * The round shown until the person picks one: the newest that walks the graph. An Inspector-only round
 * runs no stages, so a run that just shipped would otherwise open on nothing.
 */
function defaultRound(submissions: readonly WorkflowSubmission[]): number | undefined {
  return submissions.findLast((sub) => sub.mode !== "inspector_only")?.round ?? submissions.at(-1)?.round;
}

const TAIL_LINES = 3;

export function duration(ms: number | null): string {
  if (ms === null || ms < 0) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

function lastLines(text: string, count: number): string[] {
  return text.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim() !== "").slice(-count);
}

/** A reviewer's verdict is untyped JSON; its `summary`, when it has one, is the line the band shows. */
function verdictSummary(verdict: unknown): string | null {
  if (!verdict || typeof verdict !== "object" || Array.isArray(verdict)) return null;
  const summary = (verdict as Record<string, unknown>).summary;
  return typeof summary === "string" && summary.trim() !== "" ? summary : null;
}

function bandRow(detail: WorkflowRunDetail, name: string, tone: PipelineStatusTone, walked: StageWalkMember, now: number): HomeDispatchWorkflowBandRow {
  const { attempt, outcome, status } = walked;
  const startedAt = attempt?.startedAt ?? null;
  const ran = attempt && startedAt !== null
    ? duration((attempt.finishedAt ?? (attempt.state === "running" ? now : startedAt)) - startedAt)
    : "";
  const key = walked.member.nodeId ?? name;
  if (walked.member.kind === "check") {
    const command = outcome?.command?.length ? outcome.command.join(" ") : null;
    const exit = outcome?.exitCode === null || outcome?.exitCode === undefined ? "" : `exit ${outcome.exitCode}`;
    const skipped = outcome?.status === "skipped";
    return {
      key,
      tone,
      title: command ? `$ ${command}` : name,
      meta: [skipped ? "skipped" : status.label, exit, ran].filter(Boolean).join(" · "),
      note: skipped ? outcome.note : command ? name : null,
      tail: outcome && (tone === "failed" || tone === "running") ? lastLines(outcome.output, TAIL_LINES) : [],
    };
  }
  // A reviewer, a judge or a session action: the model calls of this attempt, summed.
  const calls = attempt ? (detail.llmCalls ?? []).filter((call) => call.nodeAttemptId === attempt.id) : [];
  const cost = calls.reduce((sum, call) => sum + (call.costUsd ?? 0), 0);
  return {
    key,
    tone,
    title: name,
    meta: [
      status.label,
      attempt?.model ?? "",
      calls.length === 0 ? "" : `${calls.length} call${calls.length === 1 ? "" : "s"}`,
      ran,
      cost > 0 ? `$${cost.toFixed(2)}` : "",
    ].filter(Boolean).join(" · "),
    note: verdictSummary(attempt?.verdict ?? null) ?? attempt?.error ?? null,
    tail: [],
  };
}

const opensPullRequest = ({ node }: StageWalkMember): boolean =>
  node?.kind === "session_action" && "action" in node && node.action.completion.kind === "pull_request";

/**
 * One run at one round, walked with the dashboard's own stage fold. `round` absent (or not one of the
 * run's) walks the default round. The fold reads the newest submission it is handed, so it is handed
 * the submissions up to the chosen round's.
 */
export function workflowBandView(detail: WorkflowRunDetail, round: number | undefined, now: number): HomeDispatchWorkflowBandView {
  const submissions = orderedSubmissions(detail);
  const rounds = [...new Set(submissions.map((sub) => sub.round))].sort((a, b) => a - b);
  const pullRequest = workflowBandPullRequest(detail.inspectorGate?.state ?? null);
  const empty: HomeDispatchWorkflowBandView = { runId: detail.run.id, rounds, round: null, stages: null, current: null, pullRequest };
  const number = round !== undefined && rounds.includes(round) ? round : defaultRound(submissions);
  const submission = number === undefined ? undefined : submissionForRound(submissions, number);
  if (number === undefined || !submission) return empty;
  const shown = { ...empty, round: { number, inspectorOnly: submission.mode === "inspector_only" } };

  const upTo = { ...detail, submissions: submissions.slice(0, submissions.indexOf(submission) + 1) };
  const walk = walkWorkflowStages(upTo);
  const progress = workflowStageProgress(upTo);
  if (!walk?.stages || !progress) return shown;
  return {
    ...shown,
    current: progress.current,
    stages: progress.stages.map((stage, i) => ({
      name: stage.name,
      tone: stage.tone,
      members: stage.members,
      rows: (walk.stages![i]?.members ?? []).map((walked, m) =>
        bandRow(detail, stage.members[m]?.name ?? "?", stage.members[m]?.tone ?? walked.status.tone, walked, now)),
      opensPullRequest: walk.stages![i]?.members.some(opensPullRequest) ?? false,
    })),
  };
}

/**
 * `GET /dispatch/workflow-runs?session=&repo=&history=N`: the open runs of live sessions, and the newest
 * N finished runs after them, the caller's repository first in each.
 */
export const workflowBandRunsHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  if (!featureEnabled(HEADLESS_WORKFLOW_BAND_FLAG_ID)) return disabledFeatureResponse(c, HEADLESS_WORKFLOW_BAND_FLAG_ID);
  const query = HomeDispatchWorkflowBandQuerySchema.safeParse(c.req.query());
  if (!query.success) return c.json({ error: "invalid query" }, 400);
  const outcome = await resolveCaller(deps, c, { sessionId: query.data.session, repo: query.data.repo });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  const repoRoot = outcome.resolved.caller.repoRoot;
  const live = new Set(deps.registry.sessionList().filter((s) => s.state !== "exited").map((s) => s.id));
  const summaries = deps.workflows?.runs() ?? [];
  const here = (root: string | null) => sameRepo(root, repoRoot);
  const body: HomeDispatchWorkflowBandRuns = {
    runs: workflowBandRuns(summaries, live, here),
    history: workflowBandHistory(summaries, query.data.history ?? WORKFLOW_BAND_HISTORY_DEFAULT, here),
  };
  return c.json(body);
};

/**
 * `GET /dispatch/workflow-runs/:id?round=N`: one run's stages at one round. The detail is redacted as
 * every session's read of a run is before anything is drawn from it.
 */
export const workflowBandDetailHandler: HomeDispatchHandler = (deps): Handler => (c) => {
  if (!featureEnabled(HEADLESS_WORKFLOW_BAND_FLAG_ID)) return disabledFeatureResponse(c, HEADLESS_WORKFLOW_BAND_FLAG_ID);
  const query = HomeDispatchWorkflowBandViewQuerySchema.safeParse(c.req.query());
  if (!query.success) return c.json({ error: "invalid query" }, 400);
  const manager = deps.workflows;
  if (!manager) return c.json({ error: "Workflow manager unavailable" }, 503);
  const found = manager.run(c.req.param("id") ?? "");
  if (found.kind === "corrupt") return c.json({ error: "workflow run data is malformed", code: "workflow_run_corrupt" }, 500);
  if (found.kind !== "found") return c.json({ error: "no such workflow run", code: "workflow_run_not_found" }, 404);
  // The redaction rewrites in place, and the manager may hand back what it holds.
  const detail = redactUnverifiedForSession(structuredClone(found.detail));
  const body: HomeDispatchWorkflowBandView = workflowBandView(detail, query.data.round, Date.now());
  return c.json(body);
};
