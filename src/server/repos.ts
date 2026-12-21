import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { access, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { STATE_DIR, envVar } from "./config.ts";
import { run, runUnanswered } from "./util/exec.ts";
import { bareRepositoryStatus, isBareRepository, mainRepoRoot } from "./util/git.ts";
import { indexedDirectories } from "./repo-index-config.ts";
import { z } from "zod";
import {
  BaselineSeedSchema,
  SKIPPED_DIRECTORY_NAMES,
  arrivalState,
  insideTrustedFolder,
  readArrivalStateStrict,
  depthBelow,
  markTrustedWhenUnsearched,
  recordWalk,
  searchedBefore,
  type ArrivalState,
  type BaselineSeed,
  type WalkedRoot,
} from "./repo-first-seen.ts";
import { ArrivalRecordUnavailableError, TrustChangeBlockedError, type TrustChange } from "./trust/trust-change.ts";

/**
 * Index the git repositories a dispatch can target. The dispatch form needs the
 * user's *repos* - not the live sessions' cwds, which are throwaway worktrees the
 * harness itself created. We scan the configured indexed directories for git
 * checkouts and hand back their top-level paths.
 */

/**
 * A millisecond setting from the environment, or `fallback` when it is unset, blank, not a
 * finite number, negative, or zero where zero means nothing. `Number("60s")` is NaN and
 * `Number("")` is 0, and either one passed to `setTimeout` fires at once - which would abandon
 * every walk as a stalled mount, or quietly turn the cache off.
 */
function durationMs(name: string, fallback: number, { allowZero }: { allowZero: boolean }): number {
  const raw = envVar(name);
  if (raw === undefined || !raw.trim()) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || (value === 0 && !allowZero)) return fallback;
  return value;
}

/**
 * How old a scan may be before a read starts a rescan behind it. An ordinary read never
 * WAITS on age (see `listRepos`); only a `fresh` or `rescan` read does.
 */
const CACHE_TTL_MS = durationMs("REPOS_CACHE_MS", 30_000, { allowZero: true });
/**
 * How long one walk may run before the queue stops waiting on it. Walks are serialized, so a
 * `readdir` that never returns - a stalled network mount, a wedged FUSE directory under an
 * indexed root - would otherwise hold every later rescan, fresh read and first read until the
 * daemon restarts. Past this bound the walk is abandoned: its readers are told it timed out,
 * whatever it finds later is discarded, and the next walk starts. Ordinary reads with a scan
 * in hand never wait on a walk, so they keep answering throughout.
 */
const SCAN_TIMEOUT_MS = durationMs("REPOS_SCAN_TIMEOUT_MS", 60_000, { allowZero: false });
/** Where the last completed scan survives a daemon restart. */
const SNAPSHOT_PATH = join(STATE_DIR, "repo-index-cache.json");
// 2: the identity became roots AND depth. 3: the wall-clock start rides beside the ordering
// stamp. An older file is ignored, never misread.
const SNAPSHOT_VERSION = 3;
/** Scan all nesting levels unless the operator explicitly limits traversal. */
function maximumDepth(): number {
  const value = envVar("REPOS_MAX_DEPTH");
  if (value === undefined || !value.trim()) return Infinity;
  const depth = Number(value);
  return Number.isSafeInteger(depth) && depth >= 0 ? depth : Infinity;
}
/** Directories that never contain a repo we'd want and would only slow the walk. */
// What a walk never descends into is the arrival record's rule too (`covers`), so it is kept there.
const SKIP = SKIPPED_DIRECTORY_NAMES;

/**
 * The last completed scan.
 *
 * `key` names what it walked - the exact roots AND the depth limit - because a scan of other
 * roots, or of the same roots to another depth, does not answer the question at all.
 * `generation` is the invalidation count when the scan STARTED, so a scan already running
 * when the config changed or the operator pressed Rescan is never mistaken for the answer to
 * that request. `at` orders scans, from `nextScanStamp`: unique and increasing, so it tells
 * two apart even when they start within one millisecond. `startedAt` is the wall clock when
 * it started, unadjusted - what the TTL measures and what Settings reports as "scanned at",
 * neither of which should drift by the nudges that keep `at` unique.
 */
interface Snapshot {
  /**
   * Directories this walk could not search below although its limits reach them: unreadable
   * ones and ones whose Git metadata could not be read (`scanReposDetailed`). In memory only, for
   * the arrival record; a persisted snapshot carries none, so a seed from it treats nothing as
   * hidden.
   */
  stopped?: string[];
  /**
   * The roots this walk listed from, resolved through symlinks when it started, with its depth
   * limit. In memory only: the arrival record is folded from these, not from the key resolved
   * again later, which a symlinked root moved in between would make name another directory.
   */
  walked?: WalkedRoot[];
  at: number;
  startedAt: number;
  key: string;
  generation: number;
  repos: string[];
}

let cache: Snapshot | null = null;
/**
 * The baseline the arrival record's first save was compared with, while that save has not yet
 * succeeded (`noteWalk`). Persisted with the scan snapshot and read back with it, so a restart
 * between a failed first save and its retry compares with the same scan, not with the persisted
 * scan that already lists the arrivals the failed save was meant to record.
 */
let pendingSeed: BaselineSeed | null = null;
let generation = 0;
let snapshotLoaded = false;
/** The last stamp handed out. Never repeats and never goes backwards within a process. */
let lastStamp = 0;
/**
 * Walks abandoned at their deadline that have not returned yet, by scan key (roots + depth).
 *
 * An abandoned walk cannot be cancelled: its blocked `readdir` keeps a libuv pool thread for as
 * long as the mount stays stalled. Starting another walk of the same tree would pin another
 * thread on the same directory - and with 4 pool threads, a few Dispatch opens would stall
 * every other fs operation in the daemon. So no walk of a key starts while one of that key is
 * stuck; a read that needs one is refused at once. Keyed rather than global so that removing
 * the stalled directory from the index recovers immediately: the new key walks.
 */
const stuckWalks = new Map<string, Promise<void>>();

/**
 * The walk on disk right now for each scan key (roots + depth). Walks of one key never
 * overlap: under load each `readdir` already queues behind the rest of the daemon's I/O, and
 * two walks of the same tree at once would only double that for an answer one of them could
 * give. Walks of DIFFERENT keys do not wait on each other: a new key means the operator just
 * changed the indexed directories - typically to remove one that is stalling - and making that
 * walk queue behind the stalled one would hold the recovery for the whole deadline. Distinct
 * keys only appear through config writes, so this cannot fan out with request rate.
 */
const walking = new Map<string, { slot: string; at: number; scan: Promise<Snapshot> }>();
/**
 * The walk queued behind it, per (generation, key). Not started, so it is stamped after
 * every request that joins it - which is what lets any number of rescans share it.
 */
const queued = new Map<string, Promise<Snapshot>>();
/** Per key: settles when the last walk handed out has finished; the next one starts after it. */
const walksDone = new Map<string, Promise<void>>();

/**
 * The start time of a new scan: wall-clock milliseconds, nudged forward by one when the clock
 * has not moved past the previous stamp. Strictly increasing, so "started later" is never a
 * tie - on the daemon and in the browser, which orders answers by this same value.
 */
function nextScanStamp(): number {
  const now = Date.now();
  lastStamp = now > lastStamp ? now : lastStamp + 1;
  return lastStamp;
}

/**
 * Roots to scan for repos. Settings > Repositories owns the saved list, while
 * `MISSION_WORKSPACE_DIRS` (colon-separated, like PATH) keeps launch-time precedence.
 */
export function workspaceRoots(): string[] {
  return indexedDirectories();
}

/**
 * Mark the current scan stale after the root list changes or an operator requests it.
 *
 * Stale, not discarded: an ordinary read (the dispatch form) keeps answering from it while
 * the rescan runs, and a `fresh` read (Settings) waits for a scan started after this call.
 */
export function invalidateReposCache(): void {
  generation += 1;
}

/** Timestamp of the scan currently backing `listRepos`, for the Settings freshness readout. */
export function reposCacheScannedAt(): number | null {
  return cache?.startedAt ?? null;
}

/** What a scan walks: the roots and the effective depth limit (Infinity spelled out). */
function scanKeyFor(roots: readonly string[]): string {
  return JSON.stringify({ roots, maxDepth: String(maximumDepth()) });
}

/** `scanKeyFor`'s shape, for a key read back from the persisted snapshot. */
const ScanKeySchema = z.object({ roots: z.array(z.string()), maxDepth: z.string() });

function identityOf(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/**
 * A short, stable name for what the index walks right now - the effective roots and depth.
 *
 * Stable across restarts while nothing changes, and different the moment a directory is
 * added or removed, the depth limit moves, or a settings restore replaces either. A browser
 * keeps a repository list only while the list's identity matches this one, which is how a
 * window that missed the change while disconnected still drops a list for directories that
 * are no longer indexed - and keeps one that is still right.
 */
export function repoIndexIdentity(): string {
  return identityOf(scanKeyFor(workspaceRoots()));
}

/**
 * Seed memory from the scan the previous daemon left, once per process. It is served as
 * stale whatever its age, so the first dispatch after a restart answers at once and the
 * walk runs behind it rather than in front of the operator.
 */
function loadPersistedSnapshot(): void {
  if (snapshotLoaded) return;
  snapshotLoaded = true;
  if (cache) return;
  try {
    const parsed = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as Record<string, unknown>;
    if (
      parsed.version === SNAPSHOT_VERSION
      && typeof parsed.at === "number"
      && typeof parsed.startedAt === "number"
      && typeof parsed.key === "string"
      && Array.isArray(parsed.repos)
      && parsed.repos.every((repo) => typeof repo === "string")
    ) {
      // Older than every invalidation this process has seen, so always refreshed behind.
      cache = {
        at: parsed.at,
        startedAt: parsed.startedAt,
        key: parsed.key,
        generation: -1,
        repos: parsed.repos as string[],
      };
      // Every scan this process starts is stamped after the one it inherited.
      lastStamp = Math.max(lastStamp, parsed.at);
      pendingSeed = persistedSeed(parsed.baseline);
    }
  } catch {
    // Missing or unreadable: the first read scans, as it did before there was a snapshot.
  }
}

let persisting: Promise<void> = Promise.resolve();

/** Queue a write of `snapshot`, one at a time, so two writes never share the temp file. */
function persistSnapshot(snapshot: Snapshot): void {
  persisting = persisting.then(() => writeSnapshot(snapshot));
}

/**
 * Log a failure once per distinct reason, until `clearWarning` reports the same operation
 * recovered. Both callers can fail on every read for as long as their cause lasts - a full
 * disk, a broken directory - and one line naming the cause is the diagnosis, where one per
 * Dispatch open is noise that buries it.
 */
const lastWarnings = new Map<string, string>();
function warnOnce(topic: string, message: string, cause: unknown): void {
  // Compared by cause, not wording: an fs error's message names the temp path it hit, which is
  // unique per write, and would make every repeat of one full disk look like a new reason.
  const reason = causeOf(cause);
  if (lastWarnings.get(topic) === reason) return;
  lastWarnings.set(topic, reason);
  console.warn(`[repos] ${message}`);
}
function causeOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : reasonOf(error);
}
function clearWarning(topic: string): void {
  lastWarnings.delete(topic);
}
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function writeSnapshot(snapshot: Snapshot): Promise<void> {
  // A later scan already replaced this one in memory; its own queued write follows.
  if (cache !== snapshot) return;
  // Unique per write, not per process: two writers sharing one name would rename each
  // other's half-written file away.
  const temporary = `${SNAPSHOT_PATH}.${process.pid}.${randomUUID()}.tmp`;
  const body = {
    version: SNAPSHOT_VERSION,
    at: snapshot.at,
    startedAt: snapshot.startedAt,
    key: snapshot.key,
    repos: snapshot.repos,
    // Optional, so a build that predates it reads the file as before (`pendingSeed`).
    ...(pendingSeed ? { baseline: pendingSeed } : {}),
  };
  try {
    await writeFile(temporary, `${JSON.stringify(body)}\n`, { mode: 0o600 });
    // A rename, so a starting daemon never reads half a file.
    await rename(temporary, SNAPSHOT_PATH);
    clearWarning("snapshot");
  } catch (error) {
    // Not fatal - the in-memory scan still answers - but without the file every restart walks
    // before the first Dispatch can answer, which is the stall this cache exists to prevent.
    warnOnce(
      "snapshot",
      `could not save the repository scan to ${SNAPSHOT_PATH}, so a restart will walk the ` +
        `workspace before answering: ${reasonOf(error)}`,
      error,
    );
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/** A persisted `pendingSeed`, or null when the file has none or it cannot be read as one. */
function persistedSeed(value: unknown): BaselineSeed | null {
  const parsed = BaselineSeedSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Fold one completed walk into the arrival record for Trust's **new** tag (`repo-first-seen.ts`).
 * A failed write is logged once and never fails the scan: the list is the answer every reader
 * waits on. Nothing is lost by it: the baseline was not updated either, so the next walk that can
 * save still finds the arrival.
 */
function noteWalk(previous: Snapshot | null, snapshot: Snapshot): void {
  // With no record yet, the scan this walk replaces is the baseline: after an upgrade that is the
  // scan the previous daemon persisted, so a clone made since then is still an arrival. Until a
  // save succeeds it stays the baseline: a walk whose save failed lists the clone already, and
  // seeding the retry from it would hide the arrival it was meant to record.
  const seed = pendingSeed ?? (previous ? { repos: previous.repos, walked: previous.walked ?? walkedRoots(previous.key) } : null);
  try {
    recordWalk(snapshot.repos, snapshot.walked ?? walkedRoots(snapshot.key), snapshot.startedAt, seed, snapshot.stopped ?? []);
    pendingSeed = null;
    arrivalSaveFailure = null;
    clearWarning("first-seen");
  } catch (error) {
    pendingSeed = seed;
    arrivalSaveFailure = error;
    warnOnce("first-seen", `could not record newly found repositories, so Trust will not tag them new: ${reasonOf(error)}`, error);
  }
}

/** Why the last walk's arrival record could not be saved, or null when it was. */
let arrivalSaveFailure: unknown = null;

/**
 * Walks of one folder ahead of a trust change (`walkBeforeTrustChange`) that timed out and have
 * not returned yet, by folder and depth. Like `stuckWalks` for the index.
 */
const stuckFolderWalks = new Map<string, Promise<void>>();

/**
 * Walk ahead of a change to which folders are trusted, so every repository that landed since the
 * last walk is classified by the trust it landed under (`repo-first-seen.ts`) before the change
 * moves it.
 *
 * First the indexed directories, as any rescan walks them. Then each changing folder an earlier
 * walk reached, wherever the indexed walk does not go as deep below it as earlier walks did - a
 * trusted folder out of the index, or one the current depth limit reaches but not inside: that
 * folder is walked on its own, as deep as walks have ever gone there, so a clone made in it
 * meanwhile is not judged by the trust after the change. A folder no walk ever reached has no
 * baseline to classify against and is not walked.
 *
 * A directory inside a changing folder that walks searched before but this walk could not
 * (unreadable, or unreadable Git metadata) cannot be classified now. Trusting the folder is
 * refused with `TrustChangeBlockedError`, naming those directories, since what is found there
 * later could have landed before or after. Stopping trust is never refused for it - a folder must
 * always be possible to stop trusting - and marks them instead (`markTrustedWhenUnsearched`), so
 * what is found there later is classified as having landed while the folder was trusted.
 *
 * A changing folder under a directory walks searched before but this walk could not - an
 * unreadable indexed root above it, say - went unsearched as a whole, and is treated the same way:
 * an add is refused, and a removal marks the folder itself.
 *
 * Throws `ArrivalRecordUnavailableError` when the arrival record cannot be saved and the change
 * starts trusting a folder, so the caller refuses it rather than let it reclassify what was not
 * recorded. A change that only stops trusting folders is never held up by the record: removing
 * trust is the control that matters, and the arrival tag is advisory, so the failure is logged and
 * the change goes ahead, at the cost of arrivals in those folders since the last saved walk. A walk
 * that cannot run (a stalled mount, a timeout) does not hold any change up: refusing would leave a
 * stalled folder impossible to stop trusting.
 */
export async function walkBeforeTrustChange(changes: readonly TrustChange[]): Promise<WalkResult> {
  const adding = changes.some((change) => change.adding);
  /** Every repository these walks found, so a caller can act on what is there as of this walk. */
  const seen = new Set<string>();
  /** Whether every walk ran to an answer of its own, so `seen` is what is on disk now. */
  let complete = true;
  /** Where the walks stopped searching: what is below one is out of sight, not gone. */
  const stops = new Set<string>();
  /** A record that cannot be saved refuses a change that trusts a folder, and is only logged otherwise. */
  const unsaved = (error: unknown): void => {
    if (adding) throw new ArrivalRecordUnavailableError(error);
    warnOnce("first-seen-revoke", `could not record newly found repositories before trust was removed, so arrivals there since the last walk will not be tagged: ${reasonOf(error)}`, error);
  };
  /**
   * The record as decisions here read it: strictly, so one that exists but cannot be read refuses
   * a change that trusts a folder even when no walk got far enough to fail on it.
   */
  const recordNow = (): ArrivalState => {
    try {
      return readArrivalStateStrict();
    } catch (error) {
      unsaved(error);
      return arrivalState();
    }
  };
  // Whether a part was searched before is judged against the record as it stood before this
  // change: its own walks may record a part they could not search as never searched.
  const before = recordNow();
  const floor = lastStamp;
  try {
    const scan = await listReposScan({ rescan: true });
    for (const repo of scan.repos) seen.add(repo);
    // A held scan answered for one that did not finish: not what is on disk now.
    if (scan.scannedAt <= floor) complete = false;
  } catch (error) {
    if (!isScanUnavailable(error)) throw error;
    complete = false;
  }
  if (arrivalSaveFailure !== null) unsaved(arrivalSaveFailure);

  const key = scanKeyFor(workspaceRoots());
  // The roots the scan resolved when it started; never resolved again here, where a root on a mount
  // that stops answering would stall the daemon. As spelled when no walk of them is held.
  const indexed = cache?.key === key && cache.walked ? cache.walked : spelledRoots(key);
  const indexedStopped = cache?.key === key ? cache.stopped ?? [] : [];
  for (const dir of indexedStopped) stops.add(dir);
  // Placed after every walk, so nothing awaits between a mark and the write that follows.
  const toMark: string[] = [];
  // One walk per folder and direction: a folder trusted in all three lists arrives as three
  // identical changes from the grants route.
  const unique = [...new Map(changes.map((change) => [`${change.adding}|${change.folder}`, change])).values()];
  for (const { folder: asked, adding: trusting } of unique) {
    const folder = await resolvedBounded(asked);
    const state = recordNow();
    const targets = walkTargets(state, folder, indexedStopped);
    if (targets.length === 0) continue;
    const stopped = [...indexedStopped];
    for (const target of targets) {
      // The index searched it as far as walks have gone there before: the rescan above stands.
      if (searchesInto(indexed, state, target, indexedStopped)) continue;
      const startedAt = Date.now();
      const found = await walkFolderBounded(target);
      if (found === null) {
        complete = false;
        continue;
      }
      // Confirmed missing holds nothing to classify; walked, it would read as unreadable.
      if (found === "missing") continue;
      for (const repo of found.repos) seen.add(repo);
      stopped.push(...found.stopped);
      for (const dir of found.stopped) stops.add(dir);
      try {
        recordWalk(found.repos, [target], startedAt, null, found.stopped);
      } catch (error) {
        unsaved(error);
      }
    }
    if (!trusting) {
      // Stopping trust marks the whole folder, whatever this walk saw. A repository that lands
      // after the walk passed its directory, before the write lands, is found by a later walk with
      // the folder untrusted; the mark classifies it as having landed while trusted - as it does
      // one in a part this walk could not read, or below a folder above it that it could not.
      // Only while a trusted folder covers it: a removal that removes no trust marks nothing, or a
      // clone made after it would be classified as having landed trusted.
      if (insideTrustedFolder(folder, state)) toMark.push(folder);
      continue;
    }
    const searched = stopped.filter((dir) => searchedBefore(before, dir));
    // Inside the folder, each unreadable directory; above it, one unreadable directory leaves the
    // whole folder unsearched.
    const inside = searched.filter((dir) => dir === folder || dir.startsWith(`${folder}/`));
    const above = searched.filter((dir) => folder.startsWith(`${dir}/`));
    if (inside.length > 0 || above.length > 0) throw new TrustChangeBlockedError(asked, [...above, ...inside]);
  }
  if (toMark.length > 0) {
    try {
      markTrustedWhenUnsearched(toMark);
    } catch (error) {
      unsaved(error);
    }
  }
  return { repos: [...seen].sort(), complete, stopped: [...stops].sort() };
}

/** What the walks ahead of a trust change found, and whether every one of them ran to an answer. */
export interface WalkResult {
  repos: string[];
  complete: boolean;
  /** Directories the walks could not search below: a repository known there is hidden, not gone. */
  stopped: string[];
}

/**
 * What to walk ahead of a change to `folder`'s trust: the folder itself, as deep as walks have gone
 * there before, and every root walked on its own inside it that this does not already cover - one
 * indexed alone and since taken out of the index, say. None when no walk has reached any of it.
 */
function walkTargets(state: Readonly<ArrivalState>, folder: string, stops: readonly string[] = []): WalkedRoot[] {
  const want = depthBelow(state.reached, folder);
  const targets: WalkedRoot[] = want === -Infinity ? [] : [{ root: folder, maxDepth: Number.isFinite(want) ? want : null }];
  for (const root of state.reached) {
    if (!root.root.startsWith(`${folder}/`)) continue;
    // Its own target unless the folder's walk reaches it: not below a repository, nor below where
    // walks of the folder are known to stop.
    if (searchesInto(targets, state, root, stops)) continue;
    targets.push(root);
  }
  return targets;
}

/**
 * Whether a walk of `roots` searches `target` as deep as it goes: deep enough, and with no known
 * repository between a covering root and it, since a walk never descends into one.
 */
function searchesInto(
  roots: readonly WalkedRoot[],
  state: Readonly<ArrivalState>,
  target: WalkedRoot,
  stops: readonly string[] = [],
): boolean {
  const known = new Set(state.known.map((repo) => (repo.endsWith("/.git") ? repo.slice(0, -"/.git".length) : repo)));
  const stopped = new Set(stops);
  return roots.some((root) => {
    if (depthBelow([root], target.root) < (target.maxDepth ?? Infinity)) return false;
    for (let dir = target.root; dir !== root.root && dir.startsWith(`${root.root}/`); dir = dir.slice(0, dir.lastIndexOf("/"))) {
      // A walk never descends into a repository, nor below a directory it could not search.
      if (known.has(dir) || stopped.has(dir)) return false;
    }
    if (stopped.has(root.root)) return false;
    return !known.has(root.root) || root.root === target.root;
  });
}

/** `path` resolved through symlinks, given up as spelled after `SCAN_TIMEOUT_MS` or on failure. */
async function resolvedBounded(path: string): Promise<string> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      realpath(path),
      new Promise<string>((resolve) => {
        deadline = setTimeout(() => resolve(path), SCAN_TIMEOUT_MS);
        deadline.unref?.();
      }),
    ]);
  } catch {
    return path;
  } finally {
    clearTimeout(deadline);
  }
}

/** A scan key's roots as spelled, with its depth limit: `walkedRoots` without touching the disk. */
function spelledRoots(key: string): WalkedRoot[] {
  let raw: unknown;
  try {
    raw = JSON.parse(key);
  } catch {
    return [];
  }
  const parsed = ScanKeySchema.safeParse(raw);
  if (!parsed.success) return [];
  const depth = Number(parsed.data.maxDepth);
  if (Number.isNaN(depth)) return [];
  return parsed.data.roots.map((root) => ({ root, maxDepth: Number.isFinite(depth) ? depth : null }));
}

/**
 * One walk of `target` ahead of a trust change, given up after `SCAN_TIMEOUT_MS`: null when it
 * timed out, or when an earlier walk of it that timed out is still blocked - another would only
 * pile up beside it on the same stalled mount. Remembered until the blocked walk returns.
 */
async function walkFolderBounded(target: WalkedRoot): Promise<{ repos: string[]; stopped: string[] } | "missing" | null> {
  const depth = target.maxDepth ?? Infinity;
  const walkKey = `${target.root}|${depth}`;
  if (stuckFolderWalks.has(walkKey)) return null;
  // Every touch of the disk under the deadline, the existence check included: only a root
  // confirmed missing is skipped; one that cannot be checked - a directory above it denies entry -
  // is walked, and stops there.
  const walk = (async () => {
    const missing = await stat(target.root).then(() => false, (error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ENOTDIR";
    });
    return missing ? "missing" as const : await scanReposDetailed([target.root], depth);
  })();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      walk,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new ReposScanTimeoutError([target.root], SCAN_TIMEOUT_MS)), SCAN_TIMEOUT_MS);
        deadline.unref?.();
      }),
    ]);
  } catch (error) {
    if (!(error instanceof ReposScanTimeoutError)) throw error;
    // Stalled: nothing to classify by, and nothing to refuse for.
    const settled: Promise<void> = walk.then(() => undefined, () => undefined).then(() => {
      if (stuckFolderWalks.get(walkKey) === settled) stuckFolderWalks.delete(walkKey);
    });
    stuckFolderWalks.set(walkKey, settled);
    return null;
  } finally {
    clearTimeout(deadline);
  }
}


/**
 * The directories the walk recorded under `key` covered: each root resolved, as `scanRepos`
 * resolves it, with the walk's depth limit (null for none). A key that cannot be read covered
 * nothing, so the walk neither records arrivals nor finds anything gone.
 */
function walkedRoots(key: string): WalkedRoot[] {
  let raw: unknown;
  try {
    raw = JSON.parse(key);
  } catch {
    return [];
  }
  // A persisted key is read back from disk: anything but `scanKeyFor`'s shape covers nothing.
  const parsed = ScanKeySchema.safeParse(raw);
  if (!parsed.success) return [];
  const { roots, maxDepth } = parsed.data;
  const depth = Number(maxDepth);
  if (Number.isNaN(depth)) return [];
  return roots.map((root) => {
    let real = root;
    try {
      real = realpathSync(root);
    } catch {
      // A root that no longer resolves is walked as spelled, as `scanRepos` walks it.
    }
    return { root: real, maxDepth: Number.isFinite(depth) ? depth : null };
  });
}

/**
 * Start, or join, a scan of `roots` for the current generation.
 *
 * At most one walk of a key runs at a time and at most one waits behind it per (generation,
 * key), so however many readers ask while a walk is running, they cost at most one more walk.
 *
 * Without `after`, the running walk answers when it is of this generation and key, and
 * otherwise the queued one does. With `after`, only a walk stamped later than `after`
 * answers: the running one started before the request and may already have passed a
 * directory a checkout was just cloned into, so the request joins - or becomes - the walk
 * queued behind it, which is stamped when it starts and so after the request.
 */
function refresh(roots: string[], after?: number): Promise<Snapshot> {
  const key = scanKeyFor(roots);
  const startedGeneration = generation;
  const slot = `${startedGeneration}|${key}`;
  const running = walking.get(key);
  if (running?.slot === slot && (after === undefined || running.at > after)) return running.scan;
  const waiting = queued.get(slot);
  if (waiting) return waiting;
  const previous = walksDone.get(key) ?? Promise.resolve();
  // Assigned before the body below first runs: it waits on `previous` before reading it.
  let scan!: Promise<Snapshot>;
  scan = (async () => {
    await previous;
    // Leaving the queue: a request from here on finds this walk running, stamped below.
    queued.delete(slot);
    // Refused without touching the disk - see `stuckWalks`. Not logged: the timeout was, and a
    // stalled mount would otherwise print a line per Dispatch open.
    if (stuckWalks.has(key)) throw new ReposScanStuckError(roots);
    const startedAt = Date.now();
    const at = nextScanStamp();
    walking.set(key, { slot, at, scan });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const walk = scanReposDetailed(roots);
    try {
      const { repos, stopped, walked } = await Promise.race([
        walk,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new ReposScanTimeoutError(roots, SCAN_TIMEOUT_MS)), SCAN_TIMEOUT_MS);
          deadline.unref?.();
        }),
      ]);
      const snapshot: Snapshot = { at, startedAt, key, generation: startedGeneration, repos, stopped, walked };
      // A scan that started earlier never overwrites a later one, whichever finishes first.
      if (!cache || cache.at < at) {
        const previous = cache;
        cache = snapshot;
        // Only a walk that is now the answer: an earlier-started one finishing late knows less.
        // Before the snapshot write, which carries a baseline a failed first save leaves pending.
        noteWalk(previous, snapshot);
        persistSnapshot(snapshot);
      }
      return snapshot;
    } catch (error) {
      if (error instanceof ReposScanTimeoutError) {
        console.warn(`[repos] ${error.message}; no new scan of these directories starts until it returns`);
        // Remembered until the blocked `readdir` finally returns, however it ends.
        const settled: Promise<void> = walk.then(() => undefined, () => undefined).then(() => {
          if (stuckWalks.get(key) === settled) stuckWalks.delete(key);
        });
        stuckWalks.set(key, settled);
      }
      throw error;
    } finally {
      clearTimeout(deadline);
      if (walking.get(key)?.scan === scan) walking.delete(key);
    }
  })();
  queued.set(slot, scan);
  const done: Promise<void> = scan.then(() => undefined, () => undefined).then(() => {
    if (walksDone.get(key) === done) walksDone.delete(key);
  });
  walksDone.set(key, done);
  return scan;
}

/** A walk that ran past `SCAN_TIMEOUT_MS` and was abandoned so the queue could move on. */
export class ReposScanTimeoutError extends Error {
  constructor(roots: readonly string[], timeoutMs: number) {
    super(
      `workspace scan of ${roots.join(", ") || "no directories"} did not finish within ` +
        `${Math.round(timeoutMs / 1000)} s and was abandoned; a directory under an indexed root ` +
        `may be on a stalled mount`,
    );
    this.name = "ReposScanTimeoutError";
  }
}

/** A walk refused because an earlier walk of the same directories is still stuck on disk. */
export class ReposScanStuckError extends Error {
  constructor(roots: readonly string[]) {
    super(
      `workspace scan of ${roots.join(", ") || "no directories"} is waiting on an earlier scan ` +
        `that is still stuck on disk; remove the stalled directory from the index, or wait for ` +
        `its mount to recover`,
    );
    this.name = "ReposScanStuckError";
  }
}

/**
 * What the index walk makes of one directory, from its listing: a repository (and the path it
 * records for it), not one, or unknown because its Git metadata could not be read. The one
 * definition of "is this a repository" the walk uses; folder validation for trusted folders asks
 * the same function (`repositoryAtPath`), so the two can never disagree.
 *
 * Bare metadata is a HEAD beside objects/ and refs/, so a directory missing any of the three
 * cannot be one and costs no further syscall. A directory holding a `.git` entry (a directory for
 * a normal clone, a file for a linked worktree or submodule, even a link that no longer resolves)
 * is a repository; a bare `.git` is recorded as itself.
 */
export function repositoryAt(
  dir: string,
  names: ReadonlySet<string>,
): { kind: "repository"; path: string } | { kind: "none" } | { kind: "unknown" } {
  if (names.has("HEAD") && names.has("objects") && names.has("refs")) {
    const bare = bareRepositoryStatus(dir);
    if (bare === null) return { kind: "unknown" };
    if (bare) return { kind: "repository", path: dir };
  }
  if (names.has(".git")) {
    const metadata = join(dir, ".git");
    const metadataBare = bareRepositoryStatus(metadata);
    return metadataBare === null ? { kind: "unknown" } : { kind: "repository", path: metadataBare ? metadata : dir };
  }
  return { kind: "none" };
}

/** `repositoryAt` for a path, listing it synchronously. A directory that cannot be listed is unknown. */
export function repositoryAtPath(dir: string): ReturnType<typeof repositoryAt> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return { kind: "unknown" };
  }
  return repositoryAt(dir, new Set(names));
}

/**
 * Walk `dir` collecting git checkouts into `out`. A directory holding a `.git`
 * entry (dir for a normal clone, file for a linked worktree/submodule) is itself
 * a repo: record it and stop - we never descend into a repo, so nested worktrees
 * and vendored checkouts don't pollute the list.
 */
async function scan(root: string, out: Set<string>, maxDepth: number, stopped: Set<string> = new Set()): Promise<void> {
  const pending = [{ dir: root, depth: 0 }];
  // An iterative walk keeps both open directory reads and the call stack bounded even
  // when an indexed directory contains thousands of deeply nested folders.
  while (pending.length) {
    const { dir, depth } = pending.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      // Unsearched, not empty: a repository known below it is out of sight, not gone.
      stopped.add(dir);
      continue;
    }
    // Decide from the listing already in hand (`repositoryAt`). The walk used to stat `HEAD`
    // synchronously in EVERY directory it visited, on the daemon's event loop. Unknown metadata
    // is neither recorded nor descended into.
    const found = repositoryAt(dir, new Set(entries.map((e) => e.name)));
    if (found.kind === "repository") out.add(found.path);
    if (found.kind === "unknown") stopped.add(dir);
    if (found.kind !== "none") continue;
    if (depth >= maxDepth) continue;
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP.has(entry.name)) continue;
      // A common bare-clone layout keeps metadata in .bare beside its worktrees.
      // Do not open other hidden folders or follow descendant symlinks.
      if (entry.name.startsWith(".") && entry.name !== ".bare") continue;
      const child = join(dir, entry.name);
      if (entry.name === ".bare") {
        // Unknown metadata is a stop, as for any repository the walk could not read: a known
        // `.bare` repository whose metadata cannot be read just now is hidden, not gone.
        const bare = bareRepositoryStatus(child);
        if (bare === null) stopped.add(child);
        if (bare !== true) continue;
      }
      pending.push({ dir: child, depth: depth + 1 });
    }
  }
}

/** Scan the given roots for git repos, deduped and sorted. Uncached (see listRepos). */
export async function scanRepos(roots: string[]): Promise<string[]> {
  return (await scanReposDetailed(roots)).repos;
}

/**
 * `scanRepos`, together with the directories the walk could not search below although its limits
 * reach them: unreadable ones, and ones whose Git metadata could not be read. A repository is a
 * stop too, since the walk never descends into one; those are `repos` themselves.
 */
async function scanReposDetailed(
  roots: string[],
  maxDepth = maximumDepth(),
): Promise<{ repos: string[]; stopped: string[]; walked: WalkedRoot[] }> {
  const out = new Set<string>();
  const stopped = new Set<string>();
  const walked = await Promise.all(
    roots.map(async (root) => {
      // Resolve symlinked roots so recorded paths match a repo's real top-level.
      const real = await realpath(root).catch(() => root);
      await scan(real, out, maxDepth, stopped);
      return { root: real, maxDepth: Number.isFinite(maxDepth) ? maxDepth : null };
    }),
  );
  return { repos: [...out].sort(), stopped: [...stopped].sort(), walked };
}

/**
 * All git repos under the workspace roots, deduped and sorted.
 *
 * An ordinary read answers from the last scan of these roots whatever its age, and starts a
 * rescan behind the answer when that scan is older than `CACHE_TTL_MS` or was invalidated.
 * It waits only when no scan of these roots exists at all - and then every concurrent
 * reader waits on the same walk. The dispatch form reads this way: under load every
 * `readdir` queues on the libuv pool the rest of the daemon shares, and a slow walk must
 * never leave the Repo picker empty while the answer from thirty seconds ago is in hand.
 *
 * `fresh` is for a reader that must reflect a change made through Mission Control - Settings
 * after a config write or Rescan now. It waits for a scan within the TTL that postdates the
 * latest invalidation, sharing one already running for that generation.
 *
 * `rescan` is for a reader that must reflect a change made on DISK - the Dispatch form, so a
 * checkout cloned a moment ago is offered. It waits for a scan that started after this call,
 * whatever the TTL, because no earlier scan can vouch for a directory it may already have
 * walked past.
 */
export async function listRepos(options: ListReposOptions = {}): Promise<string[]> {
  return (await listReposScan(options)).repos;
}

export interface ListReposOptions {
  /** Wait for a scan within the TTL that postdates the latest invalidation. */
  fresh?: boolean;
  /** Wait for a scan that started after this call. */
  rescan?: boolean;
  /**
   * With `rescan`, refuse rather than answer with the held scan when the new walk times out or
   * is refused over a stuck one. For a caller that must not mistake an old scan for a new one:
   * the Dispatch trust card confirming a folder's repository count before trusting it.
   */
  requireNewScan?: boolean;
}

/**
 * `listRepos`, together with the stamp of the scan that answered it (`nextScanStamp`). The
 * HTTP route sends it so a browser holding two answers keeps the newer one, whichever
 * arrived last.
 */
export async function listReposScan(
  options: ListReposOptions = {},
): Promise<{ repos: string[]; scannedAt: number; identity: string }> {
  loadPersistedSnapshot();
  const roots = workspaceRoots();
  const answer = (snapshot: Snapshot) => ({
    repos: snapshot.repos,
    scannedAt: snapshot.at,
    identity: identityOf(snapshot.key),
  });
  const current = cache?.key === scanKeyFor(roots) ? cache : null;
  // A walk that timed out, or is refused over one still stuck, is a stalled mount - exactly
  // when the operator must reach Settings to remove it. A held scan of these directories is
  // then the best answer there is: wrong only by what the stalled walk would have found. With
  // none held there is nothing to answer with, and the reader is told the scan is unavailable.
  const walked = async (scan: Promise<Snapshot>) => {
    try {
      return answer(await scan);
    } catch (error) {
      if (current && isScanUnavailable(error) && !options.requireNewScan) return answer(current);
      throw error;
    }
  };
  // Every stamp handed out so far belongs to a scan that started before this call.
  if (options.rescan) return await walked(refresh(roots, lastStamp));
  if (current && current.generation === generation && Date.now() - current.startedAt < CACHE_TTL_MS) {
    return answer(current);
  }
  // A TTL of zero turns caching off: every read is answered by a current walk.
  if (current && !options.fresh && CACHE_TTL_MS > 0) {
    void refresh(roots).then(
      () => clearWarning("background-rescan"),
      (error: unknown) => {
        // A timeout was logged where it happened, and a refusal over a stuck walk is the
        // quiet consequence of that one line; anything else would leave the cache stale with
        // no trace at all.
        if (isScanUnavailable(error)) return;
        warnOnce("background-rescan", `background workspace rescan failed; still serving the previous scan: ${reasonOf(error)}`, error);
      },
    );
    return answer(current);
  }
  return await walked(refresh(roots));
}

/** A walk that could not run to an answer: timed out, or refused over one still stuck. */
export function isScanUnavailable(error: unknown): error is ReposScanTimeoutError | ReposScanStuckError {
  return error instanceof ReposScanTimeoutError || error instanceof ReposScanStuckError;
}

/**
 * Validate a target is a git repo and return the realpath'd root of the checkout that
 * OWNS it, or null.
 *
 * ONE definition, deliberately. It began as a private helper in `routes.ts` behind
 * `POST /api/tasks`, and it has to stay the same check for every door into the task
 * list: a task source files rows with nobody looking at the path it named, so if its
 * validation drifted from the dispatch form's, the first anyone would learn of it is a
 * dispatcher half-way through cutting a worktree in a directory that is not a checkout.
 *
 * A linked worktree resolves to its OWNER, and that walk-back is the whole point.
 * `rev-parse --show-toplevel` inside a pooled tree names the tree, and every agent we
 * dispatch stands in one - so a task filed by an agent through the MCP `create_task`
 * tool recorded `~/.treehouse/<repo>-<hash>/16/<repo>` as its repo. Two things break
 * downstream, and neither says why:
 *
 *  - the Foreman allowlist is a path-prefix rule over the repos an operator named
 *    (`cwdAllowlisted`, and `decideBacklogTick` asks it of `Task.repoRoot`), so a task
 *    rooted in a pooled tree is in no trusted repo and is silently never scheduled. Seen
 *    exactly that way: 17 of a 19-item backlog unschedulable, while the popover - which
 *    deliberately ignores the allowlist - still counted them ready.
 *  - a pooled tree is reclaimed and handed to someone else, so the row outlives the path
 *    it names. One of those 17 already pointed at a directory that no longer existed.
 *
 * `Session.repoRoot` has always been the owner (`gitInfo`, whose doc comment says why),
 * so before this the two sides of the same question disagreed: an agent cleared the
 * allowlist while the task it filed from that very checkout did not.
 *
 * Bare owners use their Git directory. Submodules and relocated non-bare metadata
 * still fall back to the working tree reported by Git; task validation refuses those.
 */
/**
 * Whether `p` lies inside a working tree: an ordinary checkout or a linked worktree, never a
 * bare repository. `resolveRepoRoot` accepts a bare repository, which names a repository but
 * has no files to run anything in.
 *
 * Three answers, because Git not answering is not the same as Git saying no: `unknown` means
 * the check timed out, overflowed or could not start, and the caller must not diagnose the path.
 */
export async function insideWorkTree(
  p: string,
  git: typeof run = run,
): Promise<"worktree" | "not-worktree" | "unknown"> {
  // Asynchronous, so a stalled mount does not hold the event loop while a caller's deadline waits.
  try {
    await access(p);
  } catch {
    return "not-worktree";
  }
  const r = await git("git", ["-C", p, "rev-parse", "--is-inside-work-tree"]);
  if (unanswered(r)) return "unknown";
  return r.code === 0 && r.stdout.trim() === "true" ? "worktree" : "not-worktree";
}

/** A git call that never answered (`runUnanswered`): nothing it printed says anything about the path. */
const unanswered = runUnanswered;

/**
 * The root of the working tree `p` is in, with every link resolved, or null when Git does not name
 * one. Unlike `resolveRepoRoot` it names a linked worktree itself, not its owner, so two linked
 * worktrees of one repository are two roots, and one checkout reached through a symlink, a
 * trailing slash or a subdirectory is one.
 */
export async function workTreeRoot(p: string): Promise<string | null> {
  const r = await run("git", ["-C", p, "rev-parse", "--show-toplevel"], { timeoutMs: REPO_ROOT_TIMEOUT_MS });
  // Only Git's own line terminator goes: a directory named `repo ` is not the one named `repo`, and
  // one named `repo` followed by a carriage return is not either.
  const top = r.stdout.replace(/\n$/, "");
  if (unanswered(r) || r.code !== 0 || !top) return null;
  try {
    return realpathSync(top);
  } catch {
    // The path Git named could not be resolved, so no identity was established: the caller says so.
    return null;
  }
}

export async function resolveRepoRoot(p: string): Promise<string | null> {
  const probed = await probeRepoRoot(p);
  return probed.kind === "repo" ? probed.repoRoot : null;
}

/**
 * The limit for each `rev-parse` behind `resolveRepoRoot`. `run`'s 4s default was too tight:
 * on a loaded machine `POST /api/tasks` lost its `rev-parse` to that default and refused a
 * real checkout. Matches the local Git limit in `git/remote-default.ts`.
 */
export const REPO_ROOT_TIMEOUT_MS = 15_000;

type RepoRootProbe =
  | { kind: "repo"; repoRoot: string }
  | { kind: "not-a-repo" }
  // Git died, overflowed or never started before it answered, so nothing was established.
  | { kind: "unanswered"; command: string; started: boolean };

async function probeRepoRoot(p: string): Promise<RepoRootProbe> {
  if (!existsSync(p)) return { kind: "not-a-repo" };
  const top = ["rev-parse", "--show-toplevel"];
  const r = await run("git", ["-C", p, ...top], { timeoutMs: REPO_ROOT_TIMEOUT_MS });
  if (unanswered(r)) {
    return { kind: "unanswered", command: `git ${top.join(" ")}`, started: r.childPid !== null };
  }
  const toplevel = r.stdout.trim();
  if (r.code !== 0 || !toplevel) {
    const bareArgs = ["rev-parse", "--is-bare-repository", "--absolute-git-dir"];
    const bare = await run("git", ["-C", p, ...bareArgs], { timeoutMs: REPO_ROOT_TIMEOUT_MS });
    if (unanswered(bare)) {
      return { kind: "unanswered", command: `git ${bareArgs.join(" ")}`, started: bare.childPid !== null };
    }
    if (bare.code !== 0) return { kind: "not-a-repo" };
    const [kind, dir] = bare.stdout.trim().split("\n");
    return kind === "true" && dir && isBareRepository(dir)
      ? { kind: "repo", repoRoot: realpathSync(dir) }
      : { kind: "not-a-repo" };
  }
  const owner = mainRepoRoot(toplevel);
  if (owner) return { kind: "repo", repoRoot: owner };
  try {
    return { kind: "repo", repoRoot: realpathSync(toplevel) };
  } catch {
    return { kind: "repo", repoRoot: toplevel };
  }
}

type ResolvedRepoPath = { repoRoot: string; path: string };

type RepoPathProbe =
  | { kind: "repo"; resolved: ResolvedRepoPath }
  | { kind: "not-a-repo" }
  | { kind: "unanswered" };

/**
 * The repository a path belongs to, AND the canonical form of the path itself.
 *
 * Two answers because resolving to a repository is lossy in one direction that a caller
 * may need back: `/repo/packages/web` resolves to `/repo`, and a caller configuring a
 * per-package command has no way to recover the package from the root alone. Callers that
 * only want the repository keep using `resolveRepoRoot`.
 *
 * `path` is canonical (symlinks followed) so it can be compared against `repoRoot` by
 * prefix, which is what makes "is this inside that repository" answerable at all.
 */
export async function resolveRepoPath(p: string): Promise<ResolvedRepoPath | null> {
  const probe = await probeRepoPath(p);
  return probe.kind === "repo" ? probe.resolved : null;
}

export async function probeRepoPath(p: string): Promise<RepoPathProbe> {
  const root = await probeRepoRoot(p);
  if (root.kind !== "repo") return root;
  const { repoRoot } = root;
  // `path` is expressed against `repoRoot`, NOT against whichever tree the caller happened
  // to be standing in. That distinction is the whole difficulty here: `resolveRepoRoot`
  // walks a linked worktree back to the repository that owns it, so for a path inside
  // `~/.treehouse/…/repo/packages/web` the root is the MAIN checkout and a bare realpath
  // would answer with a path that is not inside it at all. A caller comparing the two by
  // prefix would conclude "outside the repository" and discard a perfectly good
  // subdirectory - which is the same lost-subdirectory bug one level down.
  //
  // So: take the subpath within the tree the caller named, then re-root it onto the
  // repository. Sessions normally run in pooled worktrees, so this is the common case, not
  // an exotic one.
  const top = await run("git", ["-C", p, "rev-parse", "--show-toplevel"], { timeoutMs: REPO_ROOT_TIMEOUT_MS });
  // Unanswered says nothing about where `p` sits, so it must not fall back to the root.
  if (unanswered(top)) return { kind: "unanswered" };
  const toplevel = top.code === 0 ? top.stdout.trim() : "";
  const canonical = (dir: string): string => {
    try {
      return realpathSync(dir);
    } catch {
      return dir;
    }
  };
  const here = canonical(p);
  const tree = toplevel ? canonical(toplevel) : "";
  const sub = tree && here !== tree && here.startsWith(`${tree}/`)
    ? here.slice(tree.length + 1)
    : "";
  return { kind: "repo", resolved: { repoRoot, path: sub ? join(repoRoot, sub) : repoRoot } };
}

/** A resolved repo root a task may be filed against, or the sentence refusing it. */
export type TaskRepoRoot =
  | { ok: true; repoRoot: string }
  | { ok: false; error: string; unanswered?: true };

/**
 * Resolve a repo root for a task, and refuse one that is not a repo's main checkout.
 *
 * The validating door every task-creating route goes through - the dispatch form, the
 * MCP `create_task` tool, a repo edit, and a task source's sweep - so no writer can
 * reach the task list with a root the scheduler will never act on.
 *
 * `resolveRepoRoot` already walks a linked worktree back to its owner, so the normal
 * case never reaches the refusal: an agent standing in `~/.treehouse/…` files its task
 * against the repo that owns that tree, which is what it meant. This is the backstop for
 * the case the walk-back CANNOT correct - a checkout whose `.git` is a file pointing
 * somewhere we cannot follow back to a main worktree (a submodule, a relocated git dir,
 * a pool tree whose `.git` file is unreadable). Storing one of those is the same defect
 * arriving by a door the resolver cannot close: a row rooted in a directory that is
 * nobody's repo, unschedulable under the allowlist and reclaimable underneath itself.
 *
 * A refusal is a 400 naming the path, not a silent correction, because there is nothing
 * left to correct it TO - and a caller told which path was rejected can name a real repo,
 * where a caller handed a guess cannot tell that anything happened.
 *
 * Deliberately NOT folded into `resolveRepoRoot`: its other two callers - the Foreman
 * allowlist picker and the task-source config form - ask "is this a repo?" about a path a
 * human just typed, and answering that with a null would report "not a git repository"
 * about a checkout that plainly is one.
 */
/** A task's whole repo set, resolved: the primary plus its secondaries in request order. */
export type TaskRepoSet =
  | { ok: true; repoRoot: string; extraRepoRoots: string[] }
  | { ok: false; error: string };

/**
 * Resolve a task's PRIMARY repo together with its secondaries, as one answer.
 *
 * The single door for a multi-repo task, for the reason `resolveTaskRepoRoot` is the door
 * for a single one: the three refusals below are only checkable once every entry has been
 * walked back to its main checkout, so a caller resolving the primary and then looping the
 * extras itself would compare typed paths and let two spellings of one repo through.
 *
 * Refuses, in order:
 *
 *  - anything `resolveTaskRepoRoot` refuses, per entry, naming that entry;
 *  - a secondary that resolves to the primary - one repo attached twice is a task that
 *    would provision two worktrees of the same checkout on one branch name;
 *  - a duplicate among the secondaries, for the same reason.
 *
 * Order is preserved and is the entry's persisted `position`, which the git fallback
 * derives its worktree path from. Resolution is sequential rather than concurrent: each
 * entry is a couple of git subprocesses, the cap is small, and a stable first-failure
 * message is worth more here than the latency.
 */
export async function resolveTaskRepoSet(
  primary: string,
  extras: readonly string[],
): Promise<TaskRepoSet> {
  const resolvedPrimary = await resolveTaskRepoRoot(primary);
  if (!resolvedPrimary.ok) return resolvedPrimary;
  const extraRepoRoots = await resolveTaskExtraRepoRoots(resolvedPrimary.repoRoot, extras);
  if (!extraRepoRoots.ok) return extraRepoRoots;
  return { ok: true, repoRoot: resolvedPrimary.repoRoot, extraRepoRoots: extraRepoRoots.repoRoots };
}

/**
 * The secondaries half of `resolveTaskRepoSet`, against a primary that is ALREADY resolved.
 *
 * Split out for the task-edit route, which resolves the primary only when the edit actually
 * moves it: re-resolving an untouched root there would make a task uneditable the moment
 * its repo directory goes away, under an error about git that names neither the field the
 * operator changed nor the task.
 */
export async function resolveTaskExtraRepoRoots(
  repoRoot: string,
  extras: readonly string[],
  resolve: typeof resolveTaskRepoRoot = resolveTaskRepoRoot,
): Promise<{ ok: true; repoRoots: string[] } | { ok: false; error: string }> {
  const repoRoots: string[] = [];
  for (const entry of extras) {
    const resolved = await resolve(entry);
    if (!resolved.ok) return resolved;
    if (resolved.repoRoot === repoRoot) {
      return {
        ok: false,
        error:
          `${resolved.repoRoot} is already this task's primary repo - attach a different ` +
          `repo, or make it the primary`,
      };
    }
    if (repoRoots.includes(resolved.repoRoot)) {
      return { ok: false, error: `${resolved.repoRoot} is attached twice` };
    }
    repoRoots.push(resolved.repoRoot);
  }
  return { ok: true, repoRoots };
}

export async function resolveTaskRepoRoot(p: string): Promise<TaskRepoRoot> {
  const probed = await probeRepoRoot(p);
  // A git that was stopped, or never started, said nothing about the path. Reporting it as
  // "not a git repository" would state something false about the operator's checkout.
  if (probed.kind === "unanswered") {
    const why = probed.started
      ? `was stopped before it answered (it is allowed ${REPO_ROOT_TIMEOUT_MS / 1000}s)`
      : "could not start";
    return {
      ok: false,
      unanswered: true,
      error: `could not tell whether ${p} is a git repository: \`${probed.command}\` ${why}. Try again.`,
    };
  }
  if (probed.kind === "not-a-repo") return { ok: false, error: `not a git repository: ${p}` };
  const repoRoot = probed.repoRoot;
  // The main checkout is the one `mainRepoRoot` maps to ITSELF. Anything else is a
  // worktree we could not attribute to a repo - see above.
  if (mainRepoRoot(repoRoot) !== repoRoot) {
    return {
      ok: false,
      error:
        `not a repo's main checkout: ${repoRoot} - it is a worktree with no reachable ` +
        `main checkout, so a task filed against it could never be scheduled. Name the ` +
        `repo that owns it instead.`,
    };
  }
  return { ok: true, repoRoot };
}
