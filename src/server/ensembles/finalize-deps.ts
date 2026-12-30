import type { AgentType } from "@shared/types.ts";
import { v2DoorClosed } from "@shared/workflow-v2/doors.ts";
import { questionsAwaitingOperator } from "@shared/async-input.ts";
import { paneToken } from "@shared/pane.ts";
import type { Registry } from "../registry.ts";
import type { PauseRelease } from "../pause/release.ts";
import { TaskIdCollisionError, type TaskManager } from "../tasks.ts";
import type { WorkflowEngineRouter } from "../workflow-engines/index.ts";
import type { SdkSupervisor } from "../sdk/supervisor.ts";
import type { PendingTurnManager } from "../pending-turns.ts";
import { injectPrompt, paneAcceptsPrompt, resetToCommit, withPaneLockWait } from "../actions.ts";
import {
  driverClearFor,
  resetSession,
  type PendingTurnResetBoundary,
  type SdkClearer,
} from "../reset.ts";
import { resolveEnsembleRef } from "../git/ensemble-snapshot.ts";
import { run } from "../util/exec.ts";
import { SUBMIT_ENSEMBLE_RESULT_TOOL } from "./submission-tool.ts";
import type { EnsembleFinalizeDeps, EnsembleWorkflowHandoffDeps, FinalizeStepResult, TaskGatewayStatus } from "./engine.ts";
import type { ResolvedWorkflowVersion } from "./manager.ts";
import type { EnsembleJson } from "@shared/ensemble.ts";

/**
 * The production finalization authorities the engine is handed at daemon construction.
 *
 * This is the one place the engine's abstract finalization asks - "make this session exact", "reap
 * this loser", "hand this winner to a Workflow" - become real calls on TaskManager, the Registry,
 * `resetSession`, the pane-injection path, and WorkflowManager. Keeping every effect behind
 * `EnsembleFinalizeDeps` is what lets a finalization test drive the whole state machine against a
 * fake that never touches Git, a real agent, or a real Workflow, and it keeps the engine free of a
 * dependency on any of them.
 *
 * The Workflow slice reaches WorkflowManager's EXTERNAL boundary only (`ensureExternalBinding` /
 * `submitExternal`), never the internal manual methods: the daemon-owned handoff goes through the
 * same active-note conflict, exact-clean capture, and idempotency the manual path uses, and never
 * imports the ensemble store into Workflow code.
 */
export function createFinalizeDeps(deps: {
  registry: Registry;
  tasks: TaskManager;
  workflows: Pick<WorkflowEngineRouter, "externalHandoff">;
  /** Present so an embedded winner's context can be cleared - see `restoreWinner`. */
  sdk?: SdkClearer & Pick<SdkSupervisor, "withIdleCheckout">;
  /** Coordinates pending delivery with the winner reset boundary. */
  pendingTurns?: PendingTurnResetBoundary & Pick<PendingTurnManager, "pauseForInterrupt">;
  /** Thaws a paused winner before its reset types into it. */
  pause?: PauseRelease;
}): EnsembleFinalizeDeps {
  const { registry, tasks } = deps;
  const handoff = (target?: Parameters<WorkflowEngineRouter["externalHandoff"]>[0]) =>
    deps.workflows.externalHandoff(target);

  const workflow: EnsembleWorkflowHandoffDeps = {
    acceptedReceipt: (bindingId, sourceKey, expectedHeadSha) =>
      handoff({ bindingId })?.acceptedExternalReceipt(bindingId, sourceKey, expectedHeadSha) ?? null,
    skipPending(bindingId, sourceKey) {
      const port = handoff(bindingId ? { bindingId } : undefined);
      if (!port) return { ok: false, detail: "Workflow handoff unavailable" };
      const result = port.skipExternalHandoff(bindingId, sourceKey);
      return result.ok ? { ok: true } : { ok: false, detail: result.message };
    },
    ensureBinding({ sessionId, workflowVersionId, sourceId, resultId }) {
      const port = handoff({ workflowVersionId });
      if (!port) return { ok: false, reason: "unavailable", detail: "Workflow handoff unavailable" };
      const result = port.ensureExternalBinding({
        source: { kind: "ensemble", sourceId, resultId },
        workflowVersionId,
        sessionId,
      });
      if (result.ok) return { ok: true, bindingId: result.value.binding.id, created: result.value.created };
      const reason =
        result.reason === "conflict"
          ? "conflict"
          : result.reason === "ineligible_session"
            ? "ineligible"
            : result.reason === "unsupported_mode" || result.reason === "session_unavailable" || result.reason === "not_found"
              ? "unavailable"
              : "other";
      return { ok: false, reason, detail: result.message };
    },
    async submit({ bindingId, winnerSessionId, sourceId, resultId, expectedHeadSha, retryFailedCapture = false }) {
      const port = handoff({ bindingId });
      if (!port) return { ok: false, reason: "unavailable", detail: "Workflow handoff unavailable" };
      const result = await port.submitExternal(bindingId, {
        winnerSessionId,
        source: { kind: "ensemble", sourceId, resultId },
        expectation: { expectedHeadSha, requireCleanWorktree: true },
        retryFailedCapture,
      });
      if (result.ok) return { ok: true, runId: result.value.run.id, submissionId: result.value.submission.id };
      if (result.reason === "stale_capture") return { ok: false, reason: result.reason, detail: result.message };
      const reason =
        result.reason === "artifact_mismatch"
          ? "mismatch"
          : result.reason === "conflict"
            ? "conflict"
            : result.reason === "unsupported_mode" || result.reason === "session_unavailable" || result.reason === "not_found" || result.reason === "inactive_binding"
              ? "unavailable"
              : "other";
      return { ok: false, reason, detail: result.message };
    },
  };

  return {
    async verifyArtifact({ locator, repoPath }) {
      const ref = readRef(locator);
      if (ref === null) return null;
      return resolveEnsembleRef(repoPath, ref);
    },

    async sessionSafeToRebind(sessionId) {
      const session = registry.getSession(sessionId);
      if (!session) return false;
      // The exact safe-idle predicate `TaskManager.assign` re-checks before it rebinds an agent:
      // idle, live hook instrumentation, and no review parked on a human.
      // `questionsAwaitingOperator` also counts a message-mode question.
      if (session.state !== "idle" || !session.instrumented || questionsAwaitingOperator(session) > 0) return false;
      const probe = await paneAcceptsPrompt(session);
      return probe.ok;
    },

    async restoreWinner({ sessionId, snapshotSha, retryBindingId }) {
      const session = registry.getSession(sessionId);
      if (!session) return { ok: false, detail: "the winner session is gone" };
      if (retryBindingId) {
        // Promotion already reconciled this conversation. A second session reset would
        // delete the Workflow claim along with the very submission we must resume.
        const runtime = session.runtime;
        const pane = paneToken(session);
        const restore = () => withPaneLockWait<FinalizeStepResult>(session, async (owner) => {
          const current = registry.getSession(sessionId);
          if (!current || current.runtime !== runtime || paneToken(current) !== pane) {
            return { ok: false, detail: "Reconnect the winning pane and retry, or skip the workflow handoff." };
          }
          const checkout = current.cwd;
          const restored = await resetToCommit(current, snapshotSha, false, undefined, owner, undefined, () => {
            const winner = registry.getSession(sessionId);
            if (!winner || winner.cwd !== checkout || winner.runtime !== runtime || paneToken(winner) !== pane) {
              return "Reconnect the winning pane in its original checkout before retrying.";
            }
            const port = handoff({ bindingId: retryBindingId });
            if (!port) return "Workflow handoff unavailable.";
            return port.externalRestoreIssue(retryBindingId, winner, snapshotSha);
          });
          return restored.ok ? { ok: true } : { ok: false, detail: restored.error ?? "Checkout restore failed." };
        });
        if (runtime !== "sdk") return restore();
        if (!deps.sdk) return { ok: false, detail: "Reconnect the winning SDK session before retrying." };
        // Keep the queue and session grants. Stop its drain while the supervisor
        // serializes the Git write with all SDK sends, including direct prompts.
        const resume = deps.pendingTurns?.pauseForInterrupt(sessionId);
        try {
          return await deps.sdk.withIdleCheckout(sessionId, restore);
        } catch (error) {
          return { ok: false, detail: error instanceof Error ? error.message : "Checkout restore failed." };
        } finally {
          resume?.();
        }
      }
      // Through `resetSession`, so every registered session-scoped family (queue, drafts, message
      // log, observed effort, work episode) is cleared once, and through
      // `resetToCommit` for the git half so the branch is reset to the exact snapshot and kept.
      const result = await resetSession(
        registry,
        session,
        true,
        (s, clear, lockOwner, driverClear) =>
          resetToCommit(s, snapshotSha, clear, undefined, lockOwner, driverClear),
        driverClearFor(deps.sdk),
        deps.pendingTurns,
        deps.pause,
      );
      if (!result.ok) {
        return { ok: false, detail: result.error ?? "the winner reset failed" };
      }
      return result.cleared && result.workIdentityReady
        ? { ok: true }
        : {
            ok: false,
            detail: "the winner context was not cleared/rebound yet; retry",
          };
    },

    async worktreeHead({ worktreePath }) {
      const head = await run("git", ["-C", worktreePath, "rev-parse", "HEAD"]);
      const status = await run("git", ["-C", worktreePath, "status", "--porcelain"]);
      return {
        headSha: head.code === 0 && /^[0-9a-f]{40}$/.test(head.stdout.trim()) ? head.stdout.trim() : null,
        clean: status.code === 0 && status.stdout.trim() === "",
      };
    },

    async deliverContinuation({ sessionId, text }) {
      const session = registry.getSession(sessionId);
      if (!session) {
        return {
          ok: false,
          retryable: true,
          detail: "the winner session is gone",
        };
      }
      const r = await injectPrompt(session, text, undefined, () => registry.promptResourceBlockerForSession(session.id));
      return r.ok
        ? { ok: true }
        : {
            ok: false,
            retryable: r.pasted === false,
            detail: r.error ?? "the continuation could not be delivered",
          };
    },

    async materializeReplacement(request) {
      try {
        // Idempotent on the preallocated id: a matching retry returns the existing Task, a mismatch
        // throws. So a lost response or a restart reconciles to the SAME Task rather than a second.
        tasks.create(
          {
            repoRoot: request.repoRoot,
            intent: request.intent,
            title: request.title,
            kind: "ship",
            agent: request.agent,
            model: request.model ?? undefined,
            effort: request.effort ?? undefined,
            workflowId: null,
            backlog: true,
          },
          { id: request.taskId },
          undefined,
          undefined,
          // The selected result continues the run's work, so it keeps the run's work unit.
          { inherit: request.workUnitFrom },
          false,
          request.workStreamSource,
        );
      } catch (err) {
        if (err instanceof TaskIdCollisionError) {
          return { ok: false, detail: "the replacement task id collides with a different task" };
        }
        return { ok: false, detail: err instanceof Error ? err.message : String(err) };
      }
      const existing = registry.getTask(request.taskId);
      // Only dispatch a Task still in backlog: a resume may find it already dispatched, and
      // dispatching twice would provision a second worktree.
      if (existing && existing.status === "backlog") {
        const outcome = await tasks.dispatch(request.taskId, {
          baseSha: request.snapshotSha,
          missionMcp: { tools: [SUBMIT_ENSEMBLE_RESULT_TOOL] },
          // No pause override: the engine already waits out the operator's launch hold before this
          // step, and a hold that began since is refused here, which parks finalization until it lifts.
        });
        // A refusal for the launch hold is said as one, so the engine waits it out (and re-drives
        // this step) rather than reading it as a failed replacement.
        if (!outcome.ok) return { ok: false, detail: outcome.error, ...(outcome.launchHeld ? { launchHeld: true as const } : {}) };
      }
      return { ok: true };
    },

    replacementStatus(taskId) {
      const task = registry.getTask(taskId);
      if (!task) return { status: null, sessionId: null, worktreePath: null };
      return {
        status: (task.status as TaskGatewayStatus) ?? null,
        sessionId: task.sessionId ?? null,
        worktreePath: task.worktreePath ?? null,
      };
    },

    workflow,
  };
}

function readRef(locator: EnsembleJson): string | null {
  if (locator && typeof locator === "object" && !Array.isArray(locator) && typeof locator.ref === "string") {
    return locator.ref;
  }
  return null;
}

/** A V2 workflow can't take an ensemble's winner yet, and says so instead of looking unknown. */
function closedToEnsembles(
  workflows: Pick<WorkflowEngineRouter, "facts">, workflowId: string, version: number,
): ResolvedWorkflowVersion | null {
  const facts = workflows.facts(workflowId);
  const unsupportedReason = facts?.engine === "v2" ? v2DoorClosed("ensemble") : null;
  return facts?.versionId && unsupportedReason ? {
    workflowId, workflowVersionId: facts.versionId, workflowVersion: version, workflowName: facts.name, triggerMode: "foreman_complete",
    deliveryMode: facts.needsLiveDelivery ? "live" : "preview", maxRepairRounds: 0, completionPolicy: "none", supported: false, unsupportedReason,
  } : null;
}

/** Resolve the immutable pin and check each possible winner before dispatch. */
export function resolveEnsembleWorkflowVersion(
  workflows: Pick<WorkflowEngineRouter, "externalHandoff" | "facts">,
  workflowId: string,
  version: number,
  repoRoot: string,
  agents: AgentType[],
): ResolvedWorkflowVersion | null {
  const handoff = workflows.externalHandoff(workflowId);
  if (!handoff) return closedToEnsembles(workflows, workflowId, version);
  const v = handoff.version(workflowId, version);
  if (!v) return null;
  const { triggerMode, deliveryMode, maxRepairRounds } = v.bindingDefaults;
  const unsupportedReason = handoff.externalBindingIssue(v.bindingDefaults, repoRoot, agents);
  return {
    workflowId,
    workflowVersionId: v.id,
    workflowVersion: v.version,
    workflowName: handoff.workflowName(workflowId) ?? workflowId,
    triggerMode,
    deliveryMode,
    maxRepairRounds,
    completionPolicy: v.completionPolicy.kind,
    supported: unsupportedReason === null,
    unsupportedReason,
  };
}
