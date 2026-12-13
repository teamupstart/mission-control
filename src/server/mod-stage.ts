import { randomBytes } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { MOD_MARKETPLACE, MOD_PLUGIN_NAMES, RETIRED_MOD, SHIPPED_MOD } from "@shared/mod-plugins.ts";

/** The shipped plugin's folder in the marketplace: where its manifest and version live. */
const PLUGIN_DIR = MOD_PLUGIN_NAMES[SHIPPED_MOD];

/** A state-home override must not register a pooled checkout, including through a symlink. */
export async function refuseCheckoutDestination(path: string, home: string = homedir()): Promise<void> {
  // The walk stops at the user's home directory without looking in it: someone who keeps dotfiles in
  // a git repository there has not put the mod inside a project checkout, and the default state
  // directory is directly under their home. A destination outside home is walked up to the root.
  let homeReal: string | null = null;
  try { homeReal = await realpath(home); } catch { /* an unreadable home just does not bound the walk */ }
  const missing: string[] = [];
  let ancestor = resolve(path);
  while (true) {
    try { ancestor = join(await realpath(ancestor), ...missing); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing.unshift(basename(ancestor));
      ancestor = dirname(ancestor);
    }
  }
  while (true) {
    if (homeReal !== null && ancestor === homeReal) return;
    let checkout = false;
    try {
      const metadata = await stat(join(ancestor, ".git"));
      // An empty .git directory is not a checkout (some managed temp roots carry one).
      checkout = metadata.isFile() || (metadata.isDirectory() && (await lstat(join(ancestor, ".git/HEAD"))).isFile());
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (checkout) throw new Error("Refusing to register a mod stage inside a checkout. Set MISSION_HOME to a persistent state directory outside the checkout.");
    const parent = dirname(ancestor);
    if (parent === ancestor) return;
    ancestor = parent;
  }
}

/**
 * Stages the built mod folder marketplace at `{stateDir}/mod` (spec 7.10a).
 *
 * The build is written to a sibling folder and renamed into place; it is never copied onto the
 * published path. Rewriting files under a path a running Claude Code has open leaves it reading a
 * half-replaced mod, and the repository's rule for native addons (`scripts/native-addon-publish.mjs`)
 * applies for the same reason: a rename publishes a new inode and leaves the old one alone. When a
 * previous build is there it is renamed aside first and removed after the new one is in, and put
 * back if the swap fails, so a failed publish leaves the old mod where it was. The one exception is
 * a swap that fails and then also fails to put the old mod back: the published path is then empty,
 * the thrown error says so and names the kept backup folder, and the person moves it back by hand.
 */


export interface StagedMod {
  /** The folder marketplace root, `dest`. */
  dest: string;
  /** The plugin folder inside it. */
  pluginDir: string;
  /** The `version` in the staged `plugin.json`. */
  version: string;
}

/** The version in a mod build's `plugin.json`, or throws when the folder is not a mod build. */
export async function readModVersion(root: string): Promise<string> {
  const raw = await readFile(join(root, PLUGIN_DIR, ".claude-plugin", "plugin.json"), "utf8");
  let parsed: { version?: unknown };
  try {
    parsed = JSON.parse(raw) as { version?: unknown };
  } catch {
    throw new Error(root + " has a plugin.json that is not valid JSON");
  }
  if (typeof parsed.version !== "string" || parsed.version === "") throw new Error(root + " has a plugin.json with no version");
  return parsed.version;
}

/**
 * The folder marketplace's manifest, read and checked rather than only found: `claude plugin
 * marketplace add` rejects one that is unreadable or does not list the mod, and by then the
 * published mod would already have been replaced.
 */
async function assertMarketplace(root: string): Promise<void> {
  const file = join(root, ".claude-plugin", "marketplace.json");
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw new Error(root + " has a marketplace.json that is missing or not valid JSON; run `npm run build:mod`");
  }
  const m = manifest as { name?: unknown; plugins?: unknown } | null;
  const version = await readModVersion(root);
  const listed = (name: string) => Array.isArray(m?.plugins)
    ? m.plugins.find((p) => typeof p === "object" && p !== null && (p as { name?: unknown }).name === name) as { source?: unknown; version?: unknown } | undefined
    : undefined;
  // The shipped mod, at its own folder and the build's one version.
  const name = PLUGIN_DIR;
  const listing = listed(name);
  if (typeof m !== "object" || m === null || m.name !== MOD_MARKETPLACE || listing?.source !== `./${name}`) {
    throw new Error(root + " has a marketplace.json that is not the " + MOD_MARKETPLACE + " marketplace listing the " + name + " plugin; run `npm run build:mod`");
  }
  if (listing.version !== version) throw new Error(root + " has inconsistent marketplace and plugin versions; run `npm run build:mod`");
  // A marketplace that still offers the retired v1 mod would let Claude Code install it beside v2.
  if (listed(MOD_PLUGIN_NAMES[RETIRED_MOD])) {
    throw new Error(root + " has a marketplace.json that still lists the retired " + MOD_PLUGIN_NAMES[RETIRED_MOD] + " plugin; run `npm run build:mod`");
  }
}

async function assertBuild(source: string): Promise<void> {
  const name = PLUGIN_DIR;
  for (const file of [join(".claude-plugin", "marketplace.json"), join(name, ".claude-plugin", "plugin.json"), join(name, "hooks", "register.js")]) {
    try {
      if (!(await stat(join(source, file))).isFile()) throw new Error("not a file");
    } catch {
      throw new Error(source + " is not a mod build (missing " + file + "); run `npm run build:mod`");
    }
  }
  await assertMarketplace(source);
}

/** Whether a process with this id is running (and so may be mid-stage). */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Removes staging copies and backups that an earlier run left beside `dest` (it was killed between
 * the publish and its cleanup, or its cleanup failed). A sibling whose process is still running is
 * left alone. A `.old-` backup is removed only while a published mod exists: when `dest` is missing,
 * the backup may be the only copy of the working mod, and an earlier error named it for restoring by hand.
 */
async function sweepStaleSiblings(dest: string): Promise<void> {
  const parent = dirname(dest);
  const name = basename(dest);
  let entries: string[];
  try {
    entries = await readdir(parent);
  } catch {
    return;
  }
  const published = await stat(dest).then((s) => s.isDirectory(), () => false);
  for (const entry of entries) {
    const match = new RegExp("^" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\.(staging|old)-(\\d+)-[0-9a-f]+$").exec(entry);
    if (!match) continue;
    const pid = Number(match[2]);
    if (pid !== process.pid && isRunning(pid)) continue;
    if (match[1] === "old" && !published) continue;
    await rm(join(parent, entry), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Every file, symlink and directory under `root`, as sorted relative paths with a kind. */
async function listTree(root: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of (await readdir(join(root, prefix), { withFileTypes: true })).sort((x, y) => (x.name < y.name ? -1 : 1))) {
    const rel = prefix === "" ? entry.name : join(prefix, entry.name);
    if (entry.isDirectory()) {
      out.push("d " + rel, ...(await listTree(root, rel)));
    } else out.push((entry.isSymbolicLink() ? "l " : "f ") + rel);
  }
  return out;
}

/**
 * Whether the published mod is already exactly this build: the same files, symlinks and folders, and
 * the same bytes in every file. Then staging would copy, validate and swap the same bytes back in, and
 * the swap's moment with no mod at the published path would be paid for nothing. Any difference, an
 * extra or missing file anywhere in the tree, or anything that cannot be read, means stage as usual.
 */
export async function publishedIsCurrent(source: string, published: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([listTree(source), listTree(published)]);
    if (a.length !== b.length || a.some((entry, i) => entry !== b[i])) return false;
    // A build always has its plugin manifest; two empty folders are not a mod to skip over.
    if (!a.includes("f " + join(PLUGIN_DIR, ".claude-plugin", "plugin.json"))) return false;
    for (const entry of a) {
      const kind = entry[0];
      const rel = entry.slice(2);
      if (kind === "d") continue;
      if (kind === "l") {
        if ((await readlink(join(source, rel))) !== (await readlink(join(published, rel)))) return false;
        continue;
      }
      const [x, y] = await Promise.all([readFile(join(source, rel)), readFile(join(published, rel))]);
      if (!x.equals(y)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

interface StageOptions {
  source: string;
  dest: string;
  /** The rename used to publish; a test injects one that fails part way through the swap. */
  rename?: typeof rename;
  /** The copy into the staging folder; a test injects one whose result differs from the source. */
  copy?: typeof cp;
  /**
   * Run on the copy before anything is renamed. A rejection refuses the build and leaves the
   * published mod as it was, so a build that setup's own checks reject never displaces a working one.
   */
  validate?: (stagingDir: string) => Promise<void>;
  /** How long to wait for another run that is staging the same mod, in ms. Default 30 s. */
  lockTimeoutMs?: number;
  /** The user's home directory, where the checkout guard stops. Defaults to the real one. */
  home?: string;
  /** The caller already holds the lock through `withModLock`, and so `stageMod` must not take it again. */
  locked?: boolean;
}

async function stageModLocked(options: StageOptions): Promise<StagedMod> {
  const { source, dest } = options;
  const move = options.rename ?? rename;
  const copy = options.copy ?? cp;
  // A source that is not a usable build is refused before anything is copied.
  await assertBuild(source);
  await readModVersion(source);
  const suffix = process.pid + "-" + randomBytes(4).toString("hex");
  const staging = dest + ".staging-" + suffix;
  const previous = dest + ".old-" + suffix;
  await mkdir(dirname(dest), { recursive: true });
  await sweepStaleSiblings(dest);
  // What gets published is what was copied, so it is the copy that is validated, not the source
  // read a moment earlier: the source may have changed while it was being copied.
  let version: string;
  try {
    await copy(source, staging, { recursive: true });
    await assertBuild(staging);
    version = await readModVersion(staging);
    await options.validate?.(staging);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  let movedAside = false;
  try {
    try {
      await move(dest, previous);
      movedAside = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await move(staging, dest);
  } catch (error) {
    // Put the old mod back first: the published path must not stay empty because tidying failed.
    if (movedAside) {
      try {
        await move(previous, dest);
      } catch (restoreError) {
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
        // The published path is now empty. Say so, and leave the old build where it is.
        throw new Error(
          "publishing the new mod failed (" + describeError(error) + ") and putting the previous mod back failed too (" + describeError(restoreError) + "); the previous build is at " + previous + " and must be moved back to " + dest + " by hand",
        );
      }
    }
    // Removing the staging copy is best effort; it must not mask the publish error.
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  // The new mod is live. A backup folder that cannot be removed is not a reason to report the
  // publish as failed, and the caller must still go on to install what was published.
  if (movedAside) await rm(previous, { recursive: true, force: true }).catch(() => undefined);
  return { dest, pluginDir: join(dest, PLUGIN_DIR), version };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A lock this old is taken to be left by a run that hung or was killed, whatever its process id says. */
const LOCK_STALE_MS = 15 * 60 * 1000;

/**
 * Takes the lock that serializes stagers of one `dest`: a `{dest}.lock` folder, created atomically.
 * Without it two overlapping runs could each rename the other's freshly published build aside as
 * its own backup and then delete it. A lock whose owner is gone (or is very old) is taken over; one
 * whose owner is running is waited for, then reported, so the person is told rather than left
 * with a mod one run silently removed.
 */
async function acquireLock(dest: string, timeoutMs: number): Promise<() => Promise<void>> {
  const lock = dest + ".lock";
  const owner = join(lock, "owner");
  const deadline = Date.now() + timeoutMs;
  await mkdir(dirname(dest), { recursive: true });
  for (;;) {
    try {
      await mkdir(lock);
      await writeFile(owner, String(process.pid));
      return () => rm(lock, { recursive: true, force: true }).catch(() => undefined);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let pid = NaN;
    let age = 0;
    try {
      pid = Number((await readFile(owner, "utf8")).trim());
      age = Date.now() - (await stat(owner)).mtimeMs;
    } catch {
      // No owner file yet: the holder is between creating the folder and writing it. Judge by the folder's age.
      age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
    }
    const dead = Number.isInteger(pid) && pid > 0 ? !isRunning(pid) : age > 5000;
    if (dead || age > LOCK_STALE_MS) {
      await rm(lock, { recursive: true, force: true }).catch(() => undefined);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error("another mctl setup (process " + (Number.isInteger(pid) ? pid : "unknown") + ") is staging the mod; wait for it to finish, then run `mctl setup` again");
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Runs `fn` while holding the lock that serializes everything that changes the published mod and its
 * installation. A caller that goes on to run `claude plugin` commands holds it across them too, and
 * passes `locked: true` to `stageMod`, so two overlapping runs cannot act on the same stale snapshot.
 */
export async function withModLock<T>(dest: string, fn: () => Promise<T>, timeoutMs = 30_000): Promise<T> {
  const release = await acquireLock(dest, timeoutMs);
  try {
    return await fn();
  } finally {
    await release();
  }
}

export async function stageMod(options: StageOptions): Promise<StagedMod> {
  await refuseCheckoutDestination(options.dest, options.home);
  if (options.locked) return stageModLocked(options);
  const release = await acquireLock(options.dest, options.lockTimeoutMs ?? 30_000);
  try {
    return await stageModLocked(options);
  } finally {
    await release();
  }
}
