import {
  sessionActionWaitsOnOperator, workflowRunIsOpen, workflowRunOwesAction,
  type WorkflowJson, type WorkflowRunSummary,
} from "./workflow.ts";
import {
  WORKFLOW_INSPECTOR_ENTRY_PHASE, blockedPhaseClause, workflowCheckCleanupBlock, workflowResumption,
} from "./workflow-lifecycle.ts";
import { recoveryKey } from "./workflow-recovery-moves.ts";
import { isAwaiting } from "./session.ts";
import type { Session } from "./types.ts";

export interface WorkflowAttention {
  need: "hard" | "owed" | "failed" | "stall";
  stopKey: string;
  since: number;
  cause: string;
  /** This stop is postponed by work; a session event can arrive ahead of the cleared verdict. */
  deferWhileWorking?: true;
}

/** What the engine is doing for a `running` run. The run row does not move while its steps do. */
export interface WorkflowRunWork {
  /** The engine is running a step, or holds one waiting for capacity. */
  live: boolean;
  /** When a step of the current submission last started, finished or came due for a retry. */
  progressAt: number;
  /** When a live step passed its own time limit, which should already have ended it. */
  overdueSince: number | null;
}

interface AttentionContext {
  now: number;
  thresholdMs: number;
  session: (Pick<Session, "id" | "state" | "lastActivity"> & Partial<Pick<Session, "awaiting">> & { noteKey: string }) | null;
  gateState?: WorkflowJson | null;
  offerKey?: string;
  /** Read only when a running run would otherwise stall. */
  work?: () => WorkflowRunWork | null;
}

const waits: Partial<Record<WorkflowRunSummary["status"], string>> = {
  capturing: "waiting for capture",
  running: "waiting for review",
  waiting_for_session: "waiting for the session",
  waiting_for_action: "waiting for a session action",
  waiting_for_new_head: "waiting for a push",
  waiting_for_pr: "waiting for the pull request",
  waiting_for_inspector: "waiting for Inspector",
  waiting_for_evidence_readiness: "waiting for evidence",
};

export function workflowOwnerWorking(state: Session["state"] | undefined): boolean {
  return state === "starting" || state === "working";
}

/** Apply the session side of a published verdict while its matching run update is in flight. */
export function liveWorkflowAttention(
  run: WorkflowRunSummary,
  session: (Pick<Session, "id" | "state"> & Partial<Pick<Session, "awaiting">>) | null | undefined,
  now = Date.now(),
): WorkflowAttention | null {
  if (!session || session.id !== run.sessionId || session.state === "exited") return null;
  const attention = run.attention;
  if (attention && (attention.need === "stall" || attention.deferWhileWorking)
      && (workflowOwnerWorking(session.state) || isAwaiting(session, now))) return null;
  return attention ?? null;
}

/** Time affects eligibility only. The identity and words of a stop stay fixed across ticks. */
export function workflowRunAttention(run: WorkflowRunSummary, ctx: AttentionContext): WorkflowAttention | null {
  const { session } = ctx;
  if (run.bindingState !== "active" || !session || session.id !== run.sessionId
      || session.state === "exited" || session.noteKey !== run.noteKey
      || run.phase === "session_disappeared" || run.phase === "conversation_changed") return null;

  const { id, status, phase, round, updatedAt } = run;
  const working = workflowOwnerWorking(session.state);
  const awaiting = isAwaiting(session, ctx.now);
  const ownerBusy = working || awaiting;
  const since = Math.max(updatedAt, session.lastActivity ?? 0, run.wakeAt ?? 0);
  const stillProgressing = ownerBusy || ctx.now - since <= ctx.thresholdMs;
  if (status === "blocked") {
    if (run.infrastructureFailure?.retryAt != null) return null;
    const record = { status, phase, gateState: ctx.gateState ?? null };
    const resumption = workflowResumption(record);
    if (resumption?.action === "preparation" && resumption.recovery.state === "pending") return null;
    // Give readiness and automatic lease cleanup a quiet interval to heal. Cleanup
    // that explicitly requests an operator is a hard stop even while the session works.
    const automatic = resumption?.action === "readiness" || workflowCheckCleanupBlock(record)?.attention === null;
    if (automatic && stillProgressing) return null;
    return {
      need: "hard", stopKey: ctx.offerKey ?? recoveryKey(id, phase, round),
      since: updatedAt, cause: run.recovery?.retryRefusal ?? run.infrastructureFailure?.cause ?? blockedPhaseClause(phase),
      ...(automatic && { deferWhileWorking: true }),
    };
  }
  if (status === "failed") {
    return { need: "failed", stopKey: `${id}:failed:${phase}:${round}`, since: updatedAt, cause: "workflow failed" };
  }
  if (!workflowRunIsOpen(status)) return null;
  if (workflowRunOwesAction(run)) {
    const manual = status === "waiting_for_session" && !sessionActionWaitsOnOperator(run.actionWait);
    if (manual && ownerBusy) return null;
    const cause = manual ? "waiting for resubmission"
      : run.actionWait === "pull_request_wrong_branch" ? "pull request on the wrong branch"
      : run.actionWait === "pull_request_wrong_repository" ? "pull request in the wrong repository"
      : "waiting for your answer";
    return {
      need: "owed", stopKey: `${id}:owed:${phase}:${round}`, since: updatedAt, cause,
      ...(manual && { deferWhileWorking: true }),
    };
  }

  if (stillProgressing) return null;
  const stall = {
    need: "stall" as const, stopKey: `${id}:stall:${status}:${phase}:${round}`,
    since, cause: phase === WORKFLOW_INSPECTOR_ENTRY_PHASE.unadopted_pr && status === "waiting_for_pr"
      ? "waiting for GitHub Inspector to adopt the pull request"
      : waits[status] ?? "waiting for workflow progress",
  };
  const work = status === "running" ? ctx.work?.() : null;
  if (!work) return stall;
  // A step past its limit is stuck even while its siblings progress. Without one, live work is healthy.
  const overdue = work.overdueSince !== null && ctx.now - work.overdueSince > ctx.thresholdMs;
  if (work.live && !overdue) return null;
  const quietSince = Math.max(since, overdue ? work.overdueSince! : work.progressAt);
  if (ctx.now - quietSince <= ctx.thresholdMs) return null;
  return { ...stall, since: quietSince, ...(overdue && { cause: "a step has been past its time limit" }) };
}
