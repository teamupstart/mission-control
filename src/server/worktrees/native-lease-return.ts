import { LEASE_OWNED_SLOT_STATE_FLAG_ID, POOLED_SWEEP_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { retainedArchiveDependencies, verifyResetKeepsPaths } from "./ignored-sweep.ts";
import { leaseResetPreservation, pathsCoveredByPreservation } from "./lease-output.ts";
import { cleanupEnvCopies, isLeaseEnvPath } from "./lease-env.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { taskRepoRefs } from "@shared/task-repos.ts";
import type { Task } from "@shared/types.ts";
import {
  answered,
  hashFile,
  isolatedGit,
  worktreeCleanupReportOnly,
  type LocalOnlyFile,
} from "./orphaned-task-checkout.ts";

// TaskManager archives non-ignored local work before return. The pool manager separately
// applies the ignored-file policy under the slot lock before and after resetting to the remote default.
export function ignoredSweepMode(): "off" | "report-only" | "enforce" {
  return featureEnabled(POOLED_SWEEP_FLAG_ID) ? nativeLeaseAutoReturnMode() : "off";
}

/**
 * Whether native pool slots keep their prepared layer and saved paths between leases. Read at the
 * start of each acquire, return and reconcile operation, never cached across operations. While
 * it is on it takes precedence over `ignoredSweepMode()` for native slots only: the sweep, its
 * evidence batches, its report-only mode and the Go scan do not run on them. Disposable Git
 * checkouts still follow `ignoredSweepMode()`.
 */
export function leaseOwnedSlotState(): boolean {
  return featureEnabled(LEASE_OWNED_SLOT_STATE_FLAG_ID);
}

export type NativeLeaseReturnMode = "report-only" | "enforce";

/**
 * Report-only disables both halves, as it does orphaned-checkout reclaim: that mode promises
 * to archive, fetch and reset nothing, so it cannot also be the mode that does all three.
 */
export function nativeLeaseAutoReturnMode(): NativeLeaseReturnMode {
  return worktreeCleanupReportOnly() ? "report-only" : "enforce";
}

/** Whether this build may return a finished task's pool slots early, or archive and return them late. */
export function nativeLeaseAutoReturnEnabled(): boolean {
  return nativeLeaseAutoReturnMode() === "enforce";
}

/** Every checkout the task holds is a native pool lease, and it holds at least one. */
export function holdsOnlyNativeLeases(task: Task): boolean {
  const held = taskRepoRefs(task).filter((ref) => ref.worktreePath);
  return held.length > 0 && held.every((ref) => ref.provider === "mission");
}

export interface NativeReturnTarget {
  sha: string;
  preservePaths?: readonly string[];
  leaseOwned?: true;
  /** Paths from the exact active lease. Null means an older lease lacks an ownership record. */
  envCopies?: readonly string[] | null;
}

export interface NativeReturnRetention extends NativeReturnTarget {
  /** Saved dependencies that must survive checkout and cleanup. */
  omittedPaths: readonly string[];
  /** Only the verified untracked copies skipped by this archive. envCopies retains the full ownership record. */
  omittedEnvCopies: readonly string[];
}

export type NativeLocalWork =
  /** Something about the slot's content cannot be archived faithfully, so it is held. */
  | { kind: "held"; reason: string }
  /** Local files requiring an archive, with their digests, sorted by path. */
  | { kind: "files"; files: LocalOnlyFile[]; retainedUnder?: NativeReturnRetention };

async function retainedDependencies(path: string, target: NativeReturnTarget, ordinary: string[]) {
  if (!ordinary.length || !target.preservePaths) return new Set<string>();
  if (!target.leaseOwned) return retainedArchiveDependencies(path, target.sha, target.preservePaths, ordinary);

  const { protectedPaths } = await leaseResetPreservation(path, target.preservePaths, target.envCopies ?? []);
  const retained = pathsCoveredByPreservation(ordinary, protectedPaths);
  if (retained.size) await verifyResetKeepsPaths(path, target.sha, protectedPaths, "a saved preservation path");
  return retained;
}

/**
 * Hash local work for archive. Skip verified lease env copies and untracked dependencies
 * verified to survive the specified return target.
 *
 * Ignored files are not read: the pool manager owns their preservation at reset. A file Git reports as deleted needs no
 * entry, because the commit still holds its content. Everything that cannot be copied as an
 * ordinary file holds the slot instead of being approximated: an unresolved conflict, a nested
 * repository, a symbolic link or special file, a path that is not valid text, and a file past
 * the read limit.
 */
export async function collectNativeLocalWork(path: string, returnTarget?: () => Promise<NativeReturnTarget | null>): Promise<NativeLocalWork> {
  const held = (reason: string): NativeLocalWork => ({ kind: "held", reason });
  const status = await isolatedGit(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames",
    "--ignore-submodules=none"], path);
  if (!answered(status) || status.stderr || (status.stdout && !status.stdout.endsWith("\0"))) return held("the slot's working tree could not be read");
  const files: LocalOnlyFile[] = [];
  const records = status.stdout.split("\0").filter(Boolean);
  const ordinary = records.filter(record => record.startsWith("?? ")).map(record => record.slice(3));
  let retained = new Set<string>();
  let recordedCopies = new Set<string>();
  let retainedUnder: NativeReturnRetention | undefined;
  if (returnTarget && (ordinary.length || records.some(record => isLeaseEnvPath(record.slice(3))))) {
    try {
      const target = await returnTarget();
      if (target) {
        if (target.envCopies === null && ordinary.some(isLeaseEnvPath)) {
          return held("the older lease holds untracked env files with unknown ownership");
        }
        recordedCopies = new Set(target.envCopies ?? []);
        const candidates = ordinary.filter(relative => recordedCopies.has(relative));
        let omittedEnvCopies: string[] = [];
        if (candidates.length) {
          const verified = await cleanupEnvCopies(path, candidates, "observe");
          if (verified.failed.length || verified.copies.length !== candidates.length) {
            return held("the pool could not verify the lease's untracked env copies");
          }
          // Ownership authorizes guarded removal, never replacement by forced checkout.
          await verifyResetKeepsPaths(path, target.sha, verified.copies, "a recorded env copy omitted from the archive");
          omittedEnvCopies = verified.copies;
        }
        // Only saved dependencies must also survive the subsequent lease cleanup.
        retained = await retainedDependencies(path, target, ordinary.filter(relative => !recordedCopies.has(relative)));
        if (retained.size || omittedEnvCopies.length) retainedUnder = { ...target, omittedPaths: [...retained], omittedEnvCopies };
      }
    } catch {
      return held("the pool could not verify the slot's retention plan");
    }
  }
  for (const record of records) {
    if (record.length < 4 || record[2] !== " ") return held("the slot's working tree status was not understood");
    const code = record.slice(0, 2);
    const relative = record.slice(3);
    // `run` decodes stdout as UTF-8. A name that did not survive carries U+FFFD, and a lossy name
    // could name a different file, so it is refused rather than approximated.
    if (relative.includes("�")) return held("the slot holds a path that is not representable as text");
    if (code === "??" && (retained.has(relative) || recordedCopies.has(relative))) continue;
    if (code.includes("U") || code === "AA" || code === "DD") return held("the slot has unresolved merge conflicts");
    const [index, tree] = [code[0], code[1]];
    // Staged for removal, or deleted on disk only: the commit still holds the content.
    if ((index === "D" && tree === " ") || (index === " " && tree === "D")) continue;
    if (recordedCopies.has(relative)) return held("a recorded env copy has tracked or staged changes that need review");
    // The archive reads the working-tree file, and the reset discards the index. Staged content
    // that is not also what is on disk (staged and then edited, or staged and then deleted) is in
    // neither the commit nor the archive, so it would be lost.
    if (index !== " " && index !== "?" && tree !== " ") {
      return held("the slot has staged content that differs from its working tree file");
    }
    if (relative.endsWith("/")) return held("the slot holds a nested repository");
    const absolute = join(path, relative);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(absolute);
    } catch {
      return held("a listed path vanished while the slot was read");
    }
    if (!info.isFile()) return held("the slot holds local content that is not an ordinary file");
    try {
      files.push({ path: relative, ...(await hashFile(absolute)) });
    } catch {
      return held("the slot holds a file that could not be read");
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { kind: "files", files, ...(retainedUnder && { retainedUnder }) };
}
