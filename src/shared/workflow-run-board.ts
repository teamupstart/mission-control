import { z } from "zod";

import type { WorkflowNodeAttempt, WorkflowRunDetail, WorkflowSubmission } from "./workflow.ts";
import { WORKFLOW_COMMAND_ARTIFACT_KINDS, WORKFLOW_RUN_STATUSES, workflowRunIsOpen, type WorkflowRunStatus } from "./workflow.ts";
import { blockedPhaseClause } from "./workflow-lifecycle.ts";
import {
  PIPELINE_STATUS_TONES,
  currentStageIndex,
  orderedSubmissions,
  submissionRoundLabel,
  verdictOf,
  walkWorkflowStages,
  type StageWalkMember,
} from "./workflow-stage-status.ts";

/**
 * A workflow run as a board: every round's stages, each stage's parallel steps, and what the
 * operator can do about the run. The Herdr app's workflow pane draws it as it comes; every
 * status, label and offer here is the daemon's, read off the same stage walk the dashboard's
 * ladder draws, so the two never disagree about a step.
 */

const Tone = z.enum(PIPELINE_STATUS_TONES);

export const WorkflowBoardStepSchema = z.object({
  /** The step's graph node, or null when the version no longer holds it. */
  nodeId: z.string().nullable(),
  /** The newest attempt on the step in this round, or null when it has not run here. */
  attemptId: z.string().nullable(),
  kind: z.enum(["persona", "check", "session_action"]),
  name: z.string(),
  tone: Tone,
  /** The status in words: "Passed", "Running", "Carried from round 1". */
  label: z.string(),
  /** Why it was skipped or needs more context, or null when the label says it all. */
  reason: z.string().nullable(),
  /** The step's newest attempt ended on an infrastructure error, not a verdict. */
  errored: z.boolean(),
  /** What the attempt reported when it errored. */
  error: z.string().nullable(),
  /** A reviewer's verdict summary, once it gave one. */
  summary: z.string().nullable(),
  /** The retained command output a check left, which the pane can read the end of. */
  outputs: z.array(z.object({ artifactId: z.string(), kind: z.enum(WORKFLOW_COMMAND_ARTIFACT_KINDS) })),
  /**
   * Whether `retry` with this step's attempt id would run it again: the run offers a retry, and
   * this is the round it is on and the step's newest attempt errored.
   */
  rerun: z.boolean(),
});
export type WorkflowBoardStep = z.infer<typeof WorkflowBoardStepSchema>;

export const WorkflowBoardStageSchema = z.object({
  name: z.string(),
  tone: Tone,
  steps: z.array(WorkflowBoardStepSchema),
});
export type WorkflowBoardStage = z.infer<typeof WorkflowBoardStageSchema>;

export const WorkflowBoardRoundSchema = z.object({
  /** The round's last submission, whose stages carry what earlier segments of it settled. */
  submissionId: z.string(),
  round: z.number().int().nonnegative(),
  /** "Round 2", "Round 2 · GitHub Inspector", as the dashboard's scrubber names it. */
  label: z.string(),
  /** Empty for a round that runs no stage of the graph (an Inspector-only round). */
  stages: z.array(WorkflowBoardStageSchema),
  /**
   * Index into `stages` of the stage this round is on, or for an earlier round the stage it
   * stopped at (the one that failed); null when nothing is running, failed or left to run.
   */
  current: z.number().int().nonnegative().nullable(),
});
export type WorkflowBoardRound = z.infer<typeof WorkflowBoardRoundSchema>;

export const WorkflowRunBoardSchema = z.object({
  runId: z.string(),
  workflow: z.string(),
  version: z.number().int().nonnegative(),
  status: z.enum(WORKFLOW_RUN_STATUSES),
  phase: z.string(),
  /** The status in words, with why a blocked run is blocked: "Blocked: infrastructure error". */
  statusLine: z.string(),
  /** The round the run is on, and the most it may take, so it reads "Round 2 of 5". */
  round: z.number().int().nonnegative(),
  maxRounds: z.number().int().nonnegative(),
  /** Oldest first; the last is the round the run is on. */
  rounds: z.array(WorkflowBoardRoundSchema),
  /** The run-level actions the daemon offers right now. */
  actions: z.object({
    retry: z.boolean(),
    /** How many rounds a grant would add, or null when the run is not waiting on its budget. */
    grantRounds: z.number().int().positive().nullable(),
    cancel: z.boolean(),
  }),
});
export type WorkflowRunBoard = z.infer<typeof WorkflowRunBoardSchema>;

/** `GET /dispatch/workflow-runs/:id/attempts/:attemptId/tail`: the last lines of one retained output. */
export const WorkflowStepTailSchema = z.object({
  artifact: z.looseObject({ id: z.string(), kind: z.enum(WORKFLOW_COMMAND_ARTIFACT_KINDS) }),
  /** Sanitized text, whole lines only, at most the lines asked for. */
  text: z.string(),
  /** More output was retained before the lines shown. */
  truncated: z.boolean(),
});
export type WorkflowStepTail = z.infer<typeof WorkflowStepTailSchema>;

/** Each run status in a person's words. A Record, so a new status cannot ship unworded. */
const STATUS_WORDS: Record<WorkflowRunStatus, string> = {
  capturing: "Capturing evidence",
  running: "Running",
  waiting_for_session: "Waiting on the session",
  waiting_for_pr: "Waiting for the pull request",
  waiting_for_inspector: "Waiting for GitHub Inspector",
  waiting_for_new_head: "Waiting for a new commit",
  blocked: "Blocked",
  completed: "Completed",
  cancelled: "Cancelled",
  failed: "Failed",
  waiting_for_action: "Waiting on an action",
  waiting_for_evidence_readiness: "Waiting for evidence",
};

export function workflowStatusLine(status: WorkflowRunStatus, phase: string): string {
  return status === "blocked" ? STATUS_WORDS.blocked + ": " + blockedPhaseClause(phase) : STATUS_WORDS[status];
}

/** The last submission of each round, oldest round first: the one whose stages settle it. */
function roundSubmissions(detail: WorkflowRunDetail): WorkflowSubmission[] {
  const last = new Map<number, WorkflowSubmission>();
  for (const submission of orderedSubmissions(detail)) last.set(submission.round, submission);
  return [...last.values()];
}

/** The retained command output an attempt left, stderr first, since a failure says why there. */
const OUTPUT_ORDER = ["stderr", "stdout", "findings"] as const;
function retainedOutputs(attempt: WorkflowNodeAttempt | undefined): WorkflowBoardStep["outputs"] {
  const artifacts = (attempt?.commandArtifacts ?? []).filter((artifact) => artifact.availability === "retained");
  return [...artifacts]
    .sort((a, b) => OUTPUT_ORDER.indexOf(a.kind) - OUTPUT_ORDER.indexOf(b.kind))
    .map((artifact) => ({ artifactId: artifact.id, kind: artifact.kind }));
}

function boardStep(member: StageWalkMember, rerunnable: boolean): WorkflowBoardStep {
  const attempt = member.attempt;
  const errored = attempt?.state === "error";
  return {
    nodeId: member.member.nodeId,
    attemptId: attempt?.id ?? null,
    kind: member.member.kind,
    name: member.name,
    tone: member.status.tone,
    label: member.status.label,
    reason: member.status.tooltip ?? null,
    errored,
    error: errored ? attempt?.error ?? null : null,
    summary: attempt ? verdictOf(attempt)?.summary ?? null : null,
    outputs: retainedOutputs(attempt),
    rerun: rerunnable && errored,
  };
}

export function workflowRunBoard(detail: WorkflowRunDetail): WorkflowRunBoard {
  const operations = detail.run.recovery?.operations ?? [];
  const grant = detail.run.recovery?.grantRounds ?? 0;
  const submissions = roundSubmissions(detail);
  const latestId = submissions.at(-1)?.id ?? null;
  const rounds = submissions.map((submission): WorkflowBoardRound => {
    const stages = walkWorkflowStages(detail, submission.id)?.stages ?? [];
    // Only the round the run is on can move or be retried: an earlier round is history.
    const latest = submission.id === latestId;
    const rerunnable = latest && operations.includes("retry");
    return {
      submissionId: submission.id,
      round: submission.round,
      label: submissionRoundLabel(detail, submission),
      stages: stages.map((stage) => ({
        name: stage.name,
        tone: stage.status.tone,
        steps: stage.members.map((member) => boardStep(member, rerunnable)),
      })),
      current: currentStageIndex(stages, latest && workflowRunIsOpen(detail.run.status)),
    };
  });
  return {
    runId: detail.run.id,
    workflow: detail.summary.workflowName,
    version: detail.summary.workflowVersion,
    status: detail.run.status,
    phase: detail.run.currentPhase,
    statusLine: workflowStatusLine(detail.run.status, detail.run.currentPhase),
    round: detail.summary.round,
    maxRounds: detail.run.maxRepairRounds,
    rounds,
    actions: {
      retry: operations.includes("retry"),
      grantRounds: operations.includes("grant-rounds") && grant > 0 ? grant : null,
      cancel: operations.includes("cancel"),
    },
  };
}
