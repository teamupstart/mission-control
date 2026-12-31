import { basename } from "node:path";
import type { Task } from "@shared/types.ts";
import type { CleanupReason, CleanupTargetResult, RecoveryIssue } from "@shared/worktree-automatic-cleanup.ts";
import type { TaskArchiveGate } from "../tasks.ts";
import type { CheckoutPreservation } from "../archives/manager.ts";
import { inTransaction, openDb } from "../db.ts";
import { worktreeActivityFingerprint } from "../git/worktree-activity.ts";
import { worktreeRegistrationBlocker, worktreeReturnBlocker } from "../git/worktree-return-safety.ts";
import { worktreeRepositoryIdentity } from "../util/git.ts";
import { checkoutOffer, checkoutRevision, verifiedMissingCheckout } from "./cleanup-cases.ts";
import { ordinaryGitBlocker } from "./cleanup-preview-facts.ts";
import { NativeWorktreeGit } from "./git.ts";
import type { WorktreeManager } from "./manager.ts";
import { collectNativeLocalWork, IGNORED_LOCAL_WORK } from "./native-lease-return.ts";
import { exactTaskSlots, taskOwnerKey } from "./owners.ts";
import { hibernatedTaskOwningAny } from "../hibernation/worktree-guard.ts";
import { checkoutRegistration } from "./registration.ts";
import type { TerminalTaskHandoff } from "./store.ts";

interface CheckoutCleanup {
  task: Task;
  issue: RecoveryIssue;
  target: CleanupTargetResult;
  action: "save" | "delete";
  manager: WorktreeManager;
  archives: TaskArchiveGate;
  handoff: TerminalTaskHandoff;
  occupied: () => Promise<string | null>;
}

/** Called inside both task and path reservations. Only the named lease or linked
 * checkout may change. Never use the whole-task reclaim or its branch cleanup. */
export async function cleanupReservedCheckout(input: CheckoutCleanup): Promise<CleanupTargetResult> {
  const { task, issue, target, manager, archives, action, handoff, occupied } = input;
  const { path, recovery } = issue;
  const { checkout, repository } = recovery;
  const blocked = (reason: CleanupReason): CleanupTargetResult => ({ ...target, outcome: "blocked", reason });
  const uncertain = (): CleanupTargetResult => ({ ...target, outcome: "uncertain", reason: "uncertain" });
  const repo = worktreeRepositoryIdentity(task.repoRoot);
  const slot = manager.store.slotByPath(path);
  const registration = repo && checkoutRegistration(path, repo.gitCommonDirectory);
  const offer = checkoutOffer(task, path, slot ?? undefined, recovery.occurrence);
  if (!checkout || !repo || !registration || !repository || !recovery.previewKnown ||
      !offer || checkoutRevision(offer.revision, issue) !== checkout.revision ||
      (slot && !manager.store.matchesLeaseRegistration(slot, registration))) return blocked("changed");

  // During release the allocator itself advances the version once, under the slot lock.
  const current = (returning = false) => {
    if (hibernatedTaskOwningAny({ taskId: task.id, leaseId: task.worktreeLeaseId, paths: [path] })) return false;
    if (!handoff.current() || checkoutRegistration(path, repo.gitCommonDirectory) !== registration) return false;
    const row = manager.store.slotByPath(path);
    if (!slot) return !row;
    return !!row && row.id === slot.id && row.activeLeaseId === slot.activeLeaseId &&
      (row.state === "leased" && row.version === slot.version ||
        returning && row.state === "returning" && row.version === slot.version + 1) &&
      exactTaskSlots(openDb(), task, slot.id).some(match => match.path === path && match.position === 0);
  };
  const access = async (returning = false): Promise<CleanupReason | null> => {
    if (await occupied()) return "occupied";
    return current(returning) ? null : "changed";
  };
  const verify = async (returning = false): Promise<CleanupReason | null> => {
    const git = await ordinaryGitBlocker(path);
    if (git) return git;
    if (await worktreeRegistrationBlocker(path, task.repoRoot) ||
        await worktreeReturnBlocker(path, {
          strictIndex: true, expectedBranch: slot ? undefined : task.branch,
          localWork: action === "save" ? "preserved" : "discard",
          ignoredFiles: "allow",
        }) || (await manager.rebuildsBlockedByMounts([path])).size) return "inspection";
    return access(returning);
  };
  const refusal = await verify();
  if (refusal) return blocked(refusal);
  const activity = action === "save" ? await worktreeActivityFingerprint(path) : null;
  if (activity?.kind === "unknown") return blocked("preservation");
  const collect = () => collectNativeLocalWork(path, slot && task.worktreeLeaseId
    ? () => manager.retentionReturnTarget(task.repoRoot, { path, leaseId: task.worktreeLeaseId! }) : undefined,
  { mainCheckout: repo.mainCheckoutRoot });
  const work = action === "save" ? await collect() : null;
  if (work?.kind === "held") return blocked(work.reason === IGNORED_LOCAL_WORK ? "ignored" : "preservation");
  const preservation: CheckoutPreservation | null = work?.files.length ? {
    taskId: task.id, checkout: path, title: ("Local files left in " + task.title).slice(0, 200),
    repoLabel: basename(task.repoRoot), source: slot ? "pool-slot" : "task-checkout",
    files: work.files, commit: activity?.head ?? null,
  } : null;
  const beforeRemoval = async (returning = false): Promise<CleanupReason | null> => {
    if (activity && work) {
      const latest = await collect();
      const fresh = await worktreeActivityFingerprint(path);
      if (fresh.kind !== "known" || fresh.digest !== activity.digest ||
          JSON.stringify(latest) !== JSON.stringify(work)) return "changed";
    }
    return verify(returning);
  };
  const success = (returned = false): CleanupTargetResult => ({
    ...target, outcome: returned ? "returned" : "removed", presence: returned ? "registered" : "missing",
    reason: action === "delete" ? "deleted" : preservation ? "saved" : "released",
  });

  const finish = async (): Promise<CleanupTargetResult> => {
    if (!slot) {
      const prepared = await new NativeWorktreeGit().prepareTerminalRemoval(repo, path, true, () => current());
      if (!prepared.ok) return blocked("inspection");
      const reason = await beforeRemoval();
      if (reason) return blocked(reason);
      const removed = await prepared.value();
      if (!removed.ok || !await verifiedMissingCheckout(path, task.repoRoot, repository) || !handoff.current()) return uncertain();
      const publish = inTransaction(() => handoff.releaseInTransaction(openDb()));
      publish?.();
      return success();
    }
    const ownerKey = taskOwnerKey(task.id, 0);
    const leaseId = task.worktreeLeaseId!;
    if (action === "delete") {
      const removed = await manager.deleteCompletedTaskSlot({
        slotId: slot.id, expectedVersion: slot.version, leaseId, ownerKey,
        handoff: { ...handoff, current: () => current() },
      });
      if (removed.outcome === "removed") return success();
      return removed.outcome === "outcomeUnknown" ? uncertain() : blocked("inspection");
    }

    const lookup = manager.lookupLease({ path, leaseId, owner: { kind: "task", key: ownerKey } });
    if (lookup.state !== "active" || !current()) return blocked("changed");
    const receipt: { publish?: (() => void) | void } = {};
    const result = await manager.release(lookup.lease, {
      ownerAuthorized: true, retainedUnder: work?.retainedUnder,
      beforeReset: () => beforeRemoval(true), beforeLeaseCleanup: () => access(true),
      beforePublish: () => access(true),
      releaseReceipt: (_, db) => { receipt.publish = handoff.releaseInTransaction(db); },
    });
    if (result.outcome === "released" && receipt.publish) {
      receipt.publish();
      return success(true);
    }
    return result.outcome === "refused" && current() ? blocked("inspection") : uncertain();
  };

  if (!preservation) return finish();
  if (!archives.preserveCheckoutFiles || !archives.withCheckoutFilesHeld || !current()) return blocked("preservation");
  let verified = false;
  try {
    const saved = await archives.preserveCheckoutFiles(preservation);
    if (!saved.ok) return blocked("preservation");
    return await archives.withCheckoutFilesHeld(preservation, archiveKey => {
      verified = true;
      target.record = "Archives › " + preservation.title;
      if (archiveKey) target.savedArchiveKey = archiveKey;
      return finish();
    });
  } catch {
    return verified ? uncertain() : blocked("preservation");
  }
}
