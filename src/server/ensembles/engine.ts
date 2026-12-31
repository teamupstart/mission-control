import { createHash, randomUUID } from "node:crypto";
import { externalSourceKey } from "../workflows/external-binding.ts";
import {
  ENSEMBLE_DRIVER_KEYS,
  ENSEMBLE_HARD_LIMITS,
  ENSEMBLE_LIMITS,
  MAX_REVIEW_INFRA_ATTEMPTS,
  ensembleReviewChargeCounts,
  ensembleJsonEqual,
  ensembleIsRunnable,
  ensembleIsTerminal,
  ensemblePayload,
  readReviewAttemptReceipt,
  type CompiledEnsemblePlan,
  type EnsembleArtifact,
  type EnsembleAttempt,
  type EnsembleBarrierSpec,
  type EnsembleDecision,
  type EnsembleDecisionPolicy,
  type EnsembleEvaluatorPolicy,
  type EnsembleFinalizationProgress,
  type EnsembleJson,
  type EnsembleMember,
  type EnsembleMemberStatus,
  type EnsembleOutcome,
  type EnsembleRoleSpec,
  type EnsembleStageAttempt,
  type EnsembleStageSpec,
  type EnsembleStatus,
  type EnsembleRun,
  type EnsembleStageDriverKind,
  type EnsembleWorkflowHandoff,
  type RunnableEnsembleRun,
} from "@shared/ensemble.ts";
import { AGENT_TYPES, type AgentType, type TaskStatus, type ThinkingLevel } from "@shared/types.ts";
import { ACTIVE_TASK_STATUSES } from "@shared/task-status.ts";
import type { LlmRunnerId } from "@shared/llm.ts";
import type { EnsembleSubmissionClaims } from "@shared/protocol.ts";
import { EnsembleStore } from "./store.ts";
import { artifactAdapterFor, type ArtifactAdapterRegistry } from "./artifacts/index.ts";
import { buildMemberPrompt } from "./member-prompt.ts";
import { decisionDriverFor, type DecisionResult } from "./decisions/index.ts";
import { finalizerFor, type FinalizePlan } from "./finalizers/index.ts";
import {
  reviewDriverFor,
  type ReviewDriver,
  type ReviewOutcome,
  type ReviewPersist,
  type ReviewRuntime,
  type ReviewSubject,
} from "./reviews/index.ts";
import type { ReviewScheduler } from "../llm/review-scheduler.ts";
import { liveRun, LiveRunDraining } from "../live-run.ts";

/** The wall-clock budget for one review provider call. Matches the Workflow Persona ceiling. */
const DEFAULT_REVIEW_TIMEOUT_MS = 120_000;

/**
 * The review side of the engine's dependencies - present only when this build can execute a review
 * stage. Absent, a review stage parks at `evaluating` exactly as it did before an executor existed,
 * which keeps a launch-only build (and the member-launch tests) working unchanged.
 */
export interface EnsembleReviewDeps {
  /** The daemon-owned ceiling shared with Workflow review and compaction. */
  scheduler: ReviewScheduler;
  /** Resolve runner+model at attempt time from the explicit pins / guidance overrides / app ladder. */
  resolveExecution: ReviewRuntime["resolveExecution"];
  /** The bound, tool-less provider call. Tests inject a fake instead of a real model. */
  runModel: ReviewRuntime["runModel"];
  /** Whether this runner enforces the supplied JSON Schema at the provider boundary. */
  guaranteesSchema: (runnerId: LlmRunnerId) => boolean;
  /** Per-attempt wall-clock budget; defaults to the Persona ceiling. */
  timeoutMs?: number;
}

/** A finalization side effect either happened or is refused with a sentence the operator can act on. */
/**
 * `launchHeld`: a replacement launch TaskManager refused only for the operator's launch hold - a
 * wait, not a failure; see `ensureWinnerReady`.
 */
export type FinalizeStepResult = { ok: true } | { ok: false; detail: string; launchHeld?: true };
export type ContinuationDeliveryResult =
  | { ok: true }
  | { ok: false; retryable: boolean; detail: string };

/** Everything the daemon needs to materialize one replacement normal Task at a snapshot. */
export interface ReplacementTaskRequest {
  taskId: string;
  runId: string;
  repoRoot: string;
  title: string;
  /** The full intent, already carrying the winner continuation - so it is typed once, at launch. */
  intent: string;
  agent: AgentType;
  model: string | null;
  effort: ThinkingLevel | null;
  /** The commit the replacement worktree is provisioned at and verified against. */
  snapshotSha: string;
  /** The run's member Task ids, winner first: the replacement shares their work unit. */
  workUnitFrom: string[];
  /** Source work stream inheritance: winner's source task first, else the run's launch work stream. */
  workStreamSource?: { inherit: readonly string[]; fallbackStreamId?: string | null };
}

/**
 * The Workflow handoff boundary, injected so the engine never imports WorkflowManager.
 *
 * Both calls are idempotent on their server-derived source key - a restart returns the same
 * binding and run rather than creating a second. `ensureBinding` refuses a note key already owned
 * by a different active binding (a typed `conflict` the operator resolves or skips); `submit`
 * refuses a winner whose HEAD is not the snapshot or whose tree is dirty (a `mismatch` the engine
 * heals by restoring and resuming the SAME submission). A stale capture instead waits for
 * the operator to save any new work and explicitly retry or skip.
 */
export interface EnsembleWorkflowHandoffDeps {
  /** Read only. A held reservation must never be resumed by a background wake. */
  acceptedReceipt(bindingId: string, sourceKey: string, expectedHeadSha: string): { runId: string; submissionId: string } | null;
  /** Whether this claim is released on a skip whatever its delivery, because its workflow would review the session by itself. */
  alwaysReleased(bindingId: string | null, workflowVersionId: string): boolean;
  /** Release only an unsubmitted claim when its operator explicitly skips it. */
  skipPending(bindingId: string | null, sourceKey: string, workflowVersionId?: string): FinalizeStepResult;
  ensureBinding(input: {
    sessionId: string;
    workflowVersionId: string;
    sourceId: string;
    resultId: string;
  }):
    | { ok: true; bindingId: string; created: boolean }
    | { ok: false; reason: "conflict" | "unavailable" | "ineligible" | "other"; detail: string };
  submit(input: {
    bindingId: string;
    winnerSessionId: string;
    sourceId: string;
    resultId: string;
    expectedHeadSha: string;
    retryFailedCapture?: boolean;
    /** What the workflow's first round is told about the work. */
    summary?: string;
  }): Promise<
    | { ok: true; runId: string; submissionId: string }
    | { ok: false; reason: "mismatch" | "stale_capture" | "conflict" | "unavailable" | "other"; detail: string }
  >;
}

/**
 * The finalization authorities, injected only in a build that can execute a select-one finalize.
 *
 * Absent, a finalize stage parks at `finalizing` exactly as it did before an executor existed,
 * which keeps a launch/review-only build and the earlier phases' tests working unchanged. Every
 * method here is an EFFECT the engine is not otherwise allowed to perform - a destructive session
 * reset, a Task materialization, a pane write, a Workflow submission - kept off the narrow member
 * gateway on purpose: the pure finalizer computes WHAT to do, and these perform it, one owner each.
 */
export interface EnsembleFinalizeDeps {
  /** Re-verify a ready commit artifact's private ref still resolves to its snapshot SHA, or null. */
  verifyArtifact(input: { locator: EnsembleJson; repoPath: string }): Promise<string | null>;
  /** Whether a live session is safe to restore/rebind into right now - idle, instrumented, ungated. */
  sessionSafeToRebind(sessionId: string): Promise<boolean>;
  /** Restore a retained winner's checkout to its snapshot through `resetSession`, clearing state. */
  restoreWinner(input: {
    sessionId: string;
    snapshotSha: string;
    ref: string;
    /** Capture retries must preserve the binding, run and original conversation. */
    retryBindingId?: string;
  }): Promise<FinalizeStepResult>;
  /** HEAD sha and cleanliness of a worktree, for the pre-handoff exactness check. */
  worktreeHead(input: { worktreePath: string }): Promise<{ headSha: string | null; clean: boolean }>;
  /** Deliver one continuation prompt to a live session's pane through the guarded inject path. */
  deliverContinuation(input: { sessionId: string; text: string }): Promise<ContinuationDeliveryResult>;
  /** Create + dispatch one replacement normal Task at a snapshot; idempotent on its preallocated id. */
  materializeReplacement(request: ReplacementTaskRequest): Promise<FinalizeStepResult>;
  /** The current durable status, live session, and worktree of a materialized replacement Task. */
  replacementStatus(taskId: string): {
    status: TaskGatewayStatus | null;
    sessionId: string | null;
    worktreePath: string | null;
  };
  /** The Workflow handoff boundary, present only when the daemon wired a WorkflowManager in. */
  workflow?: EnsembleWorkflowHandoffDeps;
}

/**
 * The strategy-neutral execution engine.
 *
 * It executes a compiled plan's STAGE KINDS and driver keys and never asks whether a run is
 * Best-of-N; that is the whole contract that makes "a new strategy needs no engine change" true.
 * Its job is narrow and durable: turn the ready stages of an immutable plan into a bounded set of
 * commands, persist each command's key and stage attempt BEFORE its side effect so a restart
 * cannot repeat one, launch member Tasks through their owner, wake barriers off ready artifacts
 * (never off a Task going idle or a hook falling silent), and recover from durable state alone.
 *
 * Everything for one run is SERIALIZED. A member completing, an operator cancelling, a submission
 * arriving and a restart pass can all land on the same run at once, and only one may act at a time
 * or two of them will each write over the other's view of the world. Different runs progress
 * concurrently. No database transaction is ever held across a Task, Git or terminal side effect -
 * the run lock is a promise chain, not a transaction, and the store's own transactions are each a
 * single statement's worth of work.
 *
 * The Task lifecycle is NOT re-implemented here. TaskManager owns create, dispatch, cancellation,
 * worktrees and terminal homes; this engine observes their durable state through an injected
 * gateway and records what it observes. An ensemble member is a normal Task with a group around it.
 */

// ---- injected seams ----

/** One member Task's launch request, including its preallocated durable identity. */
export interface MemberTaskRequest {
  taskId: string;
  runId: string;
  memberId: string;
  repoRoot: string;
  /** The full first prompt, already assembled from the ordinary intent plus the ensemble appendix. */
  intent: string;
  title: string;
  agent: AgentType;
  model: string | null;
  effort: ThinkingLevel | null;
  /**
   * The run's other member Task ids. A best-of-N run is one piece of work, so its first member
   * Task gets a new work unit and every later member, retry and replacement shares it.
   */
  workUnitFrom: string[];
  /**
   * Source work stream inheritance: first-wave members inherit the run's persisted launch work
   * stream; retries inherit their prior attempt's task (falling back to the run's launch stream)
   * rather than an arbitrary moved peer.
   */
  workStreamSource?: { inherit: readonly string[]; fallbackStreamId?: string | null };
}

/**
 * A member dispatch refused only because the operator's launch hold stood when TaskManager read
 * it. The gateway throws this, not a plain Error, so the engine can tell a launch to wait out from
 * one that failed - from the refusal itself, whatever the hold says by the time it is handled.
 */
export class MemberLaunchHeldError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "MemberLaunchHeldError";
  }
}

export interface MemberDispatchRequest {
  taskId: string;
  /** The exact commit the worktree must be provisioned at and verified against. */
  baseSha: string;
  model: string | null;
  effort: ThinkingLevel | null;
  /**
   * A person started this launch just now - their own Launch of the run, or their Retry of a
   * member - so it goes through the operator's launch hold (Pause all with launches held, or a
   * priority session). Never set for a launch the engine makes on its own later: a member a freed
   * slot opens, or a wave after the first. Absent means held.
   */
  overridePauseHold?: boolean;
}

/**
 * The one seam between the engine and TaskManager/Registry.
 *
 * A narrow interface rather than the managers themselves, so the engine takes no dependency on the
 * task subsystem's internals and a test can drive it against a fake that records dispatches and
 * lets the test move Task statuses by hand. Every method here is a Task LIFECYCLE operation whose
 * owner is TaskManager; the engine only asks.
 */
export interface EnsembleTaskGateway {
  /** Create ONE backlog member Task at its preallocated durable id. Never dispatches. */
  create(request: MemberTaskRequest): void;
  /**
   * Dispatch a created member Task with its pinned base and the ensemble submission tool. Rejects if
   * the dispatch itself is refused or throws, so the engine can fail the member rather than leave it
   * stuck launching. It does NOT wait for the agent to come up - the engine observes that durably.
   */
  dispatch(request: MemberDispatchRequest): Promise<void>;
  /**
   * Cancel a member Task through its owner. Tears the agent down AND reclaims its worktree. Rejects
   * when either did not happen, which can be after the Task is already cancelled (resources the
   * owner could not release), so the engine reads the Task's status rather than the rejection.
   */
  cancel(taskId: string): Promise<void>;
  /**
   * Settle a member Task terminally while KEEPING its agent, worktree, branch and home.
   *
   * Deliberately NOT `cancel`, and the asymmetry is the whole point. A loser's work was rejected,
   * so cancel's teardown is right for it. The winner's ORIGINAL session, once its snapshot has been
   * promoted into a replacement Task, is the opposite case: its work was chosen, and whatever it did
   * after submitting exists only in that checkout - which is precisely why it was refused for rebind
   * in the first place. Reaping there would run `git worktree remove --force` over work an operator
   * never agreed to discard, the one thing `complete` already refuses to do.
   *
   * So this records an outcome and nothing else. Freeing the tree stays behind the operator's
   * confirmed Clean up, exactly as it does for a task whose agent went away.
   *
   * Asynchronous because task completion is: a scout's `done` waits on a verified durable
   * archive. An ensemble member is a ship task, so this resolves without any archive work -
   * but the promise is the owner's contract, and a gateway that dropped it would report the
   * run finalized before the Task it was settling had actually moved.
   */
  settleSuperseded(taskId: string, outcome: string): Promise<void>;
  /** The current durable status of a member Task, or null if it is gone. */
  status(taskId: string): TaskGatewayStatus | null;
  /** The worktree a member Task is running in, once provisioned. */
  worktreePath(taskId: string): string | null;
  /** The live session bound to a member Task, once discovered. */
  sessionId(taskId: string): string | null;
  /** The model the member's harness actually reported it is running, if known. */
  observedModel(taskId: string): string | null;
  /**
   * The member session's authoritative agent cost so far, in USD, or null when unknown.
   *
   * Null is the honest answer for a runner that reports no cost, or a session already gone -
   * never zero, because "we have not been told" and "it was free" are different claims. Read at
   * submission, the one durable observation boundary, and frozen into the immutable artifact so
   * the figure survives the member's session exiting.
   */
  sessionCostUsd(taskId: string): number | null;
}

/** The gateway reports the shared task lifecycle without exposing the rest of a Task. */
export type TaskGatewayStatus = TaskStatus;

export interface EnsembleEngineDeps {
  store: EnsembleStore;
  tasks: EnsembleTaskGateway;
  /** Re-read one run and push its compact summary + task projection onto the live channel. */
  publish: (runId: string) => void;
  adapters?: ArtifactAdapterRegistry;
  /** The review executor. Absent, a review stage parks rather than runs. */
  review?: EnsembleReviewDeps;
  /** The finalization executor. Absent, a finalize stage parks at `finalizing` rather than runs. */
  finalize?: EnsembleFinalizeDeps;
  now?: () => number;
  log?: (level: "info" | "warn" | "error", fields: Record<string, unknown>) => void;
  /**
   * Arm a one-shot wall-clock timer and return a canceller. Injected so a test controls time and so
   * a quiet run - one whose members run stably past its deadline, producing no registry event - is
   * still failed on schedule rather than only when the next event happens to arrive. The default is
   * an unref'd `setTimeout`; tests pass a no-op or a controllable stub.
   */
  armTimer?: (delayMs: number, fire: () => void) => () => void;
  /** First review infrastructure backoff, in ms. Injected so a test drives the ladder in zero time. */
  reviewRetryBaseMs?: number;
  /**
   * Why automatic launches are held right now, or null (`PauseManager.launchHoldReason`). While
   * it answers, a member the engine would launch on its own stays pending and the winner's
   * replacement Task is not started; both go once the manager wakes the run after the hold lifts.
   * Absent means never held.
   */
  launchHold?: () => string | null;
}

// ---- submission ----

export type EnsembleSubmitRefusal =
  | "no_member"
  | "run_not_accepting"
  | "member_inactive"
  | "no_attempt"
  | "no_worktree"
  | "wrong_cwd"
  | "already_submitted"
  | "capture_failed";

export type EnsembleSubmitOutcome =
  | { ok: true; artifact: EnsembleArtifact; replayed: boolean }
  | { ok: false; reason: EnsembleSubmitRefusal; detail: string };

export interface EnsembleSubmitInput {
  runId: string;
  memberId: string;
  claims: EnsembleSubmissionClaims;
  source: "mcp" | "operator";
  /** For the session path, the session cwd that must equal the member's live worktree. Null for manual. */
  requireWorktree: string | null;
}

// ---- decision ----

export type EnsembleDecideReason =
  | "no_run"
  | "wrong_state"
  | "conflict"
  | "not_decision_stage"
  | "no_driver"
  | "invalid_selection"
  | "ineligible_artifact"
  | "insufficient_eligible"
  | "unknown_member";

export type EnsembleDecideOutcome =
  | { ok: true; decision: EnsembleDecision; replayed: boolean }
  | { ok: false; reason: EnsembleDecideReason; detail: string; status: EnsembleStatus | null };

export interface EnsembleDecideInput {
  runId: string;
  /** Client-stable idempotency key; the same one returns the same recorded decision. */
  requestId: string;
  /** The run state the caller believed it was deciding in. A mismatch is refused, never acted on. */
  expectedStatus: EnsembleStatus;
  selection: EnsembleJson;
  rationale: string;
  actorId: string | null;
}

// ---- pure predicates over durable state ----

/** A member no longer occupies a slot or can submit: it has settled, one way or another. */
const SETTLED_MEMBER_STATUSES: readonly EnsembleMemberStatus[] = [
  "submitted",
  "reviewing",
  "advanced",
  "eliminated",
  "failed",
  "withdrawn",
  "retained",
];

/** A member holding a worktree and a running (or launching) agent - what concurrency counts. */
const OCCUPYING_MEMBER_STATUSES: readonly EnsembleMemberStatus[] = ["launching", "active"];

/** A member that can still be handed a submission. */
const SUBMITTABLE_MEMBER_STATUSES: readonly EnsembleMemberStatus[] = ["launching", "active"];
const LIVE_TASK_STATUSES: readonly TaskGatewayStatus[] = ["backlog", ...ACTIVE_TASK_STATUSES];
const DRIVER_KEYS_BY_KIND = {
  member: ["member_wave@1"],
  review: ["artifact_barrier@1", "comparative_review@1", "consensus_review@1", "panel_review@1"],
  decision: ["human_decision@1", "divergence_decision@1"],
  finalize: ["select_one_finalize@1", "retain_all_finalize@1"],
} as const satisfies Record<EnsembleStageDriverKind, readonly (typeof ENSEMBLE_DRIVER_KEYS)[number][]>;

/**
 * Re-exported so this module's readers find it where they expect it. It is DEFINED in shared,
 * because the dashboard has to reach the same parked-or-not verdict the daemon does; see
 * `MAX_REVIEW_INFRA_ATTEMPTS` there for why the budget exists and why exhaustion parks.
 */
export { MAX_REVIEW_INFRA_ATTEMPTS };

/** First infrastructure backoff; each further attempt waits 4x the last (1s, 4s). */
const REVIEW_RETRY_BASE_MS = 1_000;

function isSettled(status: EnsembleMemberStatus | null): boolean {
  return status !== null && SETTLED_MEMBER_STATUSES.includes(status);
}

/**
 * What one review stage has actually spent, counted from its durable attempt rows.
 *
 * The unit an operator reasons about is "how many times may a MODEL answer badly", which is not
 * the same number as "how many attempt rows exist". Attempt numbers stay monotonic - they are the
 * `UNIQUE (run_id, stage_id, attempt)` key and the `command_key` crash-replay identity - so the
 * budget is counted here rather than read off the newest row's number.
 */
interface ReviewStageBudget {
  /** Attempts charged to `maxAttempts`: a model answered, and the answer was unusable. */
  consumed: number;
  /** Attempts charged to the infrastructure budget: no answer was ever reached. */
  infrastructure: number;
  /**
   * Attempts charged to NEITHER budget, which is what makes them the thing to bound.
   *
   * A model failure is capped by `maxAttempts` and an unreachable provider by
   * `MAX_REVIEW_INFRA_ATTEMPTS`, so those two can only ever open a bounded number of rows. An
   * interruption is free by design - that is this whole change - so a daemon dying in the same
   * place on every boot is the one thing that could open rows forever, and it is what the hard
   * ceiling actually has to count.
   */
  interrupted: number;
  /** The highest attempt number this stage has opened. Never reused, never reordered. */
  latestNumber: number;
  /** Wall clock the next attempt must wait for, from the newest row when it owes a backoff. */
  retryAt: number | null;
}

function reviewStageBudget(
  attempts: readonly EnsembleStageAttempt[],
  stageId: string,
): ReviewStageBudget {
  // The charged tally comes from shared, where the dashboard reads the same one. Counting it here
  // as well is how the daemon and the browser came to disagree about whether a stage was parked,
  // and a threshold or a charge rule that moved in only one of two loops would do it again.
  const charges = ensembleReviewChargeCounts(attempts, stageId);
  let interrupted = 0;
  let latestNumber = 0;
  let latest: EnsembleStageAttempt | null = null;
  for (const attempt of attempts) {
    if (attempt.stageId !== stageId) continue;
    if (attempt.attempt > latestNumber) {
      latestNumber = attempt.attempt;
      latest = attempt;
    }
    // `interrupted` and `cancelled` spend neither budget: nobody read an answer, so nobody gave
    // one. Interruptions are counted here rather than in shared because they are not a CHARGE -
    // they are the thing the crash-loop ceiling bounds, and only the daemon asks that question.
    if (attempt.status === "interrupted" && readReviewAttemptReceipt(attempt.output).kind !== "draining") interrupted += 1;
  }
  // Only the NEWEST row can owe a wait. An older backoff was either already served or made moot
  // by whatever opened a row after it - a restart's interruption included.
  const receipt = latest && latest.status === "failed" ? readReviewAttemptReceipt(latest.output) : null;
  return {
    consumed: charges.model,
    infrastructure: charges.infrastructure,
    interrupted,
    latestNumber,
    retryAt: receipt?.retryAt ?? null,
  };
}

/**
 * What a stage's spent budgets say should happen to it next, as ONE answer.
 *
 * Two callers need this and they need it to agree. `stageStatus` turns it into what the walk and
 * the dashboard see; `startReviewStage` turns it into whether an attempt actually opens. When the
 * order lived separately in both, they drifted twice - the second time into a stage that read
 * `blocked` (so the UI offered Retry stage) while the start path answered a different question
 * first and failed the run on the press. A door that ends a run holding intact candidate work is
 * the exact failure this whole change exists to remove, so the order lives here once.
 *
 * The order is the order of what spending each budget MEANS:
 *
 * 1. `model_spent` - a model answered badly its whole budget. A real stage failure.
 * 2. `blocked` - nothing ever reached a model. Park it; the candidates are intact and an operator
 *    can still act. Answered before the backstop because a blocked stage opens no further row on
 *    its own, so preferring it can never be the thing that lets a loop spin.
 * 3. `thrashing` - the crash-loop backstop, over the rows nothing else bounds. Asked last because
 *    it is a backstop and not a policy.
 */
type ReviewStageVerdict = "model_spent" | "blocked" | "thrashing" | "ready";

function reviewStageVerdict(
  budget: ReviewStageBudget,
  maxAttempts: number,
  isReview: boolean,
): ReviewStageVerdict {
  if (budget.consumed >= maxAttempts) return "model_spent";
  // Only a review parks. The charge receipt is written by the review path alone, so this would be
  // inert for the other kinds anyway - saying so keeps it that way rather than leaving a finalize
  // stage one stray `output` key away from a state it has no door out of.
  if (isReview && budget.infrastructure >= MAX_REVIEW_INFRA_ATTEMPTS) return "blocked";
  if (budget.interrupted >= ENSEMBLE_HARD_LIMITS.maxStageAttempts) return "thrashing";
  return "ready";
}

/** A run's status while it still accepts new observations and submissions. */
function runIsAccepting(status: EnsembleStatus): boolean {
  return !ensembleIsTerminal(status) && status !== "cancelling";
}

/** Every non-terminal run status, the compare-and-set precondition for a status move. */
const NON_TERMINAL_RUN_STATUSES: readonly EnsembleStatus[] = [
  "planning",
  "running",
  "waiting",
  "evaluating",
  "awaiting_decision",
  "finalizing",
  "cancelling",
];

interface RunState {
  run: RunnableEnsembleRun;
  /** Scoped to one operator-initiated advance. Never persisted or inherited by recovery. */
  retryHandoffBindingId?: string;
  members: EnsembleMember[];
  attempts: EnsembleAttempt[];
  artifacts: EnsembleArtifact[];
  stageAttempts: EnsembleStageAttempt[];
}

interface RawRunState {
  run: EnsembleRun;
  members: EnsembleMember[];
  attempts: EnsembleAttempt[];
  artifacts: EnsembleArtifact[];
  stageAttempts: EnsembleStageAttempt[];
}

export class EnsembleEngine {
  private readonly store: EnsembleStore;
  private readonly tasks: EnsembleTaskGateway;
  private readonly adapters: ArtifactAdapterRegistry | null;
  private readonly review: EnsembleReviewDeps | null;
  private readonly finalize: EnsembleFinalizeDeps | null;
  private readonly publish: (runId: string) => void;
  private readonly now: () => number;
  private readonly log: (level: "info" | "warn" | "error", fields: Record<string, unknown>) => void;
  private readonly armTimer: (delayMs: number, fire: () => void) => () => void;
  private readonly locks = new Map<string, Promise<void>>();
  /** One pending deadline wake per run, so a re-arm cancels the prior one and a terminal clears it. */
  private readonly deadlineTimers = new Map<string, () => void>();
  /**
   * One pending infrastructure-backoff wake per run. The wait itself is DURABLE - it lives on the
   * failed attempt's receipt - so this timer only guarantees the wake arrives while the daemon is
   * up; a restart re-reads the receipt and re-arms rather than losing the retry.
   */
  private readonly reviewRetryTimers = new Map<string, () => void>();
  private readonly reviewRetryBaseMs: number;
  private readonly launchHold: () => string | null;
  /**
   * Runs whose advance is a person's own Launch, for the length of that one advance under the run
   * lock: the members it dispatches claim the pause override, and nothing dispatched later does.
   */
  private readonly operatorLaunches = new Set<string>();
  /** The abort controller of the one in-flight review per run, so a cancel can stop its retry. */
  private readonly reviewAborts = new Map<string, AbortController>();

  constructor(deps: EnsembleEngineDeps) {
    this.store = deps.store;
    this.tasks = deps.tasks;
    this.adapters = deps.adapters ?? null;
    this.review = deps.review ?? null;
    this.finalize = deps.finalize ?? null;
    this.publish = deps.publish;
    this.now = deps.now ?? (() => Date.now());
    this.log = deps.log ?? (() => {});
    this.reviewRetryBaseMs = deps.reviewRetryBaseMs ?? REVIEW_RETRY_BASE_MS;
    this.launchHold = deps.launchHold ?? (() => null);
    this.armTimer =
      deps.armTimer ??
      ((delayMs, fire) => {
        const timer = setTimeout(fire, Math.max(0, delayMs));
        timer.unref?.();
        return () => clearTimeout(timer);
      });
  }

  /**
   * Arm (or re-arm) the wall-clock deadline wake for one non-terminal run, or clear it when the run
   * has none. The fire path is an ordinary `wake`, so the deadline is enforced through the same
   * serialized `advanceLocked`/`enforceDeadline` a normal event would - it just guarantees the event
   * arrives even if no member ever produces one.
   */
  private armDeadline(state: RunState): void {
    const deadline = state.run.plan.budget.deadlineMs;
    this.clearDeadline(state.run.id);
    if (deadline === null) return;
    const remaining = state.run.createdAt + deadline - this.now();
    const runId = state.run.id;
    this.deadlineTimers.set(
      runId,
      this.armTimer(Math.max(0, remaining), () => {
        this.deadlineTimers.delete(runId);
        void this.wake(runId);
      }),
    );
  }

  private clearDeadline(runId: string): void {
    const cancel = this.deadlineTimers.get(runId);
    if (cancel) {
      cancel();
      this.deadlineTimers.delete(runId);
    }
  }

  /**
   * Arm (or re-arm) the wake that ends a review's infrastructure backoff.
   *
   * Same shape as the deadline wake, and for the same reason: an ensemble run parked on a backoff
   * produces no member events, so without a timer nothing would ever ask it to try again. The fire
   * path is an ordinary `wake`, so the retry goes through the same serialized walk that would have
   * started it had the wait already elapsed.
   */
  private armReviewRetry(runId: string, delayMs: number): void {
    this.clearReviewRetry(runId);
    this.reviewRetryTimers.set(
      runId,
      this.armTimer(Math.max(0, delayMs), () => {
        this.reviewRetryTimers.delete(runId);
        void this.wake(runId);
      }),
    );
  }

  private clearReviewRetry(runId: string): void {
    const cancel = this.reviewRetryTimers.get(runId);
    if (cancel) {
      cancel();
      this.reviewRetryTimers.delete(runId);
    }
  }

  /**
   * Drop every pending wake a run owns. Called at each TERMINAL transition, and deliberately not
   * folded into `clearDeadline`, which the walk calls on its way to re-arming the deadline and
   * would take a live backoff down with it every time.
   */
  private clearRunTimers(runId: string): void {
    this.clearDeadline(runId);
    this.clearReviewRetry(runId);
  }

  private adapterFor(kind: string) {
    if (this.adapters) return this.adapters[kind as keyof ArtifactAdapterRegistry] ?? null;
    return artifactAdapterFor(kind as never);
  }

  /**
   * Serialize everything for one run, exactly the promise-chain lock `WorkflowManager.withGateLock`
   * uses. Chains onto the previous holder (tolerating its rejection), installs itself as the tail,
   * and cleans up only if still the tail so a later waiter's entry is never dropped.
   */
  private async withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const before = this.locks.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = before.then(() => held, () => held);
    this.locks.set(runId, tail);
    await before.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(runId) === tail) this.locks.delete(runId);
    }
  }

  // ---- public entry points (each takes the run lock) ----

  /**
   * Launch a freshly created, already-pinned run: move it to running and issue its first wave.
   *
   * `byOperator` is a person's own Launch, and only the first wave it dispatches in this advance
   * goes through the operator's launch hold. Every later launch of the run is the engine's own and
   * waits the hold out.
   */
  async launch(runId: string, options: { byOperator?: boolean } = {}): Promise<void> {
    await this.withRunLock(runId, async () => {
      if (options.byOperator) this.operatorLaunches.add(runId);
      try {
        await this.advanceLocked(runId);
      } finally {
        this.operatorLaunches.delete(runId);
      }
    });
  }

  /** React to a durable Task/Session change for a member of this run. Recomputes from state. */
  async wake(runId: string): Promise<void> {
    await this.withRunLock(runId, () => this.advanceLocked(runId));
  }

  /** Capture a member's submission and advance. Attribution is the caller's job; this verifies it. */
  async submit(input: EnsembleSubmitInput): Promise<EnsembleSubmitOutcome> {
    return this.withRunLock(input.runId, () => this.submitLocked(input));
  }

  // ---- recovery actions (also reached through the manager's public action API) ----

  /**
   * Cancel a whole run: tear down every live member Task through its owner, mark those members
   * withdrawn, and reach `cancelled` - but never delete a restorable artifact ref. Submitted work
   * survives cancellation, exactly as a loser's snapshot survives a promotion.
   */
  async cancelRun(runId: string, reason: string | null): Promise<boolean> {
    return this.withRunLock(runId, async () => {
      const state = this.loadRaw(runId);
      if (!state) return false;
      if (state.run.status !== null) {
        if (ensembleIsTerminal(state.run.status)) return state.run.status === "cancelled";
        return this.cancelLocked(state, reason);
      }
      // A run whose status this build cannot read - a version skew, written by a newer build - is
      // still cancellable: its member Tasks are still linked and must not be orphaned. The two-phase
      // cancelling->cancelled path needs a readable status, so instead tear the Tasks down and force
      // the run terminal by exclusion of the terminal states. This honours the generic cancel
      // contract the README promises for version-skewed runs.
      const now = this.now();
      let settled = true;
      for (const member of state.members) {
        settled = (await this.tearDownMember(state, member, "withdrawn", now)) && settled;
      }
      if (!settled) {
        this.publish(runId);
        return false;
      }
      this.clearRunTimers(runId);
      const cancelled = this.store.forceCancelRun(runId, reason, now);
      this.event(runId, "run_cancelled", { reason, unreadable: true }, `run_cancelled:${runId}`);
      this.publish(runId);
      return cancelled;
    });
  }

  private async cancelLocked(state: RawRunState, reason: string | null): Promise<boolean> {
    // Stop an in-flight review from starting its next parse attempt; its own `stillActive`
    // check would catch the cancel too, but aborting makes it prompt.
    this.reviewAborts.get(state.run.id)?.abort();
    const now = this.now();
    if (state.run.status !== "cancelling") {
      this.store.setRunStatus(state.run.id, NON_TERMINAL_RUN_STATUSES, "cancelling", { error: reason }, now);
    }
    let settled = true;
    for (const member of state.members) {
      settled = (await this.tearDownMember(state, member, "withdrawn", now)) && settled;
    }
    if (!settled) {
      this.publish(state.run.id);
      return false;
    }
    this.interruptRunningReviews(
      state.run.id,
      reason ?? "the run was cancelled while this comparison was in flight",
      now,
      "cancelled",
    );
    this.clearRunTimers(state.run.id);
    this.store.setRunStatus(state.run.id, ["cancelling"], "cancelled", { error: reason, completedAt: now }, now);
    this.event(state.run.id, "run_cancelled", { reason }, `run_cancelled:${state.run.id}`);
    this.publish(state.run.id);
    return true;
  }

  /** Withdraw one member: stop it from launching or submitting, cancel it if live, recompute barriers. */
  async withdrawMember(runId: string, memberId: string, reason: string | null = null): Promise<boolean> {
    return this.withRunLock(runId, async () => {
      const state = this.load(runId);
      if (!state) return false;
      const member = state.members.find((m) => m.id === memberId);
      if (!member || isSettled(member.status)) return false;
      const now = this.now();
      if (!(await this.tearDownMember(state, member, "withdrawn", now, reason))) {
        this.publish(runId);
        return false;
      }
      this.event(runId, "member_withdrawn", { memberId, reason }, `member_withdrawn:${memberId}`);
      await this.advanceLocked(runId);
      this.publish(runId);
      return true;
    });
  }

  /** Cancel a member's live Task (if any) and set its terminal member status, keeping its record. */
  private async tearDownMember(
    state: Pick<RawRunState, "attempts">,
    member: EnsembleMember,
    terminal: Extract<EnsembleMemberStatus, "withdrawn" | "failed">,
    now: number,
    reason: string | null = null,
  ): Promise<boolean> {
    const taskStatus = member.taskId ? this.tasks.status(member.taskId) : null;
    if (member.taskId && taskStatus !== null && LIVE_TASK_STATUSES.includes(taskStatus)) {
      const detail = await this.cancelMemberTask(member.taskId, member, "ensemble_member_cancel_failed");
      if (detail !== null) {
        if (member.status === "pending" || member.status === "launching" || member.status === "active") {
          this.store.setMemberStatus(member.id, [member.status], member.status, { error: detail }, now);
        }
        return false;
      }
      const attempt = this.latestAttempt(state, member.id);
      if (attempt) {
        this.store.setAttemptStatus(attempt.id, ["pending", "launching", "running"], "cancelled", { finishedAt: now }, now);
      }
    }
    if (member.status === "pending" || member.status === "launching" || member.status === "active") {
      this.store.setMemberStatus(member.id, [member.status], terminal, { error: reason }, now);
    }
    return true;
  }

  /**
   * Cancel a member's Task through its owner. Null once the Task is no longer live, else why not.
   *
   * The Task's status decides, not the owner's answer. A cancel can report failure after it has
   * already cancelled the Task: an archive that could not be published, a worktree teardown
   * that threw, or an Engineer commission's cancel warning all answer not-ok with the Task
   * cancelled and its resources still tracked on it. That agent is stopped, so its member
   * settles and the resources wait for Reclaim.
   * Holding the member open instead left a withdrawal refused and a run stuck short of its end.
   */
  private async cancelMemberTask(taskId: string, member: EnsembleMember, event: string): Promise<string | null> {
    let detail: string | null = null;
    try {
      await this.tasks.cancel(taskId);
    } catch (err) {
      detail = err instanceof Error ? err.message : String(err);
      this.log("warn", { event, runId: member.runId, memberId: member.id, error: detail });
    }
    const after = this.tasks.status(taskId);
    if (after === null || !LIVE_TASK_STATUSES.includes(after)) return null;
    return detail ?? `member Task ${taskId} is still live after its cancel`;
  }

  /**
   * Retry one failed member: append a NEW attempt on the SAME logical member and relaunch it.
   *
   * Only after the prior attempt is durably failed and its worktree is gone - a retry onto a tree an
   * agent may still hold would race the owner that is tearing it down. The ordinal never changes; a
   * retry is a second attempt, never a second candidate.
   */
  async retryMember(runId: string, memberId: string): Promise<boolean> {
    return this.withRunLock(runId, async () => {
      if (!liveRun.allowsStart()) return false;
      const state = this.load(runId);
      if (!state || ensembleIsTerminal(state.run.status)) return false;
      const member = state.members.find((m) => m.id === memberId);
      if (!member || member.status !== "failed") return false;
      const prior = this.latestAttempt(state, member.id);
      if (!prior || prior.status !== "failed") return false;
      if (prior.taskId && this.tasks.worktreePath(prior.taskId)) return false; // worktree not yet reclaimed
      if (state.attempts.length >= state.run.plan.budget.maxMembers) return false;
      const role = state.run.plan.roles.find((r) => r.key === member.roleKey);
      if (!role) return false;
      const now = this.now();
      const input = this.resolveMemberInput(state.run, role, now);
      if (!input.ok) return false;
      const attemptNumber = this.store.nextAttemptNumber(member.id);
      const prompt = buildMemberPrompt({
        runId: state.run.id,
        intent: state.run.intent,
        role,
        totalMembers: state.run.plan.roles.length,
        baseSha: input.baseSha,
        parentLabels: input.parentLabels,
      });
      const taskId = randomUUID();
      const agent = role.agent ?? AGENT_TYPES[0];
      const reserved = this.store.reserveAttempt(
        {
          runId: state.run.id,
          memberId: member.id,
          attempt: attemptNumber,
          taskId,
          sessionId: null,
          agent,
          requestedModel: role.model,
          requestedEffort: role.effort,
          baseSha: input.baseSha,
          worktreePath: null,
          branch: null,
          status: "pending",
        },
        ["failed"],
        now,
      );
      this.tasks.create({
        taskId,
        runId: state.run.id,
        memberId: member.id,
        repoRoot: state.run.repoRoot,
        intent: prompt,
        title: `${role.label} - ${state.run.title}`,
        agent,
        model: role.model,
        effort: role.effort,
        workUnitFrom: this.workUnitPeers(state.run.id, taskId),
        workStreamSource: {
          inherit: prior.taskId ? [prior.taskId] : [],
          fallbackStreamId: state.run.workStreamId ?? null,
        },
      });
      // Hand the retry to the Task owner now so the operator's launch-hold override applies.
      // A deferred attempt returns to pending, where stage servicing can resume it later.
      this.store.setAttemptStatus(reserved.id, ["pending"], "launching", {}, now);
      // A person pressed Retry, so this launch is theirs and goes through the launch hold.
      void this.dispatchMember(state.run.id, member.id, reserved.id, {
        taskId, baseSha: input.baseSha, model: role.model, effort: role.effort, overridePauseHold: true,
      });
      this.event(runId, "member_retried", { memberId, attempt: attemptNumber }, `member_retried:${member.id}:${attemptNumber}`);
      // Advance so the downstream barrier re-opens: the retried member is no longer settled, so a run
      // parked at review returns to waiting until it submits.
      await this.advanceLocked(runId);
      this.publish(runId);
      return true;
    });
  }

  /** Re-drive a review or finalize stage from durable state, if the run is still non-terminal. */
  async retryStage(runId: string, stageId: string): Promise<boolean> {
    return this.withRunLock(runId, async () => {
      const state = this.load(runId);
      if (!state || ensembleIsTerminal(state.run.status)) return false;
      const stage = state.run.plan.stages.find((s) => s.id === stageId);
      if (!stage) return false;
      // A failed MEMBER is retried per-member through `retryMember`, which appends a fresh attempt
      // with a new number; reopening a member STAGE would collide with those attempt numbers. A
      // decision stage waits on a PERSON and has nothing to re-run. A review stage under its attempt
      // cap and a parked finalize stage are both re-driven straight from their durable state: the
      // review re-runs its next attempt, the finalization resumes its steps. Every step is
      // idempotent, so re-driving can never duplicate an effect - the same property `recover` relies
      // on.
      if (stage.driverKind === "member" || stage.driverKind === "decision") return false;
      if (stage.driverKind === "review") {
        if (!liveRun.allowsStart()) return false;
        const status = this.stageStatus(state, stage);
        const budget = reviewStageBudget(state.stageAttempts, stage.id);
        const waiting = budget.retryAt !== null && budget.retryAt > this.now();
        // A person pressing "retry" is the authority a blocked stage is waiting for, and is also
        // an instruction not to keep waiting out a backoff. Both are the same grant of one more
        // attempt, and it goes through the normal start path so the row, the command key and the
        // monotonic attempt number are all produced exactly as any other attempt's are.
        if (status === "blocked" || (status === "not_started" && waiting)) {
          const driver = this.review ? reviewDriverFor(stage.driverKey) : null;
          if (driver && this.dependenciesMet(state, stage) && this.barrierSatisfied(state, stage.barrier)) {
            this.startReviewStage(state, stage, driver, { operatorGranted: true });
            this.publish(runId);
            return true;
          }
        }
      }
      await this.advanceLocked(runId);
      this.publish(runId);
      return true;
    });
  }

  /**
   * Restore one ready artifact into its member's worktree, exactly, verifying the private ref first.
   *
   * The verification is the point: the ref is checked to still resolve to the recorded commit before
   * a hard reset touches anybody's checkout, and the Phase 2 helper resets to the commit without
   * switching a real branch. This never deletes the ref - a restore is non-destructive.
   */
  async restoreArtifact(runId: string, artifactId: string): Promise<{ ok: boolean; detail?: string }> {
    return this.withRunLock(runId, async () => {
      const artifact = this.store.listArtifacts(runId).find((a) => a.id === artifactId);
      if (!artifact) return { ok: false, detail: "no such artifact" };
      if (artifact.status !== "ready") return { ok: false, detail: `artifact is ${artifact.status ?? "unreadable"}` };
      if (artifact.kind !== "commit") return { ok: false, detail: "only commit artifacts can be restored" };
      const adapter = this.adapterFor("commit");
      if (!adapter) return { ok: false, detail: "no adapter for commit artifacts" };
      const attempt = this.store.listAttempts(runId).find((a) => a.id === artifact.attemptId);
      const worktree = attempt ? this.ownedWorktree(attempt) : null;
      if (!worktree) return { ok: false, detail: "the member has no live worktree to restore into" };
      const verified = await adapter.verify(artifact.locator, { repoPath: worktree });
      if (!verified) return { ok: false, detail: "the artifact's private ref no longer resolves to its commit" };
      await adapter.restore(artifact.locator, { worktreePath: worktree });
      this.event(runId, "artifact_restored", { artifactId }, `artifact_restored:${artifactId}:${this.now()}`);
      return { ok: true };
    });
  }

  // ---- human decision ----

  /**
   * Record a human decision and move the run into `finalizing`.
   *
   * This is the ONE door destructive finalization enters through, and every guard is here rather
   * than at the caller: `awaiting_decision` + the caller's expected status, request-id idempotency,
   * a compiled decision driver, and the selection validated against the eligible artifact set. No
   * Git, Task, terminal, or Workflow effect happens before the decision, its succeeded decision
   * stage attempt, and the `finalizing` status are all durable - a crash between them resumes,
   * because the idempotent decision row is the fact that authorises everything downstream. A
   * duplicate request returns the same decision; a conflicting one (same id, different pick) is
   * refused, never adopted.
   */
  async decide(input: EnsembleDecideInput): Promise<EnsembleDecideOutcome> {
    return this.withRunLock(input.runId, async () => {
      const operationKey = `decide:${input.runId}:${input.requestId}`;
      const existing = this.store.decisionByOperationKey(operationKey);
      if (existing) {
        if (existing.runId !== input.runId || !ensembleJsonEqual(existing.selection.body, input.selection)) {
          return { ok: false, reason: "conflict", detail: "this decision request id already recorded a different selection", status: null };
        }
        const state = this.load(input.runId);
        if (state && existing.status !== "superseded") {
          const stage = this.decisionStage(state);
          const attempt = stage ? this.latestStageAttempt(state, stage.id) : null;
          if (state.run.status === "awaiting_decision" || attempt?.status !== "succeeded") {
            const applied = await this.applyDecisionTransition(state, existing);
            if (!applied.ok) return applied;
            this.publish(input.runId);
          }
        }
        return { ok: true, decision: existing, replayed: true };
      }
      const state = this.load(input.runId);
      if (!state) return { ok: false, reason: "no_run", detail: "no such runnable ensemble", status: null };
      if (state.run.status !== "awaiting_decision") {
        return { ok: false, reason: "wrong_state", detail: `run is ${state.run.status}, not awaiting a decision`, status: state.run.status };
      }
      if (input.expectedStatus !== state.run.status) {
        return { ok: false, reason: "wrong_state", detail: `expected ${input.expectedStatus} but run is ${state.run.status}`, status: state.run.status };
      }
      const prepared = this.prepareDecision(state, input.selection);
      if (!prepared.ok) return prepared;

      const now = this.now();
      const decision = this.store.recordDecision(
        {
          runId: input.runId,
          actor: "human",
          actorId: input.actorId,
          selection: ensemblePayload(input.selection),
          rationale: input.rationale,
          operationKey,
        },
        now,
      );
      const applied = await this.applyDecisionTransition(state, decision, prepared);
      if (!applied.ok) return applied;
      this.publish(input.runId);
      return { ok: true, decision, replayed: false };
    });
  }

  private decisionStage(
    state: RunState,
  ): Extract<EnsembleStageSpec, { driverKind: "decision" }> | null {
    const stage =
      state.run.plan.stages.find((candidate) => candidate.driverKind === "decision" && candidate.id === state.run.activeStageId) ??
      state.run.plan.stages.find((candidate) => candidate.driverKind === "decision");
    return stage?.driverKind === "decision" ? stage : null;
  }

  private prepareDecision(
    state: RunState,
    selection: EnsembleJson,
  ):
    | {
        ok: true;
        stage: Extract<EnsembleStageSpec, { driverKind: "decision" }>;
        validated: Extract<DecisionResult, { ok: true }>;
      }
    | Extract<EnsembleDecideOutcome, { ok: false }> {
    const stage = this.decisionStage(state);
    if (!stage) {
      return { ok: false, reason: "not_decision_stage", detail: "this run has no active decision stage", status: state.run.status };
    }
    const driver = decisionDriverFor(stage.driverKey);
    if (!driver) {
      return { ok: false, reason: "no_driver", detail: `no decision driver for ${stage.driverKey}`, status: state.run.status };
    }
    const eligible = this.eligibleDecisionArtifacts(state, stage.decision);
    const validated: DecisionResult = driver.validate(selection, {
      policy: stage.decision,
      eligibleArtifactIds: eligible.ids,
      memberForArtifact: (artifactId) => eligible.memberByArtifact.get(artifactId) ?? null,
      // The persisted question, not a re-derived one. A driver whose options came from an
      // evaluator validates the answer against what the operator was actually shown, so a review
      // retried since the run parked cannot turn a recorded answer into an answer to a question
      // nobody saw.
      stageInput: this.latestStageAttempt(state, stage.id)?.input ?? null,
    });
    return validated.ok
      ? { ok: true, stage, validated }
      : { ok: false, reason: validated.reason, detail: validated.detail, status: state.run.status };
  }

  private async applyDecisionTransition(
    state: RunState,
    decision: EnsembleDecision,
    prepared = this.prepareDecision(state, decision.selection.body),
  ): Promise<{ ok: true } | Extract<EnsembleDecideOutcome, { ok: false }>> {
    if (!prepared.ok) return prepared;
    const now = this.now();
    const decisionAttempt = this.latestStageAttempt(state, prepared.stage.id);
    if (decisionAttempt?.status !== "succeeded" && decisionAttempt) {
      this.store.finishStageAttempt(
        decisionAttempt.id,
        ["waiting", "running", "queued"],
        "succeeded",
        { output: { decisionId: decision.id, selection: decision.selection.body } as EnsembleJson },
        now,
      );
    }
    this.store.setRunStatus(
      state.run.id,
      ["awaiting_decision"],
      "finalizing",
      { outcome: prepared.validated.outcome, activeStageId: null },
      now,
    );
    this.event(
      state.run.id,
      "decision_recorded",
      { decisionId: decision.id, kind: prepared.validated.selectionKind },
      `decision_recorded:${decision.id}`,
    );
    await this.advanceLocked(state.run.id);
    return { ok: true };
  }

  /**
   * Resume a finalization parked on a remediable error - the `resolve_finalization` authority.
   *
   * A finalization that could not finish a destructive step (a missing ref, a busy winner session, a
   * Workflow note conflict) stays `finalizing` with an error, and this re-drives it from its durable
   * receipts. `skipWorkflowHandoff` abandons a blocked handoff and finishes with the normal
   * continuation instead - the only way a pinned handoff is ever given up, and always an explicit
   * operator act. Every step is idempotent, so re-driving cannot duplicate an effect.
   */
  async resolveFinalization(runId: string, skipWorkflowHandoff: boolean): Promise<{ ok: boolean; detail?: string }> {
    return this.withRunLock(runId, async () => {
      const state = this.load(runId);
      if (!state) return { ok: false, detail: "no such runnable ensemble" };
      if (state.run.status !== "finalizing") return { ok: false, detail: `run is ${state.run.status}, not finalizing` };
      if (skipWorkflowHandoff && state.run.workflowHandoff && state.run.workflowHandoff.state !== "submitted") {
        const { deliveryMode, bindingId, sourceKey, workflowVersionId } = state.run.workflowHandoff;
        if (sourceKey && (deliveryMode === "live" || this.finalize?.workflow?.alwaysReleased(bindingId, workflowVersionId))) {
          const released = this.finalize?.workflow?.skipPending(bindingId, sourceKey, workflowVersionId);
          if (!released?.ok) return { ok: false, detail: released?.detail ?? "Cannot verify the pending workflow handoff." };
        }
        this.store.setWorkflowHandoff(
          runId,
          { ...state.run.workflowHandoff, state: "skipped", restoreRetryRequired: false, previewResumePending: false, error: null },
          this.now(),
        );
        this.event(runId, "workflow_handoff_skipped", {}, `workflow_handoff_skipped:${runId}:${this.now()}`);
      }
      await this.advanceLocked(runId, skipWorkflowHandoff ? null : state.run.workflowHandoff?.bindingId);
      this.publish(runId);
      const after = this.store.getRun(runId);
      return { ok: after?.status === "completed" || after?.status === "finalizing", detail: after?.error ?? undefined };
    });
  }

  /**
   * The newest succeeded evaluation on a run, or null.
   *
   * Read once, when a decision stage opens, so a driver whose question IS the evaluation's result
   * can compose it. Newest rather than first because a retried review supersedes its predecessor,
   * and the operator must be asked about the evidence that actually settled the stage.
   */
  private latestSucceededEvaluation(runId: string): { id: string; body: EnsembleJson } | null {
    let latest: { id: string; body: EnsembleJson } | null = null;
    for (const evaluation of this.store.listEvaluations(runId)) {
      if (evaluation.status === "succeeded" && evaluation.result) {
        latest = { id: evaluation.id, body: evaluation.result.body };
      }
    }
    return latest;
  }

  /** Ready artifacts of the decision's eligible kind, one per member, in stable ordinal order. */
  private eligibleDecisionArtifacts(
    state: RunState,
    policy: EnsembleDecisionPolicy,
  ): { ids: string[]; memberByArtifact: Map<string, string> } {
    const ids: string[] = [];
    const memberByArtifact = new Map<string, string>();
    for (const member of [...state.members].sort((a, b) => a.ordinal - b.ordinal)) {
      const artifact = this.readyArtifactOfKind(state, member, policy.eligibleArtifactKind);
      if (!artifact) continue;
      ids.push(artifact.id);
      memberByArtifact.set(artifact.id, member.id);
    }
    return { ids, memberByArtifact };
  }

  /**
   * Reconcile one non-terminal run on daemon startup, then advance it.
   *
   * Everything is recomputed from durable rows and current Task state, never from missed events. A
   * member marked `launching` whose Task is gone becomes a failed attempt; a `capturing` artifact
   * whose capture cannot still be in flight is failed so its member can resubmit; a member whose
   * Task never got dispatched is dispatched. Then the ordinary advance takes over, and because every
   * command carries a durable idempotency key, resuming cannot duplicate a Task, member, attempt,
   * artifact or wave.
   */
  async recover(runId: string): Promise<void> {
    await this.withRunLock(runId, async () => {
      const raw = this.loadRaw(runId);
      if (!raw || raw.run.status === null || ensembleIsTerminal(raw.run.status)) return;
      if (raw.run.status === "cancelling") {
        await this.cancelLocked(raw, raw.run.error);
        return;
      }
      const state = this.load(runId);
      if (!state) return;
      const now = this.now();
      if (state.run.status === "awaiting_decision") {
        const decision = this.store
          .listDecisions(runId)
          .find((candidate) => candidate.status === "recorded" || candidate.status === "applied");
        if (decision) {
          const applied = await this.applyDecisionTransition(state, decision);
          if (applied.ok) {
            this.event(runId, "run_recovered", {}, `run_recovered:${runId}:${now}`);
            this.publish(runId);
          }
          return;
        }
      }
      for (const artifact of state.artifacts) {
        if (artifact.status !== "capturing" || artifact.kind !== "commit" || artifact.attemptId === null) continue;
        const attempt = state.attempts.find((candidate) => candidate.id === artifact.attemptId);
        const member = attempt ? state.members.find((candidate) => candidate.id === attempt.memberId) : null;
        const adapter = this.adapterFor("commit");
        const baseSha = attempt?.baseSha ?? state.run.baseSha;
        let captured = null;
        try {
          captured =
            adapter && baseSha
              ? await adapter.recover({
                  runId,
                  artifactId: artifact.id,
                  repoPath: state.run.repoRoot,
                  baseSha,
                })
              : null;
        } catch (err) {
          this.log("warn", { event: "ensemble_capture_recovery_failed", runId, artifactId: artifact.id, error: String(err) });
        }
        if (captured && attempt && member) {
          const completed = this.store.completeSubmission(
            {
              runId,
              memberId: member.id,
              attemptId: attempt.id,
              artifactId: artifact.id,
              locator: captured.locator,
              digest: captured.fingerprint,
              metadata: recoveredMetadata(artifact.metadata, captured.observed, now),
              readyAt: now,
            },
            now,
          );
          if (completed.ok) {
            this.event(runId, "member_submitted", { memberId: member.id, artifactId: artifact.id, source: "recovery" }, `member_submitted:${attempt.id}`);
            continue;
          }
        }
        this.store.setArtifactStatus(artifact.id, "failed", { error: "capture interrupted before its private ref was durable" }, now);
      }

      const afterCapture = this.load(runId);
      if (!afterCapture) return;
      for (const artifact of afterCapture.artifacts) {
        if (artifact.status !== "ready" || artifact.kind !== "commit") continue;
        const adapter = this.adapterFor("commit");
        let verified = false;
        try {
          verified = adapter ? await adapter.verify(artifact.locator, { repoPath: afterCapture.run.repoRoot }) : false;
        } catch {
          verified = false;
        }
        if (!verified) {
          this.store.invalidateReadyArtifact(artifact.id, "the artifact's private ref no longer resolves to its recorded commit");
          continue;
        }
        if (artifact.attemptId === null) continue;
        const attempt = afterCapture.attempts.find((candidate) => candidate.id === artifact.attemptId);
        const member = attempt ? afterCapture.members.find((candidate) => candidate.id === attempt.memberId) : null;
        if (!attempt || !member) continue;
        this.store.completeSubmission(
          {
            runId,
            memberId: member.id,
            attemptId: attempt.id,
            artifactId: artifact.id,
            readyAt: artifact.readyAt ?? now,
          },
          now,
        );
      }

      const reconciledState = this.load(runId);
      if (!reconciledState) return;
      for (const member of reconciledState.members) {
        if (member.status !== "launching" || member.taskId === null) continue;
        const taskStatus = this.tasks.status(member.taskId);
        const attempt = this.latestAttempt(reconciledState, member.id);
        if (attempt && attempt.status === "launching" && (taskStatus === "backlog" || taskStatus === null)) {
          // Dispatch was lost across the restart: reset the attempt to pending so it dispatches again.
          if (taskStatus === "backlog" && attempt.taskId) {
            this.store.setAttemptStatus(attempt.id, ["launching"], "pending", {}, now);
          }
        }
      }

      // Whether the evaluations a crash left on a running review stage attempt already ARE a
      // completed review is the DRIVER's question, not one asked here: only it knows how many rows
      // its attempt was supposed to produce and how many of them had to succeed. Asked of every
      // running review attempt; a null answer leaves it to the interrupt-and-retry pass below.
      const evaluations = this.store.listEvaluations(runId);
      for (const stageAttempt of reconciledState.stageAttempts) {
        if (stageAttempt.driverKind !== "review" || stageAttempt.status !== "running") continue;
        const stage = reconciledState.run.plan.stages.find((s) => s.id === stageAttempt.stageId);
        if (!stage || stage.driverKind !== "review") continue;
        const driver = stageAttempt.driverKey ? reviewDriverFor(stageAttempt.driverKey) : null;
        const recovered = driver?.recover({
          policy: stage.evaluator,
          evaluations: evaluations.filter((evaluation) => evaluation.stageAttemptId === stageAttempt.id),
        });
        if (!recovered) continue;
        this.completeReviewStage(
          runId,
          stageAttempt.stageId,
          stageAttempt.id,
          recovered.evaluationIds,
          recovered.resultLabel,
          now,
        );
      }

      // `interrupted`, not `failed`: the daemon exiting says nothing about the evaluator, and
      // charging it to `maxAttempts` meant two restarts could exhaust a default budget of two
      // without a model ever having answered.
      const interrupted = this.interruptRunningReviews(
        runId,
        "the daemon exited while this comparison was in flight",
        now,
        "interrupted",
      );
      for (const stageAttempt of interrupted) {
        this.event(runId, "review_interrupted", { stageId: stageAttempt.stageId }, `review_interrupted:${stageAttempt.id}:${now}`);
      }
      if (interrupted.length > 0) {
        // Revise the RUN row for the same reason the infrastructure failure path does: the
        // dashboard refetches a run's detail only when its summary reports a newer `updatedAt`.
        // Usually the retry that follows an interruption revises it a moment later - but not when
        // the stage is PARKED, because then no retry follows at all, and an operator watching a
        // parked review through a restart would have gone on seeing the attempt it interrupted,
        // running, forever.
        //
        // A pure touch: the run's OWN status, back to itself, with no field forced. Recovery runs
        // on runs in several statuses and this must revise the row without deciding anything -
        // and it no-ops on a terminal one, which the precondition already refuses.
        const current = this.store.getRun(runId)?.status;
        if (current) this.setRunStatus(runId, current, {});
      }

      this.event(runId, "run_recovered", {}, `run_recovered:${runId}:${now}`);
      await this.advanceLocked(runId);
      this.publish(runId);
    });
  }

  // ---- the core: recompute readiness and take one step of progress ----

  private load(runId: string): RunState | null {
    const run = this.store.getRun(runId);
    if (!run || !ensembleIsRunnable(run)) return null;
    return {
      run,
      members: this.store.listMembers(runId),
      attempts: this.store.listAttempts(runId),
      artifacts: this.store.listArtifacts(runId),
      stageAttempts: this.store.listStageAttempts(runId),
    };
  }

  private loadRaw(runId: string): RawRunState | null {
    const run = this.store.getRun(runId);
    if (!run) return null;
    return {
      run,
      members: this.store.listMembers(runId),
      attempts: this.store.listAttempts(runId),
      artifacts: this.store.listArtifacts(runId),
      stageAttempts: this.store.listStageAttempts(runId),
    };
  }

  /**
   * The one recompute-and-act loop, run under the lock.
   *
   * It reconciles member statuses from current Task state, then walks the compiled stages in order
   * and takes exactly one meaningful step - launch a member, mark a stage done, park on a barrier,
   * complete or fail the run - looping only while a step made SYNCHRONOUS progress (a stage flipping
   * to succeeded unblocks the next). Launching a member is not synchronous progress: the member is
   * now `launching`, and the next step waits for an event. Every decision is recomputed from durable
   * rows, so a restart mid-loop resumes correctly.
   */
  private async advanceLocked(runId: string, retryHandoffBindingId?: string | null): Promise<void> {
    let published = false;
    for (let guard = 0; guard < 64; guard++) {
      const state = this.load(runId);
      if (!state) return;
      const { run, plan } = { run: state.run, plan: state.run.plan };
      if (ensembleIsTerminal(run.status)) {
        if (published) this.publish(runId);
        return;
      }
      if (run.status === "cancelling") {
        if (published) this.publish(runId);
        return;
      }

      // A member whose Task ended, or came alive, is reconciled here rather than trusted from an
      // event: a Task going idle is not a submission, and a Task dying is not a completion.
      const reconciled = this.reconcileMembers(state);
      if (reconciled) {
        published = true;
        continue;
      }

      if (await this.enforceDeadline(state)) {
        this.publish(runId);
        return;
      }
      // Arm (or re-arm) the wall-clock deadline before the run may go quiet waiting for events, so a
      // member that runs stably past its deadline still trips it. A terminal transition inside `step`
      // clears the timer; a waiting one leaves it armed for the next wake.
      this.armDeadline(state);

      if (retryHandoffBindingId) state.retryHandoffBindingId = retryHandoffBindingId;
      const step = await this.step(state, plan);
      if (step === "progressed") {
        published = true;
        continue;
      }
      if (step === "published") published = true;
      if (published) this.publish(runId);
      return;
    }
    this.log("warn", { event: "ensemble_advance_guard", runId });
    if (published) this.publish(runId);
  }

  /** One walk of the stages. Returns whether it should loop, stopped, or already published. */
  private async step(state: RunState, plan: CompiledEnsemblePlan): Promise<"progressed" | "stopped" | "published"> {
    const stages = [...plan.stages].sort((a, b) => a.ordinal - b.ordinal);
    for (const stage of stages) {
      if (!this.driverMatches(stage)) {
        await this.failRun(state.run.id, `stage ${stage.id} pairs ${stage.driverKind} with incompatible driver ${stage.driverKey}`);
        return "published";
      }
      const status = this.stageStatus(state, stage);
      if (status === "succeeded") {
        // A manual retry can have been deferred after its original member stage succeeded.
        // Resume that same attempt when the next instance admits launches again.
        if (stage.driverKind === "member" && await this.launchReadyMembers(state, stage)) return "progressed";
        continue;
      }
      if (status === "failed") {
        await this.failRun(state.run.id, `stage ${stage.id} could not complete`);
        return "published";
      }
      if (status === "blocked") {
        // Repeated infrastructure failures with the budget spent. The run keeps every candidate
        // it paid for and waits for a person; `retry_stage` is that door, and it grants exactly
        // one further attempt per press. Nothing is republished here - the transition that
        // blocked the stage already did that.
        return "stopped";
      }
      if (status === "running") {
        // A running finalize stage is resumed from its persisted receipts; a running (`waiting`)
        // decision stage is parked on a person and makes no progress until `decide` finishes it.
        if (stage.driverKind === "finalize") {
          return await this.serviceFinalizeStage(state, stage as EnsembleStageSpec & { driverKind: "finalize" });
        }
        if (stage.driverKind === "decision") return "stopped";
        // A member stage mid-launch: launch more if a slot is free, or mark it done if its whole
        // wave has settled. Only the latter is progress that unblocks a later stage.
        return await this.serviceMemberStage(state, stage);
      }
      // Not started. It runs only when its dependencies have succeeded and its barrier holds.
      if (!this.dependenciesMet(state, stage)) {
        this.setRunStatus(state.run.id, "waiting", { activeStageId: stage.id });
        return "published";
      }
      if (this.barrierImpossible(state, stage.barrier)) {
        await this.failRun(
          state.run.id,
          `stage ${stage.id} can no longer meet its barrier: too many members failed or withdrew`,
        );
        return "published";
      }
      if (!this.barrierSatisfied(state, stage.barrier)) {
        this.setRunStatus(state.run.id, "waiting", { activeStageId: stage.id });
        return "published";
      }
      return await this.startStage(state, stage);
    }
    // Every stage has succeeded. The run is done with its compiled work.
    await this.completeRun(state);
    return "published";
  }

  // ---- member reconciliation from Task state ----

  private latestAttempt(state: Pick<RawRunState, "attempts">, memberId: string): EnsembleAttempt | null {
    let latest: EnsembleAttempt | null = null;
    for (const attempt of state.attempts) {
      if (attempt.memberId !== memberId) continue;
      if (!latest || attempt.attempt > latest.attempt) latest = attempt;
    }
    return latest;
  }

  /** Fold current Task statuses into member/attempt rows. Returns whether anything changed. */
  private reconcileMembers(state: RunState): boolean {
    let changed = false;
    const now = this.now();
    for (const member of state.members) {
      if (member.taskId === null || !OCCUPYING_MEMBER_STATUSES.includes(member.status ?? "pending")) {
        continue;
      }
      const attempt = this.latestAttempt(state, member.id);
      const taskStatus = this.tasks.status(member.taskId);
      if (attempt?.status === "pending" && (taskStatus === null || taskStatus === "backlog")) {
        continue;
      }
      if (taskStatus === "running" && member.status === "launching") {
        this.store.setMemberStatus(member.id, ["launching"], "active", {}, now);
        if (attempt) {
          this.store.setAttemptStatus(
            attempt.id,
            ["pending", "launching"],
            "running",
            {
              sessionId: this.tasks.sessionId(member.taskId),
              observedModel: this.tasks.observedModel(member.taskId),
              worktreePath: this.tasks.worktreePath(member.taskId),
              startedAt: now,
            },
            now,
          );
        }
        this.event(member.runId, "member_active", { memberId: member.id }, `member_active:${attempt?.id ?? member.id}`);
        changed = true;
        continue;
      }
      const ended =
        taskStatus === null ||
        taskStatus === "failed" ||
        taskStatus === "cancelled" ||
        taskStatus === "done";
      if (ended) {
        this.store.setMemberStatus(
          member.id,
          ["launching", "active"],
          "failed",
          { error: "the member's task ended without submitting a result" },
          now,
        );
        if (attempt) {
          this.store.setAttemptStatus(
            attempt.id,
            ["pending", "launching", "running"],
            "failed",
            { error: "the member's task ended without submitting a result", finishedAt: now },
            now,
          );
        }
        this.event(member.runId, "member_failed", { memberId: member.id }, `member_failed:${attempt?.id ?? member.id}`);
        changed = true;
      }
    }
    return changed;
  }

  // ---- stage state ----

  private stageAttemptsFor(state: RunState, stageId: string): EnsembleStageAttempt[] {
    return state.stageAttempts.filter((attempt) => attempt.stageId === stageId);
  }

  private latestStageAttempt(state: RunState, stageId: string): EnsembleStageAttempt | null {
    let latest: EnsembleStageAttempt | null = null;
    for (const attempt of this.stageAttemptsFor(state, stageId)) {
      if (!latest || attempt.attempt > latest.attempt) latest = attempt;
    }
    return latest;
  }

  /**
   * What one stage is, derived from its attempt rows and its budgets.
   *
   * `blocked` is not `failed`: the stage cannot proceed on its own, but the run is intact and an
   * operator can still resolve it, so the walk parks instead of tearing down work that has
   * already been paid for. It is the same distinction the Workflow engine draws when it blocks a
   * run in `infrastructure_error` rather than failing its submission.
   */
  private stageStatus(
    state: RunState,
    stage: EnsembleStageSpec,
  ): "not_started" | "running" | "succeeded" | "failed" | "blocked" {
    const attempt = this.latestStageAttempt(state, stage.id);
    if (!attempt) return "not_started";
    if (attempt.status === "succeeded") return "succeeded";
    if (attempt.status === "cancelled") return "failed";
    // `interrupted` is the daemon saying it stopped watching, not the stage saying it is done.
    // Nothing was spent, so the stage is simply between attempts - which is what makes the
    // documented "an interrupted review retries against the exact same immutable subjects"
    // true for the stage attempt and not only for the evaluation underneath it.
    if (attempt.status === "failed" || attempt.status === "interrupted") {
      const budget = reviewStageBudget(state.stageAttempts, stage.id);
      // One ordering, shared with `startReviewStage` so the two cannot disagree about whether a
      // stage is parked or over. See `reviewStageVerdict`.
      switch (reviewStageVerdict(budget, stage.maxAttempts, stage.driverKind === "review")) {
        case "model_spent":
        case "thrashing":
          return "failed";
        case "blocked":
          return "blocked";
        case "ready":
          return "not_started";
      }
    }
    return "running";
  }

  private dependenciesMet(state: RunState, stage: EnsembleStageSpec): boolean {
    return stage.dependsOn.every((dependency) => {
      const dep = state.run.plan.stages.find((s) => s.id === dependency);
      return dep ? this.stageStatus(state, dep) === "succeeded" : true;
    });
  }

  // ---- barriers ----

  private membersForRoles(state: RunState, roleKeys: string[]): EnsembleMember[] {
    const keys = new Set(roleKeys);
    return state.members.filter((member) => keys.has(member.roleKey));
  }

  /** Members named by a barrier that have produced every required ready artifact. */
  private eligibleCount(state: RunState, roleKeys: string[], requiredArtifacts: string[]): number {
    let count = 0;
    for (const member of this.membersForRoles(state, roleKeys)) {
      if (this.memberHasArtifacts(state, member, requiredArtifacts)) count += 1;
    }
    return count;
  }

  private memberHasArtifacts(state: RunState, member: EnsembleMember, kinds: string[]): boolean {
    const attemptIds = new Set(
      state.attempts.filter((attempt) => attempt.memberId === member.id).map((attempt) => attempt.id),
    );
    return kinds.every((kind) =>
      state.artifacts.some(
        (artifact) =>
          artifact.status === "ready" &&
          artifact.kind === kind &&
          artifact.attemptId !== null &&
          attemptIds.has(artifact.attemptId),
      ),
    );
  }

  private barrierSatisfied(state: RunState, barrier: EnsembleBarrierSpec): boolean {
    switch (barrier.kind) {
      case "none":
        return true;
      case "members_settled": {
        const members = this.membersForRoles(state, barrier.roleKeys);
        const allSettled = members.length > 0 && members.every((member) => isSettled(member.status));
        return allSettled && this.eligibleCount(state, barrier.roleKeys, barrier.requiredArtifacts) >= barrier.minEligible;
      }
      case "stages_succeeded":
        return barrier.stageIds.every((stageId) => {
          const stage = state.run.plan.stages.find((s) => s.id === stageId);
          return stage ? this.stageStatus(state, stage) === "succeeded" : false;
        });
      case "human_decision":
        return this.store.listDecisions(state.run.id).some(
          (decision) => decision.status === "recorded" || decision.status === "applied",
        );
    }
  }

  private barrierImpossible(state: RunState, barrier: EnsembleBarrierSpec): boolean {
    switch (barrier.kind) {
      case "members_settled": {
        const members = this.membersForRoles(state, barrier.roleKeys);
        if (members.length === 0 || !members.every((member) => isSettled(member.status))) return false;
        return this.eligibleCount(state, barrier.roleKeys, barrier.requiredArtifacts) < barrier.minEligible;
      }
      case "stages_succeeded":
        return barrier.stageIds.some((stageId) => {
          const stage = state.run.plan.stages.find((s) => s.id === stageId);
          return stage ? this.stageStatus(state, stage) === "failed" : true;
        });
      case "none":
      case "human_decision":
        return false;
    }
  }

  // ---- starting and servicing stages ----

  private driverMatches(stage: EnsembleStageSpec): boolean {
    return (DRIVER_KEYS_BY_KIND[stage.driverKind] as readonly string[]).includes(stage.driverKey);
  }

  private async startStage(state: RunState, stage: EnsembleStageSpec): Promise<"progressed" | "stopped" | "published"> {
    if (stage.driverKind === "member") {
      await this.startMemberStage(state, stage);
      return "progressed";
    }
    if (stage.driverKind === "review") {
      // Dispatch by the compiled driver key, never by asking what strategy the run is. A build with
      // no review executor wired in - or a plan naming a review driver this build does not have -
      // parks at `evaluating` exactly as before, rather than best-efforting past a stage it cannot run.
      const driver = this.review ? reviewDriverFor(stage.driverKey) : null;
      if (this.review && driver) {
        this.startReviewStage(state, stage, driver);
        return "published";
      }
      this.setRunStatus(state.run.id, "evaluating", { activeStageId: stage.id });
      return "published";
    }
    if (stage.driverKind === "decision") {
      // Park on a PERSON, durably. A `waiting` stage attempt is created so the decision stage has
      // a row `decide` can finish `succeeded` (which is what unblocks the finalize stage's
      // dependency), and so a restart finds the run parked here rather than re-entering the review.
      //
      // The INPUT is composed by the compiled decision driver rather than written here, which is
      // what lets a decision stage ask a question an evaluator derived (a consensus run's
      // divergences) instead of a strategy-static one - with no engine branch on either. It is
      // written once: `startStageAttempt` is idempotent on its command key and returns the existing
      // row, so a re-entry after a restart re-renders nothing and the operator keeps being asked
      // exactly what was persisted the first time.
      const driver = decisionDriverFor(stage.driverKey);
      const input = driver
        ? driver.openStage({
            policy: stage.decision,
            eligibleArtifactIds: this.eligibleDecisionArtifacts(state, stage.decision).ids,
            evaluation: this.latestSucceededEvaluation(state.run.id),
          })
        : ({ command: "await_human_decision" } as EnsembleJson);
      this.store.startStageAttempt(
        {
          runId: state.run.id,
          stageId: stage.id,
          driverKind: "decision",
          driverKey: stage.driverKey,
          attempt: 1,
          commandKey: `decision:${state.run.id}:${stage.id}:1`,
          status: "waiting",
          input,
        },
        this.now(),
      );
      this.setRunStatus(state.run.id, "awaiting_decision", { activeStageId: stage.id });
      this.event(state.run.id, "awaiting_decision", { stageId: stage.id }, `awaiting_decision:${state.run.id}:${stage.id}`);
      return "published";
    }
    // finalize: start (or resume) the destructive select-one finalization. `serviceFinalizeStage`
    // is idempotent from its persisted receipts, so a crash mid-finalization resumes rather than
    // repeats. A build with no finalize executor wired in parks at `finalizing` unchanged.
    return await this.serviceFinalizeStage(state, stage as EnsembleStageSpec & { driverKind: "finalize" });
  }

  // ---- review execution ----

  /**
   * Start one review stage attempt and kick its async execution.
   *
   * The stage attempt and the `evaluating` status are persisted synchronously under the run lock,
   * so a restart mid-review finds the running row rather than launching a second review. The
   * driver runs OUTSIDE the lock (model calls must not hold a run's other actions), re-acquiring it
   * only to persist the result. A fresh attempt number is used on every retry, so a failed review
   * re-runs against the same immutable evidence rather than rewriting a plan.
   *
   * The attempt NUMBER is monotonic and is not the budget. It is the `UNIQUE (run_id, stage_id,
   * attempt)` key and the `command_key` this run replays crashes against, so it only ever goes up;
   * what may be spent is counted from the rows by `reviewStageBudget`. `operatorGranted` is an
   * explicit human "try it now": it skips a pending backoff and, once per press, an exhausted
   * infrastructure budget - the same one-more-attempt the Workflow manual retry grants by
   * inserting the next attempt row itself.
   */
  private startReviewStage(
    state: RunState,
    stage: EnsembleStageSpec & { driverKind: "review" },
    driver: ReviewDriver,
    opts: { operatorGranted?: boolean } = {},
  ): void {
    if (!liveRun.allowsStart()) return;
    const now = this.now();
    const budget = reviewStageBudget(state.stageAttempts, stage.id);
    const attemptNumber = budget.latestNumber + 1;
    const verdict = reviewStageVerdict(budget, stage.maxAttempts, true);
    // A spent MODEL budget is the one verdict a press cannot argue with: a model did answer, it
    // answered badly every time it was asked, and that is the stage failing on its merits.
    if (verdict === "model_spent") {
      void this.failRun(state.run.id, `review stage ${stage.id} exhausted its ${stage.maxAttempts} attempts`);
      return;
    }
    if (!opts.operatorGranted) {
      // Blocked: the walk parks the run here rather than starting an attempt nobody asked for.
      if (verdict === "blocked") return;
      // The crash-loop backstop, and it belongs to the UNATTENDED path alone. Its whole
      // justification is that nobody is watching a daemon that keeps dying in the same place, so
      // it has no business refusing a person who pressed a button - and refusing them was a door
      // that ended the run instead of opening, on a stage the dashboard was still drawing as
      // parked and retryable. A press is bounded by the operator making it.
      if (verdict === "thrashing") {
        void this.failRun(
          state.run.id,
          `review stage ${stage.id} was interrupted ${budget.interrupted} times without settling`,
        );
        return;
      }
      if (budget.retryAt !== null && budget.retryAt > now) {
        // Owed a backoff. Firing the next attempt in the same tick as the failure is what turned
        // one provider blip into two - the retry has to be given time to become a different call.
        this.armReviewRetry(state.run.id, budget.retryAt - now);
        return;
      }
    }
    this.clearReviewRetry(state.run.id);
    const stageAttempt = this.store.startStageAttempt(
      {
        runId: state.run.id,
        stageId: stage.id,
        driverKind: "review",
        driverKey: stage.driverKey,
        attempt: attemptNumber,
        commandKey: `review:${state.run.id}:${stage.id}:${attemptNumber}`,
        status: "running",
        // The compiled driver key, not a literal naming one evaluator: this row is the receipt of
        // which review a restart finds running, and a panel or consensus pass recorded as a comparison
        // would be a receipt for something that never happened.
        input: { command: "review", driverKey: stage.driverKey, attempt: attemptNumber } as EnsembleJson,
      },
      now,
    );
    this.setRunStatus(state.run.id, "evaluating", { activeStageId: stage.id });
    this.event(state.run.id, "review_started", { stageId: stage.id, attempt: attemptNumber }, `review_started:${stageAttempt.id}`);
    const abort = new AbortController();
    this.reviewAborts.get(state.run.id)?.abort();
    this.reviewAborts.set(state.run.id, abort);
    void this.executeReview(state.run.id, stage.id, stageAttempt.id, driver, abort.signal).catch((err) =>
      void this.onReviewCrashed(state.run.id, stage.id, stageAttempt.id, err instanceof Error ? err.message : String(err)),
    );
  }

  private async executeReview(
    runId: string,
    stageId: string,
    stageAttemptId: string,
    driver: ReviewDriver,
    signal: AbortSignal,
  ): Promise<void> {
    using _operation = liveRun.track();
    const prepared = await this.withRunLock(runId, async () => this.prepareReview(runId, stageId, stageAttemptId));
    if (prepared.kind === "abandon") return;
    if (prepared.kind === "insufficient") {
      await this.withRunLock(runId, async () => {
        this.reviewAborts.delete(runId);
        this.store.finishStageAttempt(
          stageAttemptId,
          ["running"],
          "failed",
          { error: `only ${prepared.count} eligible artifact(s) remain; a comparison needs at least ${prepared.min}` },
          this.now(),
        );
        this.event(runId, "review_failed", { stageId, kind: "insufficient", count: prepared.count }, `review_failed:${stageAttemptId}:insufficient`);
        await this.advanceLocked(runId);
        this.publish(runId);
      });
      return;
    }
    const context = {
      runId,
      stageId,
      stageAttemptId,
      intent: prepared.intent,
      baseSha: prepared.baseSha,
      repoRoot: prepared.repoRoot,
      policy: prepared.policy,
      subjects: prepared.subjects,
      runtime: this.reviewRuntime(),
      persist: this.reviewPersist(runId, stageAttemptId),
      signal,
      stillActive: () => this.reviewStillActive(runId, stageAttemptId),
    };
    let outcome: ReviewOutcome;
    try {
      liveRun.assertCanStart();
      outcome = await driver.run(context);
    } catch (err) {
      outcome = {
        ok: false,
        kind: err instanceof LiveRunDraining ? "draining" : "infrastructure",
        detail: err instanceof Error ? err.message : String(err),
        evaluations: [],
      };
    }
    // The provider ledger is written outside the run lock through single-row transactions. Only
    // the final result and status transition are persisted under the lock; terminal transitions
    // reconcile the ledger, and the active-run precondition below rejects a late outcome.
    await this.withRunLock(runId, () => this.applyReviewOutcome(runId, stageId, stageAttemptId, outcome));
  }

  /** Gather one review's immutable inputs, or say why it cannot run. Under the run lock. */
  private prepareReview(
    runId: string,
    stageId: string,
    stageAttemptId: string,
  ):
    | {
        kind: "run";
        intent: string;
        baseSha: string;
        repoRoot: string;
        policy: EnsembleEvaluatorPolicy;
        subjects: ReviewSubject[];
      }
    | { kind: "abandon" }
    | { kind: "insufficient"; count: number; min: number } {
    const state = this.load(runId);
    if (!state || state.run.status !== "evaluating" || state.run.baseSha === null) return { kind: "abandon" };
    const stage = state.run.plan.stages.find((s) => s.id === stageId);
    if (!stage || stage.driverKind !== "review") return { kind: "abandon" };
    const attempt = state.stageAttempts.find((a) => a.id === stageAttemptId);
    if (!attempt || attempt.status !== "running") return { kind: "abandon" };
    const subjects = this.reviewSubjects(state, stage);
    if (subjects.length < stage.subjects.minSubjects) {
      return { kind: "insufficient", count: subjects.length, min: stage.subjects.minSubjects };
    }
    return {
      kind: "run",
      intent: state.run.intent,
      baseSha: state.run.baseSha,
      repoRoot: state.run.repoRoot,
      policy: stage.evaluator,
      subjects,
    };
  }

  /** The ready artifacts a review judges - the declared kind, from the barrier's settled members. */
  private reviewSubjects(state: RunState, stage: EnsembleStageSpec & { driverKind: "review" }): ReviewSubject[] {
    const roleKeys =
      stage.barrier.kind === "members_settled" ? stage.barrier.roleKeys : state.run.plan.roles.map((r) => r.key);
    const kind = stage.subjects.artifactKind;
    const subjects: ReviewSubject[] = [];
    for (const member of this.membersForRoles(state, roleKeys)) {
      const artifact = this.readyArtifactOfKind(state, member, kind);
      if (!artifact) continue;
      subjects.push({
        artifactId: artifact.id,
        kind,
        locator: artifact.locator,
        observed: readMetadataSection(artifact.metadata, "observed"),
        reported: readMetadataSection(artifact.metadata, "reported"),
      });
    }
    return subjects.slice(0, stage.subjects.maxSubjects);
  }

  private readyArtifactOfKind(state: RunState, member: EnsembleMember, kind: string): EnsembleArtifact | null {
    const attemptIds = new Set(state.attempts.filter((a) => a.memberId === member.id).map((a) => a.id));
    return (
      state.artifacts.find(
        (a) => a.status === "ready" && a.kind === kind && a.attemptId !== null && attemptIds.has(a.attemptId),
      ) ?? null
    );
  }

  /** Build the review runtime from the injected deps plus this engine's adapters and clock. */
  private reviewRuntime(): ReviewRuntime {
    const review = this.review!;
    return {
      scheduler: review.scheduler,
      resolveExecution: review.resolveExecution,
      runModel: review.runModel,
      guaranteesSchema: review.guaranteesSchema,
      materialize: async (subject, repoRoot, maxPatchBytes) => {
        const adapter = this.adapterFor(subject.kind);
        if (!adapter) throw new Error(`no adapter for ${subject.kind} artifacts`);
        return adapter.materialize(subject.locator, { repoPath: repoRoot, maxPatchBytes });
      },
      now: this.now,
      timeoutMs: review.timeoutMs ?? DEFAULT_REVIEW_TIMEOUT_MS,
    };
  }

  /** The durable ledger the driver writes through, bound to this run and stage attempt. */
  private reviewPersist(runId: string, stageAttemptId: string): ReviewPersist {
    return {
      // `ordinal` is the evaluation's identity WITHIN this stage attempt, and the store keys on
      // exactly that pair - so a comparison at ordinal 1 and a panel's judge N are the same
      // idempotent write, and neither the engine nor the store has to know which is asking.
      beginEvaluation: (input) =>
        this.store.recordEvaluation(
          {
            runId,
            stageAttemptId,
            attempt: input.ordinal,
            method: input.method,
            runnerId: input.runnerId,
            modelId: input.modelId,
            inputFingerprint: input.inputFingerprint,
            subjectArtifactIds: input.subjectArtifactIds,
            status: "running",
          },
          this.now(),
        ).id,
      startCall: (input) =>
        this.store.startLlmCall({
          runId,
          stageAttemptId,
          evaluationId: input.evaluationId,
          purpose: input.purpose,
          runnerId: input.runnerId,
          modelId: input.modelId,
          attempt: input.attempt,
          operationKey: `review_call:${input.evaluationId}:${input.attempt}`,
          state: "running",
          startedAt: input.startedAt,
        }).id,
      finishCall: (callId, input) => {
        this.store.finishLlmCall(callId, ["running"], input.state, {
          finishedAt: input.finishedAt,
          durationMs: input.durationMs,
          inputBytes: input.inputBytes,
          outputBytes: input.outputBytes,
          costUsd: input.costUsd,
          errorCode: input.errorCode,
        });
      },
    };
  }

  /** Whether an in-flight review may still proceed - re-read from durable state on every attempt. */
  private reviewStillActive(runId: string, stageAttemptId: string): boolean {
    const run = this.store.getRun(runId);
    if (!run || run.status !== "evaluating") return false;
    const attempt = this.store.listStageAttempts(runId).find((a) => a.id === stageAttemptId);
    return attempt?.status === "running";
  }

  private async applyReviewOutcome(
    runId: string,
    stageId: string,
    stageAttemptId: string,
    outcome: ReviewOutcome,
  ): Promise<void> {
    this.reviewAborts.delete(runId);
    const now = this.now();
    const run = this.store.getRun(runId);
    const stageAttempt = this.store.listStageAttempts(runId).find((attempt) => attempt.id === stageAttemptId);
    if (
      run?.status !== "evaluating" ||
      stageAttempt?.status !== "running" ||
      stageAttempt.stageId !== stageId ||
      stageAttempt.driverKind !== "review"
    ) {
      // A late outcome settles EVERY row it opened as interrupted, not just the first: a panel
      // cancelled mid-flight must not leave some judges succeeded on a run nobody is watching.
      for (const record of outcome.evaluations) {
        this.store.finishEvaluation(
          record.evaluationId,
          ["running"],
          "interrupted",
          { error: "the review outcome arrived after its run or stage attempt stopped" },
          now,
        );
      }
      return;
    }
    // Every evaluation the attempt opened is settled here, in one pass under the lock, with the
    // status the driver decided for it. A panel legitimately settles some `succeeded` and some
    // `failed` in the same attempt, which is why the status rides on the record rather than being
    // derived from whether the stage as a whole worked.
    for (const record of outcome.evaluations) {
      this.store.finishEvaluation(
        record.evaluationId,
        ["running"],
        record.status,
        {
          ...(record.execution ? { runnerId: record.execution.runnerId, modelId: record.execution.modelId } : {}),
          ...(record.result ? { result: record.result } : {}),
          ...(record.error !== null ? { error: record.error } : {}),
        },
        now,
      );
      // The unknown-runner fallback is made visible rather than swallowed, consistent with LLM
      // status - once per evaluation, since a panel may mix providers and drop more than one.
      if (record.execution?.unknownRunner) {
        this.event(
          runId,
          "review_runner_unknown",
          { dropped: record.execution.unknownRunner, using: record.execution.runnerId },
          `review_runner_unknown:${stageAttemptId}:${record.evaluationId}`,
        );
      }
    }
    if (outcome.ok) {
      this.completeReviewStage(
        runId,
        stageId,
        stageAttemptId,
        outcome.evaluations.filter((record) => record.status === "succeeded").map((record) => record.evaluationId),
        outcome.resultLabel,
        now,
      );
      await this.advanceLocked(runId);
      this.publish(runId);
      return;
    }
    // A failure, and which KIND decides which budget pays for it. The driver already classified
    // it; collapsing all three into one `failed` row is what made a provider blip cost the same
    // as a model returning prose, and made a restart cost the same as both.
    if (outcome.kind === "interrupted" || outcome.kind === "draining") {
      // Nobody read this answer, so nobody gave one: settle the row without spending anything.
      this.store.finishStageAttempt(
        stageAttemptId,
        ["running"],
        "interrupted",
        {
          error: `${outcome.kind}: ${outcome.detail}`,
          ...(outcome.kind === "draining" && { output: { kind: outcome.kind } }),
        },
        now,
      );
      this.event(
        runId,
        "review_interrupted",
        { stageId, detail: outcome.detail },
        `review_interrupted:${stageAttemptId}`,
      );
      if (outcome.kind === "draining") this.setRunStatus(runId, "waiting", { activeStageId: stageId });
      else await this.advanceLocked(runId);
      this.publish(runId);
      return;
    }
    if (outcome.kind === "infrastructure") {
      // The call never reached a model. Charge the infrastructure budget, and owe a backoff so
      // the next attempt is a genuinely later call rather than the same failure twice.
      const budget = reviewStageBudget(this.store.listStageAttempts(runId), stageId);
      const spent = budget.infrastructure + 1;
      const exhausted = spent >= MAX_REVIEW_INFRA_ATTEMPTS;
      const retryAt = exhausted ? null : now + this.reviewRetryBaseMs * 4 ** (spent - 1);
      this.store.finishStageAttempt(
        stageAttemptId,
        ["running"],
        "failed",
        {
          output: { charge: "infrastructure", kind: outcome.kind, retryAt } as EnsembleJson,
          error: `${outcome.kind}: ${outcome.detail}`,
        },
        now,
      );
      this.event(
        runId,
        exhausted ? "review_infrastructure_exhausted" : "review_failed",
        { stageId, kind: outcome.kind, detail: outcome.detail, attempts: spent, retryAt },
        `review_failed:${stageAttemptId}`,
      );
      // Revise the RUN row, not just the attempt's, because this is the one failure that parks.
      // The dashboard refetches a run's detail when its summary reports a newer `updatedAt`, and
      // every other review transition moves that row on its way out: a retry starts an attempt, a
      // spent budget fails the run. Waiting out a backoff and parking for an operator are the two
      // that settle an attempt and then stop, so without this the browser keeps drawing the
      // attempt it last saw START - a live review, with no Retry stage button - while the daemon
      // sits blocked. The publish below is what carries it.
      this.setRunStatus(runId, "evaluating", { activeStageId: stageId });
      await this.advanceLocked(runId);
      this.publish(runId);
      return;
    }
    // A model answered and the answer was unusable (`invalid_output`), or there was nothing left
    // to judge (`empty_evidence`). That is what `maxAttempts` is a budget about, and it is the
    // failure an operator has to see; neither ever becomes a recommendation.
    this.store.finishStageAttempt(
      stageAttemptId,
      ["running"],
      "failed",
      {
        output: { charge: "model", kind: outcome.kind, retryAt: null } as EnsembleJson,
        error: `${outcome.kind}: ${outcome.detail}`,
      },
      now,
    );
    this.event(runId, "review_failed", { stageId, kind: outcome.kind, detail: outcome.detail }, `review_failed:${stageAttemptId}`);
    await this.advanceLocked(runId);
    this.publish(runId);
  }

  private async onReviewCrashed(runId: string, stageId: string, stageAttemptId: string, detail: string): Promise<void> {
    await this.withRunLock(runId, async () => {
      this.reviewAborts.delete(runId);
      const now = this.now();
      this.store.finishStageAttempt(stageAttemptId, ["running"], "failed", { error: `review crashed: ${detail}` }, now);
      this.event(runId, "review_failed", { stageId, kind: "crashed", detail }, `review_failed:${stageAttemptId}:crash`);
      await this.advanceLocked(runId);
      this.publish(runId);
    });
  }

  /**
   * create_member_wave: every member of the wave gets a backlog Task and a persisted attempt BEFORE
   * any of them is dispatched, and the stage attempt is recorded first with a deterministic command
   * key so a crash mid-wave finds the row rather than launching the wave twice.
   */
  private async startMemberStage(state: RunState, stage: EnsembleStageSpec & { driverKind: "member"; wave: number; roleKeys: string[] }): Promise<void> {
    const run = state.run;
    const now = this.now();
    if (stage.wave > run.plan.budget.maxWaves) {
      await this.failRun(run.id, `stage ${stage.id} is wave ${stage.wave}, past the plan's ${run.plan.budget.maxWaves}-wave cap`);
      return;
    }
    const commandKey = `wave:${run.id}:${stage.id}:1`;
    this.store.startStageAttempt(
      {
        runId: run.id,
        stageId: stage.id,
        driverKind: "member",
        driverKey: stage.driverKey,
        attempt: 1,
        commandKey,
        status: "running",
        input: { command: "create_member_wave", wave: stage.wave, roleKeys: stage.roleKeys } as EnsembleJson,
      },
      now,
    );
    this.event(run.id, "wave_created", { stageId: stage.id, wave: stage.wave }, `wave_created:${run.id}:${stage.id}`);

    // Every task in the wave, created before the first dispatch. A member already carrying a task
    // (a resumed wave, an idempotent re-entry) is left as it is.
    for (const roleKey of stage.roleKeys) {
      const member = state.members.find((m) => m.roleKey === roleKey);
      if (!member || member.status !== "pending" || member.taskId !== null) continue;
      this.createMember(run, member, now);
    }
    // Reload and dispatch up to the concurrency ceiling.
    this.setRunStatus(run.id, "running", { activeStageId: stage.id });
    await this.launchReadyMembers(this.load(run.id) ?? state, stage);
  }

  private createMember(run: RunnableEnsembleRun, member: EnsembleMember, now: number): void {
    const role = run.plan.roles.find((r) => r.key === member.roleKey);
    if (!role) return;
    const input = this.resolveMemberInput(run, role, now);
    if (!input.ok) {
      this.store.setMemberStatus(member.id, ["pending"], "failed", { error: input.detail }, now);
      this.event(run.id, "member_failed", { memberId: member.id, detail: input.detail }, `member_failed:${member.id}:input`);
      return;
    }
    const prompt = buildMemberPrompt({
      runId: run.id,
      intent: run.intent,
      role,
      totalMembers: run.plan.roles.length,
      baseSha: input.baseSha,
      parentLabels: input.parentLabels,
    });
    const taskId = randomUUID();
    const agent = role.agent ?? AGENT_TYPES[0];
    this.store.reserveAttempt(
      {
        runId: run.id,
        memberId: member.id,
        attempt: 1,
        taskId,
        sessionId: null,
        agent,
        requestedModel: role.model,
        requestedEffort: role.effort,
        baseSha: input.baseSha,
        worktreePath: null,
        branch: null,
        status: "pending",
      },
      ["pending"],
      now,
    );
    this.tasks.create({
      taskId,
      runId: run.id,
      memberId: member.id,
      repoRoot: run.repoRoot,
      intent: prompt,
      title: `${role.label} - ${run.title}`,
      agent,
      model: role.model,
      effort: role.effort,
      workUnitFrom: this.workUnitPeers(run.id, taskId),
      workStreamSource: run.workStreamId
        ? { inherit: [], fallbackStreamId: run.workStreamId }
        : undefined,
    });
    this.event(run.id, "member_created", { memberId: member.id, taskId }, `member_created:${member.id}`);
  }

  private ensureMemberTask(state: RunState, member: EnsembleMember): void {
    const attempt = this.latestAttempt(state, member.id);
    const role = state.run.plan.roles.find((candidate) => candidate.key === member.roleKey);
    if (!attempt || !attempt.taskId || !attempt.baseSha || !role) return;
    const input = this.resolveMemberInput(state.run, role, this.now());
    if (!input.ok) return;
    const prompt = buildMemberPrompt({
      runId: state.run.id,
      intent: state.run.intent,
      role,
      totalMembers: state.run.plan.roles.length,
      baseSha: attempt.baseSha,
      parentLabels: input.parentLabels,
    });
    const priorMemberAttempt =
      attempt.attempt > 1
        ? state.attempts.find(
            (candidate) =>
              candidate.memberId === member.id && candidate.attempt === attempt.attempt - 1,
          )
        : undefined;
    this.tasks.create({
      taskId: attempt.taskId,
      runId: state.run.id,
      memberId: member.id,
      repoRoot: state.run.repoRoot,
      intent: prompt,
      title: `${role.label} - ${state.run.title}`,
      agent: attempt.agent ?? role.agent ?? AGENT_TYPES[0],
      model: attempt.requestedModel,
      effort: attempt.requestedEffort,
      workUnitFrom: this.workUnitPeers(state.run.id, attempt.taskId),
      workStreamSource:
        priorMemberAttempt?.taskId || state.run.workStreamId
          ? {
              inherit: priorMemberAttempt?.taskId ? [priorMemberAttempt.taskId] : [],
              fallbackStreamId: state.run.workStreamId ?? null,
            }
          : undefined,
    });
  }

  /** Every member Task id of `runId` other than `taskId`, in attempt order and without repeats. */
  private workUnitPeers(runId: string, taskId: string, first: string | null = null): string[] {
    const ids = [first, ...this.store.listAttempts(runId).map((attempt) => attempt.taskId)];
    return [...new Set(ids.filter((id): id is string => id !== null && id !== taskId))];
  }

  /** Resolve where a member's checkout starts, from its compiled input policy. */
  private resolveMemberInput(
    run: RunnableEnsembleRun,
    role: EnsembleRoleSpec,
    _now: number,
  ): { ok: true; baseSha: string; parentLabels: string[] } | { ok: false; detail: string } {
    if (run.baseSha === null) return { ok: false, detail: "the run has no pinned base commit" };
    if (role.input.kind === "run_base") {
      return { ok: true, baseSha: run.baseSha, parentLabels: [] };
    }
    // parent_artifacts: start from the first named parent's ready commit artifact. The others are
    // named to the member as context; the pinned base is the one it is provisioned at.
    const members = this.store.listMembers(run.id);
    const artifacts = this.store.listArtifacts(run.id);
    const attempts = this.store.listAttempts(run.id);
    const labels: string[] = [];
    let baseSha: string | null = null;
    for (const parentKey of role.input.roleKeys) {
      const parent = members.find((m) => m.roleKey === parentKey);
      if (!parent) return { ok: false, detail: `parent role ${parentKey} does not exist` };
      labels.push(parent.roleLabel);
      const attemptIds = new Set(attempts.filter((a) => a.memberId === parent.id).map((a) => a.id));
      const artifact = artifacts.find(
        (a) => a.status === "ready" && a.kind === "commit" && a.attemptId !== null && attemptIds.has(a.attemptId),
      );
      if (artifact && baseSha === null) {
        const sha = this.snapshotSha(artifact);
        if (sha) baseSha = sha;
      }
    }
    if (baseSha === null) return { ok: false, detail: "no parent produced a ready commit artifact to start from" };
    return { ok: true, baseSha, parentLabels: labels };
  }

  private snapshotSha(artifact: EnsembleArtifact): string | null {
    const locator = artifact.locator;
    if (locator && typeof locator === "object" && !Array.isArray(locator) && typeof locator.snapshotSha === "string") {
      return locator.snapshotSha;
    }
    return null;
  }

  /**
   * launch_member: dispatch pending members of the active stage while a concurrency slot is free.
   *
   * A slot is one member holding a worktree and a launching-or-running agent, so a slot frees only
   * when a member SETTLES - not when it merely stops for a turn. Dispatch is fire-and-forget through
   * TaskManager; the member is `launching` the instant its attempt is dispatched, and the engine
   * learns it is `running` from the next reconcile, never from the dispatch call returning.
   */
  private async launchReadyMembers(state: RunState, stage: EnsembleStageSpec & { driverKind: "member"; roleKeys: string[] }): Promise<boolean> {
    const ceiling = state.run.plan.budget.maxConcurrentMembers;
    const roleSet = new Set(stage.roleKeys);
    let occupied = state.members.filter(
      (m) => OCCUPYING_MEMBER_STATUSES.includes(m.status ?? "pending") && this.attemptDispatched(state, m),
    ).length;
    const launchedTotal = state.attempts.length;
    let launched = false;
    // A person's own Launch goes through the operator's launch hold; anything the engine launches
    // later on its own waits it out, pending, and the manager wakes the run when it lifts.
    const byOperator = this.operatorLaunches.has(state.run.id);
    for (const member of state.members) {
      if (!roleSet.has(member.roleKey)) continue;
      if (member.status !== "launching") continue;
      const attempt = this.latestAttempt(state, member.id);
      if (!attempt || attempt.status !== "pending") continue; // already dispatched
      if (occupied >= ceiling || !liveRun.allowsStart()) break;
      if (launchedTotal > state.run.plan.budget.maxMembers) {
        await this.failRun(state.run.id, "a member launch would exceed the plan's hard member cap");
        return launched;
      }
      const held = byOperator ? null : this.launchHold();
      if (held) {
        this.log("info", { event: "ensemble_member_launch_held", runId: state.run.id, memberId: member.id, reason: held });
        break;
      }
      const role = state.run.plan.roles.find((r) => r.key === member.roleKey);
      // The retry reservation is durable before Task creation, even on a succeeded stage.
      if (attempt.taskId && this.tasks.status(attempt.taskId) === null) this.ensureMemberTask(state, member);
      this.store.setAttemptStatus(attempt.id, ["pending"], "launching", {}, this.now());
      // Fire-and-forget so the launch loop is not blocked, but with a rejection handler: if the
      // dispatch itself is refused or throws, the member would otherwise sit `launching` with a Task
      // that never goes live, and no durable Task change would wake the run - the wave would stall
      // until a restart. The launch's own failures are still handled by the Dispatcher marking the
      // Task failed (which the reconcile then folds in); this covers the dispatch call rejecting.
      void this.dispatchMember(state.run.id, member.id, attempt.id, {
        taskId: attempt.taskId!,
        baseSha: attempt.baseSha!,
        model: role?.model ?? null,
        effort: role?.effort ?? null,
        ...(byOperator ? { overridePauseHold: true } : {}),
      });
      this.event(state.run.id, "member_launched", { memberId: member.id }, `member_launched:${attempt.id}`);
      occupied += 1;
      launched = true;
    }
    return launched;
  }

  private async dispatchMember(runId: string, memberId: string, attemptId: string, request: MemberDispatchRequest): Promise<void> {
    using _operation = liveRun.track();
    try {
      await this.tasks.dispatch(request);
    } catch (error) {
      await this.onDispatchRejected(
        runId, memberId, attemptId, error instanceof Error ? error.message : String(error),
        error instanceof LiveRunDraining || (!request.overridePauseHold && error instanceof MemberLaunchHeldError),
      );
    }
  }

  /**
   * A member's dispatch call rejected. Fail the attempt and the member under the run lock, then wake
   * so the compiled barrier can decide whether the stage can still proceed - the same as any other
   * member failure, just reached through the launch path instead of an observed Task death.
   *
   * Except a wave launch TaskManager refused for the operator's launch hold (`launchHeld`): the
   * hold began between the engine's check and TaskManager's, so the attempt goes back to pending,
   * exactly as if the check had seen it. Decided from the refusal, never by asking the hold again:
   * the operator may already have resumed, and the wake that lift sent has then come and gone. The
   * wake below is what launches it in that case; while the hold stands, that wake holds it again.
   * Timed drain defers even an operator's retry. The next instance can dispatch the same attempt.
   */
  private async onDispatchRejected(
    runId: string,
    memberId: string,
    attemptId: string,
    detail: string,
    deferred: boolean,
  ): Promise<void> {
    await this.withRunLock(runId, async () => {
      const now = this.now();
      if (deferred) {
        this.store.setAttemptStatus(attemptId, ["launching"], "pending", {}, now);
        this.log("info", { event: "ensemble_member_launch_held", runId, memberId, reason: detail });
        return;
      }
      this.store.setAttemptStatus(attemptId, ["pending", "launching"], "failed", { error: detail, finishedAt: now }, now);
      this.store.setMemberStatus(memberId, ["pending", "launching"], "failed", { error: detail }, now);
      this.event(runId, "member_dispatch_failed", { memberId, detail }, `member_dispatch_failed:${attemptId}`);
    });
    await this.wake(runId);
  }

  private attemptDispatched(state: RunState, member: EnsembleMember): boolean {
    const attempt = this.latestAttempt(state, member.id);
    return attempt !== null && attempt.status !== "pending";
  }

  /** A running member stage: launch what it can, and succeed once its whole wave has settled. */
  private async serviceMemberStage(state: RunState, stage: EnsembleStageSpec): Promise<"progressed" | "stopped" | "published"> {
    if (stage.driverKind !== "member") return "stopped";
    for (const roleKey of stage.roleKeys) {
      const member = state.members.find((candidate) => candidate.roleKey === roleKey);
      if (member?.status === "pending" && member.taskId === null) this.createMember(state.run, member, this.now());
    }
    let current = this.load(state.run.id) ?? state;
    for (const member of this.membersForRoles(current, stage.roleKeys)) {
      const attempt = this.latestAttempt(current, member.id);
      if (member.status === "launching" && attempt?.status === "pending") this.ensureMemberTask(current, member);
    }
    current = this.load(state.run.id) ?? current;
    const members = this.membersForRoles(current, stage.roleKeys);
    const allSettled = members.length > 0 && members.every((member) => isSettled(member.status));
    if (allSettled) {
      const attempt = this.latestStageAttempt(state, stage.id);
      if (attempt) this.store.finishStageAttempt(attempt.id, ["running", "waiting", "queued"], "succeeded", {}, this.now());
      this.event(state.run.id, "stage_succeeded", { stageId: stage.id }, `stage_succeeded:${attempt?.id ?? stage.id}`);
      return "progressed";
    }
    await this.launchReadyMembers(current, stage as EnsembleStageSpec & { driverKind: "member"; roleKeys: string[] });
    this.setRunStatus(state.run.id, "running", { activeStageId: stage.id });
    return "published";
  }

  // ---- submission ----

  private activeAttemptFor(state: RunState, member: EnsembleMember): EnsembleAttempt | null {
    let best: EnsembleAttempt | null = null;
    for (const attempt of state.attempts) {
      if (attempt.memberId !== member.id) continue;
      if (attempt.status !== "launching" && attempt.status !== "running") continue;
      if (!best || attempt.attempt > best.attempt) best = attempt;
    }
    return best;
  }

  private ownedWorktree(attempt: EnsembleAttempt): string | null {
    if (!attempt.taskId || !attempt.worktreePath) return null;
    const current = this.tasks.worktreePath(attempt.taskId);
    return current === attempt.worktreePath ? current : null;
  }

  private readyCommitFor(state: RunState, member: EnsembleMember): EnsembleArtifact | null {
    const attemptIds = new Set(
      state.attempts.filter((a) => a.memberId === member.id).map((a) => a.id),
    );
    return (
      state.artifacts.find(
        (a) => a.status === "ready" && a.kind === "commit" && a.attemptId !== null && attemptIds.has(a.attemptId),
      ) ?? null
    );
  }

  private async submitLocked(input: EnsembleSubmitInput): Promise<EnsembleSubmitOutcome> {
    const state = this.load(input.runId);
    if (!state) return { ok: false, reason: "run_not_accepting", detail: "no such runnable ensemble" };
    if (!runIsAccepting(state.run.status)) {
      return { ok: false, reason: "run_not_accepting", detail: `run is ${state.run.status}` };
    }
    if (await this.enforceDeadline(state)) {
      this.publish(input.runId);
      return { ok: false, reason: "run_not_accepting", detail: "the run's wall-clock deadline has passed" };
    }
    const member = state.members.find((m) => m.id === input.memberId);
    if (!member) return { ok: false, reason: "no_member", detail: "no such member in this run" };

    const digest = claimsDigest(input.claims);
    const existing = this.readyCommitFor(state, member);
    if (existing) {
      const priorDigest = readClaimsDigest(existing);
      if (priorDigest !== null && priorDigest === digest) {
        const attempt = existing.attemptId
          ? state.attempts.find((candidate) => candidate.id === existing.attemptId)
          : null;
        if (attempt) {
          this.store.completeSubmission({
            runId: input.runId,
            memberId: member.id,
            attemptId: attempt.id,
            artifactId: existing.id,
            readyAt: existing.readyAt ?? this.now(),
          });
        }
        return { ok: true, artifact: existing, replayed: true };
      }
      return { ok: false, reason: "already_submitted", detail: "this member has already submitted a different result" };
    }
    if (!SUBMITTABLE_MEMBER_STATUSES.includes(member.status ?? "pending")) {
      return { ok: false, reason: "member_inactive", detail: `member is ${member.status ?? "unknown"}` };
    }
    const attempt = this.activeAttemptFor(state, member);
    if (!attempt) return { ok: false, reason: "no_attempt", detail: "member has no active launch attempt" };

    const worktree = this.ownedWorktree(attempt);
    if (!worktree) return { ok: false, reason: "no_worktree", detail: "member has no live worktree to capture" };
    if (input.requireWorktree !== null && input.requireWorktree !== worktree) {
      return { ok: false, reason: "wrong_cwd", detail: "the calling session is not in this member's worktree" };
    }
    const baseSha = attempt.baseSha ?? state.run.baseSha;
    if (!baseSha) return { ok: false, reason: "no_worktree", detail: "member has no pinned base to diff against" };

    const adapter = this.adapterFor("commit");
    if (!adapter) return { ok: false, reason: "capture_failed", detail: "no adapter for commit artifacts" };

    const now = this.now();
    const captureAttempt = this.store.nextArtifactAttempt(input.runId, attempt.id, "commit");
    const capturing = this.store.recordArtifact(
      {
        runId: input.runId,
        attemptId: attempt.id,
        kind: "commit",
        formatVersion: adapter.formatVersion,
        attempt: captureAttempt,
        status: "capturing",
        locator: null,
        digest: "",
        metadata: reportedMetadata(input.claims, digest, input.source, now),
        operationKey: `capture:${attempt.id}:${captureAttempt}`,
        readyAt: null,
      },
      now,
    );

    let captured;
    try {
      captured = await adapter.capture({
        runId: input.runId,
        artifactId: capturing.id,
        worktreePath: worktree,
        baseSha,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.store.setArtifactStatus(capturing.id, "failed", { error: detail }, this.now());
      this.event(input.runId, "capture_failed", { memberId: member.id, detail }, `capture_failed:${capturing.id}`);
      // The member stays active: nothing was captured, and it may try again.
      this.publish(input.runId);
      return { ok: false, reason: "capture_failed", detail };
    }

    const readyAt = this.now();
    const completed = this.store.completeSubmission(
      {
        runId: input.runId,
        memberId: member.id,
        attemptId: attempt.id,
        artifactId: capturing.id,
        locator: captured.locator,
        digest: captured.fingerprint,
        metadata: {
          observed: captured.observed,
          reported: reportedClaims(input.claims),
          claimsDigest: digest,
          source: input.source,
          capturedAt: readyAt,
          // The member agent's cost, summed from its session telemetry at THIS instant and
          // frozen into the immutable artifact - not re-read later, when the session may be gone.
          // Null when the runner reported none; the reader below preserves that as unknown.
          agentCostUsd: attempt.taskId ? this.tasks.sessionCostUsd(attempt.taskId) : null,
        } as EnsembleJson,
        readyAt,
      },
      readyAt,
    );
    if (!completed.ok) {
      const detail = "the captured artifact could not be finalized against its active member";
      this.event(input.runId, "capture_failed", { memberId: member.id, detail }, `capture_failed:${capturing.id}:finalize`);
      this.publish(input.runId);
      return { ok: false, reason: "capture_failed", detail };
    }
    this.event(
      input.runId,
      "member_submitted",
      { memberId: member.id, artifactId: capturing.id, source: input.source },
      `member_submitted:${attempt.id}`,
    );

    await this.advanceLocked(input.runId);
    return { ok: true, artifact: completed.value, replayed: false };
  }

  // ---- terminal transitions ----

  private async completeRun(state: RunState): Promise<void> {
    using _operation = liveRun.track();
    const readyArtifacts = state.artifacts.filter((a) => a.status === "ready");
    if (readyArtifacts.length === 0) {
      await this.failRun(state.run.id, "every member settled without producing an artifact");
      return;
    }
    const now = this.now();
    // A member-only plan has no selection to make and nothing to reap: it completes with every
    // submitted member RETAINED, a non-destructive terminal that needs no human. A plan whose
    // terminal is a select-one finalize never reaches here - it parks in `finalizing` first.
    const submitted = state.members.filter((m) => m.status === "submitted");
    const memberIds = submitted.map((m) => m.id);
    const artifactIds = submitted
      .map((m) => this.readyCommitFor(state, m)?.id)
      .filter((id): id is string => typeof id === "string");
    for (const member of submitted) {
      this.store.setMemberStatus(member.id, ["submitted"], "retained", {}, now);
      // Stop the retained member's agent if it is still live, keeping its worktree's work in the
      // immutable ref: a completed run must not leave agents running that `cancelRun` then refuses.
      await this.settleMemberTask(member, now);
    }
    this.clearRunTimers(state.run.id);
    this.store.setRunStatus(
      state.run.id,
      ["running", "waiting", "evaluating"],
      "completed",
      { outcome: { kind: "retained", memberIds, artifactIds }, completedAt: now, activeStageId: null },
      now,
    );
    this.event(state.run.id, "run_completed", { outcome: "retained", members: memberIds.length }, `run_completed:${state.run.id}`);
  }

  // ---- finalization (select_one_finalize@1) ----

  /**
   * Drive one finalize stage as far as it can go, idempotently, from its persisted receipts.
   *
   * The engine performs every destructive step itself, in the order the recovery contract requires:
   * verify the winner ref, make one exact winner available, reap losers and settle any superseded
   * original winner through TaskManager, then hand off to a Workflow or deliver a continuation,
   * then complete. A step that cannot finish (a missing ref, a busy session, a Workflow conflict)
   * leaves the run `finalizing` with an actionable error and returns; a later wake,
   * `resolve_finalization`, or restart re-drives from the same receipts. Every step is safe to
   * repeat, so re-driving never doubles an effect - which is what makes "interrupt at any point and
   * resume" true rather than hoped for.
   */
  private async serviceFinalizeStage(
    state: RunState,
    stage: EnsembleStageSpec & { driverKind: "finalize" },
  ): Promise<"published"> {
    const run = state.run;
    if (!this.finalize || !liveRun.allowsStart()) {
      // Keep the durable decision for a later pass if finalization cannot start now.
      this.setRunStatus(run.id, "finalizing", { activeStageId: stage.id });
      return "published";
    }
    const now = this.now();
    let stageAttempt = this.latestStageAttempt(state, stage.id);
    if (!stageAttempt || stageAttempt.driverKind !== "finalize") {
      stageAttempt = this.store.startStageAttempt(
        {
          runId: run.id,
          stageId: stage.id,
          driverKind: "finalize",
          driverKey: stage.driverKey,
          attempt: 1,
          commandKey: `finalize:${run.id}:${stage.id}:1`,
          status: "running",
          input: { command: "finalize" } as EnsembleJson,
        },
        now,
      );
      this.event(run.id, "finalization_started", { stageId: stage.id }, `finalization_started:${stageAttempt.id}`);
    }
    if (stageAttempt.status === "succeeded") return "published";
    this.setRunStatus(run.id, "finalizing", { activeStageId: stage.id });

    const progress = this.readFinalizationProgress(stageAttempt);
    const finalizer = finalizerFor(stage.driverKey);
    if (!finalizer) return this.parkFinalize(run.id, stageAttempt.id, progress, `no finalizer for ${stage.driverKey}`);
    if (run.outcome === null) return this.parkFinalize(run.id, stageAttempt.id, progress, "finalization has no decided outcome");
    const planned = finalizer.plan({
      outcome: run.outcome,
      finalization: stage.finalization,
      members: state.members,
      artifacts: state.artifacts,
      attempts: state.attempts,
    });
    if (!planned.ok) return this.parkFinalize(run.id, stageAttempt.id, progress, planned.detail);
    if (planned.plan.kind === "no_consensus") {
      return this.completeRetainingAll(
        state,
        stageAttempt,
        { kind: "no_consensus", artifactIds: planned.plan.artifactIds, reason: planned.plan.reason },
        now,
      );
    }
    if (planned.plan.kind === "retained") {
      return this.completeRetainingAll(
        state,
        stageAttempt,
        { kind: "retained", memberIds: planned.plan.memberIds, artifactIds: planned.plan.artifactIds },
        now,
      );
    }
    return this.finalizeSelectOne(state, stage, stageAttempt, planned.plan);
  }

  private async finalizeSelectOne(
    state: RunState,
    stage: EnsembleStageSpec & { driverKind: "finalize" },
    stageAttempt: EnsembleStageAttempt,
    plan: Extract<FinalizePlan, { kind: "select_one" }>,
  ): Promise<"published"> {
    using _operation = liveRun.track();
    const deps = this.finalize!;
    const run = state.run;
    let progress = this.readFinalizationProgress(stageAttempt);
    const winnerMember = state.members.find((m) => m.id === plan.winnerMemberId);
    const winnerArtifact = state.artifacts.find((a) => a.id === plan.winnerArtifactId);
    const snapshotSha = winnerArtifact ? this.snapshotSha(winnerArtifact) : null;
    const ref = winnerArtifact ? refFromLocator(winnerArtifact.locator) : null;
    if (!winnerMember || !winnerArtifact || snapshotSha === null || ref === null) {
      return this.parkFinalize(run.id, stageAttempt.id, progress, "the selected winner artifact is incomplete");
    }

    // STEP verifying: the winner ref must still resolve to its snapshot. No cleanup happens if it
    // does not - a missing ref is a restore/ref remediation, and reaping losers around a winner
    // that is gone is exactly the loss the ordering rules out.
    let verified: string | null;
    try {
      verified = await deps.verifyArtifact({
        locator: winnerArtifact.locator,
        repoPath: run.repoRoot,
      });
    } catch (err) {
      return this.parkFinalize(
        run.id,
        stageAttempt.id,
        { ...progress, step: "verifying", verifiedSnapshotSha: null },
        `the selected artifact could not be verified; retry after the repository is available: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    if (verified === null) {
      return this.parkFinalize(
        run.id,
        stageAttempt.id,
        { ...progress, step: "verifying", verifiedSnapshotSha: null },
        "the selected artifact's private ref no longer resolves to its snapshot; restore or retry before any cleanup",
      );
    }
    if (verified !== snapshotSha) {
      return this.parkFinalize(
        run.id,
        stageAttempt.id,
        { ...progress, step: "verifying", verifiedSnapshotSha: null },
        `the selected artifact's private ref resolves to ${verified}, not its recorded snapshot ${snapshotSha}`,
      );
    }
    progress = { ...progress, step: "materializing", verifiedSnapshotSha: snapshotSha, error: null };
    this.store.setFinalizationProgress(stageAttempt.id, progress, this.now());

    // STEP materializing: make exactly one exact winner available.
    const ready = await this.ensureWinnerReady(
      state,
      winnerMember,
      winnerArtifact,
      snapshotSha,
      ref,
      progress,
      stageAttempt.id,
    );
    if (!ready.ok) {
      return this.parkFinalize(
        run.id,
        stageAttempt.id,
        {
          ...progress,
          winner: ready.winner,
          continuationInIntent: ready.continuationInIntent ?? progress.continuationInIntent,
        },
        ready.detail,
      );
    }
    progress = {
      ...progress,
      step: "reaping_losers",
      winner: ready.winner,
      continuationInIntent: ready.continuationInIntent,
      error: null,
    };
    this.store.setFinalizationProgress(stageAttempt.id, progress, this.now());

    // STEP reaping losers: through TaskManager, then eliminate only once resources agree.
    const reaped = await this.reapLosers(state, plan.loserMemberIds);
    if (!reaped.ok) return this.parkFinalize(run.id, stageAttempt.id, progress, reaped.detail ?? "a loser could not be reaped");
    // Same step, and it belongs here rather than beside the materialization that caused it: the
    // winner's original Task is only superseded once the replacement it was superseded BY is a ready
    // winner, so settling it earlier would strand it terminal around a dispatch that can still fail.
    const superseded = await this.settleSupersededWinner(state, winnerMember, winnerAttemptTaskId(state, winnerArtifact), ready.replacementTaskId);
    if (!superseded.ok) {
      return this.parkFinalize(run.id, stageAttempt.id, progress, superseded.detail ?? "the superseded winner Task could not be settled");
    }
    progress = { ...progress, losersReaped: true, step: "handoff", error: null };
    this.store.setFinalizationProgress(stageAttempt.id, progress, this.now());

    // STEP handoff / continuation: exactly one of the two, never both.
    const handoff = run.workflowHandoff;
    const handoffActive = handoff !== null && handoff.state !== "skipped";
    if (handoffActive && handoff!.state !== "submitted") {
      const result = await this.runWorkflowHandoff(state, handoff!, ready.sessionId, snapshotSha, ref, winnerArtifact);
      if (!result.ok) return this.parkFinalize(run.id, stageAttempt.id, progress, result.detail ?? "the workflow handoff is blocked");
    } else if (!handoffActive) {
      // Skip preserves any edits made during a Live handoff. Recheck the selected
      // commit just before delivery, leaving the checkout untouched if HEAD moved.
      if (handoff?.deliveryMode === "live" && !progress.continuationDelivered && !progress.continuationInIntent) {
        const head = ready.worktreePath && await deps.worktreeHead({ worktreePath: ready.worktreePath });
        if (!head || head.headSha !== snapshotSha) {
          return this.parkFinalize(run.id, stageAttempt.id, progress,
            `Save your work and return the winner to ${snapshotSha} before retrying finalization.`);
        }
      }
      const delivered = await this.deliverWinnerContinuation(
        state,
        winnerMember,
        winnerArtifact,
        ready,
        progress,
        stageAttempt.id,
      );
      if (!delivered.ok) {
        return this.parkFinalize(
          run.id,
          stageAttempt.id,
          delivered.progress,
          delivered.detail ?? "the continuation could not be delivered",
        );
      }
      progress = delivered.progress;
      this.store.setFinalizationProgress(stageAttempt.id, progress, this.now());
    }

    return this.completeSelectOne(state, stageAttempt, plan, progress);
  }

  /**
   * Make one exact winner available: prefer the original member session, else one replacement Task.
   *
   * A replacement is chosen ONCE and never unchosen - its id is durable in the outcome before it is
   * dispatched, and any prior mode receipt keeps this on the same path, so a lost response or a
   * restart reconciles to that Task rather than restoring the original or launching a second.
   */
  private async ensureWinnerReady(
    state: RunState,
    winnerMember: EnsembleMember,
    winnerArtifact: EnsembleArtifact,
    snapshotSha: string,
    ref: string,
    progress: EnsembleFinalizationProgress,
    stageAttemptId: string,
  ): Promise<
    | {
        ok: true;
        winner: { mode: "restored" | "replacement"; ready: true };
        sessionId: string | null;
        worktreePath: string | null;
        mode: "restored" | "replacement";
        /**
         * The Task the winner was promoted INTO, on the replacement path only, and null on the
         * restored path - where the winner's original Task IS the promoted one and must stay
         * running to receive its continuation. Reported by the step that chose it rather than
         * re-read from the outcome downstream, so "which Task superseded the original" has one
         * answer that cannot drift from the one actually dispatched.
         */
        replacementTaskId: string | null;
        continuationInIntent: boolean;
      }
    | {
        ok: false;
        winner: { mode: "restored" | "replacement"; ready: false };
        detail: string;
        continuationInIntent?: boolean;
      }
  > {
    const deps = this.finalize!;
    const run = state.run;
    const now = this.now();
    const winnerAttempt = winnerArtifact.attemptId
      ? state.attempts.find((a) => a.id === winnerArtifact.attemptId) ?? null
      : null;
    if (progress.winner?.mode === "restored" && progress.winner.ready === true) {
      const taskId = winnerAttempt?.taskId ?? null;
      const sessionId = taskId ? this.tasks.sessionId(taskId) : null;
      const worktreePath = winnerAttempt ? this.ownedWorktree(winnerAttempt) : null;
      const handoffBound =
        run.workflowHandoff !== null &&
        run.workflowHandoff.bindingId !== null &&
        run.workflowHandoff.state !== "skipped";
      // Once the winner has been handed its continuation or bound to a Workflow it may be WORKING,
      // and re-touching its checkout would erase that work - so honor the receipt as-is. This is the
      // post-delivery window.
      const skippedLive = run.workflowHandoff?.state === "skipped" && run.workflowHandoff.deliveryMode === "live";
      if (progress.continuationDelivered || handoffBound || (skippedLive && sessionId && worktreePath)) {
        return {
          ok: true,
          winner: { mode: "restored", ready: true },
          sessionId,
          worktreePath,
          mode: "restored",
          replacementTaskId: null,
          continuationInIntent: false,
        };
      }
      // Pre-delivery: the winner should still stand exactly on its snapshot, but a parked step (a
      // loser cancel that failed) can leave the run finalizing long enough for the checkout to drift.
      // Re-verify HEAD/cleanliness and restore again if needed BEFORE resuming past the receipt, so a
      // no-handoff run can never reap the rest and complete around a winner that no longer matches.
      if (sessionId !== null && worktreePath !== null) {
        let head = await deps.worktreeHead({ worktreePath });
        if (head.headSha !== snapshotSha || !head.clean) {
          const restored = await deps.restoreWinner({ sessionId, snapshotSha, ref });
          if (!restored.ok) {
            return { ok: false, winner: { mode: "restored", ready: false }, detail: `restoring the drifted winner failed: ${restored.detail}` };
          }
          head = await deps.worktreeHead({ worktreePath });
          if (head.headSha !== snapshotSha || !head.clean) {
            return { ok: false, winner: { mode: "restored", ready: false }, detail: "the winner's checkout did not settle back on its snapshot; retry" };
          }
        }
        return {
          ok: true,
          winner: { mode: "restored", ready: true },
          sessionId,
          worktreePath,
          mode: "restored",
          replacementTaskId: null,
          continuationInIntent: false,
        };
      }
      // The restored session is gone before any delivery: fall through to materialize one replacement.
    }
    const outcome = run.outcome;
    const materializedTaskId = outcome && outcome.kind === "selected" ? outcome.materializedTaskId : null;
    const onReplacementPath = materializedTaskId !== null || progress.winner?.mode === "replacement";

    if (!onReplacementPath && winnerAttempt && winnerAttempt.taskId) {
      const taskId = winnerAttempt.taskId;
      const taskStatus = this.tasks.status(taskId);
      const sessionId = this.tasks.sessionId(taskId);
      const worktree = this.ownedWorktree(winnerAttempt);
      const canRebind =
        taskStatus === "running" && sessionId !== null && worktree !== null && (await deps.sessionSafeToRebind(sessionId));
      if (canRebind) {
        const restored = await deps.restoreWinner({ sessionId: sessionId!, snapshotSha, ref });
        if (!restored.ok) {
          return { ok: false, winner: { mode: "restored", ready: false }, detail: `restoring the winner failed: ${restored.detail}` };
        }
        const head = await deps.worktreeHead({ worktreePath: worktree! });
        if (head.headSha !== snapshotSha || !head.clean) {
          return { ok: false, winner: { mode: "restored", ready: false }, detail: "the winner's checkout did not settle exactly on its snapshot; retry" };
        }
        this.markWinnerRetained(winnerMember, now);
        this.event(run.id, "winner_restored", { memberId: winnerMember.id }, `winner_restored:${run.id}:${winnerMember.id}`);
        return {
          ok: true,
          winner: { mode: "restored", ready: true },
          sessionId,
          worktreePath: worktree,
          mode: "restored",
          replacementTaskId: null,
          continuationInIntent: false,
        };
      }
    }

    // Replacement path: exactly one normal Task at the snapshot, deterministic id, id persisted first.
    const replacementTaskId = materializedTaskId ?? deterministicUuid(`${run.id}:${winnerArtifact.id}`);
    this.markWinnerRetained(winnerMember, now);
    const inIntent = progress.continuationInIntent || run.workflowHandoff === null;
    // A replacement already materialized (a resume) is REUSED, never re-created - the winner is one
    // exact result across a restart, not two. But it is only a READY winner once it is actually
    // usable: `running`, with its provisioned session AND worktree. A `dispatching` replacement has
    // dispatched but has no live session yet and can still fail; completing around it would leave a
    // done run pointing at no usable winner. So park until the async dispatch produces a running
    // session - the finalizing-run wake resumes this from that task's update.
    const already = deps.replacementStatus(replacementTaskId);
    if (already.status !== null) {
      if (replacementUsable(already)) {
        return {
          ok: true,
          winner: { mode: "replacement", ready: true },
          sessionId: already.sessionId,
          worktreePath: already.worktreePath,
          mode: "replacement",
          replacementTaskId,
          continuationInIntent: inIntent,
        };
      }
      if (already.status !== "backlog") {
        // Dispatching (coming up) or terminal (a dispatch that failed): do not complete around it.
        // A backlog replacement instead falls through to be (re-)dispatched below.
        return {
          ok: false,
          winner: { mode: "replacement", ready: false },
          detail: `the replacement winner is ${already.status} without a live session; finalization will resume when it is running`,
          continuationInIntent: inIntent,
        };
      }
    }
    // Starting the replacement is a launch the engine makes on its own, long after the person who
    // launched the run, so it waits out the operator's launch hold. Parked, not failed: the manager
    // wakes the run when the hold lifts, and this step runs again from here.
    const held = this.launchHold();
    if (held) {
      return {
        ok: false,
        winner: { mode: "replacement", ready: false },
        detail: `the selected result's replacement task starts when the launch hold lifts: ${held}`,
        continuationInIntent: progress.continuationInIntent,
      };
    }
    if (materializedTaskId === null && outcome && outcome.kind === "selected") {
      this.store.setRunStatus(run.id, ["finalizing"], "finalizing", { outcome: { ...outcome, materializedTaskId: replacementTaskId } }, now);
    }
    const role = run.plan.roles.find((r) => r.key === winnerMember.roleKey);
    const handoffActive = run.workflowHandoff !== null && run.workflowHandoff.state !== "skipped";
    const intent = handoffActive
      ? this.buildReplacementHandoffIntent(run, winnerArtifact)
      : this.buildContinuation(state, winnerMember, winnerArtifact);
    const continuationInIntent = !handoffActive;
    this.store.setFinalizationProgress(
      stageAttemptId,
      {
        ...progress,
        winner: { mode: "replacement", ready: false },
        continuationInIntent,
      },
      now,
    );
    const materialize = await deps.materializeReplacement({
      taskId: replacementTaskId,
      runId: run.id,
      repoRoot: run.repoRoot,
      title: `${run.title} - selected result`,
      intent,
      agent: winnerAttempt?.agent ?? role?.agent ?? AGENT_TYPES[0],
      model: winnerAttempt?.requestedModel ?? role?.model ?? null,
      effort: winnerAttempt?.requestedEffort ?? role?.effort ?? null,
      snapshotSha,
      workUnitFrom: this.workUnitPeers(run.id, replacementTaskId, winnerAttempt?.taskId ?? null),
      workStreamSource:
        winnerAttempt?.taskId || run.workStreamId
          ? {
              inherit: winnerAttempt?.taskId ? [winnerAttempt.taskId] : [],
              fallbackStreamId: run.workStreamId ?? null,
            }
          : undefined,
    });
    if (!materialize.ok && materialize.launchHeld) {
      // The hold began between this engine's check above and TaskManager's. Parked like the check
      // would have parked it - and woken once it is parked: if the hold already lifted, the wake
      // its pause_state sent has come and gone, and nothing else would re-drive this step. The
      // wake takes the run lock, so it runs after this pass; if the hold still stands, the check
      // above parks it again without a launch, and the hold's own lift wakes it later.
      void this.wake(run.id);
      return {
        ok: false,
        winner: { mode: "replacement", ready: false },
        detail: `the selected result's replacement task starts when the launch hold lifts: ${materialize.detail}`,
        continuationInIntent,
      };
    }
    if (!materialize.ok) {
      return {
        ok: false,
        winner: { mode: "replacement", ready: false },
        detail: `materializing the winner failed: ${materialize.detail}`,
        continuationInIntent,
      };
    }
    this.event(run.id, "winner_materialized", { taskId: replacementTaskId }, `winner_materialized:${run.id}:${replacementTaskId}`);
    // Dispatch is asynchronous: right after materialization the replacement is usually still
    // `dispatching` (provisioning its worktree, no session yet). It is a ready winner only once it
    // is `running` with a live session and worktree; until then park and resume from its task update
    // - so a dispatch that later fails cannot leave the run completed around a winner that never came up.
    const status = deps.replacementStatus(replacementTaskId);
    if (!replacementUsable(status)) {
      return {
        ok: false,
        winner: { mode: "replacement", ready: false },
        detail: `the replacement winner is ${status.status ?? "missing"} without a live session; finalization will resume when it is running`,
        continuationInIntent,
      };
    }
    return {
      ok: true,
      winner: { mode: "replacement", ready: true },
      sessionId: status.sessionId,
      worktreePath: status.worktreePath,
      mode: "replacement",
      replacementTaskId,
      continuationInIntent,
    };
  }

  private markWinnerRetained(member: EnsembleMember, now: number): void {
    this.store.setMemberStatus(
      member.id,
      ["submitted", "reviewing", "advanced", "retained"],
      "retained",
      { resultLabel: "selected" },
      now,
    );
  }

  /**
   * Settle the winner's ORIGINAL Task once its work has been promoted into a replacement.
   *
   * The replacement path exists because the winner's own session could not be safely rebound - it
   * was busy, uninstrumented, or holding a parked review - so the run promotes the snapshot into a
   * second Task instead. Without this, that original row stayed `running` for ever: a task claiming
   * to be executing on an agent that will never report against it again, holding a worktree nothing
   * would ever offer to reclaim. It is the same "row nothing will ever move" `reconcileTasksBoundTo`
   * exists to rule out, reached by a path no session eviction can see, because the session is still
   * alive and perfectly healthy - it simply has no task any more.
   *
   * `done` rather than `cancelled` because the claim is true: this member's work was compared, won,
   * and was promoted. Cancelling would both misreport that and reap the checkout.
   *
   * Idempotent by construction, which is what lets the step be re-driven: settling is guarded on the
   * Task still being LIVE, so a resume, a restart, or a parked handoff re-running this finds it
   * already terminal and does nothing. A winner whose session had already vanished is likewise
   * already terminal via `agentWentAway`, and is left exactly as that path settled it.
   */
  private async settleSupersededWinner(
    state: RunState,
    winnerMember: EnsembleMember,
    originalTaskId: string | null,
    replacementTaskId: string | null,
  ): Promise<{ ok: boolean; detail?: string }> {
    // Restored path: the winner's original Task IS the promoted one, and it must stay running to
    // receive its continuation. Only a replacement supersedes anything.
    if (replacementTaskId === null || originalTaskId === null) return { ok: true };
    if (originalTaskId === replacementTaskId) return { ok: true };
    const status = this.tasks.status(originalTaskId);
    if (status === null || !LIVE_TASK_STATUSES.includes(status)) return { ok: true };
    try {
      await this.tasks.settleSuperseded(
        originalTaskId,
        `selected as the ensemble winner; promoted to task ${replacementTaskId}`,
      );
    } catch (err) {
      // Transient by nature (a reschedule holding the row), so park and let a later wake re-drive
      // rather than completing the run around a task still claiming to execute.
      this.log("warn", {
        event: "ensemble_superseded_winner_settle_failed",
        runId: state.run.id,
        memberId: winnerMember.id,
        taskId: originalTaskId,
        error: String(err),
      });
      return { ok: false, detail: `the superseded winner Task could not be settled: ${err instanceof Error ? err.message : String(err)}` };
    }
    this.event(
      state.run.id,
      "winner_superseded",
      { memberId: winnerMember.id, taskId: originalTaskId, replacementTaskId },
      `winner_superseded:${state.run.id}:${originalTaskId}`,
    );
    return { ok: true };
  }

  /** Cancel every loser Task through TaskManager, eliminating each only once its resources agree. */
  private async reapLosers(state: RunState, loserMemberIds: string[]): Promise<{ ok: boolean; detail?: string }> {
    const now = this.now();
    let allSettled = true;
    for (const memberId of loserMemberIds) {
      const member = state.members.find((m) => m.id === memberId);
      if (!member) continue;
      // A member that already failed/withdrew keeps its artifact and needs no cancel; an already
      // eliminated one is done. Only a settled-but-not-terminal loser is cancelled and eliminated.
      if (member.status === "eliminated" || member.status === "failed" || member.status === "withdrawn") continue;
      const taskStatus = member.taskId ? this.tasks.status(member.taskId) : null;
      if (member.taskId && taskStatus !== null && LIVE_TASK_STATUSES.includes(taskStatus)) {
        if ((await this.cancelMemberTask(member.taskId, member, "ensemble_loser_cancel_failed")) !== null) {
          // The Task is still live after the cancel - do not eliminate yet, retry on the next pass.
          allSettled = false;
          continue;
        }
      }
      this.store.setMemberStatus(memberId, ["submitted", "reviewing", "advanced", "launching", "active"], "eliminated", {}, now);
      this.event(member.runId, "member_eliminated", { memberId }, `member_eliminated:${memberId}`);
    }
    return allSettled ? { ok: true } : { ok: false, detail: "a loser member's Task could not be reaped; retry finalization" };
  }

  /** Bind the winner session to the pinned Workflow version and submit its exact-clean snapshot once. */
  private async runWorkflowHandoff(
    { run, retryHandoffBindingId }: RunState,
    handoff: EnsembleWorkflowHandoff,
    sessionId: string | null,
    snapshotSha: string,
    ref: string,
    winnerArtifact: EnsembleArtifact,
  ): Promise<{ ok: boolean; detail?: string }> {
    const deps = this.finalize!;
    const resultId = winnerArtifact.id;
    const now = this.now();
    const explicitRetry = retryHandoffBindingId !== undefined && retryHandoffBindingId === handoff.bindingId;
    const sourceKey = externalSourceKey({ kind: "ensemble", sourceId: run.id, resultId }, handoff.workflowVersionId);
    // A lost Live receipt can outlive the active binding, even on the first attempt.
    if ((handoff.deliveryMode === "live" || handoff.restoreRetryRequired)
        && handoff.bindingId && handoff.sourceKey === sourceKey && handoff.expectedHeadSha === snapshotSha) {
      const receipt = deps.workflow?.acceptedReceipt(handoff.bindingId, sourceKey, snapshotSha);
      if (receipt) return this.recordWorkflowReceipt(run.id, handoff, receipt);
    }
    if (handoff.restoreRetryRequired && !explicitRetry) {
      return { ok: false, detail: handoff.error ?? "Retry finalization or skip the workflow handoff." };
    }
    if (!deps.workflow) {
      this.store.setWorkflowHandoff(run.id, { ...handoff, state: "failed", error: "no workflow handoff boundary is available in this build" }, now);
      return { ok: false, detail: "no workflow handoff boundary is available" };
    }
    if (sessionId === null) {
      // The winner session is not live yet (a replacement still coming up). Stay finalizing; the
      // finalizing-run wake resumes this once its session appears.
      return { ok: false, detail: "waiting for the selected result's session before binding a workflow" };
    }
    let bindingId = handoff.bindingId;
    if (bindingId === null) {
      this.store.setWorkflowHandoff(run.id, { ...handoff, state: "binding", sourceKey, expectedHeadSha: snapshotSha, error: null }, now);
      const bound = deps.workflow.ensureBinding({ sessionId, workflowVersionId: handoff.workflowVersionId, sourceId: run.id, resultId });
      if (!bound.ok) {
        const state: EnsembleWorkflowHandoff["state"] = bound.reason === "conflict" ? "conflict" : "failed";
        this.store.setWorkflowHandoff(run.id, { ...handoff, state, sourceKey, expectedHeadSha: snapshotSha, error: bound.detail }, this.now());
        this.event(run.id, "workflow_handoff_blocked", { reason: bound.reason }, `workflow_handoff_blocked:${run.id}:${bound.reason}:${now}`);
        return { ok: false, detail: bound.detail };
      }
      bindingId = bound.bindingId;
      this.store.setWorkflowHandoff(run.id, { ...handoff, state: "binding", sourceKey, expectedHeadSha: snapshotSha, bindingId, error: null }, this.now());
    }
    const preview = handoff.deliveryMode === "preview" && handoff.triggerMode === "manual";
    const resumePreview = preview && handoff.previewResumePending === true;
    const retryFailedCapture = explicitRetry || resumePreview;
    const pending = { ...handoff, sourceKey, expectedHeadSha: snapshotSha, bindingId };
    const guidance = "Save new work outside the checkout before choosing Retry finalization, or choose Skip workflow handoff.";
    if (retryFailedCapture) {
      // Consume this attempt before Workflow can resume the reservation. A crash can
      // leave it in capture_interrupted, which must not grant the next wake a reset.
      pending.restoreRetryRequired = true;
      pending.previewResumePending = false;
      this.store.setWorkflowHandoff(run.id, {
        ...pending, state: "failed", error: `Workflow recapture is unconfirmed. ${guidance}`,
      }, this.now());
    }
    const submitted = await deps.workflow.submit({
      bindingId, winnerSessionId: sessionId, sourceId: run.id, resultId, expectedHeadSha: snapshotSha, retryFailedCapture,
      summary: handoffSummary(run, winnerArtifact),
    });
    if (!submitted.ok) {
      if (submitted.reason === "stale_capture" || (handoff.deliveryMode === "live" && submitted.reason === "unavailable")
          || (resumePreview && submitted.reason === "mismatch")) {
        const detail = boundedText(`${guidance} ${submitted.detail}`, ENSEMBLE_LIMITS.errorText);
        this.store.setWorkflowHandoff(run.id, { ...pending, state: "failed", restoreRetryRequired: true, error: detail }, this.now());
        return { ok: false, detail };
      }
      if (submitted.reason === "mismatch") {
        // Persist the hold before waiting on the pane so it also survives interrupted resets.
        this.store.setWorkflowHandoff(run.id, {
          ...pending, state: "failed", restoreRetryRequired: true,
          error: "Snapshot restoration is unconfirmed. Save any new work before retrying finalization or skip the workflow handoff.",
        }, this.now());
        const restored = await deps.restoreWinner({ sessionId, snapshotSha, ref, retryBindingId: bindingId });
        const resumeOnWake = restored.ok && preview;
        const detail = !restored.ok
          ? `Could not restore the selected snapshot. ${restored.detail} Retry finalization.`
          : resumeOnWake
            ? "The winner's snapshot was restored. Preview will resubmit automatically."
            : "The winner drifted during capture. Its snapshot was restored. Retry finalization.";
        this.store.setWorkflowHandoff(
          run.id,
          { ...pending, state: restored.ok ? "binding" : "failed", restoreRetryRequired: !resumeOnWake,
            previewResumePending: resumeOnWake, error: detail },
          this.now(),
        );
        return { ok: false, detail };
      }
      const state: EnsembleWorkflowHandoff["state"] = submitted.reason === "conflict" ? "conflict" : "failed";
      this.store.setWorkflowHandoff(run.id, { ...pending, state, error: submitted.detail }, this.now());
      return { ok: false, detail: submitted.detail };
    }
    return this.recordWorkflowReceipt(run.id, pending, submitted);
  }

  private recordWorkflowReceipt(runId: string, handoff: EnsembleWorkflowHandoff, receipt: { runId: string; submissionId: string }) {
    this.store.setWorkflowHandoff(
      runId,
      { ...handoff, state: "submitted", restoreRetryRequired: false, runId: receipt.runId, submissionId: receipt.submissionId, error: null },
      this.now(),
    );
    this.event(runId, "workflow_handoff_submitted", { workflowRunId: receipt.runId }, `workflow_handoff_submitted:${runId}:${receipt.runId}`);
    return { ok: true };
  }

  /** Deliver the winner continuation once, deduplicated by a deterministic delivery key. */
  private async deliverWinnerContinuation(
    state: RunState,
    winnerMember: EnsembleMember,
    winnerArtifact: EnsembleArtifact,
    ready: { mode: "restored" | "replacement"; sessionId: string | null },
    progress: EnsembleFinalizationProgress,
    stageAttemptId: string,
  ): Promise<{ ok: boolean; detail?: string; deliveryKey: string; progress: EnsembleFinalizationProgress }> {
    const run = state.run;
    const deliveryKey = progress.continuationDeliveryKey ?? `continuation:${run.id}:${winnerArtifact.id}`;
    if (progress.continuationDelivered) {
      return { ok: true, deliveryKey, progress: { ...progress, continuationDeliveryKey: deliveryKey } };
    }
    if (progress.continuationInIntent) {
      const claimed = {
        ...progress,
        continuationDeliveryKey: deliveryKey,
        continuationDelivered: true,
      };
      this.store.setFinalizationProgress(stageAttemptId, claimed, this.now());
      return { ok: true, deliveryKey, progress: claimed };
    }
    if (ready.sessionId === null) {
      return { ok: false, detail: "the winner session is not available to receive its continuation", deliveryKey, progress };
    }
    const claimed = {
      ...progress,
      continuationDeliveryKey: deliveryKey,
      continuationDelivered: true,
    };
    this.store.setFinalizationProgress(stageAttemptId, claimed, this.now());
    const delivered = await this.finalize!.deliverContinuation({
      sessionId: ready.sessionId,
      text: this.buildContinuation(state, winnerMember, winnerArtifact),
    });
    if (!delivered.ok) {
      const failedProgress = delivered.retryable
        ? { ...claimed, continuationDelivered: false }
        : claimed;
      if (delivered.retryable) {
        this.store.setFinalizationProgress(stageAttemptId, failedProgress, this.now());
      }
      return {
        ok: false,
        detail: `delivering the winner continuation failed: ${delivered.detail}`,
        deliveryKey,
        progress: failedProgress,
      };
    }
    this.event(run.id, "winner_continuation_delivered", { memberId: winnerMember.id }, `winner_continuation:${deliveryKey}`);
    return { ok: true, deliveryKey, progress: claimed };
  }

  private completeSelectOne(
    state: RunState,
    stageAttempt: EnsembleStageAttempt,
    plan: Extract<FinalizePlan, { kind: "select_one" }>,
    progress: EnsembleFinalizationProgress,
  ): "published" {
    const run = state.run;
    const now = this.now();
    // Re-read the run's outcome rather than trusting the state snapshot: `ensureWinnerReady` may have
    // persisted a `materializedTaskId` on it since this pass began, and completing with the stale
    // snapshot would drop the id of the one replacement Task the winner now lives in.
    const fresh = this.store.getRun(run.id);
    const outcome: EnsembleOutcome =
      fresh && fresh.outcome && fresh.outcome.kind === "selected"
        ? fresh.outcome
        : { kind: "selected", memberIds: [plan.winnerMemberId], artifactIds: [plan.winnerArtifactId], materializedTaskId: null };
    this.store.setFinalizationProgress(stageAttempt.id, { ...progress, step: "completed", error: null }, now);
    const completed = this.store.setRunStatus(
      run.id,
      ["finalizing"],
      "completed",
      { outcome, error: null, completedAt: now, activeStageId: null },
      now,
    );
    if (!completed.ok) return "published";
    this.store.finishStageAttempt(stageAttempt.id, ["running"], "succeeded", { output: { ...progress, step: "completed" } as unknown as EnsembleJson }, now);
    const decision = this.store.listDecisions(run.id).find((d) => d.status === "recorded" || d.status === "applied");
    if (decision) this.store.applyDecision(decision.id, stageAttempt.id, now);
    this.clearRunTimers(run.id);
    this.event(run.id, "run_completed", { outcome: "selected", winner: plan.winnerMemberId }, `run_completed:${run.id}`);
    return "published";
  }

  /**
   * The ONE non-destructive terminal, shared by `no_consensus` and `retained`.
   *
   * Every submitted member becomes `retained`, its agent is settled through the ordinary Task
   * cancellation, and nothing else happens: no ref is verified, no checkout reset, no worktree
   * reaped, no continuation typed, no Workflow bound. Both outcomes are the same act - keep it all
   * - reached by two different human decisions, and a second copy of this body is how one of them
   * would eventually start reaping something.
   */
  private async completeRetainingAll(
    state: RunState,
    stageAttempt: EnsembleStageAttempt,
    outcome: Extract<EnsembleOutcome, { kind: "no_consensus" | "retained" }>,
    now: number,
  ): Promise<"published"> {
    using _operation = liveRun.track();
    const run = state.run;
    for (const member of state.members) {
      if (member.status === "submitted" || member.status === "reviewing") {
        this.store.setMemberStatus(member.id, ["submitted", "reviewing"], "retained", {}, now);
        await this.settleMemberTask(member, now);
      }
    }
    this.store.setFinalizationProgress(stageAttempt.id, { ...this.readFinalizationProgress(stageAttempt), step: "completed", error: null }, now);
    const completed = this.store.setRunStatus(
      run.id,
      ["finalizing"],
      "completed",
      { outcome, error: null, completedAt: now, activeStageId: null },
      now,
    );
    if (!completed.ok) return "published";
    this.store.finishStageAttempt(stageAttempt.id, ["running"], "succeeded", {}, now);
    const decision = this.store.listDecisions(run.id).find((d) => d.status === "recorded" || d.status === "applied");
    if (decision) this.store.applyDecision(decision.id, stageAttempt.id, now);
    this.clearRunTimers(run.id);
    this.event(run.id, "run_completed", { outcome: outcome.kind }, `run_completed:${run.id}`);
    return "published";
  }

  /** Leave the run `finalizing` with an actionable error and a persisted receipt, to be resumed. */
  private parkFinalize(
    runId: string,
    stageAttemptId: string,
    progress: EnsembleFinalizationProgress,
    detail: string,
  ): "published" {
    const now = this.now();
    this.store.setFinalizationProgress(stageAttemptId, { ...progress, error: detail }, now);
    this.store.setRunStatus(runId, ["finalizing"], "finalizing", { error: detail }, now);
    this.event(runId, "finalization_blocked", { step: progress.step, detail }, `finalization_blocked:${stageAttemptId}:${progress.step}:${now}`);
    return "published";
  }

  private readFinalizationProgress(stageAttempt: EnsembleStageAttempt): EnsembleFinalizationProgress {
    return parseFinalizationProgress(stageAttempt.output) ?? freshFinalizationProgress();
  }

  /** The bounded winner continuation - original intent, the winner's own summary, the reviewer's take. */
  private buildContinuation(state: RunState, winnerMember: EnsembleMember, winnerArtifact: EnsembleArtifact): string {
    const run = state.run;
    const summary = readReportedSummary(winnerArtifact.metadata);
    const review = this.latestComparativeResult(run.id, winnerArtifact.id);
    const lines: string[] = [
      "You are the selected result of an ensemble comparison, restored to the exact snapshot that was compared.",
      "",
      "Original task:",
      run.intent,
    ];
    if (summary) lines.push("", `Your submitted summary: ${summary}`);
    if (review) {
      if (review.comparison) lines.push("", `Reviewer comparison: ${review.comparison}`);
      if (review.rationale) lines.push("", `Why this result was recommended: ${review.rationale}`);
      if (review.caveats.length > 0) lines.push("", `Caveats to check: ${review.caveats.join("; ")}`);
    }
    lines.push(
      "",
      "Inspect the work, address any caveats, then ship it through the normal flow - run the checks, push, and open a pull request yourself. The comparison is advisory: nothing has been pushed, no PR has been opened, and no gate has run.",
    );
    return boundedText(lines.join("\n"), ENSEMBLE_LIMITS.intent);
  }

  /** A neutral intent for a replacement winner whose checkout a Workflow will review automatically. */
  private buildReplacementHandoffIntent(run: RunnableEnsembleRun, winnerArtifact: EnsembleArtifact): string {
    const summary = readReportedSummary(winnerArtifact.metadata);
    const lines: string[] = [
      "You are the selected result of an ensemble comparison, restored to the exact snapshot that was compared.",
      "A workflow review runs against this checkout automatically. Do not push or open a pull request; wait for the review.",
      "",
      "Original task:",
      run.intent,
    ];
    if (summary) lines.push("", `Submitted summary: ${summary}`);
    return boundedText(lines.join("\n"), ENSEMBLE_LIMITS.intent);
  }

  /** The winner's slice of the latest succeeded comparative evaluation, for the continuation. */
  private latestComparativeResult(
    runId: string,
    winnerArtifactId: string,
  ): { comparison: string | null; rationale: string | null; caveats: string[] } | null {
    let latest: EnsembleJson | null = null;
    for (const evaluation of this.store.listEvaluations(runId)) {
      if (evaluation.status === "succeeded" && evaluation.result) latest = evaluation.result.body;
    }
    return latest ? readComparisonForArtifact(latest, winnerArtifactId) : null;
  }

  /**
   * Fail a run, tearing down every live member Task first.
   *
   * A failed run is TERMINAL, and `cancelRun` refuses a terminal run, so this is the ONLY place a
   * failing run's agents get torn down - leaving them would leak an agent and a worktree with no
   * ensemble action able to reclaim them. Teardown is best-effort: unlike `cancelRun`, a cancel that
   * cannot confirm does not hold the run open, because a deadline or an impossible barrier is a hard
   * stop and the operator can still Reclaim the worktree. The member is marked `failed` regardless,
   * because a terminal run is never reconciled again.
   */
  private async failRun(runId: string, reason: string): Promise<void> {
    this.reviewAborts.get(runId)?.abort();
    const now = this.now();
    const raw = this.loadRaw(runId);
    for (const member of raw?.members ?? []) {
      const status = member.status;
      if (status === "pending" || status === "launching" || status === "active") {
        await this.settleMemberTask(member, now);
        const attempt = raw ? this.latestAttempt(raw, member.id) : null;
        if (attempt) {
          this.store.setAttemptStatus(attempt.id, ["pending", "launching", "running"], "cancelled", { finishedAt: now }, now);
        }
        this.store.setMemberStatus(member.id, [status], "failed", { error: reason }, now);
      } else {
        // A member that already SETTLED (submitted, retained, ...) may still hold a live agent: it
        // submitted but has not been reaped. Stop that agent too, keeping its status and its
        // immutable artifact - or a run that fails after some members submitted leaks their agents,
        // and a terminal run cannot be `cancelRun`'d to clean them up.
        await this.settleMemberTask(member, now);
      }
    }
    this.interruptRunningReviews(runId, reason, now, "failed");
    this.clearRunTimers(runId);
    this.store.setRunStatus(runId, NON_TERMINAL_RUN_STATUSES, "failed", { error: reason, completedAt: now }, now);
    this.event(runId, "run_failed", { reason }, `run_failed:${runId}:${now}`);
  }

  /**
   * The stage receipt names every evaluation the attempt produced, as a LIST.
   *
   * One review stage is not one model call: a comparison writes one row and a panel writes one per
   * judge, and a receipt with room for only the first would describe the panel as if a single
   * ballot had settled it.
   */
  private completeReviewStage(
    runId: string,
    stageId: string,
    stageAttemptId: string,
    evaluationIds: string[],
    resultLabel: string | null,
    now: number,
  ): boolean {
    const finished = this.store.finishStageAttempt(
      stageAttemptId,
      ["running"],
      "succeeded",
      { output: { evaluationIds, resultLabel } as EnsembleJson },
      now,
    );
    if (!finished.ok) return false;
    this.event(
      runId,
      "review_succeeded",
      { stageId, evaluationIds, resultLabel },
      `review_succeeded:${stageAttemptId}`,
    );
    return true;
  }

  /**
   * Settle every in-flight review row, with the status the CALLER's situation warrants.
   *
   * The three callers mean three different things and the stage attempt now says which. A restart
   * writes `interrupted`, which spends no budget and retries against the same immutable subjects.
   * A cancel writes `cancelled`. A run that is failing for its own reasons writes `failed`: on a
   * terminal run `interrupted` would advertise a retry that can never happen, and the attempt's
   * own evaluations already record that no answer was read.
   */
  private interruptRunningReviews(
    runId: string,
    reason: string,
    now: number,
    stageStatus: "interrupted" | "failed" | "cancelled",
  ): EnsembleStageAttempt[] {
    const stageAttempts = this.store
      .listStageAttempts(runId)
      .filter((attempt) => attempt.driverKind === "review" && attempt.status === "running");
    if (stageAttempts.length === 0) return [];
    const stageAttemptIds = new Set(stageAttempts.map((attempt) => attempt.id));
    const evaluations = this.store
      .listEvaluations(runId)
      .filter((evaluation) => stageAttemptIds.has(evaluation.stageAttemptId) && evaluation.status === "running");
    const evaluationIds = new Set(evaluations.map((evaluation) => evaluation.id));
    for (const call of this.store.listLlmCalls(runId)) {
      if (
        call.evaluationId === null ||
        !evaluationIds.has(call.evaluationId) ||
        call.state !== "running"
      ) {
        continue;
      }
      this.store.finishLlmCall(call.id, ["running"], "interrupted", {
        finishedAt: now,
        durationMs: Math.max(0, now - call.startedAt),
        inputBytes: call.inputBytes,
        outputBytes: call.outputBytes,
        costUsd: null,
        errorCode: "review_interrupted",
      });
    }
    for (const evaluation of evaluations) {
      this.store.finishEvaluation(evaluation.id, ["running"], "interrupted", { error: reason }, now);
    }
    return stageAttempts.filter(
      (attempt) =>
        this.store.finishStageAttempt(attempt.id, ["running"], stageStatus, { error: reason }, now).ok,
    );
  }

  /**
   * Stop a member's live agent while KEEPING its record and its immutable artifact.
   *
   * Used at a terminal transition: a submitted member's agent must not outlive the run, but its
   * captured snapshot is preserved by its private ref, so tearing the Task down (which reaps the
   * worktree) loses no work - the ref IS the retained artifact and the restore action can
   * materialize it as a normal Task. Best-effort, because a terminal run cannot be held open on a
   * cleanup hiccup.
   */
  private async settleMemberTask(member: EnsembleMember, _now: number): Promise<void> {
    if (!member.taskId) return;
    const taskStatus = this.tasks.status(member.taskId);
    if (taskStatus === null || !LIVE_TASK_STATUSES.includes(taskStatus)) return;
    try {
      await this.tasks.cancel(member.taskId);
    } catch (err) {
      this.log("warn", { event: "ensemble_settle_cancel_failed", runId: member.runId, memberId: member.id, error: String(err) });
    }
  }

  private async enforceDeadline(state: RunState): Promise<boolean> {
    const deadline = state.run.plan.budget.deadlineMs;
    if (deadline === null) return false;
    if (this.now() - state.run.createdAt <= deadline) return false;
    await this.failRun(state.run.id, "the run passed its wall-clock deadline before finishing");
    return true;
  }

  private setRunStatus(runId: string, next: EnsembleStatus, patch: { activeStageId?: string | null } = {}): void {
    this.store.setRunStatus(runId, NON_TERMINAL_RUN_STATUSES, next, patch, this.now());
  }

  private event(runId: string, kind: string, payload: EnsembleJson, operationKey: string): void {
    try {
      this.store.appendEvent({ runId, kind, payload, operationKey }, this.now());
    } catch (err) {
      this.log("warn", { event: "ensemble_event_failed", runId, kind, error: String(err) });
    }
  }
}

// ---- pure finalization helpers ----

/** Truncate a string to at most `max` characters, so a continuation cannot burst the intent cap. */
function boundedText(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

/** The `ref` off a git_snapshot locator, or null when the locator is not that shape. */
function refFromLocator(locator: EnsembleJson): string | null {
  if (locator && typeof locator === "object" && !Array.isArray(locator) && typeof locator.ref === "string") {
    return locator.ref;
  }
  return null;
}

/**
 * A deterministic UUID-shaped id from a seed, so a replacement Task keeps ONE id across a lost
 * response or a restart. Not a real v5 UUID (no namespace), but a stable 8-4-4-4-12 hex string a
 * Task id column accepts, with the version/variant nibbles pinned so it reads as a UUID.
 */
function deterministicUuid(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex");
  const variant = ((parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The Task the winning artifact was actually produced by, read off its own attempt.
 *
 * The ATTEMPT rather than the member, deliberately: `EnsembleMember.taskId` is the member's current
 * Task, and a retried member has had more than one - so settling from the member could settle a
 * retry's Task around an artifact an earlier attempt produced. The artifact names its attempt, and
 * the attempt names the Task that made it, which is the only chain that cannot drift.
 */
function winnerAttemptTaskId(state: RunState, winnerArtifact: EnsembleArtifact): string | null {
  if (winnerArtifact.attemptId === null) return null;
  return state.attempts.find((a) => a.id === winnerArtifact.attemptId)?.taskId ?? null;
}

/**
 * Whether a materialized replacement winner is actually usable to finalize around.
 *
 * `running` alone is not enough: a dispatched Task is `dispatching` while it provisions and has no
 * live session or worktree, and its dispatch can still fail. A ready winner needs a live session
 * (for a continuation or a Workflow bind) and its worktree, so completing can never point a done
 * run at a winner that never came up.
 */
function replacementUsable(status: { status: TaskGatewayStatus | null; sessionId: string | null; worktreePath: string | null }): boolean {
  return status.status === "running" && status.sessionId !== null && status.worktreePath !== null;
}

function freshFinalizationProgress(): EnsembleFinalizationProgress {
  return {
    step: "verifying",
    verifiedSnapshotSha: null,
    winner: null,
    continuationInIntent: false,
    losersReaped: false,
    continuationDeliveryKey: null,
    continuationDelivered: false,
    error: null,
  };
}

const FINALIZATION_STEPS = ["verifying", "materializing", "reaping_losers", "handoff", "completed"] as const;

/** Read a persisted finalization progress receipt back defensively, or null when it is not one. */
function parseFinalizationProgress(output: EnsembleJson): EnsembleFinalizationProgress | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const step = output.step;
  if (typeof step !== "string" || !(FINALIZATION_STEPS as readonly string[]).includes(step)) return null;
  const winner = output.winner;
  const winnerShape =
    winner && typeof winner === "object" && !Array.isArray(winner) && (winner.mode === "restored" || winner.mode === "replacement")
      ? { mode: winner.mode as "restored" | "replacement", ready: winner.ready === true }
      : null;
  return {
    step: step as EnsembleFinalizationProgress["step"],
    verifiedSnapshotSha: typeof output.verifiedSnapshotSha === "string" ? output.verifiedSnapshotSha : null,
    winner: winnerShape,
    continuationInIntent: output.continuationInIntent === true,
    losersReaped: output.losersReaped === true,
    continuationDeliveryKey: typeof output.continuationDeliveryKey === "string" ? output.continuationDeliveryKey : null,
    continuationDelivered: output.continuationDelivered === true,
    error: typeof output.error === "string" ? output.error : null,
  };
}

/** A member's reported summary out of an artifact's metadata, for the continuation prompt. */
/** The chosen work as a workflow's first round is told about it. */
function handoffSummary(run: RunnableEnsembleRun, winnerArtifact: EnsembleArtifact): string {
  const reported = readReportedSummary(winnerArtifact.metadata);
  return [
    `The ensemble "${run.title}" compared several results and chose this one.`,
    ...(reported ? [`What the session said about it:\n${reported}`] : []),
    `What the ensemble was asked for:\n${run.intent}`,
  ].join("\n\n");
}

function readReportedSummary(metadata: EnsembleJson): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const reported = metadata.reported;
  if (reported && typeof reported === "object" && !Array.isArray(reported) && typeof reported.summary === "string") {
    return reported.summary;
  }
  return null;
}

/** The winner's slice of a mapped comparative result envelope body, defensively. */
function readComparisonForArtifact(
  body: EnsembleJson,
  artifactId: string,
): { comparison: string | null; rationale: string | null; caveats: string[] } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const comparison = typeof body.comparison === "string" ? body.comparison : null;
  const caveats = Array.isArray(body.caveats) ? body.caveats.filter((c): c is string => typeof c === "string") : [];
  let rationale: string | null = null;
  if (Array.isArray(body.subjects)) {
    for (const subject of body.subjects) {
      if (subject && typeof subject === "object" && !Array.isArray(subject) && subject.artifactId === artifactId && typeof subject.rationale === "string") {
        rationale = subject.rationale;
      }
    }
  }
  return { comparison, rationale, caveats };
}

// ---- pure claim helpers ----

/** A stable digest of a member's claims, so a byte-equivalent resubmission is recognized as one. */
export function claimsDigest(claims: EnsembleSubmissionClaims): string {
  const canonical = JSON.stringify({
    summary: claims.summary,
    checks: [...claims.checks],
    testEvidence: claims.testEvidence,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function reportedClaims(claims: EnsembleSubmissionClaims): EnsembleJson {
  return { summary: claims.summary, checks: [...claims.checks], testEvidence: claims.testEvidence };
}

/** The capturing row's placeholder metadata - the claims and their digest, before evidence exists. */
function reportedMetadata(
  claims: EnsembleSubmissionClaims,
  digest: string,
  source: "mcp" | "operator",
  now: number,
): EnsembleJson {
  return { reported: reportedClaims(claims), claimsDigest: digest, source, capturedAt: now };
}

function readClaimsDigest(artifact: EnsembleArtifact): string | null {
  const metadata = artifact.metadata;
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata) && typeof metadata.claimsDigest === "string") {
    return metadata.claimsDigest;
  }
  return null;
}

function recoveredMetadata(metadata: EnsembleJson, observed: EnsembleJson, capturedAt: number): EnsembleJson {
  const prior = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {};
  return { ...prior, observed, capturedAt };
}

/** One named section (`observed` / `reported`) of an artifact's metadata, or null if absent. */
function readMetadataSection(metadata: EnsembleJson, key: string): EnsembleJson {
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata) && key in metadata) {
    return metadata[key] ?? null;
  }
  return null;
}
