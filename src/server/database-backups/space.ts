import { statfsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { DatabaseSpaceShortage } from "@shared/database-space.ts";

export function availableBackupBytes(root: string): bigint {
  const stat = statfsSync(root, { bigint: true });
  return stat.bavail * stat.bsize;
}

export function databaseImageBytes(source: DatabaseSync): bigint {
  const pages = source.prepare("PRAGMA page_count").get()!;
  const size = source.prepare("PRAGMA page_size").get()!;
  return BigInt(Number(pages.page_count)) * BigInt(Number(size.page_size));
}

const MINIMUM_MARGIN = 64n * 1024n * 1024n;

/**
 * Room beyond the copies themselves: journals, directory entries, other writers, and the part of
 * a volume that `statfs` reports as available but the filesystem will not hand out. A 311 MB
 * database on a small APFS volume filled it with 2.09 images free and succeeded with 2.24, so a
 * bare two images is not enough, and a small database needs an absolute floor.
 */
export function backupMargin(imageBytes: bigint): bigint {
  const tenth = imageBytes / 10n;
  return tenth > MINIMUM_MARGIN ? tenth : MINIMUM_MARGIN;
}

/**
 * What a whole capture needs: the staging copy, then the compacted output written beside it once
 * the secrets are gone. Both exist until the output is validated and renamed. `VACUUM INTO`
 * writes straight to its destination, so there is no third image: measured peak use is two.
 */
export function backupWorkspaceBytes(imageBytes: bigint): bigint {
  return imageBytes * 2n + backupMargin(imageBytes);
}

/**
 * Too little room for a backup, with the figures a person needs to act on it. Only an actual
 * capacity refusal is one, never a failed probe: it also triggers scheduled reclamation.
 */
export class InsufficientBackupSpaceError extends Error implements DatabaseSpaceShortage {
  readonly neededBytes: number;
  readonly availableBytes: number;
  constructor(available: bigint, needed: bigint, stage: string, options?: ErrorOptions) {
    super(`Insufficient backup workspace for ${stage}: need ${needed} bytes, ${available} available`, options);
    this.name = "InsufficientBackupSpaceError";
    this.neededBytes = Number(needed);
    this.availableBytes = Number(available);
  }
}

/** The shortage behind an error, however many layers named the step that hit it. */
export function backupSpaceShortage(error: unknown): DatabaseSpaceShortage | null {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof InsufficientBackupSpaceError) {
      return { neededBytes: current.neededBytes, availableBytes: current.availableBytes };
    }
  }
  return null;
}

/** `remaining` is what is still to be written, without the margin for `imageBytes`. */
export function requireBackupSpace(available: bigint, remaining: bigint, imageBytes: bigint, stage: string): void {
  const needed = remaining + backupMargin(imageBytes);
  if (available < needed) throw new InsufficientBackupSpaceError(available, needed, stage);
}

const SQLITE_IOERR = 10;
const SQLITE_FULL = 13;

/** Whether a write failed because the disk is full, or for an I/O reason SQLite does not name. */
export function storageFailure(error: unknown): "full" | "io" | null {
  for (let current = error; current instanceof Error; current = current.cause) {
    if ("code" in current && current.code === "ENOSPC") return "full";
    if (!("errcode" in current) || typeof current.errcode !== "number") continue;
    const primary = current.errcode & 0xff; // The high bits say which operation failed.
    if (primary === SQLITE_FULL) return "full";
    if (primary === SQLITE_IOERR) return "io";
  }
  return null;
}
