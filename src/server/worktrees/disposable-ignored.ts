import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, readdir, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { z } from "zod";
import { WORKTREE_EVIDENCE_CLEANUP_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { STATE_DIR } from "../config.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { readFailureClass } from "../git/worktree-activity.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { run } from "../util/exec.ts";
import { removeTree, type RemoveTreeOptions } from "../util/remove-tree.ts";
import { mountWithin, systemMountPoints } from "./lease-output.ts";
import { measureLeftoverBytes } from "./leftovers.ts";
import {
  answered, containsNestedRepository, looksLikeBareRepository, regenerableIgnoredDirectory,
} from "./orphaned-task-checkout.ts";

// What happens to a disposable checkout's Git-ignored files when the checkout is removed.
//
// Everything is kept by default: it moves to `worktree-ignored-evidence`, out of the checkout Git
// is about to remove. With `worktree-evidence-cleanup` on, an entry is deleted instead only when
// every part of one rule holds:
//
//  1. Git ignores it, and it is, or is inside, a directory with a name from the shared
//     regenerable list (`orphaned-task-checkout.ts`).
//  2. Git tracks nothing in that directory. A name alone proves nothing: a repository that
//     commits its `dist` keeps source there, and an ignored file beside it can be anybody's.
//  3. A directory to delete is on the checkout's own volume, has no volume mounted in it, and
//     holds no repository of its own. The one exception is a Swift package's `.build`: SwiftPM
//     clones each dependency into it, so those exact clones are build output too.
//  4. No folder above it in the checkout is a repository of its own.
//
// Whatever fails 1, 2, 4 or the repository check is kept. A volume boundary refuses the removal.

/** Where kept entries go, as `<checkout-name>/<timestamp>-<uuid>/`. `IgnoredEvidenceStore` expires them. */
export const WORKTREE_IGNORED_EVIDENCE_DIR = join(STATE_DIR, "worktree-ignored-evidence");

/** The file that describes one batch, beside the entries it holds. */
export const IGNORED_EVIDENCE_MANIFEST = ".manifest.json";

/** `purging` marks a batch whose deletion has started, so an interrupted one can be finished. */
export const IgnoredEvidenceManifestSchema = z.object({
  version: z.literal(1),
  createdAt: z.number().int().nonnegative(),
  checkoutName: z.string().min(1),
  originalCheckoutPath: z.string().min(1),
  state: z.enum(["held", "purging"]),
}).strict();
export type IgnoredEvidenceManifest = z.infer<typeof IgnoredEvidenceManifestSchema>;

/** Replace a batch's manifest whole: a crash leaves the old one or the new one. */
export async function writeEvidenceManifest(batchDir: string, manifest: IgnoredEvidenceManifest): Promise<void> {
  const staged = join(batchDir, `${IGNORED_EVIDENCE_MANIFEST}.${randomUUID()}`);
  try {
    await writeFile(staged, `${JSON.stringify(IgnoredEvidenceManifestSchema.parse(manifest))}\n`, { mode: 0o600, flag: "wx" });
    await rename(staged, join(batchDir, IGNORED_EVIDENCE_MANIFEST));
  } catch (error) {
    await unlink(staged).catch(() => {});
    throw error;
  }
}

export interface DisposableIgnoredOptions {
  /** Overrides the live `worktree-evidence-cleanup` flag. */
  filterRegenerable?: boolean;
  /**
   * The caller's safety checks, awaited right before each deletion and before anything moves
   * after one. `deleted` names the entries already gone, which the ignored inventory now lacks.
   */
  recheck?: (deleted: ReadonlySet<string>) => Promise<string | null>;
  now?: () => number;
  mountPoints?: () => Promise<string[]>;
  remove?: (path: string, options: RemoveTreeOptions) => Promise<void>;
  measure?: (path: string) => Promise<number | null>;
}

/** A reason the checkout stays, already fit to show. */
class Refusal extends Error {}

const CHANGED = "an ignored checkout path changed before it could be preserved";

/**
 * Clear a disposable checkout's ignored entries before Git removes it: delete the recognised
 * rebuildable ones while `worktree-evidence-cleanup` is on, and move every other one to evidence.
 * Returns why it stopped, or null. A stop leaves what it had not reached in the checkout, so the
 * next attempt starts from a fresh inventory.
 */
export async function preserveDisposableIgnored(
  checkout: string, entries: readonly string[], blocker: () => string | null, options: DisposableIgnoredOptions = {},
): Promise<string | null> {
  const filtering = () => options.filterRegenerable ?? featureEnabled(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID);
  let action = "preserved";
  try {
    const path = join(await realpath(dirname(checkout)), basename(checkout));
    const root = await lstat(path, { bigint: true });
    if (await realpath(path) !== path || !root.isDirectory()) {
      return "disposable checkout path changed before ignored files could be preserved";
    }
    if (!filtering()) {
      await moveToEvidence(path, entries, blocker);
      return null;
    }
    for (const entry of entries) assertEntry(entry);
    if (entries.some((entry) => entry.split("/")[0]!.toLowerCase() === IGNORED_EVIDENCE_MANIFEST)) {
      return "an ignored checkout file has the name of the evidence manifest";
    }
    const measure = options.measure ?? measureLeftoverBytes;
    const tally = { deleted: { entries: 0, bytes: 0 as number | null }, kept: { entries: 0, bytes: 0 as number | null } };
    const add = (to: { entries: number; bytes: number | null }, count: number, bytes: number | null) => {
      to.entries += count;
      to.bytes = to.bytes === null || bytes === null ? null : to.bytes + bytes;
    };
    const deleted = new Set<string>();
    let outcome = "stopped";
    try {
      const { rebuildable, kept } = await partition(path, root, entries, options.mountPoints);
      for (const { entry, swiftPackage } of rebuildable) {
        action = "deleted";
        const source = join(path, entry);
        const bytes = await measure(source);
        const before = await rebuildableState(path, entry, root, swiftPackage, options.mountPoints);
        if (before.repository) throw new Refusal(CHANGED);
        const refused = await options.recheck?.(deleted);
        if (refused) throw new Refusal(refused);
        // The recheck can take a while. The entry it vouched for must be the one deleted.
        const info = await lstat(source, { bigint: true });
        if (await realpath(dirname(source)) !== dirname(source) || !sameEntry(info, before.info)) {
          throw new Refusal(CHANGED);
        }
        const held = filtering() ? blocker() : "worktree evidence cleanup was turned off during cleanup";
        if (held) throw new Refusal(held);
        // `unlink` removes a link itself. Its target, such as the main checkout's install, stays.
        // A volume mounted below the entry since the mount check stops `rm` instead of being emptied.
        await (info.isDirectory() ? (options.remove ?? removeTree)(source, { oneFileSystem: true }) : unlink(source));
        deleted.add(entry);
        add(tally.deleted, 1, bytes);
      }
      action = "preserved";
      if (kept.length) {
        // The deletions above can take minutes, so what is left is checked again before it moves.
        const refused = deleted.size ? await options.recheck?.(deleted) : null;
        if (refused) throw new Refusal(refused);
        const createdAt = (options.now ?? Date.now)();
        await moveToEvidence(path, kept, blocker, {
          version: 1, createdAt, checkoutName: basename(path), originalCheckoutPath: path, state: "held",
        }, async (batch, moved) => add(tally.kept, moved, await measure(batch)));
      }
      outcome = "cleared";
    } finally {
      if (tally.deleted.entries || tally.kept.entries) {
        console.info(`[worktrees] ${JSON.stringify({ event: "ignored_files", checkout: basename(path).slice(0, 80), outcome, ...tally })}`);
      }
    }
    return null;
  } catch (error) {
    if (error instanceof Refusal) return error.message;
    // A partial pass leaves the moved entries in evidence and everything else in the checkout.
    const reason = readFailureClass(error);
    return reason === "unknown" ? `ignored checkout files could not be ${action}`
      : `ignored checkout files could not be ${action} (${reason})`;
  }
}

function assertEntry(entry: string): void {
  if (entry.includes("\uFFFD") || entry.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    throw new Refusal("ignored checkout paths could not be verified");
  }
}

/** Split the ignored entries by the rule at the top of this file. Reads only. */
async function partition(
  path: string, root: BigIntStats, entries: readonly string[], mountPoints: () => Promise<string[]> = systemMountPoints,
): Promise<{ rebuildable: Array<{ entry: string; swiftPackage: boolean }>; kept: string[] }> {
  const directories = new Map<string, string>();
  for (const entry of entries) {
    const source = join(path, entry);
    if (await realpath(dirname(source)) !== dirname(source)) throw new Refusal(CHANGED);
    const info = await lstat(source);
    // A linked `node_modules` is the directory's stand-in, and only the link would be removed.
    const directory = regenerableIgnoredDirectory(info.isDirectory() || info.isSymbolicLink() ? `${entry}/` : entry);
    if (directory) directories.set(entry, directory);
  }
  const tracked = directories.size ? await trackedPaths(path) : null;
  // Git can list a folder's files one by one, so this pass reads each folder above them, and the
  // mount table, once. The checks before each deletion read the mount table again.
  const repositories = new Map<string, boolean>();
  let mounts: Promise<string[]> | undefined;
  const mountsOnce = () => mounts ??= mountPoints();
  const rebuildable: Array<{ entry: string; swiftPackage: boolean }> = [];
  const kept: string[] = [];
  for (const entry of entries) {
    const directory = directories.get(entry);
    if (!directory || !tracked || tracked.folded.has(directory.toLowerCase()) || await insideRepository(path, entry, repositories)) {
      kept.push(entry);
      continue;
    }
    const swiftPackage = entry === directory && basename(entry) === ".build" &&
      tracked.files.has(join(dirname(entry), "Package.swift"));
    if ((await rebuildableState(path, entry, root, swiftPackage, mountsOnce)).repository) kept.push(entry);
    else rebuildable.push({ entry, swiftPackage });
  }
  return { rebuildable, kept };
}

/** Whether a folder between the checkout and the entry is, or may be, a repository of its own. */
async function insideRepository(path: string, entry: string, known: Map<string, boolean>): Promise<boolean> {
  for (let at = dirname(entry); at !== "."; at = dirname(at)) {
    let repository = known.get(at);
    if (repository === undefined) {
      const names = await readdir(join(path, at)).catch(() => null);
      repository = !names || names.includes(".git") || looksLikeBareRepository(new Set(names));
      known.set(at, repository);
    }
    if (repository) return true;
  }
  return false;
}

/** Linux can give a replacement the inode number just freed, so its type and creation time count too. */
function sameEntry(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs &&
    a.isDirectory() === b.isDirectory() && a.isSymbolicLink() === b.isSymbolicLink();
}

/** The entry's stats and whether it holds, or may hold, a repository. Refuses a volume boundary. */
async function rebuildableState(
  path: string, entry: string, root: BigIntStats, swiftPackage: boolean, mountPoints: () => Promise<string[]> = systemMountPoints,
) {
  const source = join(path, entry);
  const info = await lstat(source, { bigint: true });
  // A volume can be mounted above the entry too, and one bind-mounted from the same disk has the
  // same device number. So the whole top folder is checked, unless the entry is a file or link at
  // the top itself: a link's target is not what gets deleted.
  const top = entry.split("/")[0]!;
  if (info.dev !== root.dev || ((info.isDirectory() || top !== entry) && await mountWithin(join(path, top), mountPoints) !== null)) {
    throw new Refusal("another volume is mounted in an ignored checkout directory");
  }
  if (!info.isDirectory()) return { info, repository: false };
  const cloned = swiftPackage && await lstat(join(source, "workspace-state.json")).then((state) => state.isFile(), () => false);
  const mirrors = new Set(cloned ? await readdir(join(source, "repositories")).catch(() => []) : []);
  const repository = await containsNestedRepository(source, (directory, bare) => {
    if (!cloned) return false;
    const [folder, inner, name, ...deeper] = relative(source, directory).split("/");
    const own = folder === "checkouts" || folder === "repositories";
    if (name === undefined) return own && inner !== undefined;
    // A build that sets `--cache-path` inside `.build` has SwiftPM keep a copy of each mirror there.
    return !own && bare && inner === "repositories" && !deeper.length && mirrors.has(name);
  });
  return { info, repository: repository !== false };
}

/**
 * Every tracked file, and in lower case every tracked file and directory above one: ignoring case
 * there finds more tracked directories, which keeps more.
 */
async function trackedPaths(path: string): Promise<{ files: ReadonlySet<string>; folded: ReadonlySet<string> }> {
  const listed = await run("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", path, "ls-files", "-z"], {
    env: isolatedGitEnvironment(), timeoutMs: 30_000,
  });
  if (!answered(listed)) throw new Refusal("tracked checkout files could not be read");
  const files = new Set(listed.stdout.split("\0").filter(Boolean));
  const folded = new Set<string>();
  for (const file of files) {
    let at = file.toLowerCase();
    while (at && !folded.has(at)) {
      folded.add(at);
      at = at.slice(0, Math.max(0, at.lastIndexOf("/")));
    }
  }
  return { files, folded };
}

/** Rename entries into a new evidence batch, with a manifest when one is given. */
async function moveToEvidence(
  path: string, entries: readonly string[], blocker: () => string | null, manifest?: IgnoredEvidenceManifest,
  settled?: (batch: string, moved: number) => Promise<void>,
): Promise<void> {
  const state = await realpath(STATE_DIR);
  const evidence = join(state, basename(WORKTREE_IGNORED_EVIDENCE_DIR));
  const slot = join(evidence, basename(path));
  for (const dir of [evidence, slot]) {
    await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (await realpath(dir) !== dir || !(await lstat(dir)).isDirectory()) throw new Error("Indirect evidence directory");
  }
  const batch = join(slot, `${manifest?.createdAt ?? Date.now()}-${randomUUID()}`);
  await mkdir(batch, { mode: 0o700 });
  let moved = 0;
  try {
    if (manifest) await writeEvidenceManifest(batch, manifest);
    for (const entry of entries) {
      assertEntry(entry);
      const source = join(path, entry);
      const dest = join(batch, entry);
      await mkdir(dirname(dest), { recursive: true });
      if (await realpath(dirname(source)) !== dirname(source) || await realpath(dirname(dest)) !== dirname(dest)) {
        throw new Refusal(CHANGED);
      }
      const held = blocker();
      if (held) throw new Refusal(held);
      await rename(source, dest);
      moved++;
    }
  } finally {
    if (moved) await settled?.(batch, moved);
    else if (manifest && (await readdir(batch)).every((name) => name === IGNORED_EVIDENCE_MANIFEST)) {
      // Nothing moved, so a retry does not leave a trail of batches that hold only a manifest.
      await unlink(join(batch, IGNORED_EVIDENCE_MANIFEST)).catch(() => {});
      await rmdir(batch).catch(() => {});
    }
  }
}
