import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { NATIVE_LEASE_AUTO_RETURN_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { taskRepoRefs } from "@shared/task-repos.ts";
import type { Task } from "@shared/types.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import {
  answered,
  hashFile,
  isolatedGit,
  worktreeCleanupReportOnly,
  type LocalOnlyFile,
} from "./orphaned-task-checkout.ts";

// What automatic retention needs to know about a finished task's native pool slots.
//
// A pool slot is returned by a reset that detaches HEAD, hard-resets and cleans without `-x`.
// That keeps two things on purpose: the previous occupant's branch ref, and every ignored file,
// which is the warm dependency and build state the pool exists to reuse. It discards exactly one
// thing, uncommitted and untracked work, so that is the only thing a return from a slot that
// still holds local work has to preserve first. This module reads it; `TaskManager` archives it.

export type NativeLeaseReturnMode = "off" | "report-only" | "enforce";

/**
 * Report-only wins over the flag, as it does for orphaned-checkout reclaim: that mode promises
 * to archive, fetch and reset nothing, so it cannot also be the mode that does all three.
 */
export function nativeLeaseAutoReturnMode(): NativeLeaseReturnMode {
  if (worktreeCleanupReportOnly()) return "report-only";
  return featureEnabled(NATIVE_LEASE_AUTO_RETURN_FLAG_ID) ? "enforce" : "off";
}

export function terminalQuarantineCleanupEnabled(): boolean {
  return !worktreeCleanupReportOnly() && featureEnabled("terminal-task-quarantine-cleanup");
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

export type NativeLocalWork =
  /** Something about the slot's content cannot be archived faithfully, so it is held. */
  | { kind: "held"; reason: string }
  /** Every uncommitted and untracked file, each with its digest, sorted by path. */
  | { kind: "files"; files: LocalOnlyFile[] };

/**
 * The uncommitted and untracked files in one native slot, hashed.
 *
 * Ignored files are not read: a slot return keeps them. A file Git reports as deleted needs no
 * entry, because the commit still holds its content. Everything that cannot be copied as an
 * ordinary file holds the slot instead of being approximated: an unresolved conflict, a nested
 * repository, a symbolic link or special file, a path that is not valid text, and a file past
 * the read limit.
 */
export async function collectNativeLocalWork(path: string): Promise<NativeLocalWork> {
  const held = (reason: string): NativeLocalWork => ({ kind: "held", reason });
  const status = await isolatedGit(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames",
    "--ignore-submodules=none"], path);
  if (!answered(status)) return held("the slot's working tree could not be read");
  const files: LocalOnlyFile[] = [];
  for (const record of status.stdout.split("\0").filter(Boolean)) {
    if (record.length < 4 || record[2] !== " ") return held("the slot's working tree status was not understood");
    const code = record.slice(0, 2);
    const relative = record.slice(3);
    // `run` decodes stdout as UTF-8. A name that did not survive carries U+FFFD, and a lossy name
    // could name a different file, so it is refused rather than approximated.
    if (relative.includes("�")) return held("the slot holds a path that is not representable as text");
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
  return { kind: "files", files };
}
