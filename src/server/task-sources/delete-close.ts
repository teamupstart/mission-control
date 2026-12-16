import type { DeleteTaskWithSourceClose } from "@shared/protocol.ts";
import {
  TASK_SOURCE_KIND_INFO,
  type DeleteCloseActionInput,
  type DeleteCloseActionResult,
  type DeleteCloseCommentInput,
  type DeleteClosePreflightResult,
  type GithubDeleteCloseReason,
  type ProviderDeleteCloseInspection,
  type TaskSourceCloseInspection,
  type TaskSourceCloseRecovery,
  type TaskSourceCloseStepState,
  type TaskSourceInstance,
  type TaskSourceRef,
  type WritebackContext,
  type WritebackResult,
} from "@shared/task-source.ts";
import type { Task } from "@shared/types.ts";
import {
  deleteCloseSummaryOf,
  deleteTaskSourceDeleteClose,
  getCompletedTaskSourceDeleteClose,
  getTaskSourceDeleteClose,
  pruneCompletedTaskSourceDeleteCloses,
  recordTaskSourceSeen,
  upsertTaskSourceDeleteClose,
  type TaskSourceDeleteCloseRow,
} from "../db.ts";
import type { Registry } from "../registry.ts";
import type { TaskManager } from "../tasks.ts";
import { getTaskSourcesConfig } from "./config.ts";
import { sanitizeProviderDiagnostic } from "./diagnostic.ts";
import {
  canCloseOnDelete,
  closeDeleteItemWith,
  commentDeleteCloseWith,
  deleteCloseOrderOf,
  inspectDeleteCloseWith,
  preflightDeleteCloseWith,
} from "./index.ts";

// The fourth chokepoint on the task-source paths, beside `ingest.ts` (inbound), `push.ts`
// (new item outward), and `writeback.ts` (automatic lifecycle writeback).
//
// This module owns one-time, operator-authorized closing/resolving of a linked source item
// when deleting a backlog task. Its invariants:
//
//  1. Independent of source-wide automatic writeback switches: the operator's explicit
//     selection for THIS task authorizes this one-time write without changing `inst.writeback`.
//  2. Never loses the local task on upstream failure or unknown outcome: local deletion runs
//     only after upstream steps settle, and every completed step is checkpointed in SQLite.
//  3. Retries skip already-completed steps so comments are never duplicated and closed items
//     are never closed twice.
//  4. Unknown outcomes are never auto-retried and surface explicit recovery actions.
//  5. Completed receipts (with `reason_text` scrubbed) stay bounded in SQLite so repeated
//     HTTP deliveries with the same `(taskId, operationKey)` replay idempotently without
//     calling the provider again.
//  6. `recordTaskSourceSeen` runs before local deletion so deleted tasks are never re-imported.

export interface DeleteCloseDeps {
  sources?: () => TaskSourceInstance[];
  inspect?: (
    inst: TaskSourceInstance,
    ref: TaskSourceRef,
    ctx: WritebackContext,
    opts?: { localOnly?: boolean },
  ) => Promise<ProviderDeleteCloseInspection>;
  preflight?: (
    inst: TaskSourceInstance,
    input: DeleteCloseActionInput,
    ctx: WritebackContext,
  ) => Promise<DeleteClosePreflightResult>;
  comment?: (
    inst: TaskSourceInstance,
    input: DeleteCloseCommentInput,
    ctx: WritebackContext,
  ) => Promise<WritebackResult>;
  close?: (
    inst: TaskSourceInstance,
    input: DeleteCloseActionInput,
    ctx: WritebackContext,
  ) => Promise<DeleteCloseActionResult>;
  remember?: (sourceId: string, externalId: string, url: string | null) => void;
  now?: () => number;
  log?: (msg: string) => void;
}

export type DeleteWithSourceCloseOutcome =
  | {
      ok: true;
      deleted: true;
      idempotentReplay: boolean;
      alreadyClosed: boolean;
      commentPosted: boolean;
      detail: string | null;
    }
  | {
      ok: false;
      kind: "disabled" | "not_found" | "conflict" | "unsupported" | "upstream" | "unknown-outcome";
      error: string;
      recovery: TaskSourceCloseRecovery | null;
    };

/** Per-process concurrency guard: one interactive source close in flight per task id. */
const inFlight = new Set<string>();

/** True while an interactive close-on-delete request is actively running for `taskId`. */
export function isTaskSourceCloseInFlight(taskId: string): boolean {
  return inFlight.has(taskId);
}

/** True when `taskId` has a non-completed source-close recovery ledger row (so turning the preview flag off never strands it). */
export function hasPendingTaskSourceCloseRecovery(taskId: string): boolean {
  const row = getTaskSourceDeleteClose(taskId);
  return row !== null && row.status !== "completed";
}

/** True when `taskId` has any source-close ledger row (pending recovery OR completed replay receipt). */
export function hasAnyTaskSourceCloseRecord(taskId: string): boolean {
  return getTaskSourceDeleteClose(taskId) !== null;
}

function checkpointRevisionOf(
  row: Pick<TaskSourceDeleteCloseRow, "operationKey" | "attempts" | "updatedAt" | "closeState" | "commentState">,
): string {
  return `${row.operationKey}:${row.attempts}:${row.updatedAt}:${row.closeState}:${row.commentState}`;
}

function recoveryOf(row: TaskSourceDeleteCloseRow | null): TaskSourceCloseRecovery | null {
  if (!row || row.status === "completed") return null;
  const checkpointRevision = checkpointRevisionOf(row);
  if (row.status === "in_progress") {
    if (inFlight.has(row.taskId)) return null;
    const unknown = row.closeState === "unknown" || row.commentState === "unknown";
    return {
      operationKey: row.operationKey,
      status: unknown ? "unknown" : "failed",
      destinationLabel: row.destinationLabel,
      externalId: row.externalId,
      externalUrl: row.externalUrl,
      providerKind: row.providerKind,
      closeTarget: row.closeTarget,
      jiraTransitionId: row.jiraTransitionId,
      reasonText: row.reasonText,
      commentState: row.commentState,
      closeState: row.closeState,
      lastError:
        row.lastError ??
        (unknown
          ? "The previous source-close attempt was interrupted while contacting the provider - check upstream before retrying."
          : "The previous source-close attempt was interrupted before finishing. Retry to complete the remaining step."),
      lastDetail: row.lastDetail,
      attempts: row.attempts,
      updatedAt: row.updatedAt,
      checkpointRevision,
    };
  }
  return {
    operationKey: row.operationKey,
    status: row.status,
    destinationLabel: row.destinationLabel,
    externalId: row.externalId,
    externalUrl: row.externalUrl,
    providerKind: row.providerKind,
    closeTarget: row.closeTarget,
    jiraTransitionId: row.jiraTransitionId,
    reasonText: row.reasonText,
    commentState: row.commentState,
    closeState: row.closeState,
    lastError: row.lastError,
    lastDetail: row.lastDetail,
    attempts: row.attempts,
    updatedAt: row.updatedAt,
    checkpointRevision,
  };
}

function syncTaskRecovery(registry: Registry, taskId: string, row: TaskSourceDeleteCloseRow | null): void {
  const live = registry.getTask(taskId);
  if (!live || live.status !== "backlog") return;
  const summary = row ? deleteCloseSummaryOf(row) : null;
  registry.upsertTask({
    ...live,
    sourceClose: summary,
  });
}

function defaultDestinationLabel(inst: TaskSourceInstance, ref: TaskSourceRef): string {
  const provider = TASK_SOURCE_KIND_INFO[inst.kind]?.label ?? inst.kind;
  return `${provider} ${ref.externalId}`;
}

/**
 * Inspect whether a source-linked backlog task can be closed upstream and gather any
 * provider-native options (such as live Jira transitions) plus prior recovery state.
 */
export async function inspectTaskSourceClose(
  task: Task,
  deps: DeleteCloseDeps = {},
  opts?: { localOnly?: boolean },
): Promise<TaskSourceCloseInspection> {
  const ref = task.source!;
  const sources = deps.sources ?? (() => getTaskSourcesConfig().sources);
  const inspect = deps.inspect ?? inspectDeleteCloseWith;
  const recovery = recoveryOf(getTaskSourceDeleteClose(task.id));
  const inst = sources().find((s) => s.id === ref.sourceId);

  if (!inst) {
    return {
      taskId: task.id,
      taskTitle: task.title,
      sourceId: ref.sourceId,
      externalId: ref.externalId,
      externalUrl: ref.url,
      sourceLabel: null,
      providerKind: null,
      providerLabel: null,
      destinationLabel: ref.externalId,
      supported: false,
      reasonCode: "source_missing",
      unsupportedReason:
        "The task source that imported this item is no longer configured, so Mission Control cannot close it upstream. You can still delete the local backlog task.",
      autoWritebackResolveEnabled: false,
      recovery,
    };
  }

  const providerInfo = TASK_SOURCE_KIND_INFO[inst.kind];
  const providerLabel = providerInfo?.label ?? inst.kind;
  const sourceLabel = inst.label || providerLabel;
  const ctx: WritebackContext = {
    sourceId: inst.id,
    repoRoot: inst.repoRoot,
    signal: new AbortController().signal,
  };
  const provider = await inspect(inst, ref, ctx, opts);
  return {
    ...provider,
    taskId: task.id,
    taskTitle: task.title,
    sourceId: ref.sourceId,
    externalId: ref.externalId,
    externalUrl: ref.url,
    sourceLabel,
    providerKind: inst.kind,
    providerLabel,
    autoWritebackResolveEnabled: inst.writeback.resolve,
    recovery,
  };
}

/**
 * Dismiss an incomplete delete-close recovery record and keep the backlog task intact.
 * Clears `Task.sourceClose` so the card returns to normal backlog posture. Refuses dismissal
 * with a conflict while an interactive close or retry for the same task is in flight.
 */
export function dismissTaskSourceCloseRecovery(
  taskId: string,
  registry: Registry,
  expectedRecoveryRevision?: string,
):
  | { ok: true; dismissed: boolean }
  | { ok: false; conflict: true; error: string; recovery?: TaskSourceCloseRecovery | null } {
  if (inFlight.has(taskId)) {
    return {
      ok: false,
      conflict: true,
      error: "a source close for this task is currently in progress - wait for it to finish",
      recovery: null,
    };
  }
  const existing = getTaskSourceDeleteClose(taskId);
  if (existing && existing.status !== "completed") {
    const currentRevision = checkpointRevisionOf(existing);
    if (!expectedRecoveryRevision || expectedRecoveryRevision !== currentRevision) {
      return {
        ok: false,
        conflict: true,
        error:
          "This task's source-close recovery state changed - review the latest status before keeping the task",
        recovery: recoveryOf(existing),
      };
    }
  }
  const dismissed = deleteTaskSourceDeleteClose(taskId);
  syncTaskRecovery(registry, taskId, null);
  return { ok: true, dismissed };
}

/**
 * Operator-authorized one-time close/resolve of a linked source item followed by local
 * backlog deletion. Checkpoints every step in SQLite so failures and unknown network
 * outcomes never lose the local task or duplicate comments on retry.
 */
export async function deleteTaskWithSourceClose(
  taskId: string,
  input: Omit<DeleteTaskWithSourceClose, "recoveryAction"> & {
    recoveryAction?: DeleteTaskWithSourceClose["recoveryAction"];
  },
  tasks: TaskManager,
  registry: Registry,
  deps: DeleteCloseDeps = {},
  opts?: { requireExistingRecovery?: boolean },
): Promise<DeleteWithSourceCloseOutcome> {
  const sources = deps.sources ?? (() => getTaskSourcesConfig().sources);
  const preflight = deps.preflight ?? preflightDeleteCloseWith;
  const comment = deps.comment ?? commentDeleteCloseWith;
  const close = deps.close ?? closeDeleteItemWith;
  const remember = deps.remember ?? recordTaskSourceSeen;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.log(`[task-source] ${m}`));

  // 0. Idempotent replay for an operation that already completed and deleted the local task.
  //    Checked before `requireExistingRecovery` so retries of a lost completion reply still
  //    replay cleanly even if the preview flag was turned off right afterward.
  const completed = getCompletedTaskSourceDeleteClose(taskId, input.operationKey);
  if (completed) {
    return {
      ok: true,
      deleted: true,
      idempotentReplay: true,
      alreadyClosed: completed.closeState === "already-closed",
      commentPosted: completed.commentState === "done",
      detail: completed.lastDetail,
    };
  }

  // 1. Live task checks BEFORE any external write.
  const task = tasks.get(taskId);
  if (!task) {
    if (opts?.requireExistingRecovery) {
      return { ok: false, kind: "disabled", error: "This feature is disabled.", recovery: null };
    }
    return { ok: false, kind: "not_found", error: "no such task", recovery: null };
  }
  if (task.status !== "backlog") {
    return {
      ok: false,
      kind: "conflict",
      error: `task is ${task.status}, not in the backlog`,
      recovery: null,
    };
  }
  if (!task.source) {
    return {
      ok: false,
      kind: "conflict",
      error: "this task is not linked to a task source",
      recovery: null,
    };
  }

  // 2. Source & provider capability checks.
  const ref = task.source;
  const existing = getTaskSourceDeleteClose(taskId);
  if (opts?.requireExistingRecovery && (!existing || existing.status === "completed")) {
    return { ok: false, kind: "disabled", error: "This feature is disabled.", recovery: null };
  }
  const inst = sources().find((s) => s.id === ref.sourceId);
  if (!inst) {
    return {
      ok: false,
      kind: "unsupported",
      error:
        "The task source that imported this item is no longer configured, so Mission Control cannot close it upstream. You can still delete the local backlog task.",
      recovery: recoveryOf(existing),
    };
  }
  if (!canCloseOnDelete(inst)) {
    const label = TASK_SOURCE_KIND_INFO[inst.kind]?.label ?? inst.kind;
    return {
      ok: false,
      kind: "unsupported",
      error: `${label} sources do not support closing upstream items from Mission Control. You can still delete the local backlog task.`,
      recovery: recoveryOf(existing),
    };
  }
  const order = deleteCloseOrderOf(inst)!;

  // 3. Concurrency guard so double-clicks, parallel requests, or an ordinary task removal
  //    holding the cleanup reservation cannot race upstream writes.
  if (inFlight.has(taskId)) {
    return {
      ok: false,
      kind: "conflict",
      error: "a source close for this task is already in progress",
      recovery: recoveryOf(existing),
    };
  }
  if (typeof tasks.taskCleanupIsReserved === "function" && tasks.taskCleanupIsReserved(taskId)) {
    return {
      ok: false,
      kind: "conflict",
      error: "this task is currently being removed or cleaned up - wait for it to finish",
      recovery: recoveryOf(existing),
    };
  }
  if (typeof tasks.taskIsBeingAssigned === "function" && tasks.taskIsBeingAssigned(taskId)) {
    return {
      ok: false,
      kind: "conflict",
      error: "this task is currently being assigned to an agent - wait for it to finish",
      recovery: recoveryOf(existing),
    };
  }
  inFlight.add(taskId);

  try {
    const freshExisting = getTaskSourceDeleteClose(taskId);
    const prior = freshExisting && freshExisting.status !== "completed" ? freshExisting : null;
    if (opts?.requireExistingRecovery && !prior) {
      return { ok: false, kind: "disabled", error: "This feature is disabled.", recovery: null };
    }

    const recoveryAction = input.recoveryAction ?? "default";

    // Only accept explicit skip/retry overrides when the corresponding prior step actually
    // ended in an unknown outcome. Conversely, a plain `"default"` request must NEVER silently
    // re-run an `"unknown"` step (e.g. a retried browser POST after a lost HTTP 504 reply):
    // return the stored unknown outcome without touching the provider until the operator
    // explicitly picks `retry-unknown`, `skip-close`, or `skip-comment`.
    if (recoveryAction === "skip-close" && prior?.closeState !== "unknown") {
      return {
        ok: false,
        kind: "conflict",
        error: "skip-close is only allowed when a previous upstream close attempt had an unknown outcome.",
        recovery: recoveryOf(prior),
      };
    }
    if (recoveryAction === "skip-comment" && prior?.commentState !== "unknown") {
      return {
        ok: false,
        kind: "conflict",
        error: "skip-comment is only allowed when a previous closing comment attempt had an unknown outcome.",
        recovery: recoveryOf(prior),
      };
    }
    if (
      recoveryAction === "retry-unknown" &&
      prior?.closeState !== "unknown" &&
      prior?.commentState !== "unknown"
    ) {
      return {
        ok: false,
        kind: "conflict",
        error: "retry-unknown is only allowed when a previous upstream step had an unknown outcome.",
        recovery: recoveryOf(prior),
      };
    }
    // Bind explicit unknown-outcome confirmations to the exact checkpoint the operator checked,
    // so a stale window cannot settle or retry a newer attempt that changed the reason or target.
    if (
      recoveryAction === "skip-close" ||
      recoveryAction === "skip-comment" ||
      recoveryAction === "retry-unknown"
    ) {
      const expectedRevision = checkpointRevisionOf(prior!);
      const suppliedRevision = input.recoveryRevision?.trim() ?? "";
      if (!suppliedRevision || suppliedRevision !== expectedRevision) {
        return {
          ok: false,
          kind: "conflict",
          error:
            "The recovery checkpoint changed in another window or attempt - check the latest upstream state before confirming.",
          recovery: recoveryOf(prior),
        };
      }
    }
    if (
      recoveryAction === "default" &&
      prior &&
      (prior.closeState === "unknown" || prior.commentState === "unknown")
    ) {
      const normalized = recoveryOf(prior);
      return {
        ok: false,
        kind: "unknown-outcome",
        error:
          normalized?.lastError ??
          "The previous upstream attempt had an unknown outcome - check upstream first, then choose an explicit recovery action.",
        recovery: normalized,
      };
    }

    const rawReason = input.reason !== undefined ? input.reason.trim() : (prior?.reasonText ?? "").trim();

    let commentState: TaskSourceCloseStepState;
    if (prior?.commentState === "done") {
      commentState = "done";
    } else if (recoveryAction === "skip-comment") {
      // Operator verified the comment already landed upstream: record it as `done` (retaining
      // `reasonText` until completion) so a later transition failure cannot re-post it.
      commentState = "done";
    } else if (rawReason.length > 0) {
      commentState = "pending";
    } else {
      commentState = "skipped";
    }

    let closeState: TaskSourceCloseStepState;
    if (prior?.closeState === "done") {
      closeState = "done";
    } else if (prior?.closeState === "already-closed") {
      closeState = "already-closed";
    } else if (recoveryAction === "skip-close") {
      closeState = "done";
    } else {
      closeState = "pending";
    }

    const reasonText =
      commentState === "done"
        ? prior?.reasonText ?? null
        : commentState === "skipped"
          ? null
          : rawReason;

    let closeTarget: string;
    let jiraTransitionId: string | null = null;
    if (order === "close-first") {
      const ghReason: GithubDeleteCloseReason =
        input.githubCloseReason ??
        (prior?.closeTarget === "completed" ? "completed" : "not-planned");
      closeTarget = ghReason;
    } else if (input.confirmAlreadyClosed && !input.jiraTransitionId?.trim() && !input.jiraTargetStatus?.trim()) {
      // Explicit already-closed confirmation clears any stale prior transition id/target so
      // preflight confirms the current done status instead of trying an obsolete transition.
      closeTarget = "";
      jiraTransitionId = null;
    } else {
      closeTarget = input.jiraTargetStatus?.trim() || prior?.closeTarget || "";
      jiraTransitionId =
        input.jiraTransitionId?.trim() ||
        (input.jiraTargetStatus?.trim() ? null : prior?.jiraTransitionId ?? null);
    }

    const destinationLabel = prior?.destinationLabel || defaultDestinationLabel(inst, ref);
    const attempts = (prior?.attempts ?? 0) + 1;
    let lastDetail: string | null = prior?.lastDetail ?? null;

    const persist = (
      status: TaskSourceDeleteCloseRow["status"],
      lastError: string | null,
      detail: string | null = lastDetail,
      scrubReason = false,
    ): TaskSourceDeleteCloseRow => {
      const safeError = lastError === null ? null : sanitizeProviderDiagnostic(lastError);
      const safeDetail = detail === null ? null : sanitizeProviderDiagnostic(detail);
      const saved = upsertTaskSourceDeleteClose(
        {
          taskId,
          sourceId: inst.id,
          externalId: ref.externalId,
          externalUrl: ref.url,
          providerKind: inst.kind,
          destinationLabel,
          operationKey: input.operationKey,
          reasonText: scrubReason ? null : reasonText,
          closeTarget,
          jiraTransitionId,
          commentState,
          closeState,
          status,
          lastError: safeError,
          lastDetail: safeDetail,
          attempts,
        },
        now(),
      );
      if (status !== "completed") syncTaskRecovery(registry, taskId, saved);
      return saved;
    };

    const restoreBeforeFirstWrite = (): void => {
      if (prior) {
        upsertTaskSourceDeleteClose(
          {
            taskId: prior.taskId,
            sourceId: prior.sourceId,
            externalId: prior.externalId,
            externalUrl: prior.externalUrl,
            providerKind: prior.providerKind,
            destinationLabel: prior.destinationLabel,
            operationKey: prior.operationKey,
            reasonText: prior.reasonText,
            closeTarget: prior.closeTarget,
            jiraTransitionId: prior.jiraTransitionId,
            commentState: prior.commentState,
            closeState: prior.closeState,
            status: prior.status,
            lastError: prior.lastError,
            lastDetail: prior.lastDetail,
            attempts: prior.attempts,
          },
          prior.updatedAt,
        );
        syncTaskRecovery(registry, taskId, prior);
      } else {
        deleteTaskSourceDeleteClose(taskId);
        syncTaskRecovery(registry, taskId, null);
      }
    };

    // Hold the task out of autopilot immediately before awaiting any provider call.
    persist("in_progress", null, lastDetail);

    const ctx: WritebackContext = {
      sourceId: inst.id,
      repoRoot: inst.repoRoot,
      signal: new AbortController().signal,
    };

    const actionInput = (): DeleteCloseActionInput => ({
      ref,
      ...(order === "close-first"
        ? { githubCloseReason: (closeTarget === "completed" ? "completed" : "not-planned") as GithubDeleteCloseReason }
        : {
            jiraTransitionId,
            jiraTargetStatus: closeTarget || null,
            confirmAlreadyClosed: input.confirmAlreadyClosed,
          }),
    });

    const runCommentStep = async (
      stepOpts?: { beforeClose?: boolean },
    ): Promise<DeleteWithSourceCloseOutcome | null> => {
      if (commentState !== "pending" || !reasonText) return null;
      // Durable pre-write checkpoint: if the daemon stops while the comment request is in
      // flight, restart reconciliation restores `commentState: "unknown"` so a retry never
      // silently posts a duplicate comment.
      commentState = "unknown";
      persist("in_progress", null, lastDetail);
      let commentRes: WritebackResult;
      try {
        commentRes = await comment(
          inst,
          { ref, reason: reasonText, ...(stepOpts?.beforeClose ? { beforeClose: true } : {}) },
          ctx,
        );
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        commentState = "unknown";
        const row = persist(
          "unknown",
          `posting the closing reason failed unexpectedly (${why}) - the comment may have landed; check upstream before retrying`,
        );
        return { ok: false, kind: "unknown-outcome", error: row.lastError!, recovery: recoveryOf(row) };
      }
      if (commentRes.outcomeUnknown) {
        commentState = "unknown";
        const row = persist(
          "unknown",
          commentRes.error ?? "posting the closing reason did not report back - check upstream before retrying",
        );
        return { ok: false, kind: "unknown-outcome", error: row.lastError!, recovery: recoveryOf(row) };
      }
      if (commentRes.error) {
        commentState = "failed";
        const row = persist("failed", commentRes.error);
        return { ok: false, kind: "upstream", error: row.lastError!, recovery: recoveryOf(row) };
      }
      commentState = "done";
      lastDetail = [lastDetail, commentRes.detail ?? "commented"].filter(Boolean).join("; ");
      persist("in_progress", null, lastDetail);
      return null;
    };

    const runCloseStep = async (): Promise<DeleteWithSourceCloseOutcome | null> => {
      if (closeState !== "pending") return null;
      // Durable pre-write checkpoint: if the daemon stops while the close/transition request
      // is in flight, restart reconciliation restores `closeState: "unknown"` rather than
      // blindly re-running a mutation that may have landed.
      closeState = "unknown";
      persist("in_progress", null, lastDetail);
      let closeRes: DeleteCloseActionResult;
      try {
        closeRes = await close(inst, actionInput(), ctx);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        closeState = "unknown";
        const row = persist(
          "unknown",
          `closing the item failed unexpectedly (${why}) - it may already be closed; check upstream before retrying`,
        );
        return { ok: false, kind: "unknown-outcome", error: row.lastError!, recovery: recoveryOf(row) };
      }
      if (closeRes.outcomeUnknown) {
        closeState = "unknown";
        const row = persist(
          "unknown",
          closeRes.error ?? "closing the item did not report back - check upstream before retrying",
        );
        return { ok: false, kind: "unknown-outcome", error: row.lastError!, recovery: recoveryOf(row) };
      }
      if (closeRes.error) {
        closeState = "failed";
        const row = persist("failed", closeRes.error);
        return { ok: false, kind: "upstream", error: row.lastError!, recovery: recoveryOf(row) };
      }
      if (closeRes.alreadyClosed) {
        closeState = "already-closed";
        lastDetail = [lastDetail, closeRes.detail ?? "already closed"].filter(Boolean).join("; ");
      } else {
        closeState = "done";
        lastDetail = [lastDetail, closeRes.detail ?? "closed"].filter(Boolean).join("; ");
      }
      persist("in_progress", null, lastDetail);
      return null;
    };

    // 4. Run upstream steps in provider-safe order.
    if (order === "close-first") {
      const closedFail = await runCloseStep();
      if (closedFail) return closedFail;
      const commentFail = await runCommentStep();
      if (commentFail) return commentFail;
    } else {
      // Comment-first (Jira): validate target & already-closed state READ-ONLY before posting
      // any comment, so invalid transitions, 404s, read-403s, or already-closed issues never
      // leave an orphan comment. Also re-verify a prior `already-closed` observation on every
      // retry (even if the reason already posted or was absent) against the original accepted
      // closure target, so an issue reopened upstream is never silently deleted locally.
      if (closeState === "already-closed") {
        let recheck: DeleteClosePreflightResult;
        try {
          recheck = await preflight(
            inst,
            {
              ref,
              jiraTransitionId: null,
              jiraTargetStatus: prior?.closeTarget || null,
              confirmAlreadyClosed: true,
            },
            ctx,
          );
        } catch (err) {
          const why = err instanceof Error ? err.message : String(err);
          const row = persist("failed", `could not re-verify ${ref.externalId} before retrying: ${why}`);
          return { ok: false, kind: "upstream", error: row.lastError!, recovery: recoveryOf(row) };
        }
        if (!recheck.ok) {
          if (recheck.readFailed) {
            // Preserve `closeState = "already-closed"` when Jira could not be read; only clear
            // the checkpoint once a successful read confirms the issue is open again.
            const row = persist(
              "failed",
              `Could not re-verify ${ref.externalId} upstream (${recheck.error}). Try again once Jira is reachable.`,
            );
            return { ok: false, kind: "upstream", error: row.lastError!, recovery: recoveryOf(row) };
          }
          closeState = "pending";
          const row = persist(
            "failed",
            `${ref.externalId} is no longer closed upstream (${recheck.error}). Choose a Jira transition and try again.`,
          );
          return { ok: false, kind: "upstream", error: row.lastError!, recovery: recoveryOf(row) };
        }
        if (!recheck.alreadyClosed) {
          closeState = "pending";
          const row = persist(
            "failed",
            `${ref.externalId} was reopened upstream since the last attempt. Choose a Jira transition and try again.`,
          );
          return { ok: false, kind: "upstream", error: row.lastError!, recovery: recoveryOf(row) };
        }
      }
      if (closeState === "pending") {
        let pre: DeleteClosePreflightResult;
        try {
          pre = await preflight(inst, actionInput(), ctx);
        } catch (err) {
          const why = err instanceof Error ? err.message : String(err);
          closeState = "failed";
          const row = persist("failed", `could not verify ${ref.externalId} before closing: ${why}`);
          return { ok: false, kind: "upstream", error: row.lastError!, recovery: recoveryOf(row) };
        }
        if (!pre.ok) {
          if (pre.unsupported) {
            restoreBeforeFirstWrite();
            return {
              ok: false,
              kind: "unsupported",
              error: pre.error,
              recovery: recoveryOf(prior),
            };
          }
          closeState = "failed";
          const row = persist("failed", pre.error);
          return { ok: false, kind: "upstream", error: row.lastError!, recovery: recoveryOf(row) };
        }
        if (pre.alreadyClosed) {
          closeState = "already-closed";
          lastDetail = [lastDetail, pre.detail].filter(Boolean).join("; ");
          persist("in_progress", null, lastDetail);
        } else {
          if (pre.resolvedTargetName) closeTarget = pre.resolvedTargetName;
          if (pre.resolvedTransitionId !== null) jiraTransitionId = pre.resolvedTransitionId;
        }
      }
      // When Jira transitions are unlisted (`jiraTransitionId === null` and still pending),
      // preflight could not verify that the entered status is reachable - run the transition
      // first so an unreachable status never leaves an orphan comment on Jira.
      // When a live transition WAS verified (`jiraTransitionId !== null`), post the optional
      // comment before transitioning while the issue is still editable, using wording that does
      // not falsely claim closure before the transition completes.
      if (closeState === "pending" && !jiraTransitionId) {
        const closeFail = await runCloseStep();
        if (closeFail) return closeFail;
        const commentFail = await runCommentStep({ beforeClose: false });
        if (commentFail) return commentFail;
      } else {
        const commentFail = await runCommentStep({ beforeClose: closeState === "pending" });
        if (commentFail) return commentFail;
        if (closeState === "pending") {
          const closeFail = await runCloseStep();
          if (closeFail) return closeFail;
        }
      }
    }

    // 5. Upstream steps are settled! Record seen marker so the source cannot re-import this
    //    item even if its seen ledger had been cleared while the task stayed in the backlog.
    remember(ref.sourceId, ref.externalId, ref.url);

    // 6. Delete the local task and commit the scrubbed idempotency replay receipt in the same
    //    SQLite transaction, so a crash can never leave the task deleted without its receipt.
    let receiptCommitted = false;
    const removed = await tasks.remove(taskId, {
      allowInFlightSourceClose: true,
      beforeCommit: () => {
        persist("completed", null, lastDetail, true);
        receiptCommitted = true;
      },
    });
    if (!removed.ok) {
      // If the SQLite transaction ALREADY committed the deletion and `"completed"` receipt
      // (and only a post-commit notification/sync hook threw), preserve the committed receipt
      // rather than overwriting it with `"failed"` for an already-deleted task.
      if (receiptCommitted && getCompletedTaskSourceDeleteClose(taskId, input.operationKey)) {
        log(
          `${inst.label || inst.id}: closed ${ref.externalId} and committed local deletion, with post-commit warning: ${removed.error ?? "unknown"}`,
        );
      } else {
        const row = persist(
          "failed",
          `Closed ${ref.externalId} upstream, but deleting the local task failed: ${removed.error ?? "could not delete the task"}`,
        );
        return { ok: false, kind: "conflict", error: row.lastError!, recovery: recoveryOf(row) };
      }
    }

    // Fallback only when a unit test supplies a mock TaskManager whose `remove` ignores `beforeCommit`.
    if (!receiptCommitted) {
      persist("completed", null, lastDetail, true);
    }
    pruneCompletedTaskSourceDeleteCloses(200);
    log(
      `${inst.label || inst.id}: closed ${ref.externalId} (${lastDetail ?? "closed"}) and deleted local backlog task`,
    );
    return {
      ok: true,
      deleted: true,
      idempotentReplay: false,
      alreadyClosed: closeState === "already-closed",
      commentPosted: commentState === "done",
      detail: lastDetail,
    };
  } finally {
    inFlight.delete(taskId);
  }
}
