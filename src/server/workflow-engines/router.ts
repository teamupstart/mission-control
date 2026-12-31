import { BUILTIN_WORKFLOW_ID_PREFIX, BUILTIN_WORKFLOW_V2_ID_PREFIX } from "@shared/builtin-workflow.ts";
import type { SessionIntentRun } from "@shared/intent.ts";
import type { PlanPublicationContext } from "@shared/plan-publication.ts";
import type { PullRequestEdit } from "@shared/pr-command.mjs";
import type {
  CreateWorkflowBinding,
  UpdateWorkflowBinding,
} from "@shared/protocol.ts";
import type { WorkflowGateStanding } from "@shared/shipping.ts";
import type { Session, SessionGoal } from "@shared/types.ts";
import {
  workflowRunIsOpen,
  type WorkflowBinding,
  type WorkflowBindingSummary,
  type WorkflowCompletionClaim,
  type WorkflowCompletionClaimResult,
  type WorkflowEngine,
  type WorkflowJson,
  type WorkflowLaunchBlock,
  type WorkflowLocalReviewMatch,
  type WorkflowRunRepeatOffender,
  type WorkflowRunSummary,
  type WorkflowSessionEvidenceList,
  type WorkflowStagedEvidenceList,
} from "@shared/workflow.ts";
import type { WorkflowV2RunDetails } from "@shared/workflow-v2/details.ts";
import { isWorkflowV2Id } from "@shared/workflow-v2/lists.ts";
import { openDb } from "../db.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import { v2ByDefault } from "../workflows/config.ts";
import type {
  ConversationRef,
  DeliveredPromptRef,
  EnsembleExternalWorkflowPort,
  LocalPlanValidationStore,
  PinnedBinding,
  PullRequestWritingRead,
  PullRequestWritingReadResult,
  SubmitWorkflowEvidence,
  WorkflowEnginePort,
  WorkflowFacts,
  WorkflowLaunchTarget,
  WorkflowMovePort,
  WorkflowOwnership,
  WorkflowRunRows,
  WorkflowPullRequestPort,
  WorkflowRuntimeMutation,
} from "./port.ts";

export type WorkflowRouterRegistry = Pick<
  Registry,
  "getSession" | "taskForSession" | "getTask" | "workEpisodeForTask"
>;

export type LocalPlanStoreTarget =
  | { sessionId: string }
  | { taskId: string }
  | { noteKey: string }
  | { workflowId: string };

export type ExternalHandoffTarget =
  | string
  | { workflowId?: string; bindingId?: string; workflowVersionId?: string };

export interface WorkflowEngineRouterOptions {
  /**
   * Optional resolver from an immutable workflow version id to its engine. When omitted, the
   * router resolves `builtin-workflow-v2:` ids to `v2`, row-backed versions from
   * `workflow_versions JOIN workflow_definitions`, and falls back to probing engines on bind.
   */
  resolveVersionEngine?: (versionId: string) => WorkflowEngine | null;
  /**
   * Optional resolver from a workflow definition id to its declared engine, used when no wired
   * engine claims the workflow via `facts()`.
   */
  resolveWorkflowEngine?: (workflowId: string) => WorkflowEngine | null;
}

/** Which engine a workflow id belongs to, whether or not that engine is running. */
export function workflowEngineOfId(workflowId: string): WorkflowEngine | null {
  if (workflowId.startsWith(BUILTIN_WORKFLOW_V2_ID_PREFIX)) return "v2";
  if (workflowId.startsWith(BUILTIN_WORKFLOW_ID_PREFIX)) return "v1";
  try {
    const row = openDb()
      .prepare(`SELECT engine FROM workflow_definitions WHERE id = ?`)
      .get(workflowId) as { engine?: unknown } | undefined;
    if (row?.engine === "v2") return "v2";
    if (row?.engine === "v1") return "v1";
  } catch {
    // Database may not be initialized in pure in-memory router tests.
  }
  return null;
}

function defaultResolveVersionEngine(versionId: string): WorkflowEngine | null {
  if (versionId.startsWith(BUILTIN_WORKFLOW_V2_ID_PREFIX)) return "v2";
  if (versionId.startsWith(BUILTIN_WORKFLOW_ID_PREFIX)) return "v1";
  try {
    const row = openDb()
      .prepare(
        `SELECT d.engine
           FROM workflow_versions v
           JOIN workflow_definitions d ON d.id = v.workflow_id
          WHERE v.id = ?`,
      )
      .get(versionId) as { engine?: unknown } | undefined;
    if (row?.engine === "v2") return "v2";
    if (row?.engine === "v1") return "v1";
  } catch {
    // Database may not be initialized in pure in-memory router tests.
  }
  return null;
}

/**
 * Single workflow router in front of V1 and (when present) V2.
 *
 * Routing rules (phased-plan.md section 5.1):
 * - A workflow id goes to that workflow's engine.
 * - A run or binding id goes to the engine that has it.
 * - A question about a conversation goes to the engine that owns it, else to the engine of the
 *   workflow its task names, else to V1.
 * - Lists are joined across engines.
 * - For auto-merge, either engine saying wait (`pending` or `spent`, with `pending` winning)
 *   holds the merge.
 */
export class WorkflowEngineRouter {
  readonly move: WorkflowMovePort;
  readonly pullRequests: WorkflowPullRequestPort;
  private readonly resolveVersionEngine: (versionId: string) => WorkflowEngine | null;
  private readonly resolveWorkflowEngine: (workflowId: string) => WorkflowEngine | null;

  constructor(
    readonly v1: WorkflowEnginePort,
    readonly v2: WorkflowEnginePort | null,
    private readonly registry: WorkflowRouterRegistry,
    options: WorkflowEngineRouterOptions = {},
  ) {
    this.resolveVersionEngine = options.resolveVersionEngine ?? defaultResolveVersionEngine;
    this.resolveWorkflowEngine = options.resolveWorkflowEngine ?? workflowEngineOfId;

    // Ensure no engine binds or reattaches a conversation that another engine already owns.
    v1.setOtherEngineOwnershipCheck?.((noteKey) => this.engineOwnsConversation(this.v2, noteKey));
    v2?.setOtherEngineOwnershipCheck?.((noteKey) => this.engineOwnsConversation(this.v1, noteKey));

    this.move = {
      pinned: (noteKey): PinnedBinding[] =>
        this.engines().flatMap((engine) => engine.move.pinned(noteKey)),
      unchanged: (noteKey, pinned): boolean =>
        this.engines().every((engine) =>
          engine.move.unchanged(
            noteKey,
            pinned.filter((item) => item.engine === engine.engine),
          ),
        ),
      messageInFlight: (noteKey): boolean =>
        this.engines().some((engine) => engine.move.messageInFlight(noteKey)),
      beforeMove: async (noteKey): Promise<void> => {
        await Promise.all(this.engines().map((engine) => engine.move.beforeMove(noteKey)));
      },
      move: (from: ConversationRef, to: Session, pinned?: PinnedBinding[]): (() => void) => {
        const publishers: Array<() => void> = [];
        for (const engine of this.engines()) {
          const slice = pinned?.filter((item) => item.engine === engine.engine);
          publishers.push(engine.move.move(from, to, slice));
        }
        return () => {
          for (const publish of publishers) publish();
        };
      },
      abandon: (pinned: PinnedBinding[]): void => {
        for (const engine of this.engines()) {
          const slice = pinned.filter((item) => item.engine === engine.engine);
          if (slice.length > 0) engine.move.abandon(slice);
        }
      },
    };

    this.pullRequests = {
      read: (session: Session, input: PullRequestWritingRead): Promise<PullRequestWritingReadResult> =>
        this.engineForSession(session).pullRequests.read(session, input),
      createProblem: (session: Session, repoSlot: string, version?: string): string | null =>
        this.engineForSession(session).pullRequests.createProblem(session, repoSlot, version),
      editProblem: (session: Session, edit: PullRequestEdit): Promise<string | null> =>
        this.engineForSession(session).pullRequests.editProblem(session, edit),
    };
  }

  private engines(): WorkflowEnginePort[] {
    return this.v2 ? [this.v1, this.v2] : [this.v1];
  }

  private engineFor(engine: WorkflowEngine): WorkflowEnginePort | null {
    return engine === "v1" ? this.v1 : this.v2;
  }

  private engineOwnsConversation(engine: WorkflowEnginePort | null, noteKey: string): boolean {
    if (!engine) return false;
    const owner = engine.ownership(noteKey);
    return owner !== null && owner.state === "active";
  }

  /** Verify runtime-transfer stores share the caller's SQLite connection across engines. */
  assertRuntimeTransferConnection(db: unknown): void {
    for (const engine of this.engines()) {
      engine.assertRuntimeTransferConnection?.(db);
    }
  }

  /** Local plan validation store routed strictly by conversation, task, or workflow owner. */
  localPlanStore(target: LocalPlanStoreTarget): LocalPlanValidationStore | null {
    if ("noteKey" in target) {
      const owner = this.ownership(target.noteKey);
      return owner ? (this.engineFor(owner.engine)?.localPlanStore?.() ?? null) : null;
    }
    if ("workflowId" in target) {
      return this.engineForWorkflow(target.workflowId)?.localPlanStore?.() ?? null;
    }
    if ("sessionId" in target) {
      return this.engineForSessionId(target.sessionId).localPlanStore?.() ?? null;
    }
    const task = this.registry.getTask(target.taskId);
    const episode = this.registry.workEpisodeForTask(target.taskId);
    const noteKey = episode ? (episode.agentSessionId || episode.sessionId) : null;
    return this.engineForConversation(noteKey, task?.workflowId ?? null).localPlanStore?.() ?? null;
  }

  /** Whether a resumed session has an active workflow owner that accepts evidence. */
  resumeNeedsEvidence(session: Parameters<typeof noteKeyFor>[0]): boolean {
    const owner = this.ownership(noteKeyFor(session));
    return Boolean(owner?.state === "active" && owner.acceptsEvidence);
  }

  /** External-orchestrator handoff capability routed by workflow, binding, or version id. */
  externalHandoff(target?: ExternalHandoffTarget): EnsembleExternalWorkflowPort | null {
    if (typeof target === "string") {
      return this.engineForWorkflow(target)?.externalHandoff ?? null;
    }
    if (target?.workflowId !== undefined) {
      return this.engineForWorkflow(target.workflowId)?.externalHandoff ?? null;
    }
    if (target?.workflowVersionId !== undefined) {
      const engine = this.resolveVersionEngine(target.workflowVersionId);
      if (engine) return this.engineFor(engine)?.externalHandoff ?? null;
    }
    if (target?.bindingId !== undefined) {
      // An ended binding is on no engine's list any more, and an ensemble can still ask about it.
      const owner = isWorkflowV2Id(target.bindingId) && this.v2 ? this.v2 : this.engineForBinding(target.bindingId);
      if (owner) return owner.externalHandoff ?? null;
    }
    for (const engine of this.engines()) {
      if (engine.externalHandoff) return engine.externalHandoff;
    }
    return null;
  }

  start(): void {
    for (const engine of this.engines()) engine.start();
  }

  async stop(): Promise<void> {
    await Promise.all(this.engines().map((engine) => engine.stop()));
  }

  hasInFlightWork(): boolean {
    return this.engines().some((engine) => engine.hasInFlightWork());
  }

  // ---- by workflow ----

  private engineForWorkflow(workflowId: string): WorkflowEnginePort | null {
    for (const engine of this.engines()) {
      if (engine.facts(workflowId) !== null) return engine;
    }
    return null;
  }

  facts(workflowId: string): WorkflowFacts | null {
    for (const engine of this.engines()) {
      const found = engine.facts(workflowId);
      if (found !== null) return found;
    }
    return null;
  }

  launchBlock(workflowId: string, launch?: WorkflowLaunchTarget): WorkflowLaunchBlock | null {
    const owner = this.engineForWorkflow(workflowId);
    if (owner) return owner.launchBlock(workflowId, launch);
    const declaredEngine = this.resolveWorkflowEngine(workflowId);
    if (declaredEngine) {
      const target = this.engineFor(declaredEngine);
      if (!target) {
        return { message: `Workflow engine ${declaredEngine} is not available` };
      }
      return target.launchBlock(workflowId, launch);
    }
    return this.v1.launchBlock(workflowId, launch);
  }

  /** Null for a workflow whose sessions don't submit their work themselves. */
  launchInstructions(workflowId: string, localPlan = false): string | null {
    return this.engineForWorkflow(workflowId)?.launchInstructions?.(workflowId, localPlan) ?? null;
  }

  // ---- by binding ----

  private engineForBinding(bindingId: string): WorkflowEnginePort | null {
    for (const engine of this.engines()) {
      if (engine.bindings().some((binding) => binding.id === bindingId)) return engine;
    }
    for (const engine of this.engines()) {
      if (engine.bindingSummaries().some((binding) => binding.id === bindingId)) return engine;
    }
    return null;
  }

  bind(input: CreateWorkflowBinding): WorkflowRuntimeMutation<WorkflowBinding> {
    const session = this.registry.getSession(input.sessionId);
    const noteKey = session ? noteKeyFor(session) : null;
    const explicitEngine = this.resolveVersionEngine(input.workflowVersionId);
    const target = explicitEngine ? this.engineFor(explicitEngine) : null;

    if (explicitEngine && !target) {
      return {
        ok: false,
        reason: "unsupported_mode",
        message: `Workflow engine ${explicitEngine} is not available`,
      };
    }

    if (target) {
      if (noteKey) {
        const other = target.engine === "v1" ? this.v2 : this.v1;
        if (this.engineOwnsConversation(other, noteKey)) {
          return {
            ok: false,
            reason: "conflict",
            message: "This conversation already has an active workflow binding",
          };
        }
      }
      return target.bind(input);
    }

    // Fallback for in-memory tests or unknown version ids: check V1 first, then V2 if V1 does
    // not recognize the version id. Still enforce one owner per conversation before binding.
    if (noteKey && this.engineOwnsConversation(this.v2, noteKey)) {
      const v2Attempt = this.v2!.bind(input);
      if (v2Attempt.ok || v2Attempt.reason !== "not_found") return v2Attempt;
      return {
        ok: false,
        reason: "conflict",
        message: "This conversation already has an active workflow binding",
      };
    }
    const v1Attempt = this.v1.bind(input);
    if (v1Attempt.ok || v1Attempt.reason !== "not_found" || !this.v2) return v1Attempt;
    if (noteKey && this.engineOwnsConversation(this.v1, noteKey)) {
      return {
        ok: false,
        reason: "conflict",
        message: "This conversation already has an active workflow binding",
      };
    }
    return this.v2.bind(input);
  }

  updateBinding(
    id: string,
    input: UpdateWorkflowBinding,
  ): WorkflowRuntimeMutation<WorkflowBinding> {
    const owner = this.engineForBinding(id);
    if (owner) return owner.updateBinding(id, input);
    const v1Result = this.v1.updateBinding(id, input);
    if (v1Result.ok || v1Result.reason !== "not_found" || !this.v2) return v1Result;
    return this.v2.updateBinding(id, input);
  }

  unbind(id: string): WorkflowRuntimeMutation<WorkflowBinding> {
    const owner = this.engineForBinding(id);
    if (owner) return owner.unbind(id);
    const v1Result = this.v1.unbind(id);
    if (v1Result.ok || v1Result.reason !== "not_found" || !this.v2) return v1Result;
    return this.v2.unbind(id);
  }

  bindings(): WorkflowBinding[] {
    return this.engines().flatMap((engine) => engine.bindings());
  }

  bindingSummaries(): WorkflowBindingSummary[] {
    return this.engines().flatMap((engine) => engine.bindingSummaries());
  }

  checkout(bindingId: string): string | null {
    const owner = this.engineForBinding(bindingId);
    if (owner) return owner.checkout(bindingId);
    for (const engine of this.engines()) {
      const path = engine.checkout(bindingId);
      if (path !== null) return path;
    }
    return null;
  }

  // ---- by conversation ----

  ownership(noteKey: string): WorkflowOwnership | null {
    let fallback: WorkflowOwnership | null = null;
    for (const engine of this.engines()) {
      const owner = engine.ownership(noteKey);
      if (!owner) continue;
      if (owner.state === "active") return owner;
      fallback ??= owner;
    }
    return fallback;
  }

  private engineForConversation(
    noteKey: string | null,
    taskWorkflowId: string | null,
  ): WorkflowEnginePort {
    if (noteKey) {
      const owner = this.ownership(noteKey);
      if (owner) return this.engineFor(owner.engine) ?? this.v1;
    }
    if (taskWorkflowId) {
      const workflowEngine = this.engineForWorkflow(taskWorkflowId);
      if (workflowEngine) return workflowEngine;
    }
    return this.v1;
  }

  private engineForSession(session: Session): WorkflowEnginePort {
    const task = this.registry.taskForSession(session.id, session.cwd);
    return this.engineForConversation(noteKeyFor(session), task?.workflowId ?? null);
  }

  private engineForSessionId(sessionId: string): WorkflowEnginePort {
    const session = this.registry.getSession(sessionId);
    if (!session) return this.v1;
    return this.engineForSession(session);
  }

  planOwner(of: { sessionId: string } | { taskId: string }): PlanPublicationContext {
    if ("sessionId" in of) {
      return this.engineForSessionId(of.sessionId).planOwner(of);
    }
    const task = this.registry.getTask(of.taskId);
    const episode = this.registry.workEpisodeForTask(of.taskId);
    const noteKey = episode ? (episode.agentSessionId || episode.sessionId) : null;
    return this.engineForConversation(noteKey, task?.workflowId ?? null).planOwner(of);
  }

  assignmentBlock(workflowId: string | null, session: Session): string | null {
    const owner = this.ownership(noteKeyFor(session));
    if (!owner || owner.state !== "active") return null;
    if (workflowId !== null) {
      const targetEngine = this.engineForWorkflow(workflowId);
      if (targetEngine && targetEngine.engine !== owner.engine) {
        return "This conversation already has a different active Workflow binding";
      }
    }
    return (this.engineFor(owner.engine) ?? this.v1).assignmentBlock(workflowId, session);
  }

  claimCompletion(
    sessionId: string,
    claim: WorkflowCompletionClaim,
  ): Promise<WorkflowCompletionClaimResult> {
    return this.engineForSessionId(sessionId).claimCompletion(sessionId, claim);
  }

  stageEvidence(
    sessionId: string,
    input: SubmitWorkflowEvidence,
  ): Promise<WorkflowStagedEvidenceList> {
    return this.engineForSessionId(sessionId).stageEvidence(sessionId, input);
  }

  registeredEvidence(
    sessionId: string,
    options?: { view?: "staged" | "registered"; continuationCheck?: boolean },
  ): Promise<WorkflowSessionEvidenceList | null> {
    return this.engineForSessionId(sessionId).registeredEvidence(sessionId, options);
  }

  ownsLastPrompt(prompt: DeliveredPromptRef): boolean {
    return this.engines().some((engine) => engine.ownsLastPrompt(prompt));
  }

  reset(noteKey: string, mode: "check" | "apply"): string | null {
    if (mode === "check") {
      for (const engine of this.engines()) {
        const blocker = engine.reset(noteKey, "check");
        if (blocker !== null) return blocker;
      }
      return null;
    }
    let error: string | null = null;
    for (const engine of this.engines()) {
      const result = engine.reset(noteKey, "apply");
      if (result !== null && error === null) error = result;
    }
    return error;
  }

  goalAmendmentBlocked(noteKey: string, bindingIds?: readonly string[]): boolean {
    const owner = this.ownership(noteKey);
    if (owner) {
      const engine = this.engineFor(owner.engine);
      if (engine?.goalAmendmentBlocked) return engine.goalAmendmentBlocked(noteKey, bindingIds);
      return (engine?.runs({ noteKey }) ?? []).some((run) => workflowRunIsOpen(run.status));
    }
    if (!bindingIds || bindingIds.length === 0) return false;
    return this.engines().some((engine) => engine.goalAmendmentBlocked?.(noteKey, bindingIds) ?? false);
  }

  activeBindingIds(noteKey: string): string[] {
    const owner = this.ownership(noteKey);
    if (!owner) return [];
    const engine = this.engineFor(owner.engine);
    if (!engine) return [];
    if (engine.activeBindingIds) return engine.activeBindingIds(noteKey);
    return engine
      .bindings()
      .filter((binding) => binding.noteKey === noteKey && binding.state === "active")
      .map((binding) => binding.id);
  }

  liveIntentRuns(sessionId: string, noteKey: string, goal: SessionGoal): SessionIntentRun[] {
    const owner = this.ownership(noteKey);
    if (!owner) return [];
    return this.engineFor(owner.engine)?.liveIntentRuns?.(sessionId, noteKey, goal) ?? [];
  }

  /**
   * After-work wrap-up recovery for a conversation with no active workflow owner on any engine.
   * When any engine actively owns the conversation, that engine owns completion instead.
   */
  unboundWrapup(session: Session): { hold: boolean; notAfter: number } | null {
    if (this.ownership(noteKeyFor(session))?.state === "active") return null;
    for (const engine of this.engines()) {
      const wrapup = engine.unboundWrapup?.(session);
      if (wrapup) return wrapup;
    }
    return null;
  }

  /**
   * **Ship it**: the engine this conversation already has a workflow on, else the default one. Null
   * is V1, whose review its own route starts. `shown` is the engine the operator was told about.
   */
  shipReview(sessionId: string, requestId: string, shown?: WorkflowEngine): WorkflowRuntimeMutation<{ run: { id: string } }> | null {
    const session = this.registry.getSession(sessionId);
    if (!session || session.state === "exited") return null;
    const engine = this.ownership(noteKeyFor(session))?.engine ?? (v2ByDefault() ? "v2" : "v1");
    if (shown && shown !== engine) {
      return { ok: false, reason: "conflict", message: "Which review this session gets has changed. Nothing was started. Run it again to see the current one." };
    }
    return this.engineFor(engine)?.shipReview?.(session, requestId) ?? null;
  }

  /** A run's reviewers and Commands, from the engine it is on. */
  runRows(runId: string): WorkflowRunRows {
    return (isWorkflowV2Id(runId) ? this.v2 : this.v1)?.runRows?.(runId) ?? { reviewers: [], checks: [] };
  }

  /** What a V2 run's own page shows, or null for a V1 run and one that is gone. */
  runDetails(runId: string): WorkflowV2RunDetails | null {
    return isWorkflowV2Id(runId) ? this.v2?.runDetails?.(runId) ?? null : null;
  }

  runReplaced(runId: string): boolean {
    return (isWorkflowV2Id(runId) ? this.v2 : this.v1)?.runReplaced?.(runId) ?? false;
  }

  /** Local Inspector review match for a pull request head across engines. */
  async localReview(
    prKey: string,
    head: { headSha: string; baseRefName: string | null },
  ): Promise<WorkflowLocalReviewMatch | "publication_pending" | null> {
    let pending = false;
    for (const engine of this.engines()) {
      if (!engine.localReview) continue;
      const match = await engine.localReview(prKey, head);
      if (match === "publication_pending") {
        pending = true;
      } else if (match !== null) {
        return match;
      }
    }
    return pending ? "publication_pending" : null;
  }

  // ---- by run or pull request ----

  private engineForRun(runId: string): WorkflowEnginePort | null {
    for (const engine of this.engines()) {
      if (engine.runs().some((run) => run.id === runId)) return engine;
    }
    return null;
  }

  runs(filter?: { noteKey?: string; sessionId?: string }): WorkflowRunSummary[] {
    return this.engines().flatMap((engine) => engine.runs(filter));
  }

  submittedSessions(): { sessionId: string; submittedAt: number }[] {
    return this.engines().flatMap((engine) => engine.submittedSessions());
  }

  repeatOffenders(): WorkflowRunRepeatOffender[] {
    return this.engines().flatMap((engine) => engine.repeatOffenders());
  }

  cancel(runId: string, requestId: string): WorkflowRuntimeMutation<WorkflowRunSummary> {
    const owner = this.engineForRun(runId);
    if (owner) return owner.cancel(runId, requestId);
    const v1Result = this.v1.cancel(runId, requestId);
    if (v1Result.ok || v1Result.reason !== "not_found" || !this.v2) return v1Result;
    return this.v2.cancel(runId, requestId);
  }

  /** Record a recovery-move event on the engine that owns `runId`. */
  recordRecoveryMove(runId: string, move: WorkflowJson): void {
    const owner = this.engineForRun(runId);
    owner?.recordRecoveryMove?.(runId, move);
  }

  async mergeGate(prKey: string): Promise<WorkflowGateStanding> {
    const standings = await Promise.all(
      this.engines().map((engine) => engine.mergeGate(prKey)),
    );
    if (standings.includes("pending")) return "pending";
    if (standings.includes("spent")) return "spent";
    return "none";
  }
}
