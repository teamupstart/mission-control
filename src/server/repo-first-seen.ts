// When each indexed repository was first seen, for the trusted-folders **new** tag in Settings >
// Trust. A repository that lands in an indexed directory - cloned in a terminal, by a script or by
// an agent - is found by the next completed walk that reaches it, and that walk's start time is
// recorded as its arrival. Trust reads the record (`listTrustedFolders`) and tags each arrival a
// trusted folder covers until the operator marks THAT arrival seen (`markArrivalsSeen`). The
// acknowledgement is kept on the arrival itself, never as a time every arrival is compared with:
// an arrival out of the index while later ones were marked seen was never shown, so it is still
// unseen when it comes back.
//
// Arrivals are found against a baseline that outlives any one walk: every repository a walk has
// listed (`known`), and how far each directory has been walked (`reached`, a root and the deepest
// limit it was walked to). A repository a walk lists is an arrival when an earlier walk reached
// where it is and it is not in the baseline. So:
//
// - A directory walked for the first time, or a depth limit raised, tags nothing: no earlier walk
//   reached there, so what is found was already there as far as anything can tell.
// - A clone into a directory walked before is an arrival, whatever happened in between: other
//   directories added or removed, the directory itself out of the index while the clone landed,
//   a restart. The baseline is stored, so it never depends on the walk just before.
// - With no record yet, the scan the first walk replaces is the baseline (`recordWalk`'s seed).
//   After the upgrade that brings this in, that is the scan the previous daemon persisted, so a
//   repository cloned after it - before or after the upgrade - is an arrival, and one that was
//   already there is not. Only with no earlier scan at all, on a fresh install, is the first walk
//   the baseline and nothing recorded: nothing can have arrived before anything looked.
//
// Only an arrival into a trusted folder is recorded: the walk asks, as it finds each one, whether a
// trusted folder covers it then (`setArrivalTrustSource`). A repository cloned into an indexed
// folder nobody trusts joins the baseline untagged, so trusting that folder later does not
// present it as a new arrival into a trusted folder.
//
// A repository leaves the baseline, and its arrival the record, only when a walk that reaches
// where it was, and searched there, no longer finds it: it is gone from disk, and if it comes back
// it arrives again. A walk does not search below a repository, an unreadable directory, or one
// whose Git metadata it cannot read, so a known repository beneath one of those - a parent that
// has since become a repository, say - is out of sight, not gone, and keeps its record.
// One out of reach - its directory out of the index, or below a lowered depth limit - stays, so an
// arrival is never forgotten before it is seen, and a repository that was already there is not
// mistaken for one when its directory is indexed again.
//
// This is the only arrival signal: later work that wants another one reads this record rather
// than tracking arrivals of its own.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { STATE_DIR } from "./config.ts";

/**
 * Where the record lives: a file in the state directory, beside the scan snapshot it is folded
 * from, and never in SQLite. Every walk can write it, and walks run behind reads - a read-only
 * MCP task tool resolving a repository, Settings showing the index - which must not write to
 * the database. It describes this machine's disk, so like the snapshot it is outside settings
 * backups, and a restore from another installation never adds or clears a tag. In a directory of
 * its own, so a write is a rename within it.
 */
export const ARRIVALS_DIR = join(STATE_DIR, "repo-arrivals");
const ARRIVALS_PATH = join(ARRIVALS_DIR, "state.json");

/** One directory a walk covered, as stored: in the record, and in a persisted baseline seed. */
export const WalkedRootSchema = z.strictObject({ root: z.string(), maxDepth: z.number().int().nonnegative().nullable() });

/** A baseline seed as the scan snapshot persists it (`BaselineSeed`). */
export const BaselineSeedSchema = z.object({ repos: z.array(z.string()), walked: z.array(WalkedRootSchema) });

const ArrivalStateSchema = z.strictObject({
  arrivals: z.record(z.string(), z.strictObject({ at: z.number(), seen: z.boolean() })),
  known: z.array(z.string()),
  reached: z.array(WalkedRootSchema),
  unsearched: z.array(z.string()).optional(),
  trustedWhenUnsearched: z.array(z.string()).optional(),
  trustedWhenUnsearchedSince: z.record(z.string(), z.number()).optional(),
  repositoryGrants: z.array(z.string()).optional(),
  lastAt: z.number().optional(),
});

/**
 * The stored record exists but could not be read, or is not a record this daemon understands.
 * Nothing may be written over it: a write builds on what it read, and building on nothing would
 * replace every unseen arrival and the whole baseline with an empty one. Every write refuses
 * instead, and a later one retries once the file can be read again.
 */
export class ArrivalRecordUnreadableError extends Error {
  constructor(cause: unknown) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(`the record of repository arrivals at ${ARRIVALS_PATH} could not be read (${reason}), so it was left as it is`);
    this.name = "ArrivalRecordUnreadableError";
  }
}

/**
 * The stored record, or null when none has been written yet - a fresh install, or before the
 * first save. Throws `ArrivalRecordUnreadableError` when one exists but cannot be read or is not
 * valid: every caller that writes reads through this, so it never mistakes one for none.
 */
function storedArrivalState(): ArrivalState | null {
  let text: string;
  try {
    text = readFileSync(ARRIVALS_PATH, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ArrivalRecordUnreadableError(error);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ArrivalRecordUnreadableError(error);
  }
  const parsed = ArrivalStateSchema.safeParse(raw);
  if (!parsed.success) throw new ArrivalRecordUnreadableError(new Error("not a valid arrival record"));
  return compact(parsed.data);
}

/**
 * The stored record to build a write or a decision on: empty when none exists yet; throws
 * `ArrivalRecordUnreadableError` when one exists but cannot be read.
 */
export function readArrivalStateStrict(): ArrivalState {
  return arrivalStateForWrite();
}

/** The stored record to build a write on: empty when none exists yet; throws when it cannot be read. */
function arrivalStateForWrite(): ArrivalState {
  return storedArrivalState() ?? { arrivals: {}, known: [], reached: [] };
}

/**
 * Replace the record, synchronously and atomically: a temporary file in the same directory,
 * renamed over the record, so a reader never sees half of one. A failed write throws, and the
 * record is as it was.
 */
export function writeArrivalState(state: ArrivalState): void {
  mkdirSync(ARRIVALS_DIR, { recursive: true, mode: 0o700 });
  const temporary = join(ARRIVALS_DIR, `state.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
    renameSync(temporary, ARRIVALS_PATH);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** Remove the record, as if nothing had been walked: tests, and nothing else. */
export function clearArrivalState(): void {
  rmSync(ARRIVALS_PATH, { force: true });
}

/** One recorded arrival: when a walk first found it, and whether the operator has marked it seen. */
export interface RepoArrival {
  at: number;
  seen: boolean;
}

/** Recorded arrivals by repository path. Empty when nothing has arrived. */
export type RepoFirstSeen = Record<string, RepoArrival>;

/** One directory a walk covered: its resolved root, and how deep it went (null for no limit). */
export interface WalkedRoot {
  root: string;
  maxDepth: number | null;
}

/** Everything the arrival tag is worked out from, stored whole in `ARRIVALS_DIR`. */
export interface ArrivalState {
  arrivals: RepoFirstSeen;
  /** Every repository a walk has listed and that no walk has since found gone from disk. Sorted. */
  known: string[];
  /** Every directory a walk has covered, at the deepest limit it was walked to. Sorted by root. */
  reached: WalkedRoot[];
  /**
   * Directories inside `reached` that no walk has yet been able to search: unreadable, or with Git
   * metadata it could not read, every time a walk came to them. What a first successful search of
   * one finds is the baseline there, as for a place no walk reached. Absent when empty. Sorted.
   */
  unsearched?: string[];
  /**
   * Directories a walk searched before but could not search when trust in a folder above them was
   * removed (`markTrustedWhenUnsearched`). A repository found in one once it can be searched again
   * may have landed while that folder was trusted, so it is classified as trusted then. Cleared
   * when a walk searches it. Absent when empty. Sorted.
   */
  trustedWhenUnsearched?: string[];
  /**
   * When each trusted-when-unsearched mark was placed. Only a walk that started after it can clear
   * it: one already under way when trust was removed may have passed the directory before a clone
   * landed there. Absent for a mark placed before this was recorded, which any walk can clear.
   */
  trustedWhenUnsearchedSince?: Record<string, number>;
  /**
   * Grant entries Trust wrote as one repository's own grant (the Dispatch trust card, a grant
   * change adding a repository, Keep each). A walk tells a repository's own entry from a folder by
   * the repositories it knows, and one granted outside every indexed root is not among them; this
   * names it without reading the disk. An entry later trusted as a folder leaves it. Sorted.
   */
  repositoryGrants?: string[];
  /**
   * The latest time any arrival was recorded at. Every new arrival is stamped strictly after it,
   * so no two arrivals - least of all one at a path and its re-arrival there - ever share a time,
   * and a Mark seen for one can never match another (`withArrivalsSeen`). Absent until the first.
   */
  lastAt?: number;
}

/**
 * The stored state to read from, or an empty one - no baseline - when it is missing or cannot be
 * read. For reads only: the pane draws no tags while the file cannot be read, and draws them
 * again once it can. Nothing that writes uses this (`arrivalStateForWrite`), so an unreadable
 * record is never replaced by one built on nothing.
 */
export function arrivalState(): ArrivalState {
  try {
    return arrivalStateForWrite();
  } catch {
    return { arrivals: {}, known: [], reached: [] };
  }
}

/** The recorded arrivals. */
export function repoFirstSeen(): RepoFirstSeen {
  return arrivalState().arrivals;
}

/**
 * Whether a walk of `roots` would find a repository at `repo`, had it existed then: under one of
 * them and no deeper than its limit. The walk's other rules - hidden and dependency folders
 * skipped, descendant symlinks not followed, nothing below a repository - are the same for every
 * walk, so a repository any walk lists has passed them already.
 */
export function covers(roots: readonly WalkedRoot[], repo: string): boolean {
  // A bare `.git` is recorded as itself, inside the directory the walk visited.
  const dir = repo.endsWith("/.git") ? repo.slice(0, -"/.git".length) : repo;
  return roots.some(({ root, maxDepth }) => {
    if (dir === root) return true;
    if (!dir.startsWith(`${root}/`)) return false;
    const below = dir.slice(root.length + 1).split("/");
    // A walk never enters a dependency or hidden folder, so it covers nothing inside one - though
    // a root walked from inside one does.
    if (below.some(skippedByWalk)) return false;
    // A walk enters a `.bare` folder only when it is a bare repository, and stops there: nothing
    // below one is ever reached from a root above it, a plain folder so named included.
    if (below.slice(0, -1).includes(".bare")) return false;
    return maxDepth === null || below.length <= maxDepth;
  });
}

/** Folders a walk never descends into: dependency and build output, and hidden ones but `.bare`. */
export const SKIPPED_DIRECTORY_NAMES: ReadonlySet<string> = new Set(["node_modules", "dist", "build", "target", "vendor", ".next", "coverage"]);

/** Whether a walk skips a directory named `name` below its root. */
export function skippedByWalk(name: string): boolean {
  return SKIPPED_DIRECTORY_NAMES.has(name) || (name.startsWith(".") && name !== ".bare");
}

/** `state` without its optional lists when they are empty, so equal states compare equal. */
function compact(state: ArrivalState): ArrivalState {
  const { unsearched, trustedWhenUnsearched, trustedWhenUnsearchedSince, repositoryGrants, ...rest } = state;
  const since = Object.fromEntries(Object.entries(trustedWhenUnsearchedSince ?? {})
    .filter(([dir]) => trustedWhenUnsearched?.includes(dir))
    .sort(([a], [b]) => a.localeCompare(b)));
  return {
    ...rest,
    ...(unsearched && unsearched.length > 0 ? { unsearched: [...unsearched].sort() } : {}),
    ...(trustedWhenUnsearched && trustedWhenUnsearched.length > 0 ? { trustedWhenUnsearched: [...trustedWhenUnsearched].sort() } : {}),
    ...(Object.keys(since).length > 0 ? { trustedWhenUnsearchedSince: since } : {}),
    ...(repositoryGrants && repositoryGrants.length > 0 ? { repositoryGrants: [...new Set(repositoryGrants)].sort() } : {}),
  };
}

/** Whether `path`, or a directory above it, is one of `dirs`. */
function atOrBelow(dirs: ReadonlySet<string>, path: string): boolean {
  if (dirs.size === 0) return false;
  for (let dir: string | null = repoDir(path); dir !== null; dir = parentOf(dir)) {
    if (dirs.has(dir)) return true;
  }
  return false;
}

/**
 * Whether walks have searched where `path` is: inside the reach, not in a directory no walk could
 * yet search, and not inside a repository the baseline knows - a walk never descends into one, so
 * a repository nested in it is found for the first time once the one above stops being one.
 * What a walk finds where none has searched is the baseline, never an arrival.
 */
export function searchedBefore(
  state: Readonly<ArrivalState>,
  path: string,
  options: { insideRepositories?: boolean } = {},
): boolean {
  if (!covers(state.reached, path)) return false;
  const { unsearched, repositories } = lookupsFor(state);
  if (atOrBelow(unsearched, path)) return false;
  if (options.insideRepositories) return true;
  // Per root: a root walked from inside a repository searches what a root above it never sees.
  return state.reached.some((root) => covers([root], path) && !repositoryBetween(repositories, root.root, path));
}

/** Whether a known repository lies between `root`, inclusive, and `path`'s own directory, exclusive. */
function repositoryBetween(repositories: ReadonlySet<string>, root: string, path: string): boolean {
  for (let dir = parentOf(repoDir(path)); dir !== null && (dir === root || dir.startsWith(`${root}/`)); dir = parentOf(dir)) {
    if (repositories.has(dir)) return true;
  }
  return false;
}

/**
 * Whether every root of `roots` that covers `path` stopped on the way to it: at one of `stops`
 * between that root, inclusive, and `path`'s own directory, inclusive. A stop one root's walk
 * met above another root does not hide what that other root searches.
 */
function stoppedOnEveryRoot(stops: ReadonlySet<string>, roots: readonly WalkedRoot[], path: string): boolean {
  const covering = roots.filter((root) => covers([root], path));
  if (covering.length === 0 || stops.size === 0) return false;
  return covering.every(({ root }) => {
    for (let dir: string | null = repoDir(path); dir !== null; dir = parentOf(dir)) {
      if (stops.has(dir)) return true;
      if (dir === root) return false;
    }
    return false;
  });
}

/** `searchedBefore`'s sets for one state, built once however many paths a walk asks about. */
const lookups = new WeakMap<Readonly<ArrivalState>, { unsearched: Set<string>; repositories: Set<string> }>();
function lookupsFor(state: Readonly<ArrivalState>): { unsearched: Set<string>; repositories: Set<string> } {
  let held = lookups.get(state);
  if (!held) {
    held = { unsearched: new Set(state.unsearched ?? []), repositories: new Set(state.known.map(repoDir)) };
    lookups.set(state, held);
  }
  return held;
}

/** The directory a walk visited for a recorded repository: a bare `.git` is recorded as itself. */
function repoDir(repo: string): string {
  return repo.endsWith("/.git") ? repo.slice(0, -"/.git".length) : repo;
}

/** The parent of an absolute path, or null at the root. */
function parentOf(path: string): string | null {
  const i = path.lastIndexOf("/");
  return i <= 0 ? null : path.slice(0, i);
}

/**
 * How many levels below `dir` the deepest of `roots` covering it walks: Infinity for no limit, and
 * -Infinity when none covers it.
 */
export function depthBelow(roots: readonly WalkedRoot[], dir: string): number {
  let best = -Infinity;
  for (const { root, maxDepth } of roots) {
    if (!covers([{ root, maxDepth }], dir)) continue;
    if (maxDepth === null) return Infinity;
    const level = dir === root ? 0 : dir.slice(root.length + 1).split("/").length;
    best = Math.max(best, maxDepth - level);
  }
  return best;
}

/** `reached` widened by `walked`: each root at the deepest limit either gives it. Sorted by root. */
function widen(reached: readonly WalkedRoot[], walked: readonly WalkedRoot[]): WalkedRoot[] {
  const byRoot = new Map<string, number | null>();
  for (const { root, maxDepth } of [...reached, ...walked]) {
    const held = byRoot.get(root);
    if (held === undefined || (held !== null && (maxDepth === null || maxDepth > held))) byRoot.set(root, maxDepth);
  }
  return [...byRoot].map(([root, maxDepth]) => ({ root, maxDepth })).sort((a, b) => a.root.localeCompare(b.root));
}

/**
 * The state after one completed walk that listed `repos` over `walked`, starting at `at`, or null
 * when it is unchanged.
 *
 * Every listed repository the baseline does not know, under a directory an earlier walk reached
 * (`stored.reached`) and inside a trusted folder now (`trusted`), arrives unseen at `at` - unless
 * it is already recorded, which keeps its time and whether it was seen. One no trusted folder
 * covers joins the baseline without an arrival. Every known repository this walk would have found
 * but did not list is gone from disk: it leaves the baseline and, if recorded, the arrivals. Then
 * this walk's repositories join the baseline and its directories the reach.
 */
export function nextArrivalState(
  stored: Readonly<ArrivalState>,
  repos: readonly string[],
  walked: readonly WalkedRoot[],
  at: number,
  trusted: (repo: string) => boolean = () => true,
  blocked: readonly string[] = [],
): ArrivalState | null {
  const listed = new Set(repos);
  // Where the walk stopped searching: every repository it listed (it never descends into one) and
  // every directory it could not search below.
  const stops = new Set([...repos.map(repoDir), ...blocked]);
  // From the repository's own directory up: one the walk could not read, or whose metadata it
  // could not read, is as unsearched as one below a stop.
  const hidden = (repo: string): boolean => stoppedOnEveryRoot(stops, walked, repo);
  // Never one recorded arriving after this walk started: a newer walk found it, after this one
  // may have passed where it is. A later walk that searches there can still find it gone.
  const newer = (repo: string): boolean => (stored.arrivals[repo]?.at ?? -Infinity) > at;
  const gone = (repo: string) => !listed.has(repo) && covers(walked, repo) && !hidden(repo) && !newer(repo);
  // This walk searched `dir`: its limits reach it and nothing it stopped at holds it.
  const searchedNow = (dir: string): boolean => covers(walked, dir) && !hidden(dir);
  const known = new Set(stored.known);
  const trustedThen = new Set(stored.trustedWhenUnsearched ?? []);

  const arrivals: RepoFirstSeen = {};
  for (const [repo, arrival] of Object.entries(stored.arrivals)) {
    if (!gone(repo)) arrivals[repo] = arrival;
  }
  // Never a time an earlier arrival had: the walk's start, nudged past the last one recorded.
  let lastAt = stored.lastAt;
  for (const repo of repos) {
    // A place marked trusted-when-unsearched may hold a clone that landed while it was trusted, so
    // inside a repository there counts as searched and what is found is tagged, erring toward
    // telling the operator, as the mark does wherever a walk could not see.
    const marked = atOrBelow(trustedThen, repo);
    if (known.has(repo) || Object.hasOwn(arrivals, repo) || !searchedBefore(stored, repo, { insideRepositories: marked })) continue;
    if (!trusted(repo) && !marked) continue;
    const stamp = lastAt === undefined || at > lastAt ? at : lastAt + 1;
    arrivals[repo] = { at: stamp, seen: false };
    lastAt = stamp;
  }
  // A blocked directory joins the unsearched only when no walk searched it before; one searched
  // before keeps its baseline, and its repositories are hidden, not gone, while it is blocked.
  const unsearched = [
    // Cleared only by a walk that searched it as deep as walks have gone below it: a shallower one
    // read the directory but not what an earlier, deeper walk would have found inside.
    ...(stored.unsearched ?? []).filter((dir) => !searchedNow(dir) || depthBelow(walked, dir) < depthBelow(stored.reached, dir)),
    // Also one searched before only shallower than this walk reaches: what the raised limit now
    // reaches below it was never searched, and is the baseline when it first is.
    ...blocked.filter((dir) => !searchedBefore(stored, dir) || depthBelow(walked, dir) > depthBelow(stored.reached, dir)),
  ];
  const next = compact({
    arrivals,
    known: [...new Set([...stored.known.filter((repo) => !gone(repo)), ...repos])].sort(),
    reached: widen(stored.reached, walked),
    unsearched: [...new Set(unsearched)],
    // A marked directory this walk searched hands its mark down to whatever inside it the walk
    // still did not search below - an unreadable directory, or a repository it never looks inside -
    // so the mark is cleared only where a search has actually happened.
    // A walk that stops short of how deep walks have gone below the marked directory - a depth
    // limit lowered since - has not searched all of it, so the mark stays whole.
    // And only a walk that started after the mark was placed clears any of it.
    ...handedDownMarks(stored, (dir) => searchedNow(dir) && depthBelow(walked, dir) >= depthBelow(stored.reached, dir), stops, at),
    ...(lastAt === undefined ? {} : { lastAt }),
    ...(stored.repositoryGrants ? { repositoryGrants: stored.repositoryGrants } : {}),
  });
  const was = compact({ ...stored, known: [...stored.known].sort(), reached: widen(stored.reached, []) });
  return JSON.stringify(next) === JSON.stringify(was) ? null : next;
}

/**
 * Where a walk asks whether a trusted folder covers a repository it finds arriving: a source the
 * daemon registers (`registerTrustedFolderRoutes`), called once per walk for a check that reads
 * the Foreman, Workflows and GitHub Inspector allowlists as they stand then. Injected rather than
 * imported because those owners reach back to `repos.ts`, which calls this module. Until one is
 * registered every arrival counts, so a missed registration can only over-tag, never hide one.
 */
let arrivalTrustSource: (repositories: ReadonlySet<string>) => (repo: string) => boolean = () => () => true;

/**
 * Register how a walk tells whether a trusted folder covers a repository, given the repositories
 * walks know: a grant entry that is one of them is that repository's own entry, not a folder. No
 * disk is read, so a grant on a mount that stops answering cannot stall a walk's fold.
 */
export function setArrivalTrustSource(source: (repositories: ReadonlySet<string>) => (repo: string) => boolean): void {
  arrivalTrustSource = source;
}

/** The directories of the repositories `state` knows: what a grant entry is when it is not a folder. */
export function knownRepositoryDirs(state: Readonly<ArrivalState>, also: readonly string[] = []): Set<string> {
  return new Set([...state.known, ...also, ...(state.repositoryGrants ?? [])].map(repoDir));
}

/**
 * Record which grant entries Trust just wrote as a repository's own grant and which as a folder
 * (`ArrivalState.repositoryGrants`). Synchronous; a failed write throws, and the caller logs it:
 * the grant itself stands either way.
 */
export function noteGrantKinds(kinds: { repositories?: readonly string[]; folders?: readonly string[] }): void {
  const state = arrivalStateForWrite();
  const folders = new Set(kinds.folders ?? []);
  const next = compact({
    ...state,
    repositoryGrants: [...(state.repositoryGrants ?? []).filter((entry) => !folders.has(entry)), ...(kinds.repositories ?? [])],
  });
  if (JSON.stringify(next) !== JSON.stringify(compact(state))) writeArrivalState(next);
}

/** Whether a trusted folder entry covers what is inside `dir` right now: the folder or one above it. */
export function insideTrustedFolder(dir: string, state: Readonly<ArrivalState> = arrivalState()): boolean {
  return arrivalTrustSource(knownRepositoryDirs(state))(`${dir}/.`);
}

/** An earlier scan to start the baseline from when none is stored. */
export interface BaselineSeed {
  repos: readonly string[];
  walked: readonly WalkedRoot[];
}

/** The baseline a scan gives on its own: what it listed and where it reached, with no arrivals. */
export function seededState(seed: BaselineSeed): ArrivalState {
  return { arrivals: {}, known: [...new Set(seed.repos)].sort(), reached: widen([], seed.walked) };
}

/**
 * Fold one completed walk into the stored state. With no record stored yet, `seed` - the scan
 * this walk replaces - is the baseline it is compared with. The write is synchronous, outside the
 * walk, and happens only when something changed (always, the first time).
 */
export function recordWalk(
  repos: readonly string[],
  walked: readonly WalkedRoot[],
  at: number,
  seed: BaselineSeed | null = null,
  blocked: readonly string[] = [],
): void {
  // Throws when a record exists but cannot be read: the caller logs it and retries on the next
  // walk, and the record stays as it was.
  const record = storedArrivalState();
  const base = record ?? (seed ? seededState(seed) : { arrivals: {}, known: [], reached: [] });
  const next = nextArrivalState(base, repos, walked, at, arrivalTrustSource(knownRepositoryDirs(base, repos)), blocked);
  if (next) writeArrivalState(next);
  else if (!record) writeArrivalState(base);
}

/**
 * Record that trust in a folder is about to be removed while `dirs` - searched before, inside it -
 * cannot be searched: a repository found in one later may have landed while it was trusted.
 * Synchronous; a failed write throws, and the caller refuses the change.
 */
export function markTrustedWhenUnsearched(dirs: readonly string[], at: number = Date.now()): void {
  if (dirs.length === 0) return;
  const state = arrivalStateForWrite();
  const since: Record<string, number> = { ...state.trustedWhenUnsearchedSince };
  for (const dir of dirs) since[dir] = Math.max(since[dir] ?? -Infinity, at);
  const next = compact({
    ...state,
    trustedWhenUnsearched: [...new Set([...(state.trustedWhenUnsearched ?? []), ...dirs])],
    trustedWhenUnsearchedSince: since,
  });
  if (JSON.stringify(next) !== JSON.stringify(state)) writeArrivalState(next);
}

/**
 * The marks after a walk that started at `at`: a mark the walk searched all of (`searchedAll`),
 * and that was placed before the walk started, hands itself down to the stops inside it, each
 * keeping the time it was placed; every other mark stays as it is.
 */
function handedDownMarks(
  stored: Readonly<ArrivalState>,
  searchedAll: (dir: string) => boolean,
  stops: ReadonlySet<string>,
  at: number,
): Pick<ArrivalState, "trustedWhenUnsearched" | "trustedWhenUnsearchedSince"> {
  const since = stored.trustedWhenUnsearchedSince ?? {};
  const marks = new Set<string>();
  const nextSince: Record<string, number> = {};
  for (const dir of stored.trustedWhenUnsearched ?? []) {
    const placed = since[dir];
    const cleared = searchedAll(dir) && (placed === undefined || at > placed);
    for (const mark of cleared ? [...stops].filter((stop) => stop.startsWith(`${dir}/`)) : [dir]) {
      marks.add(mark);
      if (placed !== undefined) nextSince[mark] = Math.max(nextSince[mark] ?? -Infinity, placed);
    }
  }
  return { trustedWhenUnsearched: [...marks], trustedWhenUnsearchedSince: nextSince };
}

/** An arrival as the pane showed it: the repository, and the time it was drawn with. */
export interface ShownArrival {
  path: string;
  firstSeenAt: number;
}

/**
 * The arrivals with each of `shown` marked seen, or null when that changes nothing. Only an
 * arrival still recorded at the time it was shown with is marked: one that has since gone and
 * arrived again was not the one the operator saw. Every other arrival, shown or not, is left as
 * it was.
 */
export function withArrivalsSeen(stored: Readonly<RepoFirstSeen>, shown: readonly ShownArrival[]): RepoFirstSeen | null {
  const record: RepoFirstSeen = { ...stored };
  let changed = false;
  for (const { path, firstSeenAt } of shown) {
    const arrival = record[path];
    if (!arrival || arrival.seen || arrival.at !== firstSeenAt) continue;
    record[path] = { at: arrival.at, seen: true };
    changed = true;
  }
  return changed ? record : null;
}

/**
 * Mark the arrivals the operator was shown as seen, and answer how many were. Synchronous: the
 * daemon is the only writer, so read and write have nothing between them. A write that fails
 * throws, and nothing is marked.
 */
export function markArrivalsSeen(shown: readonly ShownArrival[]): number {
  const state = arrivalStateForWrite();
  const arrivals = withArrivalsSeen(state.arrivals, shown);
  if (!arrivals) return 0;
  writeArrivalState({ ...state, arrivals });
  return Object.keys(arrivals).filter((path) => arrivals[path]!.seen && !state.arrivals[path]!.seen).length;
}

/** When an arrival not yet marked seen was first found, or null: none recorded, or already seen. */
export function unseenArrivalAt(record: Readonly<RepoFirstSeen>, repo: string): number | null {
  const arrival = record[repo];
  return arrival && !arrival.seen ? arrival.at : null;
}
