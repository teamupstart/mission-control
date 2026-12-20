import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { taskRepoRefs } from "@shared/task-repos.ts";
import type { Task } from "@shared/types.ts";
import { parseLeftoverCheckoutId } from "@shared/worktrees.ts";
import {
  classifyInboxCleanupFailure,
  isInboxCleanableTaskStatus,
  parseCleanupIssueId,
  type InboxWorktreeCleanupFailureCode,
  type InboxWorktreeCleanupResult,
  type WorktreeCleanupAttentionState,
  type WorktreeCleanupIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import { deleteTaskWorktreeRetention, getTask } from "../db.ts";
import type { Registry } from "../registry.ts";
import type { TaskManager } from "../tasks.ts";
import type { WorktreeSweep } from "./automatic-cleanup.ts";
import { HoldingRefusal, type WorktreeHolding } from "./holding.ts";
import type { WorktreeLeftovers } from "./leftovers.ts";
import { describeWorktreeOccupants, inspectWorktreeOccupancy, type WorktreeOccupancy } from "./occupancy.ts";
import type { WorktreeOperationsService } from "./operations.ts";
import { reserveWorktreeCleanup } from "./use-reservation.ts";

/**
 * Snapshot-bound direct cleanup coordinator for the Attention Inbox (`POST /api/worktrees/inbox-cleanup`).
 *
 * Executes only the fixed `itemIds[]` present in the current `WorktreeSweep` attention snapshot,
 * serialized on `WorktreeOperationsService.exclusive(...)`, delegating every class to its existing
 * domain owner (`TaskManager`, `WorktreeOperationsService`, `WorktreeLeftovers`, `WorktreeHolding`)
 * with per-item fault isolation and strict active-task, occupancy, and containment guards.
 */

const HOLDING_ID = /^[0-9]+-[0-9a-f]{8}$/;

export interface WorktreeInboxCleanupDeps {
  sweep: Pick<WorktreeSweep, "attentionState" | "revalidateAttention">;
  operations: Pick<WorktreeOperationsService, "exclusive" | "resetOrDestroySlotForInbox">;
  leftovers: Pick<
    WorktreeLeftovers,
    "removeDirectLeftover" | "removeRegisteredLeftover" | "removeUnknownRepositoryLeftover"
  > | null;
  holding: Pick<WorktreeHolding, "forcePurge" | "root">;
  tasks: Pick<TaskManager, "reclaim">;
  getTask: (id: string) => Task | null | undefined;
  deleteTaskRetention: (taskId: string) => void;
  occupancy: (paths: readonly string[]) => Promise<Map<string, WorktreeOccupancy>>;
  emitWorktreeCleanupChanged: (state: WorktreeCleanupAttentionState) => void;
  emitWorktreesChanged: () => void;
}

type ItemOutcome =
  | { ok: true }
  | { ok: false; code: InboxWorktreeCleanupFailureCode; error: string };

function compactError(message: string): string {
  const normalized = message.trim().replace(/\s+/g, " ");
  return normalized.length <= 500 ? normalized || "cleanup failed" : `${normalized.slice(0, 499)}…`;
}

async function pathPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

export class WorktreeInboxCleanup {
  constructor(private readonly deps: WorktreeInboxCleanupDeps) {}

  run(itemIds: readonly string[]): Promise<InboxWorktreeCleanupResult> {
    const requestedIds = [...new Set(itemIds)];
    return this.deps.operations.exclusive(() => this.runSerialized(requestedIds));
  }

  private async runSerialized(requestedIds: readonly string[]): Promise<InboxWorktreeCleanupResult> {
    const snapshot = new Map(this.deps.sweep.attentionState().issues.map((issue) => [issue.id, issue]));
    const cleaned: InboxWorktreeCleanupResult["cleaned"] = [];
    const failed: InboxWorktreeCleanupResult["failed"] = [];

    for (const id of requestedIds) {
      const issue = snapshot.get(id);
      if (!issue) {
        failed.push({
          id,
          label: id,
          error: "item is not currently flagged for cleanup",
          code: "not-found",
        });
        continue;
      }
      let outcome: ItemOutcome;
      try {
        outcome = await this.cleanIssue(issue);
      } catch (error) {
        outcome = {
          ok: false,
          code: "fs-error",
          error: error instanceof Error ? error.message : String(error),
        };
      }
      if (outcome.ok) {
        cleaned.push({ id: issue.id, label: issue.label, freedBytes: issue.diskBytes });
      } else {
        failed.push({
          id: issue.id,
          label: issue.label,
          error: compactError(outcome.error),
          code: outcome.code,
        });
      }
    }

    const nextState = await this.deps.sweep.revalidateAttention();
    this.deps.emitWorktreeCleanupChanged(nextState);
    if (cleaned.length > 0) this.deps.emitWorktreesChanged();
    return { cleaned, failed, state: nextState };
  }

  private async cleanIssue(issue: WorktreeCleanupIssue): Promise<ItemOutcome> {
    const parsed = parseCleanupIssueId(issue.id);
    if (!parsed || parsed.targetKind !== issue.targetKind) {
      return { ok: false, code: "not-found", error: "invalid cleanup item identifier" };
    }
    switch (parsed.targetKind) {
      case "task-checkout":
        return this.cleanTaskCheckout(parsed.key);
      case "pool-slot":
        return this.cleanPoolSlot(parsed.key);
      case "leftover":
        return this.cleanLeftover(parsed.key, "direct");
      case "registered-leftover":
        return this.cleanLeftover(parsed.key, "registered");
      case "unknown-repository":
        return this.cleanLeftover(parsed.key, "unknown");
      case "holding-entry":
        return this.cleanHoldingEntry(parsed.key);
    }
  }

  private async cleanTaskCheckout(taskId: string): Promise<ItemOutcome> {
    const task = this.deps.getTask(taskId);
    if (!task) return { ok: false, code: "not-found", error: "task no longer exists" };
    if (!isInboxCleanableTaskStatus(task.status)) {
      return {
        ok: false,
        code: "active-task",
        error: `cannot clean up non-terminal task (${task.status})`,
      };
    }
    const paths = taskRepoRefs(task)
      .map((ref) => ref.worktreePath)
      .filter((path): path is string => Boolean(path));

    let reservation: Disposable | null = null;
    if (paths.length > 0) {
      reservation = reserveWorktreeCleanup(paths);
      if (!reservation) {
        return {
          ok: false,
          code: "occupied",
          error: "a launch, resume, dispatch, or cleanup has reserved a task checkout",
        };
      }
    }
    try {
      if (paths.length > 0) {
        const blocker = await this.occupancyBlocker(paths);
        if (blocker) return { ok: false, code: "occupied", error: blocker };
      }
      const reclaimed = await this.deps.tasks.reclaim(task.id);
      if (!reclaimed.ok) {
        const message = reclaimed.error ?? "task cleanup was refused";
        return { ok: false, code: classifyInboxCleanupFailure(message, { classifyFs: true }), error: message };
      }
      // Retention-row invariant: delete strictly after reclaim confirms all checkouts released.
      this.deps.deleteTaskRetention(task.id);
      return { ok: true };
    } finally {
      reservation?.[Symbol.dispose]();
    }
  }

  private async cleanPoolSlot(slotId: string): Promise<ItemOutcome> {
    const result = await this.deps.operations.resetOrDestroySlotForInbox(slotId);
    if (!result.ok) return { ok: false, code: result.code, error: result.error };
    if (result.reclaimedTaskId) this.deps.deleteTaskRetention(result.reclaimedTaskId);
    return { ok: true };
  }

  private async cleanLeftover(
    key: string,
    mode: "direct" | "registered" | "unknown",
  ): Promise<ItemOutcome> {
    const target = parseLeftoverCheckoutId(key);
    if (!target) return { ok: false, code: "fs-error", error: "invalid leftover checkout identifier" };
    if (!this.deps.leftovers) {
      return { ok: false, code: "fs-error", error: "leftover checkouts are unavailable" };
    }
    const result = mode === "direct"
      ? await this.deps.leftovers.removeDirectLeftover(target.root, target.name)
      : mode === "registered"
        ? await this.deps.leftovers.removeRegisteredLeftover(target.root, target.name)
        : await this.deps.leftovers.removeUnknownRepositoryLeftover(target.root, target.name);
    return result.ok ? { ok: true } : { ok: false, code: result.code, error: result.error };
  }

  private async cleanHoldingEntry(holdingId: string): Promise<ItemOutcome> {
    if (!HOLDING_ID.test(holdingId)) {
      return { ok: false, code: "fs-error", error: "invalid holding entry identifier" };
    }
    const contentPath = join(this.deps.holding.root, holdingId, "content");
    let reservation: Disposable | null = null;
    if (await pathPresent(contentPath)) {
      reservation = reserveWorktreeCleanup([contentPath]);
      if (!reservation) {
        return {
          ok: false,
          code: "occupied",
          error: "a launch, resume, dispatch, or cleanup has reserved this holding entry",
        };
      }
    }
    try {
      if (reservation) {
        const blocker = await this.occupancyBlocker([contentPath]);
        if (blocker) return { ok: false, code: "occupied", error: blocker };
      }
      await this.deps.holding.forcePurge(holdingId);
      return { ok: true };
    } catch (error) {
      if (error instanceof HoldingRefusal) {
        return {
          ok: false,
          code: /no stuck holding entry/i.test(error.message) ? "not-found" : "fs-error",
          error: error.message,
        };
      }
      return { ok: false, code: "fs-error", error: error instanceof Error ? error.message : String(error) };
    } finally {
      reservation?.[Symbol.dispose]();
    }
  }

  private async occupancyBlocker(paths: readonly string[]): Promise<string | null> {
    let observed: Map<string, WorktreeOccupancy>;
    try {
      observed = await this.deps.occupancy(paths);
    } catch (error) {
      return `process occupancy inspection failed: ${compactError(String(error))}`;
    }
    for (const path of paths) {
      const seen = observed.get(path);
      if (!seen || seen.status === "unknown") {
        return seen?.reason ?? "process occupancy is unknown";
      }
      if (seen.occupants.length > 0) {
        return describeWorktreeOccupants(seen.occupants) ?? `${seen.occupants.length} process(es) occupy this checkout`;
      }
    }
    return null;
  }
}

export function createDaemonWorktreeInboxCleanup(input: {
  registry: Pick<Registry, "emitWorktreeCleanupChanged" | "emitWorktreesChanged">;
  tasks: Pick<TaskManager, "reclaim">;
  operations: WorktreeOperationsService;
  sweep: WorktreeSweep;
  occupancy?: (paths: readonly string[]) => Promise<Map<string, WorktreeOccupancy>>;
}): WorktreeInboxCleanup {
  return new WorktreeInboxCleanup({
    sweep: input.sweep,
    operations: input.operations,
    leftovers: input.operations.leftovers,
    holding: input.sweep.holding,
    tasks: input.tasks,
    getTask,
    deleteTaskRetention: deleteTaskWorktreeRetention,
    occupancy: input.occupancy ?? inspectWorktreeOccupancy,
    emitWorktreeCleanupChanged: (state) => input.registry.emitWorktreeCleanupChanged(state),
    emitWorktreesChanged: () => input.registry.emitWorktreesChanged(),
  });
}
