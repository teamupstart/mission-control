import { workflowRunIsOpen, workflowRunOwesAction, type WorkflowJson, type WorkflowRunSummary } from "./workflow.ts";
import { blockedPhaseClause, workflowCheckCleanupBlock, workflowResumption } from "./workflow-lifecycle.ts";
import { recoveryKey } from "./workflow-recovery-moves.ts";
import type { Session } from "./types.ts";

export interface WorkflowAttention {
  need: "hard" | "owed" | "failed" | "stall";
  stopKey: string;
  since: number;
  cause: string;
}

interface AttentionContext {
  now: number;
  thresholdMs: number;
  session: (Pick<Session, "id" | "state" | "lastActivity"> & { noteKey: string }) | null;
  gateState?: WorkflowJson | null;
  offerKey?: string;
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

/** Time affects eligibility only. The identity and words of a stop stay fixed across ticks. */
export function workflowRunAttention(run: WorkflowRunSummary, ctx: AttentionContext): WorkflowAttention | null {
  const { session } = ctx;
  if (run.bindingState !== "active" || !session || session.id !== run.sessionId
      || session.state === "exited" || session.noteKey !== run.noteKey
      || run.phase === "session_disappeared" || run.phase === "conversation_changed") return null;

  const { id, status, phase, round, updatedAt } = run;
  if (status === "blocked") {
    if (run.infrastructureFailure?.retryAt != null) return null;
    const record = { status, phase, gateState: ctx.gateState ?? null };
    const resumption = workflowResumption(record);
    if (resumption?.action === "preparation" && resumption.recovery.state === "pending") return null;
    // Readiness and lease cleanup lack an exhaustion marker. Give the sweep one stall
    // interval to heal them, unless cleanup already explicitly requests a person.
    if ((resumption?.action === "readiness" || workflowCheckCleanupBlock(record)?.attention === null)
        && ctx.now - updatedAt <= ctx.thresholdMs) return null;
    return {
      need: "hard", stopKey: ctx.offerKey ?? recoveryKey(id, phase, round),
      since: updatedAt, cause: run.infrastructureFailure?.cause ?? blockedPhaseClause(phase),
    };
  }
  if (status === "failed") {
    return { need: "failed", stopKey: `${id}:failed:${phase}:${round}`, since: updatedAt, cause: "workflow failed" };
  }
  if (!workflowRunIsOpen(status)) return null;
  if (workflowRunOwesAction(run)) {
    const cause = status === "waiting_for_session" ? "waiting for resubmission"
      : run.actionWait === "pull_request_wrong_branch" ? "pull request on the wrong branch"
      : run.actionWait === "pull_request_wrong_repository" ? "pull request in the wrong repository"
      : "waiting for your answer";
    return { need: "owed", stopKey: `${id}:owed:${phase}:${round}`, since: updatedAt, cause };
  }

  const since = Math.max(updatedAt, session.lastActivity ?? 0, run.wakeAt ?? 0);
  if (session.state === "working" || ctx.now - since <= ctx.thresholdMs) return null;
  return {
    need: "stall", stopKey: `${id}:stall:${status}:${phase}:${round}`,
    since, cause: waits[status] ?? "waiting for workflow progress",
  };
}
