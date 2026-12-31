import type { z } from "zod";
import type { HomeDispatchReviewer, HomeDispatchWorkflowCheck } from "@shared/home-dispatch.ts";
import type { SessionIntentRun } from "@shared/intent.ts";
import type { PlanIdentity } from "@shared/managed-plans.ts";
import type { PlanPublicationContext } from "@shared/plan-publication.ts";
import type { PullRequestEdit } from "@shared/pr-command.mjs";
import type {
  CreateWorkflowBinding,
  UpdateWorkflowBinding,
} from "@shared/protocol.ts";
import type {
  PullRequestWritingReadResultSchema,
  PullRequestWritingReadSchema,
} from "@shared/pull-request-writing.ts";
import type { WorkflowGateStanding } from "@shared/shipping.ts";
import type { AgentType, Session, SessionGoal } from "@shared/types.ts";
import type { WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";
import type {
  WorkflowAgentCommandEvidenceLocator,
  WorkflowAgentEvidenceLocator,
  WorkflowAgentTextEvidenceLocator,
  WorkflowBinding,
  WorkflowBindingDefaults,
  WorkflowBindingSummary,
  WorkflowCompletionClaim,
  WorkflowCompletionClaimResult,
  WorkflowEngine,
  WorkflowEvidenceCoverageClaim,
  WorkflowEvidenceTextArtifact,
  WorkflowJson,
  WorkflowLaunchBlock,
  WorkflowLocalReviewMatch,
  WorkflowRunRepeatOffender,
  WorkflowRunSummary,
  WorkflowSessionEvidenceList,
  WorkflowStagedEvidenceList,
  WorkflowTriggerMode,
  WorkflowVersion,
} from "@shared/workflow.ts";

/** Why a run does not start, or a completion claim waits, while an intent card is open. */
export const INTENT_PROPOSAL_OPEN_MESSAGE = "An intent card is waiting for you. Answer it in the inbox, then submit again.";

/** Completion claim refused while an intent card is open; the route answers its code. */
export class IntentProposalOpenError extends Error {
  readonly code = "intent_proposal_open";
  constructor(readonly reviewId: string) {
    super(INTENT_PROPOSAL_OPEN_MESSAGE);
  }
}

export type WorkflowRuntimeMutation<T> =
  | { ok: true; value: T; idempotent?: boolean }
  | {
      ok: false;
      reason:
        | "not_found"
        | "conflict"
        | "unsupported_mode"
        | "session_unavailable"
        | "incompatible_session"
        | "inactive_binding"
        | "run_active"
        | "run_not_waiting"
        | "unchanged_evidence"
        | "unchanged_repository"
        | "round_limit"
        | "not_infrastructure_failure"
        | "stale_capture"
        | "invalid_delivery_state"
        | "confirmation_required"
        | "ineligible_session"
        | "artifact_mismatch"
        | "intent_proposal_open";
      message: string;
      current?: unknown;
    };

export interface WorkflowFacts {
  engine: WorkflowEngine;
  name: string;
  versionId: string | null;
  archived: boolean;
  acceptsEvidence: boolean;
  opensPullRequest: boolean;
  needsLiveDelivery: boolean;
}

export interface WorkflowOwnership {
  engine: WorkflowEngine;
  bindingId: string;
  workflowId: string;
  workflowVersionId: string;
  triggerMode: WorkflowTriggerMode;
  state: "active" | "paused" | "orphaned";
  acceptsEvidence: boolean;
  /** Catalog skill ids the workflow's own steps run. */
  ownSkillIds: string[];
}

export type WorkflowLaunchTarget = {
  agent: AgentType;
  repoRoot: string | null;
};

export type ConversationRef = {
  sessionId: string;
  noteKey: string;
};

export type PinnedBinding = {
  engine: WorkflowEngine;
  bindingId: string;
  revision: string;
  sessionId?: string | null;
};

export type DeliveredPromptRef = {
  runId: string;
  sessionId: string;
  episodeId: string;
  promptedAt: number;
  promptRevision: number | null;
};

export interface SubmitWorkflowEvidence {
  images: readonly WorkflowAgentEvidenceLocator[];
  artifacts?: readonly WorkflowAgentTextEvidenceLocator[];
  commandOutputs?: readonly WorkflowAgentCommandEvidenceLocator[];
  coverage?: readonly WorkflowEvidenceCoverageClaim[];
  withdrawClientCriterionIds?: readonly string[];
  withdrawClientItemIds?: readonly string[];
}

export type PullRequestWritingRead = z.infer<typeof PullRequestWritingReadSchema>;
export type PullRequestWritingReadResult = z.infer<typeof PullRequestWritingReadResultSchema>;

/** Continue in terminal, and waking a hibernated session. */
export interface WorkflowMovePort {
  pinned(noteKey: string): PinnedBinding[];
  unchanged(noteKey: string, pinned: PinnedBinding[]): boolean;
  messageInFlight(noteKey: string): boolean;
  beforeMove(noteKey: string): Promise<void>;
  /** Runs in the caller's transaction. Returns what to publish after it commits. */
  move(from: ConversationRef, to: Session, pinned?: PinnedBinding[]): () => void;
  abandon(pinned: PinnedBinding[]): void;
}

/** Behind `get_pull_request_writing`, the policy route and the edit hook. */
export interface WorkflowPullRequestPort {
  read(session: Session, input: PullRequestWritingRead): Promise<PullRequestWritingReadResult>;
  createProblem(session: Session, repoSlot: string, version?: string): string | null;
  editProblem(session: Session, edit: PullRequestEdit): Promise<string | null>;
}

/** The definitions a local plan's workflow is checked against, whichever engine runs it. */
export interface LocalPlanDefinitions {
  getWorkflow(id: string): { name?: string; currentVersionId: string | null } | null;
  getWorkflowVersionById(id: string): WorkflowVersion | null;
}

/** Whether judges had one exact revision: the round that did, or why there isn't one, in a sentence. */
export type LocalPlanReview = { submissionId: string; passed: boolean } | { waiting: string };

/** An engine that gives its judges the saved plan by itself, and knows which revision they had. */
export interface ReviewedLocalPlans extends LocalPlanDefinitions {
  activeBindingForNote(noteKey: string): WorkflowBinding | null;
  review(bindingId: string, plan: PlanIdentity): LocalPlanReview;
}

/** An engine whose submissions pin an approved revision before they are captured. */
export interface PinnedLocalPlans extends LocalPlanDefinitions {
  review?: undefined;
  activeBindingForNote(noteKey: string): WorkflowBinding | null;
  latestRunForBinding(bindingId: string): { id: string; status: string } | null;
  latestSubmission(runId: string): { id: string; status: string; evidenceFingerprint: string | null } | null;
  listSubmissionTextArtifacts(submissionId: string): WorkflowEvidenceTextArtifact[];
}

/** What publishing a local plan reads of the workflow that validates it. */
export type LocalPlanValidationStore = PinnedLocalPlans | ReviewedLocalPlans;

/** Narrow external-orchestrator handoff surface (e.g., Ensembles). */
export interface EnsembleExternalWorkflowPort {
  /** Its workflows review a bound session by themselves, also when they only show their findings. */
  readonly reviewsWithoutDelivery?: boolean;
  acceptedExternalReceipt(
    bindingId: string,
    sourceKey: string,
    expectedHeadSha: string,
  ): { runId: string; submissionId: string } | null;
  skipExternalHandoff(bindingId: string | null, sourceKey: string): WorkflowRuntimeMutation<unknown>;
  ensureExternalBinding(input: {
    source: { kind: "ensemble"; sourceId: string; resultId: string };
    workflowVersionId: string;
    sessionId: string;
  }): WorkflowRuntimeMutation<{ binding: WorkflowBinding; created: boolean }>;
  submitExternal(
    bindingId: string,
    input: {
      winnerSessionId: string;
      source: { kind: "ensemble"; sourceId: string; resultId: string };
      expectation: { expectedHeadSha: string; requireCleanWorktree: true };
      retryFailedCapture?: boolean;
      /** What the first round is told about the work, for an engine whose rounds start with a summary. */
      summary?: string;
    },
  ): Promise<WorkflowRuntimeMutation<{ run: { id: string }; submission: { id: string } }>>;
  externalRestoreIssue(bindingId: string, session: Session, expectedHeadSha: string): string | null;
  version(workflowId: string, version: number): WorkflowVersion | null;
  externalBindingIssue(
    defaults: WorkflowBindingDefaults,
    repoRoot: string,
    agents: AgentType[],
  ): string | null;
  workflowName(workflowId: string): string | null;
}

/** One run's reviewers and Commands of the round it is in, as the lists outside the dashboard draw them. */
export interface WorkflowRunRows {
  reviewers: HomeDispatchReviewer[];
  checks: HomeDispatchWorkflowCheck[];
}

export interface WorkflowEnginePort {
  readonly engine: WorkflowEngine;
  start(): void;
  stop(): Promise<void>;
  hasInFlightWork(): boolean;
  /** Optional hook wired by the router so no engine binds a conversation owned by another engine. */
  setOtherEngineOwnershipCheck?(check: (noteKey: string) => boolean): void;
  /** Optional assertion that runtime-transfer storage shares the caller's SQLite connection. */
  assertRuntimeTransferConnection?(db: unknown): void;

  // by workflow
  facts(workflowId: string): WorkflowFacts | null;
  launchBlock(workflowId: string, launch?: WorkflowLaunchTarget): WorkflowLaunchBlock | null;
  /**
   * What a session launched with this workflow is told about handing its work in, when it does
   * that itself with `submit_work`. Absent for an engine whose reviews Foreman starts. A task whose
   * plan stays out of Git leaves its checkout alone.
   */
  launchInstructions?(workflowId: string, localPlan?: boolean): string | null;

  // by binding
  bind(input: CreateWorkflowBinding): WorkflowRuntimeMutation<WorkflowBinding>;
  updateBinding(id: string, input: UpdateWorkflowBinding): WorkflowRuntimeMutation<WorkflowBinding>;
  unbind(id: string): WorkflowRuntimeMutation<WorkflowBinding>;
  bindings(): WorkflowBinding[];
  bindingSummaries(): WorkflowBindingSummary[];
  checkout(bindingId: string): string | null;

  // by conversation
  ownership(noteKey: string): WorkflowOwnership | null;
  planOwner(of: { sessionId: string } | { taskId: string }): PlanPublicationContext;
  assignmentBlock(workflowId: string | null, session: Session): string | null;
  claimCompletion(
    sessionId: string,
    claim: WorkflowCompletionClaim,
  ): Promise<WorkflowCompletionClaimResult>;
  stageEvidence(
    sessionId: string,
    input: SubmitWorkflowEvidence,
  ): Promise<WorkflowStagedEvidenceList>;
  registeredEvidence(
    sessionId: string,
    options?: { view?: "staged" | "registered"; continuationCheck?: boolean },
  ): Promise<WorkflowSessionEvidenceList | null>;
  ownsLastPrompt(prompt: DeliveredPromptRef): boolean;
  reset(noteKey: string, mode: "check" | "apply"): string | null;
  /** Whether a bound workflow on this conversation blocks a relayed Goal amendment. */
  goalAmendmentBlocked?(noteKey: string, bindingIds?: readonly string[]): boolean;
  /** Active binding ids for a conversation, captured when a relayed Goal amendment is proposed. */
  activeBindingIds?(noteKey: string): string[];
  /** Live workflow runs with intent currency metadata for the Intent tab / MCP reader. */
  liveIntentRuns?(sessionId: string, noteKey: string, goal: SessionGoal): SessionIntentRun[];
  /** Optional local plan validation store backing this engine. */
  localPlanStore?(): LocalPlanValidationStore | null;
  /** Optional external-orchestrator handoff capability (Ensembles). */
  readonly externalHandoff?: EnsembleExternalWorkflowPort;
  /** A run's reviewers and Commands, for the lists outside the dashboard. */
  runRows?(runId: string): WorkflowRunRows;
  /** What a V2 run's own page shows. V1's runs have a detail of another shape. */
  runDetails?(runId: string): WorkflowV2RunDetails | null;
  /** Whether a run ended because its session was bound to another workflow. */
  runReplaced?(runId: string): boolean;
  /** Completion wrap-up recovery for an unbound conversation. */
  unboundWrapup?(session: Session): { hold: boolean; notAfter: number } | null;
  /** Local Inspector review match for a pull request head, if this engine provides one. */
  localReview?(
    prKey: string,
    head: { headSha: string; baseRefName: string | null },
  ): Promise<WorkflowLocalReviewMatch | "publication_pending" | null>;
  readonly move: WorkflowMovePort;
  readonly pullRequests: WorkflowPullRequestPort;

  /** Bind No-Mistakes Review if need be and review the work now, for **Ship it**. V1's route does its own. */
  shipReview?(session: Session, requestId: string): WorkflowRuntimeMutation<{ run: { id: string } }>;

  // by run or pull request
  /**
   * Lists run summaries. When both `noteKey` and `sessionId` are given, returns runs matching
   * either so a moved or rotated conversation keeps its run matches.
   */
  runs(filter?: { noteKey?: string; sessionId?: string }): WorkflowRunSummary[];
  submittedSessions(): { sessionId: string; submittedAt: number }[];
  repeatOffenders(): WorkflowRunRepeatOffender[];
  cancel(runId: string, requestId: string): WorkflowRuntimeMutation<WorkflowRunSummary>;
  /** Optional recovery-move event recorder for runs owned by this engine. */
  recordRecoveryMove?(runId: string, move: WorkflowJson): void;
  mergeGate(prKey: string): Promise<WorkflowGateStanding>;
}
