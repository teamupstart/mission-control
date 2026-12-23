import { randomUUID } from "node:crypto";
import { constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { access, link, lstat, mkdir, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export const WORKTREE_POOL_MARKER = ".mission-control-worktree-pool";
export const WORKTREE_POOL_MARKER_VERSION = 1;

export interface WorktreePoolMarker {
  schemaVersion: typeof WORKTREE_POOL_MARKER_VERSION;
  poolId: string;
}

/** Pin both directories and the marker for an absent-slot review. ENOENT
 * on the leaf alone cannot distinguish a missing parent or detached volume. */
export function absentSlotIdentity(poolPath: string, poolId: string, path: string): string | null {
  try {
    const file = join(poolPath, WORKTREE_POOL_MARKER);
    const marker = lstatSync(file, { bigint: true });
    if (!marker.isFile() || marker.size > 4096n || parseMarker(readFileSync(file, "utf8"))?.poolId !== poolId) return null;
    const identity = [poolPath, dirname(path)].map(dir => {
      const stat = lstatSync(dir, { bigint: true });
      if (!stat.isDirectory() || realpathSync(dir) !== dir || stat.dev !== marker.dev) throw new Error("unverified parent");
      return [String(stat.dev), String(stat.ino)];
    });
    if (lstatSync(path, { throwIfNoEntry: false })) return null;
    return JSON.stringify([identity, String(marker.ino), String(marker.ctimeNs)]);
  } catch {
    return null;
  }
}

function parseMarker(raw: string): WorktreePoolMarker | null {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    return value.schemaVersion === WORKTREE_POOL_MARKER_VERSION &&
      typeof value.poolId === "string" && value.poolId.length > 0 && value.poolId.length <= 128
      ? { schemaVersion: WORKTREE_POOL_MARKER_VERSION, poolId: value.poolId }
      : null;
  } catch {
    return null;
  }
}

/**
 * What one read of a pool root's marker established. `absent` and `invalid` are positive
 * facts about the pool root: no marker file there, or one whose content (or kind of entry) is
 * not a marker. `unreadable` is a read that did not answer - an I/O error, exhausted
 * descriptors, a denied open - and says nothing about whether the marker is intact.
 */
export type WorktreePoolMarkerReading =
  | { kind: "present"; marker: WorktreePoolMarker }
  | { kind: "absent" }
  | { kind: "invalid" }
  | { kind: "unreadable"; reason: string };

/** Read the marker at one exact pool root, keeping "not there" apart from "could not read". */
export async function observeWorktreePoolMarker(poolPath: string): Promise<WorktreePoolMarkerReading> {
  let raw: string;
  try {
    raw = await readFile(join(poolPath, WORKTREE_POOL_MARKER), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    if (code === "EISDIR") return { kind: "invalid" };
    return { kind: "unreadable", reason: String(error) };
  }
  const marker = parseMarker(raw);
  return marker ? { kind: "present", marker } : { kind: "invalid" };
}

/** Read and validate the provider-neutral marker at one exact pool root. */
export async function readWorktreePoolMarker(poolPath: string): Promise<WorktreePoolMarker | null> {
  const reading = await observeWorktreePoolMarker(poolPath);
  return reading.kind === "present" ? reading.marker : null;
}

/**
 * Create the pool marker before any slot can be exposed, or verify the marker already
 * belongs to the same durable pool. A complete temporary file is hard-linked into place so
 * two daemon instances race safely: the destination never exposes the winner's partial bytes,
 * and a loser reads and verifies the complete linked inode.
 */
export async function ensureWorktreePoolMarker(poolPath: string, poolId: string): Promise<void> {
  await mkdir(poolPath, { recursive: true });
  const [stat, physical] = await Promise.all([lstat(poolPath), realpath(poolPath)]);
  if (!stat.isDirectory() || stat.isSymbolicLink() || physical !== resolve(poolPath)) {
    throw new Error(`native worktree pool root ${poolPath} is not an exact physical directory`);
  }
  const markerPath = join(poolPath, WORKTREE_POOL_MARKER);
  const marker: WorktreePoolMarker = { schemaVersion: WORKTREE_POOL_MARKER_VERSION, poolId };
  const temporaryPath = join(
    poolPath,
    `${WORKTREE_POOL_MARKER}.${process.pid}.${randomUUID()}.tmp`,
  );
  await writeFile(temporaryPath, `${JSON.stringify(marker)}\n`, { encoding: "utf8", flag: "wx" });
  try {
    try {
      await link(temporaryPath, markerPath);
    } catch (error) {
      const existing = await readWorktreePoolMarker(poolPath);
      if (existing?.poolId === poolId) return;
      throw new Error(
        `native worktree pool marker at ${markerPath} is missing, unreadable, or belongs to another pool`,
        { cause: error },
      );
    }
  } finally {
    await unlink(temporaryPath).catch(() => {});
  }
}

/**
 * Discover whether an absolute checkout-local path sits below a native pool marker without
 * opening SQLite or consulting MISSION_HOME. This is the seam Phase 3's hook installer uses.
 */
export async function findWorktreePoolMarker(
  subjectPath: string,
): Promise<{ poolPath: string; marker: WorktreePoolMarker } | null> {
  let current = resolve(subjectPath);
  try {
    await access(current, constants.F_OK);
  } catch {
    current = dirname(current);
  }
  for (let depth = 0; depth < 64; depth++) {
    const marker = await readWorktreePoolMarker(current);
    if (marker) return { poolPath: current, marker };
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return null;
}
