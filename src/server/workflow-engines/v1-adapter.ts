import { EDITABLE_INTENT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { runIntentCurrency, type SessionIntentRun } from "@shared/intent.ts";
import type { SessionGoal } from "@shared/types.ts";
import {
  workflowEngineOf,
  workflowHasPendingPullRequestAction,
  type WorkflowBinding,
  type WorkflowBindingSummary,
  type WorkflowJson,
  type WorkflowRunSummary,
} from "@shared/workflow.ts";
import { openDb, workflowOwnerEngine } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { pullRequestRefreshProblem } from "../skills/pull-request-policy.ts";
import { versionSupportsWorkflowEvidence, type WorkflowManager } from "../workflows/manager.ts";
import { PullRequestPublicationError } from "../workflows/pull-request-writing.ts";
import { reviewerRowsFor, runChecksFor } from "../workflows/round-rows.ts";
import { WorkflowStore } from "../workflows/store.ts";
import { createWorkflowLibraryStore } from "./catalog.ts";
import {
  decodeV1PinnedBindings,
  encodeV1PinnedBinding,
  v1TransferBinding,
} from "./v1-pinned-binding.ts";
import type {
  ConversationRef,
  DeliveredPromptRef,
  EnsembleExternalWorkflowPort,
  LocalPlanDefinitions,
  LocalPlanValidationStore,
  PinnedBinding,
  WorkflowEnginePort,
  WorkflowFacts,
  WorkflowLaunchTarget,
  WorkflowMovePort,
  WorkflowOwnership,
  WorkflowRunRows,
  WorkflowPullRequestPort,
  WorkflowRuntimeMutation,
} from "./port.ts";

function createV1StoreMovePort(store: WorkflowStore, manager?: WorkflowManager): WorkflowMovePort {
  return {
    pinned: (noteKey): PinnedBinding[] =>
      store.activeBindingsForNote(noteKey).map((binding) =>
        encodeV1PinnedBinding(v1TransferBinding(binding)),
      ),
    unchanged: (noteKey, pinned): boolean => {
      const expected = decodeV1PinnedBindings(pinned);
      if (expected === null) return false;
      return store.runtimeTransferBindingsMatch(noteKey, expected);
    },
    messageInFlight: (noteKey): boolean =>
      Boolean(
        openDb()
          .prepare("SELECT id FROM workflow_deliveries WHERE note_key = ? AND state = 'sending'")
          .get(noteKey),
      ),
    beforeMove: async (noteKey): Promise<void> => {
      await (manager?.runtimeTransferCaptureBoundary?.(noteKey) ?? Promise.resolve());
    },
    move: (from: ConversationRef, to, pinned): (() => void) => {
      if (pinned !== undefined) {
        const expected = decodeV1PinnedBindings(pinned);
        if (expected === null) throw new Error("Pinned workflow ownership changed");
        if (expected.length === 0) return () => {};
        store.transferRuntimeBindings(from.noteKey, from.sessionId, to.id, expected);
        const ids = expected.map((binding) => binding.id);
        return () => manager?.publishRuntimeTransfer(ids);
      }
      if (!manager) return () => {};
      const moved = manager.followResumedConversation(from.sessionId, from.noteKey, to);
      return () => manager.announceBindings(moved);
    },
    abandon: (pinned): void => {
      if (!manager) return;
      const expected = decodeV1PinnedBindings(pinned);
      if (!expected || expected.length === 0) return;
      const matching = expected.filter((item) => {
        const current = store.getBinding(item.id);
        return (
          current?.state === "active"
          && JSON.stringify(v1TransferBinding(current)) === JSON.stringify(item)
        );
      });
      if (matching.length > 0) {
        manager.settleRuntimeTransfer(matching.map((binding) => binding.id));
      }
    },
  };
}

/**
 * Adapts the existing V1 `WorkflowManager` to the engine-neutral `WorkflowEnginePort`.
 * Pure forwarding: adds no new behavior to V1.
 */
export class V1WorkflowEngineAdapter implements WorkflowEnginePort {
  readonly engine = "v1" as const;
  readonly move: WorkflowMovePort;
  readonly pullRequests: WorkflowPullRequestPort;
  readonly externalHandoff: EnsembleExternalWorkflowPort;

  constructor(readonly manager: WorkflowManager) {
    this.move = createV1StoreMovePort(manager.store, manager);

    this.externalHandoff = {
      acceptedExternalReceipt: (bindingId, sourceKey, expectedHeadSha) =>
        this.manager.acceptedExternalReceipt(bindingId, sourceKey, expectedHeadSha),
      skipExternalHandoff: (bindingId, sourceKey) =>
        this.manager.skipExternalHandoff(bindingId, sourceKey),
      ensureExternalBinding: (input) => this.manager.ensureExternalBinding(input),
      submitExternal: (bindingId, input) => this.manager.submitExternal(bindingId, input),
      externalRestoreIssue: (bindingId, session, expectedHeadSha) =>
        this.manager.externalRestoreIssue(bindingId, session, expectedHeadSha),
      version: (workflowId, version) => this.manager.version(workflowId, version),
      externalBindingIssue: (defaults, repoRoot, agents) =>
        this.manager.externalBindingIssue(defaults, repoRoot, agents),
      workflowName: (workflowId) => this.manager.store.getWorkflow(workflowId)?.name ?? null,
    };

    this.pullRequests = {
      read: (session, input) => this.manager.pullRequestWriting.read(session, input),
      createProblem: (session, repoSlot, version) => {
        const handoff = this.manager.pullRequestWriting.currentPublicationHandoff(session, repoSlot);
        return (
          (handoff && this.manager.pullRequestWriting.publicationBaseProblem(handoff))
          ?? pullRequestRefreshProblem(session, handoff ?? null, { kind: "create", version })
        );
      },
      editProblem: async (session, edit) => {
        const checkout = edit.checkout;
        let handoff;
        try {
          handoff = checkout && edit.targetPullRequest
            ? await this.manager.pullRequestWriting.currentEditPublicationHandoff(
              session,
              checkout,
              edit.targetPullRequest,
            )
            : null;
        } catch (error) {
          if (error instanceof PullRequestPublicationError) return error.message;
          throw error;
        }
        return pullRequestRefreshProblem(session, handoff ?? null, {
          kind: "edit",
          digest: edit.writingDigest,
          checkoutKnown: Boolean(checkout),
        });
      },
    };
  }

  /** Expose the cross-engine ownership guard seam so the router can wire it onto V1. */
  setOtherEngineOwnershipCheck(check: (noteKey: string) => boolean): void {
    this.manager.setOtherEngineOwnershipCheck(check);
  }

  /** Verify that the underlying V1 store shares the coordinator's SQLite connection. */
  assertRuntimeTransferConnection(db: unknown): void {
    this.manager.store.assertRuntimeTransferConnection(db as ReturnType<typeof openDb>);
  }

  goalAmendmentBlocked(noteKey: string, bindingIds?: readonly string[]): boolean {
    return this.manager.store.goalAmendmentBlockedByWorkflow(noteKey, bindingIds);
  }

  activeBindingIds(noteKey: string): string[] {
    return this.manager.store.activeBindingsForNote(noteKey).map((binding) => binding.id);
  }

  liveIntentRuns(_sessionId: string, noteKey: string, goal: SessionGoal): SessionIntentRun[] {
    return v1LiveIntentRuns(noteKey, goal, this.manager.store);
  }

  localPlanStore(): LocalPlanValidationStore {
    return this.manager.store;
  }

  runRows(runId: string): WorkflowRunRows {
    return { reviewers: reviewerRowsFor(runId), checks: runChecksFor(runId) };
  }

  runReplaced(runId: string): boolean {
    return this.manager.runEndedReason(runId) === "replaced";
  }

  unboundWrapup(session: Parameters<NonNullable<WorkflowEnginePort["unboundWrapup"]>>[0]) {
    return this.manager.afterWorkUnboundWrapup(session);
  }

  localReview(
    prKey: string,
    head: { headSha: string; baseRefName: string | null },
  ) {
    return this.manager.inspectorLocalReview(prKey, head);
  }

  start(): void {
    this.manager.start();
  }

  stop(): Promise<void> {
    return this.manager.stop();
  }

  hasInFlightWork(): boolean {
    return this.manager.engine.hasInFlightWork();
  }

  facts(workflowId: string): WorkflowFacts | null {
    const workflow = this.manager.store.getWorkflow(workflowId);
    if (!workflow || workflowEngineOf(workflow) !== "v1") return null;
    const version = workflow.currentVersionId
      ? this.manager.store.getWorkflowVersionById(workflow.currentVersionId)
      : null;
    return {
      engine: "v1",
      name: workflow.name,
      versionId: workflow.currentVersionId,
      archived: workflow.archivedAt !== null,
      acceptsEvidence: Boolean(version && versionSupportsWorkflowEvidence(version)),
      opensPullRequest: Boolean(version && workflowHasPendingPullRequestAction(version.graph)),
      needsLiveDelivery: version?.bindingDefaults.deliveryMode === "live",
    };
  }

  launchBlock(workflowId: string, launch?: WorkflowLaunchTarget) {
    return launch
      ? this.manager.dispatchWorkflowBlock(workflowId, launch.agent, launch.repoRoot ?? undefined)
      : this.manager.workflowSelectionBlock(workflowId);
  }

  bind(input: Parameters<WorkflowEnginePort["bind"]>[0]): WorkflowRuntimeMutation<WorkflowBinding> {
    return this.manager.createBinding(input);
  }

  updateBinding(
    id: string,
    input: Parameters<WorkflowEnginePort["updateBinding"]>[1],
  ): WorkflowRuntimeMutation<WorkflowBinding> {
    return this.manager.updateBinding(id, input);
  }

  unbind(id: string): WorkflowRuntimeMutation<WorkflowBinding> {
    return this.manager.archiveBinding(id);
  }

  bindings(): WorkflowBinding[] {
    return this.manager.bindings();
  }

  bindingSummaries(): WorkflowBindingSummary[] {
    return this.manager.bindingSummaries();
  }

  checkout(bindingId: string): string | null {
    return this.manager.bindingCheckout(bindingId);
  }

  ownership(noteKey: string): WorkflowOwnership | null {
    const activeBindings = this.manager.store.activeBindingsForNote(noteKey);
    const activePrimary = activeBindings.find((candidate) => candidate.repoRoot === "") ?? null;
    const binding = activePrimary ?? activeBindings[0] ?? (() => {
      const latest = this.manager.store.latestBindingForNote(noteKey);
      return latest && latest.state !== "archived" ? latest : null;
    })();
    if (!binding || binding.state === "archived") return null;
    const version = this.manager.store.getWorkflowVersionById(binding.workflowVersionId);
    const allActive = binding.state === "active" ? activeBindings : [binding];
    const acceptsEvidence = allActive.some((candidate) => {
      const candidateVersion = candidate.id === binding.id
        ? version
        : this.manager.store.getWorkflowVersionById(candidate.workflowVersionId);
      return Boolean(candidateVersion && versionSupportsWorkflowEvidence(candidateVersion));
    });
    const ownSkillIds = [
      ...new Set(
        allActive.flatMap((candidate) => {
          const candidateVersion = candidate.id === binding.id
            ? version
            : this.manager.store.getWorkflowVersionById(candidate.workflowVersionId);
          return candidateVersion
            ? candidateVersion.graph.nodes.flatMap((node) =>
                node.kind === "session_action" && node.action.requiredSkillId
                  ? [node.action.requiredSkillId]
                  : [],
              )
            : [];
        }),
      ),
    ];
    return {
      engine: "v1",
      bindingId: binding.id,
      workflowId: version?.workflowId ?? binding.workflowVersionId,
      workflowVersionId: binding.workflowVersionId,
      triggerMode: binding.triggerMode,
      state: binding.state,
      acceptsEvidence,
      ownSkillIds,
    };
  }

  planOwner(of: { sessionId: string } | { taskId: string }) {
    return "sessionId" in of
      ? this.manager.planPublicationContext(of.sessionId)
      : this.manager.taskPlanPublicationContext(of.taskId);
  }

  assignmentBlock(workflowId: string | null, session: Parameters<WorkflowEnginePort["assignmentBlock"]>[1]) {
    return this.manager.assignmentWorkflowBlock(workflowId, session);
  }

  claimCompletion(
    sessionId: string,
    claim: Parameters<WorkflowEnginePort["claimCompletion"]>[1],
  ) {
    return this.manager.claimCompletion(sessionId, claim);
  }

  stageEvidence(
    sessionId: string,
    input: Parameters<WorkflowEnginePort["stageEvidence"]>[1],
  ) {
    return this.manager.stageAgentEvidence(sessionId, input);
  }

  async registeredEvidence(
    sessionId: string,
    options?: { view?: "staged" | "registered"; continuationCheck?: boolean },
  ) {
    const view = options?.view ?? "registered";
    if (view === "registered" && options?.continuationCheck) {
      return this.manager.completionEvidence(sessionId);
    }
    return this.manager.stagedEvidenceForSession(sessionId, view);
  }

  ownsLastPrompt(prompt: DeliveredPromptRef): boolean {
    return this.manager.store.deliveredActionOwnsPrompt(
      prompt.runId,
      prompt.sessionId,
      prompt.episodeId,
      prompt.promptedAt,
      prompt.promptRevision,
    );
  }

  reset(noteKey: string, mode: "check" | "apply"): string | null {
    if (mode === "check") return this.manager.workflowResetBlocker(noteKey);
    this.manager.applyWorkflowReset(noteKey);
    return null;
  }

  runs(filter?: { noteKey?: string; sessionId?: string }): WorkflowRunSummary[] {
    const all = this.manager.runs();
    if (!filter) return all;
    return all.filter((run) => {
      if (filter.noteKey !== undefined && filter.sessionId !== undefined) {
        return run.noteKey === filter.noteKey || run.sessionId === filter.sessionId;
      }
      if (filter.noteKey !== undefined) return run.noteKey === filter.noteKey;
      if (filter.sessionId !== undefined) return run.sessionId === filter.sessionId;
      return true;
    });
  }

  submittedSessions(): { sessionId: string; submittedAt: number }[] {
    return this.manager.afterWorkOwedSessions();
  }

  repeatOffenders() {
    return this.manager.repeatOffenderSignals();
  }

  cancel(runId: string, requestId: string): WorkflowRuntimeMutation<WorkflowRunSummary> {
    const result = this.manager.cancel(runId, requestId);
    if (!result.ok) return result;
    const summary = this.manager.store.runSummary(result.value.id);
    if (!summary) {
      return { ok: false, reason: "not_found", message: "No such workflow run" };
    }
    return { ok: true, value: summary, idempotent: result.idempotent };
  }

  recordRecoveryMove(runId: string, move: WorkflowJson): void {
    this.manager.store.appendEvent(runId, "recovery_move", move);
  }

  mergeGate(prKey: string) {
    return this.manager.mergeGate(prKey);
  }
}

/** Construct a V1 engine adapter without requiring callers to import `WorkflowManager`. */
export function createV1WorkflowEngineAdapter(manager: WorkflowManager): WorkflowEnginePort {
  return new V1WorkflowEngineAdapter(manager);
}

/** Standalone V1 prompt-ownership fallback when `TaskManager` runs without a registered router. */
export function v1DeliveredActionOwnsPrompt(prompt: DeliveredPromptRef): boolean {
  return new WorkflowStore().deliveredActionOwnsPrompt(
    prompt.runId,
    prompt.sessionId,
    prompt.episodeId,
    prompt.promptedAt,
    prompt.promptRevision,
  );
}

/** Standalone V1 move seam for `SessionTransferCoordinator` when constructed without a router. */
export function defaultV1MoveSeam(
  legacyManager?: { store: WorkflowStore } & Partial<WorkflowManager>,
): { move: WorkflowMovePort; assertConnection: (db: ReturnType<typeof openDb>) => void } {
  const store = legacyManager?.store ?? new WorkflowStore();
  return {
    move: createV1StoreMovePort(store, legacyManager as WorkflowManager | undefined),
    assertConnection: (db) => store.assertRuntimeTransferConnection(db),
  };
}

/** V1-only live intent runs for `intent/read.ts`, called only when V1 owns the conversation. */
export function v1LiveIntentRuns(
  noteKey: string,
  goal: SessionGoal,
  store: Pick<
    WorkflowStore,
    "activeBindingsForNote" | "activeRunForBinding" | "runSummary" | "listRunIntentAdoptions"
  > = new WorkflowStore(),
): SessionIntentRun[] {
  const flagOn = featureEnabled(EDITABLE_INTENT_FLAG_ID);
  return store.activeBindingsForNote(noteKey).flatMap((binding) => {
    const run = store.activeRunForBinding(binding.id);
    if (!run) return [];
    const summary = store.runSummary(run.id);
    const currency = runIntentCurrency(run, goal);
    return [{
      runId: run.id,
      workflowName: summary?.workflowName ?? "Workflow",
      status: run.status,
      repoRoot: summary?.repoRoot ?? null,
      frozen: run.intentState === "frozen" && !!run.intent,
      intentState: run.intentState ?? "never_frozen",
      ...currency,
      canApply: currency.canApply && flagOn,
      adoptions: store.listRunIntentAdoptions(run.id).length,
      decisions: run.intent?.decisions ?? [],
    }];
  });
}

/**
 * Single DB-backed Goal amendment workflow gate across engines (for callers without a router).
 * V1 delegates to V1's binding/run gate; any other engine reads `workflow_open_runs`.
 */
export function workflowGoalAmendmentBlocked(
  noteKey: string,
  bindingIds?: readonly string[],
): boolean {
  const ownerEngine = workflowOwnerEngine(noteKey);
  if (ownerEngine === "v1") {
    return new WorkflowStore().goalAmendmentBlockedByWorkflow(noteKey, bindingIds);
  }
  if (ownerEngine !== null) {
    return Boolean(
      openDb().prepare("SELECT 1 FROM workflow_open_runs WHERE note_key = ? LIMIT 1").get(noteKey),
    );
  }
  return Boolean(
    bindingIds && bindingIds.length > 0
      && new WorkflowStore().goalAmendmentBlockedByWorkflow(noteKey, bindingIds),
  );
}

/**
 * Active binding ids for relayed Goal amendment capture across engines (for callers without a router).
 */
export function workflowActiveBindingIds(noteKey: string): string[] {
  const ownerEngine = workflowOwnerEngine(noteKey);
  if (ownerEngine === "v1") {
    return new WorkflowStore().activeBindingsForNote(noteKey).map((binding) => binding.id);
  }
  if (ownerEngine !== null) {
    return (
      openDb()
        .prepare("SELECT binding_id FROM workflow_owners WHERE note_key = ? AND state = 'active'")
        .all(noteKey) as Array<{ binding_id: string }>
    ).map((row) => row.binding_id);
  }
  return [];
}

/** DB-backed live intent runs for callers without a router; skips non-V1 owners. */
export function workflowLiveIntentRuns(noteKey: string, goal: SessionGoal): SessionIntentRun[] {
  if (workflowOwnerEngine(noteKey) !== "v1") return [];
  return v1LiveIntentRuns(noteKey, goal);
}

/** DB-backed local plan validation store for a conversation when V1 owns it, else null. */
export function localPlanStoreForConversation(noteKey: string): LocalPlanValidationStore | null {
  return workflowOwnerEngine(noteKey) === "v1" ? new WorkflowStore() : null;
}

/** DB-backed definitions for a local plan's workflow, of either engine, with what ships for both. */
export function localPlanStoreForWorkflow(workflowId: string): LocalPlanDefinitions | null {
  const store = createWorkflowLibraryStore();
  return store.getWorkflow(workflowId) ? store : null;
}
