import { LEASE_OWNED_SLOT_STATE_FLAG_ID, POOLED_SWEEP_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { retainedArchiveDependencies } from "./ignored-sweep.ts";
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
 * Whether native pool slots keep only their prepared layer between leases. Read once at the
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

export interface NativeReturnTarget { sha: string; preservePaths: readonly string[] }

export interface NativeReturnRetention extends NativeReturnTarget { omittedPaths: readonly string[] }

export type NativeLocalWork =
  /** Something about the slot's content cannot be archived faithfully, so it is held. */
  | { kind: "held"; reason: string }
  /** Local files requiring an archive, with their digests, sorted by path. */
  | { kind: "files"; files: LocalOnlyFile[]; retainedUnder?: NativeReturnRetention };

/**
 * Hash local work for archive. The preview exempts only untracked install paths verified
 * to survive the specified return target. Tracked edits still belong to the archive.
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
  let retained = new Set<string>();
  let retainedUnder: NativeReturnRetention | undefined;
  if (returnTarget) {
    const ordinary = records.filter(record => record.startsWith("?? ")).map(record => record.slice(3));
    if (ordinary.length) {
      try {
        const target = await returnTarget();
        if (target) {
          retained = await retainedArchiveDependencies(path, target.sha, target.preservePaths, ordinary);
          if (retained.size) retainedUnder = { ...target, omittedPaths: [...retained] };
        }
      } catch {
        return held("the pool could not verify which untracked dependencies survive return");
      }
    }
  }
  for (const record of records) {
    if (record.length < 4 || record[2] !== " ") return held("the slot's working tree status was not understood");
    const code = record.slice(0, 2);
    const relative = record.slice(3);
    // `run` decodes stdout as UTF-8. A name that did not survive carries U+FFFD, and a lossy name
    // could name a different file, so it is refused rather than approximated.
    if (relative.includes("�")) return held("the slot holds a path that is not representable as text");
    if (code === "??" && retained.has(relative)) continue;
    if (code.includes("U") || code === "AA" || code === "DD") return held("the slot has unresolved merge conflicts");
    const [index, tree] = [code[0], code[1]];
    // Staged for removal, or deleted on disk only: the commit still holds the content.
    if ((index === "D" && tree === " ") || (index === " " && tree === "D")) continue;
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
