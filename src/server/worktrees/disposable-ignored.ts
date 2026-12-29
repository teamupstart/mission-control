import { randomUUID } from "node:crypto";
import { lstat as fsLstat, mkdir, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { WORKTREE_EVIDENCE_CLEANUP_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { STATE_DIR } from "../config.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { readFailureClass } from "../git/worktree-activity.ts";
import { removeTree } from "../util/remove-tree.ts";
import { mountWithin, systemMountPoints } from "./lease-output.ts";
import {
  containsNestedRepository,
  isRegenerableIgnoredPath,
  isRegenerableIgnoredSegment,
  looksLikeBareRepository,
  REGENERABLE_IGNORED_PREFIX,
} from "./orphaned-task-checkout.ts";

export const IGNORED_EVIDENCE_MANIFEST = ".manifest.json" as const;

export const IgnoredEvidenceManifestSchema = z.object({
  version: z.literal(1),
  createdAt: z.number().int().nonnegative(),
  checkoutName: z.string().min(1),
  originalCheckoutPath: z.string().min(1),
  state: z.enum(["held", "purging"]),
}).strict();

export type IgnoredEvidenceManifest = z.infer<typeof IgnoredEvidenceManifestSchema>;

export interface PreserveDisposableIgnoredOptions {
  filterRegenerable?: boolean;
  now?: () => number;
  mountPoints?: () => Promise<string[]>;
  remove?: (path: string) => Promise<void>;
  lstat?: typeof fsLstat;
}

/** Write `.manifest.json` atomically inside one ignored-evidence batch directory (mode 0o600). */
export async function writeEvidenceManifest(batchDir: string, manifest: IgnoredEvidenceManifest): Promise<void> {
  const parsed = IgnoredEvidenceManifestSchema.parse(manifest);
  const target = join(batchDir, IGNORED_EVIDENCE_MANIFEST);
  const staging = join(batchDir, `${IGNORED_EVIDENCE_MANIFEST}.${randomUUID()}`);
  try {
    await writeFile(staging, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(staging, target);
  } catch (error) {
    await unlink(staging).catch(() => {});
    throw error;
  }
}

function isSafeRelativeEntry(entry: string): boolean {
  return !entry.includes("\uFFFD") &&
    !entry.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git");
}

function conflictsWithEvidenceManifest(entry: string): boolean {
  const first = entry.split("/")[0]?.toLowerCase();
  return first === IGNORED_EVIDENCE_MANIFEST.toLowerCase();
}

async function ancestorIsRepository(
  checkoutPath: string,
  entry: string,
  cache: Map<string, boolean | null>,
): Promise<boolean | null> {
  const parts = entry.split("/");
  if (parts.length <= 1) return false;
  let current = checkoutPath;
  for (let i = 0; i < parts.length - 1; i++) {
    current = join(current, parts[i]!);
    let result = cache.get(current);
    if (result === undefined) {
      try {
        const names = new Set(await readdir(current));
        result = names.has(".git") || looksLikeBareRepository(names);
      } catch {
        result = null;
      }
      cache.set(current, result);
    }
    if (result !== false) return result;
  }
  return false;
}

async function prepareEvidenceBatch(checkoutPath: string, createdAt: number): Promise<string> {
  const state = await realpath(STATE_DIR);
  const evidence = join(state, "worktree-ignored-evidence");
  const slot = join(evidence, basename(checkoutPath));
  for (const dir of [evidence, slot]) {
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (await realpath(dir) !== dir || !(await fsLstat(dir)).isDirectory()) throw new Error("Indirect evidence directory");
  }
  const batch = join(slot, `${createdAt}-${randomUUID()}`);
  await mkdir(batch, { mode: 0o700 });
  return batch;
}

async function moveEntriesToBatch(
  checkoutPath: string,
  batch: string,
  entries: readonly string[],
  blocker: () => string | null,
): Promise<string | null> {
  for (const entry of entries) {
    const source = join(checkoutPath, entry);
    const dest = join(batch, entry);
    await mkdir(dirname(dest), { recursive: true });
    if (await realpath(dirname(source)) !== dirname(source) || await realpath(dirname(dest)) !== dirname(dest)) {
      return "an ignored checkout path changed before it could be preserved";
    }
    const held = blocker();
    if (held) return held;
    await rename(source, dest);
  }
  return null;
}

interface PlannedDeletion {
  source: string;
  kind: "symlink" | "directory" | "file";
  dev: number;
  ino: number;
}

/**
 * Preserve ignored files from a disposable Git worktree before teardown.
 *
 * When `worktree-evidence-cleanup` is off, moves every ignored entry into
 * `MISSION_HOME/worktree-ignored-evidence/<checkout-name>/<timestamp>-<uuid>/` with no manifest.
 * When on, deletes recognised regenerable entries in place safely (unlinking symlinks without
 * following them, refusing cross-device or mounted directories, and preserving any directory
 * that holds or may hold a nested repository) and moves only unrecognised entries alongside an
 * atomic `.manifest.json`.
 */
export async function preserveDisposableIgnored(
  checkout: string,
  entries: readonly string[],
  blocker: () => string | null,
  options: PreserveDisposableIgnoredOptions = {},
): Promise<string | null> {
  try {
    const statPath = options.lstat ?? fsLstat;
    const now = options.now ?? Date.now;
    const filterRegenerable = options.filterRegenerable ?? featureEnabled(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID);

    const path = join(await realpath(dirname(checkout)), basename(checkout));
    const checkoutStat = await statPath(path);
    if (await realpath(path) !== path || !checkoutStat.isDirectory()) {
      return "disposable checkout path changed before ignored files could be preserved";
    }
    for (const entry of entries) {
      if (!isSafeRelativeEntry(entry)) return "ignored checkout paths could not be verified";
    }

    if (!filterRegenerable) {
      const batch = await prepareEvidenceBatch(path, Math.trunc(now()));
      return await moveEntriesToBatch(path, batch, entries, blocker);
    }

    const recognised: string[] = [];
    const unrecognised: string[] = [];
    for (const entry of entries) {
      if (isRegenerableIgnoredPath(entry)) recognised.push(entry);
      else unrecognised.push(entry);
    }

    if (unrecognised.some(conflictsWithEvidenceManifest)) {
      return "an ignored checkout path conflicts with evidence metadata";
    }

    let cachedMounts: string[] | null = null;
    const getMountPoints = async (): Promise<string[]> => {
      cachedMounts ??= await (options.mountPoints ?? systemMountPoints)();
      return cachedMounts;
    };

    const ancestorRepoCache = new Map<string, boolean | null>();
    const deletions: PlannedDeletion[] = [];
    for (const entry of recognised) {
      const held = blocker();
      if (held) return held;
      const source = join(path, entry);
      let info: Awaited<ReturnType<typeof fsLstat>>;
      try {
        info = await statPath(source);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (await realpath(dirname(source)) !== dirname(source)) {
        return "an ignored checkout path changed before it could be preserved";
      }
      if (info.isSymbolicLink()) {
        const insideRepo = await ancestorIsRepository(path, entry, ancestorRepoCache);
        if (insideRepo !== false) {
          unrecognised.push(entry);
          continue;
        }
        deletions.push({ source, kind: "symlink", dev: info.dev, ino: info.ino });
        continue;
      }
      if (info.isDirectory()) {
        if (info.dev !== checkoutStat.dev) {
          return "another volume is mounted at an ignored checkout path; nothing was deleted";
        }
        const mounted = await mountWithin(source, getMountPoints);
        if (mounted !== null) {
          return "another volume is mounted inside an ignored checkout path; nothing was deleted";
        }
        const insideRepo = await ancestorIsRepository(path, entry, ancestorRepoCache);
        if (insideRepo !== false) {
          unrecognised.push(entry);
          continue;
        }
        const nested = await containsNestedRepository(source);
        if (nested !== false) {
          unrecognised.push(entry);
          continue;
        }
        deletions.push({ source, kind: "directory", dev: info.dev, ino: info.ino });
        continue;
      }
      if (info.dev !== checkoutStat.dev) {
        return "another volume is mounted at an ignored checkout path; nothing was deleted";
      }
      const parts = entry.split("/");
      const parentRegenerable = parts.slice(0, -1).some(isRegenerableIgnoredSegment);
      const isTmpFile = parts.at(-1)?.startsWith(REGENERABLE_IGNORED_PREFIX) ?? false;
      if (!parentRegenerable && !isTmpFile) {
        unrecognised.push(entry);
        continue;
      }
      const insideRepo = await ancestorIsRepository(path, entry, ancestorRepoCache);
      if (insideRepo !== false) {
        unrecognised.push(entry);
        continue;
      }
      deletions.push({ source, kind: "file", dev: info.dev, ino: info.ino });
    }

    const remove = options.remove ?? ((target: string) => removeTree(target));
    for (const item of deletions) {
      const held = blocker();
      if (held) return held;
      let latest: Awaited<ReturnType<typeof fsLstat>>;
      try {
        latest = await statPath(item.source);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (await realpath(dirname(item.source)) !== dirname(item.source)) {
        return "an ignored checkout path changed before it could be preserved";
      }
      if (latest.dev !== item.dev || latest.ino !== item.ino) {
        return "an ignored checkout path changed before it could be preserved";
      }
      if (item.kind === "symlink") {
        if (!latest.isSymbolicLink()) return "an ignored checkout path changed before it could be preserved";
        await unlink(item.source);
      } else if (item.kind === "directory") {
        if (!latest.isDirectory()) return "an ignored checkout path changed before it could be preserved";
        await remove(item.source);
      } else {
        if (latest.isSymbolicLink() || latest.isDirectory()) {
          return "an ignored checkout path changed before it could be preserved";
        }
        await unlink(item.source);
      }
    }

    if (unrecognised.length === 0) return null;

    const held = blocker();
    if (held) return held;
    const createdAt = Math.trunc(now());
    const batch = await prepareEvidenceBatch(path, createdAt);
    await writeEvidenceManifest(batch, {
      version: 1,
      createdAt,
      checkoutName: basename(path),
      originalCheckoutPath: path,
      state: "held",
    });
    return await moveEntriesToBatch(path, batch, unrecognised, blocker);
  } catch (error) {
    // A partial preservation leaves the moved entries in evidence and everything else in the checkout.
    const reason = readFailureClass(error);
    return reason === "unknown" ? "ignored checkout files could not be preserved"
      : `ignored checkout files could not be preserved (${reason})`;
  }
}
