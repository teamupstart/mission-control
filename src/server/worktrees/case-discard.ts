import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { parseLeftoverCheckoutId } from "@shared/worktrees.ts";
import {
  parseCleanupIssueId, type CleanupReason, type CleanupTargetResult, type RecoveryIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import { ArchiveCaptureStore } from "../archives/capture-store.ts";
import { getTask } from "../db.ts";
import type { TaskManager } from "../tasks.ts";
import { sanitizeReason } from "../util/sanitize-reason.ts";
import { HoldingRefusal, type WorktreeHolding } from "./holding.ts";
import type { CardRemoval, WorktreeLeftovers } from "./leftovers.ts";
import type { WorktreeManager, WorktreeRemoveResult } from "./manager.ts";
import { worktreeOccupancyBlocker, type WorktreeOccupancy } from "./occupancy.ts";
import { taskOwner } from "./owners.ts";
import { directoryId, folderIdentity, isLegacyDirectoryId } from "./registration.ts";
import { reserveWorktreeCleanup } from "./use-reservation.ts";

/**
 * The Inbox card's Delete. Each kind of case goes to the owner of that kind of checkout, and what
 * that owner refuses - somebody using the folder, a replaced or mounted checkout, a running task -
 * reaches the row in the owner's own words.
 */

export type DiscardResult = Pick<CleanupTargetResult, "outcome" | "reason" | "detail">;

export const discarded = (reason: "deleted" | "abandoned" = "deleted"): DiscardResult => ({ outcome: "removed", reason });

/** The row already names the folder, so a path the sanitizer removed reads as "this folder". */
export const rowDetail = (detail: string) => sanitizeReason(detail).replace(/^…|(?<=\bof )…/g, "this folder");

/** A thrown failure in its own words, for a Delete's row. */
export const failureDetail = (error: unknown) => rowDetail(error instanceof Error ? error.message : String(error));

export const refusedDiscard = (detail: string, reason: CleanupReason = "occupied"): DiscardResult =>
  ({ outcome: "blocked", reason, detail: rowDetail(detail) });

export const uncertainDiscard = (detail: string): DiscardResult =>
  ({ outcome: "uncertain", reason: "uncertain", detail: rowDetail(detail) });

/** A slot removal's result, in the card's words. */
export function discardedSlot(result: WorktreeRemoveResult): DiscardResult {
  if (result.outcome === "removed" || result.outcome === "alreadyRemoved") return discarded();
  if (result.outcome === "outcomeUnknown") return uncertainDiscard(result.reason);
  return refusedDiscard(result.reason, result.outcome === "conflict" ? "changed" : "occupied");
}

export interface CaseDiscardDeps {
  manager: WorktreeManager;
  leftovers: Pick<WorktreeLeftovers,
    "removeDirectLeftover" | "removeRegisteredLeftover" | "removeUnknownRepositoryLeftover"> | null;
  holding: Pick<WorktreeHolding, "forcePurge">;
  occupancy: (paths: readonly string[]) => Promise<Map<string, WorktreeOccupancy>>;
  discardTaskCheckout?: TaskManager["discardTaskCheckout"];
  /** Why a folder with no task is still in use, or null. */
  useBlocker?: (path: string) => string | null;
}

const BUSY = "a launch, resume or cleanup is using this folder";
const REPLACED = "this folder was replaced after the card listed it";

export async function discardCase(
  issue: RecoveryIssue, requestId: string, reviewed: () => boolean, deps: CaseDiscardDeps,
): Promise<DiscardResult> {
  const source = parseCleanupIssueId(issue.recovery.sourceId);
  if (!source) return refusedDiscard("this row no longer names a worktree", "changed");
  const { path, ownership, recovery } = issue;
  // A held checkout's files live in the holding area, not at its original path.
  if (source.targetKind !== "holding-entry" && recovery.physical && !isLegacyDirectoryId(recovery.physical)) {
    const stat = await lstat(path, { bigint: true }).catch(() => null);
    if (stat && directoryId(stat) !== recovery.physical) {
      return refusedDiscard(REPLACED, "changed");
    }
  }
  switch (source.targetKind) {
    case "holding-entry":
      return discardHeld(source.key, reviewed, deps);
    case "leftover":
    case "registered-leftover":
    case "unknown-repository": {
      const target = parseLeftoverCheckoutId(source.key);
      if (!target || !deps.leftovers) return refusedDiscard("leftover checkouts are unavailable", "inspection");
      if (!reviewed()) return refusedDiscard("the worktree changed after you clicked", "changed");
      // Each of these takes its own reservation and repeats its own occupancy and ownership checks,
      // then asks the card again just before it removes anything.
      const admitted = recovery.physical && !isLegacyDirectoryId(recovery.physical) ? recovery.physical : folderIdentity(path);
      const card: CardRemoval = {
        request: requestId,
        refusal: async (folder) => (await deps.manager.rebuildsBlockedByMounts([folder])).size
          ? "a volume is mounted inside this folder" : null,
        replaced: (folder) => folderIdentity(folder) === admitted ? null : REPLACED,
      };
      let removed = source.targetKind === "leftover"
        ? await deps.leftovers.removeDirectLeftover(target.root, target.name, card)
        : source.targetKind === "registered-leftover"
          ? await deps.leftovers.removeRegisteredLeftover(target.root, target.name, card)
          : await deps.leftovers.removeUnknownRepositoryLeftover(target.root, target.name, card);
      // A removal that failed part way can take the `.git` file with it, while the row keeps its old
      // kind. The plain-folder remover then takes it, and still refuses what a repository registers.
      if (!removed.ok && source.targetKind !== "leftover" && removed.code !== "occupied"
        && !await lstat(join(path, ".git")).catch(() => null)) {
        const retried = await deps.leftovers.removeDirectLeftover(target.root, target.name, card);
        // A refused second try does not undo what the first one had already removed.
        if (retried.ok || retried.partial || !removed.partial) removed = retried;
      }
      if (removed.ok) return discarded();
      return removed.partial ? uncertainDiscard(removed.error)
        : refusedDiscard(removed.error, removed.code === "occupied" ? "occupied" : "inspection");
    }
    case "task-checkout":
    case "pool-slot": {
      if (ownership.kind === "task") {
        return deps.discardTaskCheckout?.(ownership.taskId, path, reviewed) ?? refusedDiscard("task cleanup is unavailable", "inspection");
      }
      return discardOwnerless(issue, reviewed, deps);
    }
  }
}

/** A slot whose task is gone, or a deleted task's unfinished archive. */
async function discardOwnerless(issue: RecoveryIssue, reviewed: () => boolean, deps: CaseDiscardDeps): Promise<DiscardResult> {
  const { path, ownership } = issue;
  const slot = deps.manager.store.slotByPath(path);
  // A returned lease can leave a quarantined slot that its finished task still names. Once that
  // task is deleted nobody owns the slot, and it takes the slot's own checks.
  const released = slot && slot.activeLeaseId === null && slot.lastReleasedOwnerKind === "task" &&
    slot.lastReleasedOwnerKey ? taskOwner(slot.lastReleasedOwnerKey) : null;
  if (released && deps.discardTaskCheckout && getTask(released.taskId)) {
    return deps.discardTaskCheckout(released.taskId, path, reviewed);
  }
  if (!slot) {
    if (ownership.kind !== "deleted-task") return refusedDiscard("the pool no longer records this worktree", "changed");
    // With no task and no slot left to ask, the unfinished archive is all this row can discard. A
    // folder still there is then listed as a leftover, which has its own checks.
    if (!reviewed()) return refusedDiscard("the worktree changed after you clicked", "changed");
    new ArchiveCaptureStore().abandonSources(ownership.formerTaskId, path);
    return discarded("abandoned");
  }
  using reservation = reserveWorktreeCleanup([path]);
  if (!reservation) return refusedDiscard(BUSY);
  const used = deps.useBlocker?.(path);
  if (used) return refusedDiscard(used);
  if (!reviewed()) return refusedDiscard("the worktree changed after you clicked", "changed");
  const result = discardedSlot(await deps.manager.discardSlot({ slotId: slot.id, expectedVersion: slot.version }));
  if (result.outcome === "removed" && ownership.kind === "deleted-task") {
    new ArchiveCaptureStore().abandonSources(ownership.formerTaskId, path);
  }
  return result;
}

async function discardHeld(id: string, reviewed: () => boolean, deps: CaseDiscardDeps): Promise<DiscardResult> {
  // Once the purge starts, a failure can leave some of the files removed.
  let started = false;
  try {
    await deps.holding.forcePurge(id, async (content, proceed) => {
      using reservation = reserveWorktreeCleanup([content]);
      if (!reservation) throw new HoldingRefusal(BUSY, false, "occupied");
      const occupied = await worktreeOccupancyBlocker(deps.occupancy, [content]);
      if (occupied) throw new HoldingRefusal(occupied, false, "occupied");
      if (!reviewed()) throw new HoldingRefusal("the worktree changed after you clicked", false, "occupied");
      started = true;
      await proceed();
    });
    return discarded();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return started ? uncertainDiscard(reason)
      : refusedDiscard(reason, error instanceof HoldingRefusal && error.code === "occupied" ? "occupied" : "inspection");
  }
}
