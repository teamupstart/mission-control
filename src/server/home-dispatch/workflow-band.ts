import type { Handler } from "hono";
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
import { sessionCallSign } from "@shared/display-name.ts";
import { stateDisplay } from "@shared/inbox/tone.ts";
import type { Session } from "@shared/types.ts";
import { workflowRunIsOpen, type WorkflowBindingSummary, type WorkflowRunDetail, type WorkflowRunSummary, type WorkflowSubmission } from "@shared/workflow.ts";
import {
  codeRabbitStageStatusLabel,
  isRecordedCodeRabbitError,
  orderedSubmissions,
  walkWorkflowStages,
  workflowStageProgress,
  type PipelineStatusTone,
  type StageWalkMember,
} from "@shared/workflow-stage-status.ts";
import { redactUnverifiedForSession } from "../workflows/session-redaction.ts";
import { redactStageEvidence } from "../workflows/stage-ledger.ts";
import { resolveCaller } from "./caller.ts";
import { sameRepo } from "./inbox.ts";
import type { HomeDispatchHandler } from "./stub.ts";

// `GET /dispatch/workflow-runs` and `GET /dispatch/workflow-runs/:id`: what the workflow band above the
// Claude Code prompt draws (`/mission-control-workflows`). Pure reads. Behind Headless mode, as every
// `/dispatch` route is.

/** Project the band from the same live registry snapshot for all groups. */
export function workflowBandList(
  summaries: readonly WorkflowRunSummary[],
  sessions: readonly Session[],
  bindings: readonly WorkflowBindingSummary[],
  historyCount: number,
  inThisRepo: (repoRoot: string | null) => boolean,
): HomeDispatchWorkflowBandRuns {
  const live = new Map(sessions.filter((session) => session.state !== "exited").map((session) => [session.id, session]));
  const activeBindings = new Map<string, WorkflowBindingSummary>();
  const bindingSessions = new Map<string, string>();
  for (const binding of bindings) {
    if (binding.state !== "active" || binding.sessionId === null || !live.has(binding.sessionId)) continue;
    bindingSessions.set(binding.id, binding.sessionId);
    const previous = activeBindings.get(binding.sessionId);
    if (!previous || binding.updatedAt > previous.updatedAt) activeBindings.set(binding.sessionId, binding);
  }

  const newest = new Map<string, WorkflowRunSummary>();
  const open: WorkflowRunSummary[] = [];
  const gone: WorkflowRunSummary[] = [];
  const history: WorkflowRunSummary[] = [];
  for (const run of summaries) {
    const { sessionId } = run;
    if (sessionId !== null && bindingSessions.get(run.bindingId) === sessionId) {
      const previous = newest.get(sessionId);
      if (!previous || byRunStart(run, previous) > 0) newest.set(sessionId, run);
    }
    if (workflowRunIsOpen(run.status)) {
      (sessionId !== null && live.has(sessionId) ? open : gone).push(run);
    } else {
      history.push(run);
    }
  }

  const liveSessions = [...activeBindings].map(([id, binding]) => {
    const session = live.get(id)!;
    const status = stateDisplay(session);
    const latest = newest.get(id);
    const repoRoot = latest?.repoRoot ?? binding.repoRoot ?? session.repoRoot ?? session.gitRoot ?? null;
    return {
      id,
      sessionName: sessionCallSign({ task: session.task }) ?? session.name,
      workflowName: latest?.workflowName ?? binding.workflowName,
      repoRoot,
      state: status.label,
      tone: status.tone === "working" || status.tone === "neutral" ? "running" as const : "waiting" as const,
      run: latest ? bandRun(latest, inThisRepo) : null,
      updatedAt: latest?.updatedAt ?? binding.updatedAt,
      inThisRepo: inThisRepo(repoRoot),
    };
  }).sort(byRepoAndRecency);

  // Older mods ignore live tabs and need the original history, including the runs those tabs show.
  const shownRunIds = new Set(Array.from(newest.values(), (run) => run.id));
  const orderedHistory = bandOrder(history, inThisRepo);
  return {
    runs: bandOrder(open, inThisRepo),
    liveSessions: liveSessions.map(({ updatedAt: _updatedAt, inThisRepo: _inThisRepo, ...session }) => session),
    sessionGoneRuns: bandOrder(gone, inThisRepo),
    history: orderedHistory.slice(0, historyCount),
    deduplicatedHistory: orderedHistory.filter((run) => !shownRunIds.has(run.id)).slice(0, historyCount),
  };
}

/** Stable even when same-millisecond runs update in a different order. */
function byRunStart(a: WorkflowRunSummary, b: WorkflowRunSummary): number {
  return (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id);
}

function bandRun(run: WorkflowRunSummary, inThisRepo: (repoRoot: string | null) => boolean): HomeDispatchWorkflowBandRun {
  return {
    id: run.id,
    status: run.status,
    workflowName: run.workflowName,
    sessionName: run.sessionName ?? null,
    repoRoot: run.repoRoot ?? null,
    inThisRepo: inThisRepo(run.repoRoot ?? null),
    round: run.round,
    maxRepairRounds: run.maxRepairRounds,
    updatedAt: run.updatedAt,
  };
}

/** The caller's repository first, each group newest first. */
function bandOrder(summaries: readonly WorkflowRunSummary[], inThisRepo: (repoRoot: string | null) => boolean): HomeDispatchWorkflowBandRun[] {
  return summaries
    .map((run) => bandRun(run, inThisRepo))
    .sort(byRepoAndRecency);
}

function byRepoAndRecency(a: Pick<HomeDispatchWorkflowBandRun, "inThisRepo" | "updatedAt">, b: Pick<HomeDispatchWorkflowBandRun, "inThisRepo" | "updatedAt">): number {
  return Number(b.inThisRepo) - Number(a.inThisRepo) || b.updatedAt - a.updatedAt;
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

// eslint-disable-next-line no-control-regex
const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g;
// eslint-disable-next-line no-control-regex
const CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ESCAPE = /\u001b[@-Z\\-_]?/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * One line of text a command, a model or a person wrote, with escape sequences and control characters
 * removed. The band draws these in a terminal that refuses a tree whose text holds an escape, so a
 * command's colour codes must never reach it. The mod strips them again; this keeps them off the wire.
 */
export function bandText(text: string): string {
  return text.replace(OSC, "").replace(CSI, "").replace(ESCAPE, "").replace(/[\t\r\n]+/g, " ").replace(CONTROL, "").trim();
}

const bandNote = (text: string | null | undefined): string | null => (text ? bandText(text) || null : null);

function lastLines(text: string, count: number): string[] {
  return text.split("\n").map((line) => bandText(line)).filter((line) => line !== "").slice(-count);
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
      title: bandText(command ? `$ ${command}` : name),
      meta: [skipped ? "skipped" : status.label, exit, ran].filter(Boolean).join(" · "),
      note: skipped ? bandNote(outcome.note)
        : isRecordedCodeRabbitError(attempt) ? bandNote(redactStageEvidence(attempt?.error ?? ""))
        : command ? bandNote(name) : null,
      tail: outcome && (tone === "failed" || tone === "running") ? lastLines(outcome.output, TAIL_LINES) : [],
    };
  }
  // A reviewer, a judge or a session action: the model calls of this attempt, summed.
  const calls = attempt ? (detail.llmCalls ?? []).filter((call) => call.nodeAttemptId === attempt.id) : [];
  const cost = calls.reduce((sum, call) => sum + (call.costUsd ?? 0), 0);
  // The detail carries one page of the run's model calls; when more remain, these figures are a floor.
  const more = detail.nextLlmCallAfter ? "+" : "";
  return {
    key,
    tone,
    title: bandText(name),
    meta: [
      status.label,
      attempt?.model ?? "",
      calls.length === 0 ? "" : `${calls.length}${more} call${calls.length === 1 && !more ? "" : "s"}`,
      ran,
      cost > 0 ? `$${cost.toFixed(2)}${more}` : "",
    ].filter(Boolean).join(" · "),
    note: bandNote(verdictSummary(attempt?.verdict ?? null) ?? attempt?.error),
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
    stages: progress.stages.map((stage, i) => {
      const walkedStage = walk.stages![i]!;
      const statusLabel = codeRabbitStageStatusLabel(walkedStage);
      return {
        name: stage.name,
        tone: stage.tone,
        ...(statusLabel ? { statusLabel } : {}),
        members: stage.members,
        rows: walkedStage.members.map((walked, m) =>
          bandRow(detail, stage.members[m]?.name ?? "?", stage.members[m]?.tone ?? walked.status.tone, walked, now)),
        opensPullRequest: walkedStage.members.some(opensPullRequest),
      };
    }),
  };
}

/**
 * `GET /dispatch/workflow-runs?session=&repo=&history=N`: live bindings, open runs and the newest N
 * finished runs for each client view, with the caller's repository first in each group.
 */
export const workflowBandRunsHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const query = HomeDispatchWorkflowBandQuerySchema.safeParse(c.req.query());
  if (!query.success) return c.json({ error: "invalid query" }, 400);
  const outcome = await resolveCaller(deps, c, { sessionId: query.data.session, repo: query.data.repo });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  const repoRoot = outcome.resolved.caller.repoRoot;
  const workflowRouter = deps.workflowRouter;
  return c.json(workflowBandList(
    workflowRouter?.runs() ?? [],
    deps.registry.sessionList(),
    workflowRouter?.bindingSummaries() ?? [],
    query.data.history ?? WORKFLOW_BAND_HISTORY_DEFAULT,
    (root) => sameRepo(root, repoRoot),
  ));
};

/**
 * `GET /dispatch/workflow-runs/:id?session=&repo=&round=N`: one run's stages at one round, for a caller
 * `resolveCaller` accepts, as the list is. The detail is redacted as
 * every session's read of a run is before anything is drawn from it.
 */
export const workflowBandDetailHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const query = HomeDispatchWorkflowBandViewQuerySchema.safeParse(c.req.query());
  if (!query.success) return c.json({ error: "invalid query" }, 400);
  const outcome = await resolveCaller(deps, c, { sessionId: query.data.session, repo: query.data.repo });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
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
