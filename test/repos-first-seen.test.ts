// First-seen tracking for the trusted-folders **new** tag (`src/server/repo-first-seen.ts`, phase 5
// of docs/plans/trusted-folders/). Every completed walk is folded into a stored baseline: the
// repositories walks have listed, and how far each directory has been walked. A repository a walk
// lists is an arrival, recorded at the walk's start, when an earlier walk reached where it is and
// it is not in the baseline; one a walk reaches and no longer finds is gone, and leaves both.
//
// So what a newly indexed directory or a raised depth limit reveals is not an arrival, while a
// clone into a directory walked before is, whatever happened in between: other directories added
// or removed, the directory itself out of the index while the clone landed, a restart.
//
// What is at stake: the tag is the only signal that a repository has landed in a trusted folder,
// where Foreman, Workflows and GitHub Inspector act on it at once. A missed arrival is silent
// trust; a spurious one (every repository tagged on upgrade, or on an index edit) teaches the
// operator to ignore the tag.
import { after, beforeEach, test, type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { invalidateReposCache, listReposScan } from "../src/server/repos.ts";
import {
  ARRIVALS_DIR,
  ArrivalRecordUnreadableError,
  arrivalState,
  clearArrivalState,
  markArrivalsSeen,
  markTrustedWhenUnsearched,
  noteGrantKinds,
  writeArrivalState,
  nextArrivalState,
  repoFirstSeen,
  searchedBefore,
  unseenArrivalAt,
  withArrivalsSeen,
} from "../src/server/repo-first-seen.ts";
import { setRepoIndexConfig } from "../src/server/repo-index.ts";
import { STATE_DIR } from "../src/server/config.ts";
import { tempDir } from "./temp-root.mjs";

const WORKSPACE_ENV_NAMES = [
  "MISSION_WORKSPACE_DIRS",
  "FLEET_WORKSPACE_DIRS",
  "HARNESS_WORKSPACE_DIRS",
  "MISSION_WORKSPACE_DIR",
  "FLEET_WORKSPACE_DIR",
  "HARNESS_WORKSPACE_DIR",
] as const;
const originalWorkspaceEnv = new Map(WORKSPACE_ENV_NAMES.map((name) => [name, process.env[name]]));
const SNAPSHOT = join(STATE_DIR, "repo-index-cache.json");

beforeEach(() => {
  for (const name of WORKSPACE_ENV_NAMES) delete process.env[name];
  clearArrivalState();
  invalidateReposCache();
});

after(() => {
  for (const name of WORKSPACE_ENV_NAMES) {
    const value = originalWorkspaceEnv.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const ARRIVALS_STATE = join(ARRIVALS_DIR, "state.json");

/** Make the arrival record impossible to write, as a full disk or a read-only state directory would. */
function refuseArrivalWrites(): void {
  mkdirSync(ARRIVALS_DIR, { recursive: true });
  chmodSync(ARRIVALS_DIR, 0o555);
}

function allowArrivalWrites(): void {
  if (existsSync(ARRIVALS_DIR)) chmodSync(ARRIVALS_DIR, 0o755);
}

/** A throwaway indexed directory, realpath'd, indexed alone. Each test walks a key of its own. */
function indexedWorkspace(names: string[]): string {
  const root = realpathSync(tempDir("mission-first-seen-"));
  for (const name of names) makeRepo(join(root, name));
  setRepoIndexConfig({ directories: [{ path: root }] });
  return root;
}

function makeRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".git"), "gitdir: /wherever\n");
}

/** The walk the Trust pane's focus re-read asks for: one that started after this call. */
const rescan = () => listReposScan({ rescan: true });

/** Wait until the persisted scan lists `repo`, so a restarted daemon starts from it. */
async function waitForSnapshotWith(repo: string): Promise<void> {
  const lists = (): boolean => {
    try {
      return (JSON.parse(readFileSync(SNAPSHOT, "utf8")) as { repos?: string[] }).repos?.includes(repo) === true;
    } catch {
      return false;
    }
  };
  const deadline = Date.now() + 5_000;
  while (!lists() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(lists(), "the completed scan is persisted");
}

/**
 * Wait until the persisted snapshot is `scan`'s own write. A second module instance stands in for
 * a restarted daemon and writes the snapshot file on its own queue; a test that ends before that
 * write lands lets it overwrite the next test's snapshot, which then waits on a file that is not
 * its own. Every test that walks through another instance settles its last walk before cleanup.
 */
async function settled(scan: { scannedAt: number }): Promise<void> {
  const landed = (): boolean => {
    try {
      return (JSON.parse(readFileSync(SNAPSHOT, "utf8")) as { at?: number }).at === scan.scannedAt;
    } catch {
      return false;
    }
  };
  const deadline = Date.now() + 10_000;
  while (!landed() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(landed(), "the walk's snapshot was persisted");
}

// ---- the record's arithmetic --------------------------------------------------------------

/** An arrival not yet marked seen, and one that has been. */
const unseen = (at: number) => ({ at, seen: false });
const seenAt = (at: number) => ({ at, seen: true });

/** A baseline after walks of `/w` to any depth listed `known`. */
const walkedW = (known: string[], arrivals = {}) => ({ arrivals, known, reached: [{ root: "/w", maxDepth: null }] });
const W = [{ root: "/w", maxDepth: null }];

test("with no baseline the first walk records nothing, and becomes the baseline", () => {
  assert.deepEqual(nextArrivalState({ arrivals: {}, known: [], reached: [] }, ["/w/a", "/w/b"], W, 50), walkedW(["/w/a", "/w/b"]));
});

test("a repository the baseline does not know, where an earlier walk reached, is recorded unseen at the walk's start", () => {
  assert.deepEqual(nextArrivalState(walkedW(["/w/a"]), ["/w/a", "/w/b"], W, 50), {
    ...walkedW(["/w/a", "/w/b"], { "/w/b": unseen(50) }),
    lastAt: 50,
  });
});

test("no two arrivals share a time, even in one walk or across a removal and re-arrival in the same millisecond", () => {
  // Two arrivals in one walk: the second is stamped just after the first.
  const two = nextArrivalState(walkedW(["/w/a"]), ["/w/a", "/w/b", "/w/c"], W, 50)!;
  assert.deepEqual(two.arrivals, { "/w/b": unseen(50), "/w/c": unseen(51) });
  // `/w/b` is removed and comes back on walks that start in the same millisecond.
  const gone = nextArrivalState(two, ["/w/a", "/w/c"], W, 50)!;
  const back = nextArrivalState(gone, ["/w/a", "/w/b", "/w/c"], W, 50)!;
  assert.equal(back.arrivals["/w/b"]!.at, 52);
  // The Mark seen the operator sent for the first arrival does not clear the second.
  assert.equal(withArrivalsSeen(back.arrivals, [{ path: "/w/b", firstSeenAt: 50 }]), null);
});

test("a walk that finds what the baseline knows changes nothing", () => {
  assert.equal(nextArrivalState(walkedW(["/w/a", "/w/b"], { "/w/b": unseen(50) }), ["/w/a", "/w/b"], W, 90), null);
  assert.equal(nextArrivalState({ arrivals: {}, known: [], reached: [] }, [], [], 90), null);
});

test("what a directory never walked, or below the deepest limit ever walked, reveals is not an arrival", () => {
  const shallow = { arrivals: {}, known: ["/w/a"], reached: [{ root: "/w", maxDepth: 1 }] };
  const next = nextArrivalState(shallow, ["/w/a", "/w/b", "/w/org/deep", "/new/c"], [...W, { root: "/new", maxDepth: null }], 50)!;
  assert.deepEqual(next.arrivals, { "/w/b": unseen(50) });
  // The walk widens the reach, so the next clone under either is an arrival.
  assert.deepEqual(next.reached, [{ root: "/new", maxDepth: null }, { root: "/w", maxDepth: null }]);
  assert.deepEqual(next.known, ["/new/c", "/w/a", "/w/b", "/w/org/deep"]);
});

test("a repository cloned while its directory was out of the index is an arrival when it is walked again", () => {
  // `/w` was walked, then left the index: a walk of only `/other` keeps `/w`'s baseline.
  const afterUnindex = nextArrivalState(walkedW(["/w/a"]), ["/other/x"], [{ root: "/other", maxDepth: null }], 40)!;
  assert.deepEqual(afterUnindex.known, ["/other/x", "/w/a"]);
  // Cloned into `/w` meanwhile; `/w` is indexed again.
  const back = nextArrivalState(afterUnindex, ["/other/x", "/w/a", "/w/cloned"], [{ root: "/other", maxDepth: null }, ...W], 60)!;
  assert.deepEqual(back.arrivals, { "/w/cloned": unseen(60) });
});

test("a known repository the walk can no longer reach is kept, seen or not; one it reaches and does not find is gone", () => {
  const stored = {
    arrivals: { "/w/gone": unseen(40), "/unindexed/b": unseen(50), "/unindexed/c": seenAt(30) },
    known: ["/unindexed/b", "/unindexed/c", "/unindexed/old", "/w/a", "/w/gone"],
    reached: [{ root: "/unindexed", maxDepth: null }, ...W],
  };
  const next = nextArrivalState(stored, ["/w/a"], W, 90)!;
  assert.deepEqual(next.arrivals, { "/unindexed/b": unseen(50), "/unindexed/c": seenAt(30) });
  assert.deepEqual(next.known, ["/unindexed/b", "/unindexed/c", "/unindexed/old", "/w/a"]);
});

test("a repository no trusted folder covers when it is found joins the baseline without an arrival", () => {
  const trusted = (repo: string) => repo.startsWith("/w/trusted/");
  const next = nextArrivalState(walkedW(["/w/a"]), ["/w/a", "/w/trusted/x", "/w/untrusted/y"], W, 50, trusted)!;
  assert.deepEqual(next.arrivals, { "/w/trusted/x": unseen(50) });
  assert.deepEqual(next.known, ["/w/a", "/w/trusted/x", "/w/untrusted/y"]);
  // Its folder trusted later: it is known, so it never becomes an arrival.
  assert.equal(nextArrivalState(next, ["/w/a", "/w/trusted/x", "/w/untrusted/y"], W, 90, () => true), null);
});

test("a known repository below one the walk listed, or below a directory it could not search, is hidden, not gone", () => {
  const stored = walkedW(["/w/parent/child", "/w/locked/inner"], { "/w/parent/child": unseen(40), "/w/locked/inner": unseen(45) });
  // `/w/parent` is a repository now, so the walk stopped there; `/w/locked` could not be read.
  const next = nextArrivalState(stored, ["/w/parent"], W, 90, () => true, ["/w/locked"])!;
  // The parent is itself a new repository, so it arrives; the two below the stops keep theirs.
  assert.deepEqual(next.arrivals, { "/w/parent/child": unseen(40), "/w/locked/inner": unseen(45), "/w/parent": unseen(90) });
  assert.ok(next.known.includes("/w/parent/child") && next.known.includes("/w/locked/inner"));
  // With no stop above them, a listing without them means they are gone.
  const without = nextArrivalState(stored, ["/w/other"], W, 90)!;
  assert.ok(!Object.hasOwn(without.arrivals, "/w/parent/child") && !Object.hasOwn(without.arrivals, "/w/locked/inner"));
  assert.ok(!without.known.includes("/w/parent/child") && !without.known.includes("/w/locked/inner"));
});

test("a directory no walk could search yet is not searched before: what its first search finds is the baseline", () => {
  // `/w/locked` is blocked on the walk that first reaches `/w` at all.
  const first = nextArrivalState({ arrivals: {}, known: [], reached: [] }, ["/w/a"], W, 50, () => true, ["/w/locked"])!;
  assert.deepEqual(first.unsearched, ["/w/locked"]);
  // A directory a walk searched before and that is blocked now - created or locked since - is not
  // unsearched: what it holds once readable arrived after that search.
  assert.equal(nextArrivalState(walkedW(["/w/a"]), ["/w/a"], W, 50, () => true, ["/w/later"])?.unsearched, undefined);
  // Readable now: what is in it was there all along as far as anything can tell.
  const second = nextArrivalState(first, ["/w/a", "/w/locked/old"], W, 60)!;
  assert.deepEqual(second.arrivals, {});
  assert.equal(second.unsearched, undefined, "searched now");
  // Searched once, a clone into it is an arrival like any other.
  assert.deepEqual(nextArrivalState(second, ["/w/a", "/w/locked/new", "/w/locked/old"], W, 70)!.arrivals, { "/w/locked/new": unseen(70) });
});

test("a directory marked trusted-when-unsearched classifies what it holds as having landed trusted, once searched", () => {
  const stored = { ...walkedW(["/w/a"]), trustedWhenUnsearched: ["/w/area"] };
  const next = nextArrivalState(stored, ["/w/a", "/w/area/x"], W, 80, () => false)!;
  assert.deepEqual(next.arrivals, { "/w/area/x": unseen(80) });
  // `/w/area` is searched, but the walk never looks inside the repository it found there, so the
  // mark moves to it; nothing else in the area keeps it.
  assert.deepEqual(next.trustedWhenUnsearched, ["/w/area/x"]);
  const empty = nextArrivalState({ ...walkedW(["/w/a"]), trustedWhenUnsearched: ["/w/area"] }, ["/w/a"], W, 80, () => false)!;
  assert.equal(empty.trustedWhenUnsearched, undefined, "cleared once searched");
});

test("a trusted-when-unsearched mark moves down to a repository that hides what is below it, and keeps it until that is searched", () => {
  const stored = { ...walkedW(["/w/a", "/w/area/parent"]), trustedWhenUnsearched: ["/w/area"] };
  // `/w/area` is readable, but `/w/area/parent` is a repository, so `/w/area/parent/child` is unseen.
  const hiding = nextArrivalState(stored, ["/w/a", "/w/area/parent"], W, 80, () => false)!;
  assert.deepEqual(hiding.trustedWhenUnsearched, ["/w/area/parent"]);
  // The parent stops being a repository while the folder is untrusted: the child landed trusted.
  const found = nextArrivalState(hiding, ["/w/a", "/w/area/parent/child"], W, 90, () => false)!;
  assert.deepEqual(found.arrivals["/w/area/parent/child"], unseen(90));
});

test("a trusted-when-unsearched mark moves down to what is still unreadable inside it, and clears only once that is searched", () => {
  const stored = { ...walkedW(["/w/a"]), trustedWhenUnsearched: ["/w/area"] };
  // `/w/area` is readable now, but `/w/area/deep`, where the arrival is, still is not.
  const partly = nextArrivalState(stored, ["/w/a"], W, 80, () => false, ["/w/area/deep"])!;
  assert.deepEqual(partly.trustedWhenUnsearched, ["/w/area/deep"]);
  // Readable at last, while the folder is untrusted: it still counts as having landed trusted.
  const searched = nextArrivalState(partly, ["/w/a", "/w/area/deep/x"], W, 90, () => false)!;
  assert.deepEqual(searched.arrivals, { "/w/area/deep/x": unseen(90) });
  // Searched now; the mark stays only on the repository it found, whose inside no walk sees.
  assert.deepEqual(searched.trustedWhenUnsearched, ["/w/area/deep/x"]);
});

test("a trusted-when-unsearched mark stays whole when a walk stops short of how deep walks have gone below it", () => {
  const stored = { ...walkedW(["/w/a"]), trustedWhenUnsearched: ["/w/area"] };
  // A depth limit of 1 reaches `/w/area` itself but none of what is inside it.
  const shallow = nextArrivalState(stored, ["/w/a"], [{ root: "/w", maxDepth: 1 }], 80, () => false)!;
  assert.equal(shallow, null, "nothing changes: the mark is kept as it was");
  // As deep as before: searched, and the mark clears.
  const deep = nextArrivalState(stored, ["/w/a"], W, 80, () => false)!;
  assert.equal(deep.trustedWhenUnsearched, undefined);
});

test("inside a known repository is not searched: a repository nested there is the baseline when the one above stops being one", () => {
  const stored = walkedW(["/w/outer"]);
  assert.equal(searchedBefore(stored, "/w/outer/team/old"), false, "no walk descends into a repository");
  assert.equal(searchedBefore(stored, "/w/outer"), true, "the repository's own directory was searched");
  // `/w/outer` lost its Git metadata, so this walk descends into it for the first time.
  const first = nextArrivalState(stored, ["/w/outer/team/old"], W, 100)!;
  assert.deepEqual(first.arrivals, {}, "what it finds there is the baseline");
  assert.deepEqual(first.known, ["/w/outer/team/old"]);
  // Now searched: a clone made there afterwards is an arrival.
  const second = nextArrivalState(first, ["/w/outer/team/new", "/w/outer/team/old"], W, 200)!;
  assert.deepEqual(second.arrivals, { "/w/outer/team/new": unseen(200) });
});

test("with overlapping roots, a root walked from inside a repository searches what the root above stops at", () => {
  // `/w` stops at the repository `/w/outer`; `/w/outer/team` is indexed on its own and searched.
  const roots = [{ root: "/w", maxDepth: null }, { root: "/w/outer/team", maxDepth: null }];
  const stored = { arrivals: { "/w/outer/team/old": unseen(50) }, known: ["/w/outer", "/w/outer/team/old"], reached: roots };
  // A clone below `team` is an arrival: the `team` root searched there, whatever `/w` stopped at.
  const cloned = nextArrivalState(stored, ["/w/outer", "/w/outer/team/new", "/w/outer/team/old"], roots, 100)!;
  assert.deepEqual(cloned.arrivals["/w/outer/team/new"], unseen(100));
  // And one deleted below `team` is gone: the `team` walk searched there and did not find it.
  const deleted = nextArrivalState(stored, ["/w/outer"], roots, 100)!;
  assert.equal(deleted.arrivals["/w/outer/team/old"], undefined);
  assert.ok(!deleted.known.includes("/w/outer/team/old"));
  // With only `/w` walked, the same repository is hidden below the stop, not gone.
  const hidden = nextArrivalState(stored, ["/w/outer"], [roots[0]!], 100);
  assert.equal((hidden ?? stored).arrivals["/w/outer/team/old"]?.at, 50);
});

test("a walk covers nothing inside a folder it skips, so a repository found there by its own root is kept", () => {
  // `/w/vendor` was indexed on its own; now only `/w` is, and its walk never enters `vendor`.
  const stored = { arrivals: { "/w/vendor/lib": seenAt(50) }, known: ["/w/a", "/w/vendor/lib"], reached: [{ root: "/w", maxDepth: null }, { root: "/w/vendor", maxDepth: null }] };
  const next = nextArrivalState(stored, ["/w/a"], W, 100) ?? stored;
  assert.deepEqual(next.arrivals["/w/vendor/lib"], seenAt(50), "not found gone by a walk that never looks there");
  assert.ok(next.known.includes("/w/vendor/lib"));
  assert.equal(searchedBefore({ arrivals: {}, known: [], reached: W }, "/w/.cache/x"), false, "nor inside a hidden one");
});

test("a trusted-when-unsearched mark is cleared only by a walk that started after it was placed", () => {
  const stored = { arrivals: {}, known: [], reached: W, trustedWhenUnsearched: ["/w/area"], trustedWhenUnsearchedSince: { "/w/area": 100 } };
  // Under way when trust was removed: it may have passed `/w/area` before a clone landed there.
  const earlier = nextArrivalState(stored, [], W, 90) ?? stored;
  assert.deepEqual(earlier.trustedWhenUnsearched, ["/w/area"]);
  assert.deepEqual(earlier.trustedWhenUnsearchedSince, { "/w/area": 100 });
  // Started after the mark, and searched all of it: cleared.
  const later = nextArrivalState(stored, [], W, 110)!;
  assert.equal(later.trustedWhenUnsearched, undefined);
  assert.equal(later.trustedWhenUnsearchedSince, undefined);
});

test("nothing below a .bare folder is covered by a walk of a root above it", () => {
  // `/w/.bare` is a plain folder: a walk of `/w` never enters it; `/w/.bare/team` was walked directly.
  const roots = [{ root: "/w", maxDepth: null }, { root: "/w/.bare/team", maxDepth: null }];
  const stored = { arrivals: { "/w/.bare/team/r": seenAt(50) }, known: ["/w/.bare/team/r"], reached: roots };
  const next = nextArrivalState(stored, [], W, 100) ?? stored;
  assert.deepEqual(next.arrivals["/w/.bare/team/r"], seenAt(50), "a walk of /w never looked there");
  // A bare repository recorded as the `.bare` folder itself is still covered.
  assert.equal(searchedBefore({ arrivals: {}, known: [], reached: W }, "/w/layout/.bare"), true);
});

test("a walk that started before an arrival was recorded never drops it", () => {
  const stored = { arrivals: { "/w/new": unseen(200) }, known: ["/w/a", "/w/new"], reached: W, lastAt: 200 };
  // Listed before the clone landed, folded after a newer walk recorded it.
  const older = nextArrivalState(stored, ["/w/a"], W, 150) ?? stored;
  assert.deepEqual(older.arrivals["/w/new"], unseen(200));
  assert.ok(older.known.includes("/w/new"));
  // A walk that started after it, and does not find it, finds it gone.
  const later = nextArrivalState(stored, ["/w/a"], W, 250)!;
  assert.equal(later.arrivals["/w/new"], undefined);
  assert.ok(!later.known.includes("/w/new"));
});

test("grant kinds are recorded, carried through walks, and a path trusted as a folder leaves them", () => {
  noteGrantKinds({ repositories: ["/x/repo"] });
  assert.deepEqual(arrivalState().repositoryGrants, ["/x/repo"]);
  const walked = nextArrivalState(arrivalState(), ["/w/a"], W, 100)!;
  assert.deepEqual(walked.repositoryGrants, ["/x/repo"], "a walk keeps them");
  noteGrantKinds({ folders: ["/x/repo"] });
  assert.equal(arrivalState().repositoryGrants, undefined);
});

test("a raised depth limit that meets a blocked directory leaves what is below it unsearched", () => {
  // Walked one level deep: `/w/locked` itself was searched, nothing inside it.
  const stored = { arrivals: {}, known: [], reached: [{ root: "/w", maxDepth: 1 }] };
  // The limit is raised, and this walk cannot read `/w/locked`.
  const blocked = nextArrivalState(stored, [], W, 100, () => true, ["/w/locked"])!;
  assert.deepEqual(blocked.unsearched, ["/w/locked"]);
  // Readable again: an old repository two levels below it is the baseline, not an arrival.
  const readable = nextArrivalState(blocked, ["/w/locked/team/old"], W, 200)!;
  assert.deepEqual(readable.arrivals, {});
});

test("a shallow walk keeps a directory unsearched until a walk reaches as deep as walks have gone below it", () => {
  const stored = { arrivals: {}, known: [], reached: [{ root: "/w", maxDepth: null }], unsearched: ["/w/locked"] };
  // Readable now, but walked one level deep: nothing below `/w/locked` was searched.
  const shallow = nextArrivalState(stored, [], [{ root: "/w", maxDepth: 1 }], 100) ?? stored;
  assert.deepEqual(shallow.unsearched, ["/w/locked"]);
  // The first full search of it: what it finds is the baseline.
  const full = nextArrivalState(shallow, ["/w/locked/deep/old"], W, 200)!;
  assert.deepEqual(full.arrivals, {});
  assert.equal(full.unsearched, undefined);
});

test("an arrival already recorded keeps its time and whether it was seen", () => {
  // Recorded, but missing from the baseline (a baseline written before the arrival's own write).
  const stored = (seen: boolean) => ({ arrivals: { "/w/b": { at: 50, seen } }, known: ["/w/a"], reached: W });
  assert.deepEqual(nextArrivalState(stored(false), ["/w/a", "/w/b"], W, 90)!.arrivals, { "/w/b": unseen(50) });
  assert.deepEqual(nextArrivalState(stored(true), ["/w/a", "/w/b"], W, 90)!.arrivals, { "/w/b": seenAt(50) });
});

test("marking arrivals seen marks exactly the ones shown, at the time they were shown with", () => {
  const stored = { "/w/a": unseen(10), "/w/b": unseen(20), "/hidden/c": unseen(5) };
  // `/w/b` was shown with an older time: it has left and arrived again since, unseen.
  assert.deepEqual(
    withArrivalsSeen(stored, [{ path: "/w/a", firstSeenAt: 10 }, { path: "/w/b", firstSeenAt: 15 }, { path: "/w/gone", firstSeenAt: 1 }]),
    { "/w/a": seenAt(10), "/w/b": unseen(20), "/hidden/c": unseen(5) },
  );
  // Nothing shown matches an unseen arrival: nothing to write.
  assert.equal(withArrivalsSeen({ "/w/a": seenAt(10) }, [{ path: "/w/a", firstSeenAt: 10 }]), null);
  // Only an unseen arrival carries a time for Trust to tag.
  assert.equal(unseenArrivalAt({ "/w/a": unseen(10) }, "/w/a"), 10);
  assert.equal(unseenArrivalAt({ "/w/a": seenAt(10) }, "/w/a"), null);
  assert.equal(unseenArrivalAt({}, "/w/a"), null);
});

// ---- through the walk ----------------------------------------------------------------------

test("the first walk of a set of directories records nothing, and a later walk records the arrival", async () => {
  const root = indexedWorkspace(["alpha", "beta"]);
  try {
    assert.deepEqual((await rescan()).repos, [join(root, "alpha"), join(root, "beta")]);
    assert.deepEqual(repoFirstSeen(), {}, "nothing that was already there is an arrival");

    const cloned = join(root, "org", "cloned");
    makeRepo(cloned);
    const before = Date.now();
    const scan = await rescan();
    assert.ok(scan.repos.includes(cloned));
    const seen = repoFirstSeen();
    assert.deepEqual(Object.keys(seen), [cloned]);
    assert.ok(seen[cloned]!.at >= before && seen[cloned]!.at <= Date.now(), "recorded at the walk's start");
    assert.equal(seen[cloned]!.seen, false);

    // Another walk of the same tree finds nothing new and leaves the time where it was.
    await rescan();
    assert.deepEqual(repoFirstSeen(), seen);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a newly indexed directory records nothing, even though every repository in it is new to the walk", async () => {
  const first = indexedWorkspace(["alpha"]);
  const second = realpathSync(tempDir("mission-first-seen-"));
  makeRepo(join(second, "gamma"));
  try {
    await rescan();
    // An index edit: the directories change, so the walk's key does.
    setRepoIndexConfig({ directories: [{ path: first }, { path: second }] });
    const scan = await rescan();
    assert.ok(scan.repos.includes(join(second, "gamma")));
    assert.deepEqual(repoFirstSeen(), {});
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test("a clone into a directory indexed before and after an index edit is still an arrival", async () => {
  const first = indexedWorkspace(["alpha"]);
  const second = realpathSync(tempDir("mission-first-seen-"));
  makeRepo(join(second, "gamma"));
  try {
    await rescan();
    // Cloned into the indexed (and trusted) directory, then another directory is indexed before
    // anything walks again: the next walk has a different key, and must still see the clone.
    const cloned = join(first, "cloned");
    makeRepo(cloned);
    setRepoIndexConfig({ directories: [{ path: first }, { path: second }] });
    const scan = await rescan();
    assert.ok(scan.repos.includes(cloned) && scan.repos.includes(join(second, "gamma")));
    assert.deepEqual(Object.keys(repoFirstSeen()), [cloned]);

    // Removing a directory is an index edit too; a clone into the one left is still found.
    const later = join(first, "later");
    makeRepo(later);
    setRepoIndexConfig({ directories: [{ path: first }] });
    await rescan();
    assert.deepEqual(Object.keys(repoFirstSeen()).sort(), [cloned, later].sort());
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test("raising the depth limit records what it reveals as nothing new, and a clone within the old limit as an arrival", async () => {
  const root = indexedWorkspace(["alpha"]);
  const deep = join(root, "org", "team", "deep");
  makeRepo(deep);
  const saved = process.env.MISSION_REPOS_MAX_DEPTH;
  try {
    process.env.MISSION_REPOS_MAX_DEPTH = "1";
    assert.deepEqual((await rescan()).repos, [join(root, "alpha")]);
    const cloned = join(root, "cloned");
    makeRepo(cloned);
    delete process.env.MISSION_REPOS_MAX_DEPTH;
    const scan = await rescan();
    assert.ok(scan.repos.includes(deep) && scan.repos.includes(cloned));
    assert.deepEqual(Object.keys(repoFirstSeen()), [cloned]);
  } finally {
    if (saved === undefined) delete process.env.MISSION_REPOS_MAX_DEPTH;
    else process.env.MISSION_REPOS_MAX_DEPTH = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("the old depth limit is inclusive: a clone at it is an arrival, one a level below it is not", async () => {
  const root = indexedWorkspace(["alpha"]);
  const saved = process.env.MISSION_REPOS_MAX_DEPTH;
  try {
    process.env.MISSION_REPOS_MAX_DEPTH = "2";
    await rescan();
    // Cloned while the limit is 2: one at depth 2, which that walk would have found, and one at
    // depth 3, which it could not have. Then the limit is raised before the next walk.
    const atLimit = join(root, "org", "at-limit");
    const beyond = join(root, "org", "team", "beyond");
    makeRepo(atLimit);
    makeRepo(beyond);
    delete process.env.MISSION_REPOS_MAX_DEPTH;
    const scan = await rescan();
    assert.ok(scan.repos.includes(atLimit) && scan.repos.includes(beyond));
    assert.deepEqual(Object.keys(repoFirstSeen()), [atLimit]);
  } finally {
    if (saved === undefined) delete process.env.MISSION_REPOS_MAX_DEPTH;
    else process.env.MISSION_REPOS_MAX_DEPTH = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unseen arrival keeps its time while its directory is out of the index, and is still new when it returns", async () => {
  const first = indexedWorkspace(["alpha"]);
  const second = realpathSync(tempDir("mission-first-seen-"));
  makeRepo(join(second, "gamma"));
  try {
    setRepoIndexConfig({ directories: [{ path: first }, { path: second }] });
    await rescan();
    const cloned = join(second, "cloned");
    makeRepo(cloned);
    await rescan();
    const seen = repoFirstSeen();
    assert.deepEqual(Object.keys(seen), [cloned]);

    // Taken out of the index: the walk no longer lists it, but it is not gone from disk.
    setRepoIndexConfig({ directories: [{ path: first }] });
    assert.ok(!(await rescan()).repos.includes(cloned));
    assert.deepEqual(repoFirstSeen(), seen);

    // Indexed again: still recorded at the time it first arrived, so Trust still tags it.
    setRepoIndexConfig({ directories: [{ path: first }, { path: second }] });
    assert.ok((await rescan()).repos.includes(cloned));
    assert.deepEqual(repoFirstSeen(), seen);

    // Deleted while out of the index: dropped only once a walk reaches where it was.
    setRepoIndexConfig({ directories: [{ path: first }] });
    await rescan();
    rmSync(cloned, { recursive: true, force: true });
    await rescan();
    assert.deepEqual(repoFirstSeen(), seen, "out of reach, it cannot be told gone");
    setRepoIndexConfig({ directories: [{ path: first }, { path: second }] });
    await rescan();
    assert.deepEqual(repoFirstSeen(), {});
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test("marking a later arrival seen while an earlier one is out of the index leaves the earlier one new", async () => {
  const first = indexedWorkspace(["alpha"]);
  const second = realpathSync(tempDir("mission-first-seen-"));
  makeRepo(join(second, "gamma"));
  try {
    setRepoIndexConfig({ directories: [{ path: first }, { path: second }] });
    await rescan();
    // An arrival the operator has not marked seen, then its directory leaves the index.
    const hidden = join(second, "hidden");
    makeRepo(hidden);
    await rescan();
    const hiddenAt = unseenArrivalAt(repoFirstSeen(), hidden);
    assert.equal(typeof hiddenAt, "number");
    setRepoIndexConfig({ directories: [{ path: first }] });
    await rescan();

    // A later arrival, shown and marked seen while the first is out of reach and not shown.
    const later = join(first, "later");
    makeRepo(later);
    await rescan();
    const laterAt = unseenArrivalAt(repoFirstSeen(), later)!;
    assert.ok(laterAt > hiddenAt!);
    assert.equal(markArrivalsSeen([{ path: later, firstSeenAt: laterAt }]), 1);
    assert.equal(unseenArrivalAt(repoFirstSeen(), later), null);

    // Back in the index: the first arrival was never marked seen, so it is still new.
    setRepoIndexConfig({ directories: [{ path: first }, { path: second }] });
    assert.ok((await rescan()).repos.includes(hidden));
    assert.equal(unseenArrivalAt(repoFirstSeen(), hidden), hiddenAt);
    assert.equal(unseenArrivalAt(repoFirstSeen(), later), null, "and the one marked seen stays seen");
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test("an unseen arrival keeps its time while a lowered depth limit hides it, and is still new when it is restored", async () => {
  const root = indexedWorkspace(["alpha"]);
  const saved = process.env.MISSION_REPOS_MAX_DEPTH;
  try {
    await rescan();
    const deep = join(root, "org", "team", "deep");
    makeRepo(deep);
    await rescan();
    const seen = repoFirstSeen();
    assert.deepEqual(Object.keys(seen), [deep]);

    process.env.MISSION_REPOS_MAX_DEPTH = "1";
    assert.ok(!(await rescan()).repos.includes(deep));
    assert.deepEqual(repoFirstSeen(), seen);

    delete process.env.MISSION_REPOS_MAX_DEPTH;
    assert.ok((await rescan()).repos.includes(deep));
    assert.deepEqual(repoFirstSeen(), seen);
  } finally {
    if (saved === undefined) delete process.env.MISSION_REPOS_MAX_DEPTH;
    else process.env.MISSION_REPOS_MAX_DEPTH = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a record that cannot be written is reported once, never fails the scan, and the arrival is recorded once it can be", async (t: TestContext) => {
  const root = indexedWorkspace(["alpha"]);
  const warn = t.mock.method(console, "warn", () => {});
  // A baseline first, so the clone below is an arrival.
  await rescan();
  // Then the record cannot be written, as with a full disk or a read-only state directory.
  refuseArrivalWrites();
  const cloned = join(root, "cloned");
  try {
    makeRepo(cloned);
    const scan = await rescan();
    assert.deepEqual(scan.repos, [join(root, "alpha"), cloned], "the scan still answers with what it found");
    assert.deepEqual(repoFirstSeen(), {});
    const reports = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("Trust will not tag them new"));
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, /^\[repos\] could not record newly found repositories, so Trust will not tag them new: EACCES/);

    // The same failure again is not logged again.
    makeRepo(join(root, "another"));
    assert.ok((await rescan()).repos.includes(join(root, "another")));
    assert.equal(warn.mock.calls.filter((call) => String(call.arguments[0]).includes("Trust will not tag them new")).length, 1);
  } finally {
    allowArrivalWrites();
  }
  try {
    // The baseline was never updated either, so the first walk that can save still finds both new.
    await rescan();
    assert.deepEqual(Object.keys(repoFirstSeen()).sort(), [join(root, "another"), cloned].sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a record that exists but cannot be read is never written over: its unseen arrivals survive, and walks record again once it reads", async (t: TestContext) => {
  const root = indexedWorkspace(["alpha"]);
  const warn = t.mock.method(console, "warn", () => {});
  await rescan();
  const first = join(root, "first");
  makeRepo(first);
  await rescan();
  const recorded = repoFirstSeen()[first];
  assert.equal(recorded?.seen, false, "an unseen arrival is recorded");
  const bytes = readFileSync(ARRIVALS_STATE, "utf8");

  // The file cannot be read, while its directory can still be written: a write built on what the
  // failed read returned would replace the record with an empty one.
  chmodSync(ARRIVALS_STATE, 0o000);
  const second = join(root, "second");
  try {
    makeRepo(second);
    const scan = await rescan();
    assert.deepEqual(scan.repos, [join(root, "alpha"), first, second], "the scan still answers with what it found");
    const reports = warn.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("Trust will not tag them new"));
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, /could not be read \(EACCES/);
    assert.throws(() => markArrivalsSeen([{ path: first, firstSeenAt: recorded!.at }]), ArrivalRecordUnreadableError);
    assert.throws(() => markTrustedWhenUnsearched([root]), ArrivalRecordUnreadableError);
  } finally {
    chmodSync(ARRIVALS_STATE, 0o600);
  }
  try {
    assert.equal(readFileSync(ARRIVALS_STATE, "utf8"), bytes, "the record was left exactly as it was");
    await rescan();
    const record = repoFirstSeen();
    assert.deepEqual(record[first], recorded, "the earlier arrival keeps its time, still unseen");
    assert.equal(record[second]?.seen, false, "the clone made meanwhile is recorded once the record reads");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a record that is not valid is never written over, and reads draw no tags until it is", async (t: TestContext) => {
  const root = indexedWorkspace(["alpha"]);
  t.mock.method(console, "warn", () => {});
  await rescan();
  const first = join(root, "first");
  makeRepo(first);
  await rescan();
  const bytes = readFileSync(ARRIVALS_STATE, "utf8");
  try {
    writeFileSync(ARRIVALS_STATE, "{ not a record");
    makeRepo(join(root, "second"));
    await rescan();
    assert.equal(readFileSync(ARRIVALS_STATE, "utf8"), "{ not a record", "a walk did not replace it");
    assert.deepEqual(arrivalState(), { arrivals: {}, known: [], reached: [] }, "reads see no record meanwhile");
    writeFileSync(ARRIVALS_STATE, JSON.stringify({ arrivals: {}, known: 3, reached: [] }));
    await rescan();
    assert.equal(readFileSync(ARRIVALS_STATE, "utf8"), JSON.stringify({ arrivals: {}, known: 3, reached: [] }), "nor one that fails validation");
    writeFileSync(ARRIVALS_STATE, bytes);
    assert.equal(repoFirstSeen()[first]?.seen, false, "the arrival is there again once the record is");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unseen arrival keeps its record while a parent directory is briefly a repository", async () => {
  const root = indexedWorkspace(["alpha"]);
  try {
    await rescan();
    const child = join(root, "parent", "child");
    makeRepo(child);
    await rescan();
    const seen = repoFirstSeen();
    assert.deepEqual(Object.keys(seen), [child]);

    // `parent` becomes a repository: the walk lists it and no longer looks inside.
    writeFileSync(join(root, "parent", ".git"), "gitdir: /wherever\n");
    const hidden = await rescan();
    assert.ok(hidden.repos.includes(join(root, "parent")) && !hidden.repos.includes(child));
    assert.deepEqual(repoFirstSeen()[child], seen[child], "out of sight, not gone");

    // It stops being one: the child is the same unseen arrival, not a fresh one.
    rmSync(join(root, "parent", ".git"), { force: true });
    assert.ok((await rescan()).repos.includes(child));
    assert.deepEqual(repoFirstSeen(), seen);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unseen arrival keeps its record while a directory above it cannot be read", async () => {
  const root = indexedWorkspace(["alpha"]);
  const locked = join(root, "locked");
  try {
    await rescan();
    const inner = join(locked, "inner");
    makeRepo(inner);
    await rescan();
    const seen = repoFirstSeen();
    assert.deepEqual(Object.keys(seen), [inner]);

    chmodSync(locked, 0o000);
    assert.ok(!(await rescan()).repos.includes(inner));
    assert.deepEqual(repoFirstSeen(), seen, "unsearched, not gone");

    chmodSync(locked, 0o755);
    assert.ok((await rescan()).repos.includes(inner));
    assert.deepEqual(repoFirstSeen(), seen);
  } finally {
    chmodSync(locked, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

test("an arrival keeps its record, unseen or seen, while its own directory cannot be read", async () => {
  const root = indexedWorkspace(["alpha"]);
  const unseenRepo = join(root, "unseen");
  const seenRepo = join(root, "seen");
  try {
    await rescan();
    makeRepo(unseenRepo);
    makeRepo(seenRepo);
    await rescan();
    const seenAtTime = repoFirstSeen()[seenRepo]!.at;
    assert.equal(markArrivalsSeen([{ path: seenRepo, firstSeenAt: seenAtTime }]), 1);
    const before = repoFirstSeen();
    assert.deepEqual(before[unseenRepo]!.seen, false);
    assert.deepEqual(before[seenRepo], { at: seenAtTime, seen: true });

    // The repositories' own directories become unreadable: the walk cannot tell what they hold.
    chmodSync(unseenRepo, 0o000);
    chmodSync(seenRepo, 0o000);
    const scan = await rescan();
    assert.ok(!scan.repos.includes(unseenRepo) && !scan.repos.includes(seenRepo));
    assert.deepEqual(repoFirstSeen(), before, "unsearched, not gone");

    // Readable again: the same records, neither re-timed nor tagged again.
    chmodSync(unseenRepo, 0o755);
    chmodSync(seenRepo, 0o755);
    const back = await rescan();
    assert.ok(back.repos.includes(unseenRepo) && back.repos.includes(seenRepo));
    assert.deepEqual(repoFirstSeen(), before);
  } finally {
    chmodSync(unseenRepo, 0o755);
    chmodSync(seenRepo, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a directory that could not be read the first time it was reached is not searched before when it can be", async () => {
  const root = indexedWorkspace(["alpha"]);
  const locked = join(root, "locked");
  try {
    makeRepo(join(locked, "old"));
    chmodSync(locked, 0o000);
    await rescan();
    await rescan();
    assert.deepEqual(arrivalState().unsearched, [locked]);

    // Readable: `old` was there all along as far as any walk knows, so it is not an arrival.
    chmodSync(locked, 0o755);
    assert.ok((await rescan()).repos.includes(join(locked, "old")));
    assert.deepEqual(repoFirstSeen(), {});
    assert.equal(arrivalState().unsearched, undefined);
    // Searched now: a clone into it is.
    makeRepo(join(locked, "new"));
    await rescan();
    assert.deepEqual(Object.keys(repoFirstSeen()), [join(locked, "new")]);
  } finally {
    chmodSync(locked, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stale Mark seen never clears a re-arrival, even when every walk starts in the same millisecond", async (t: TestContext) => {
  const root = indexedWorkspace(["alpha"]);
  try {
    await rescan();
    t.mock.method(Date, "now", () => 1_797_000_000_000);
    const repo = join(root, "comes-and-goes");
    makeRepo(repo);
    await rescan();
    const shownAt = repoFirstSeen()[repo]!.at;
    rmSync(repo, { recursive: true, force: true });
    await rescan();
    makeRepo(repo);
    await rescan();
    assert.notEqual(repoFirstSeen()[repo]!.at, shownAt, "a new identity for the re-arrival");
    // The acknowledgement the operator sent for the first arrival arrives late.
    assert.equal(markArrivalsSeen([{ path: repo, firstSeenAt: shownAt }]), 0);
    assert.equal(repoFirstSeen()[repo]!.seen, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a record replacement that fails at the rename leaves the old record, removes its temporary file, and the next write works", (t: TestContext) => {
  const before = { arrivals: { "/w/a": unseen(10) }, known: ["/w/a"], reached: W };
  const after = { arrivals: { "/w/a": unseen(10), "/w/b": unseen(20) }, known: ["/w/a", "/w/b"], reached: W };
  writeArrivalState(before);
  // The temporary file is written; replacing the record with it fails, as a full disk could.
  const rename = t.mock.method(fs, "renameSync", () => {
    throw Object.assign(new Error("ENOSPC: no space left on device, rename"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => writeArrivalState(after), /ENOSPC/);
    assert.equal(rename.mock.callCount(), 1, "it got as far as the rename");
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(arrivalState(), before, "the old record is intact");
  assert.deepEqual(readdirSync(ARRIVALS_DIR).filter((name) => name.endsWith(".tmp")), [], "no temporary file is left");
  writeArrivalState(after);
  assert.deepEqual(arrivalState(), after);
});

test("a .bare repository whose metadata cannot be read is a stop: its arrival is kept, not dropped", async () => {
  const root = indexedWorkspace(["alpha"]);
  try {
    await rescan();
    // A bare-clone layout: the metadata in `.bare`, no `.git` beside it.
    const layout = join(root, "layout");
    const bare = join(layout, ".bare");
    execFileSync("git", ["init", "-q", "--bare", bare], { stdio: "ignore" });
    await rescan();
    const [recorded, ...rest] = Object.entries(repoFirstSeen());
    assert.equal(rest.length, 0);
    assert.equal(recorded![1].seen, false, "the bare repository arrived");
    chmodSync(bare, 0o000);
    try {
      await rescan();
      assert.deepEqual(repoFirstSeen()[recorded![0]], recorded![1], "hidden while unreadable, not gone");
    } finally {
      chmodSync(bare, 0o755);
    }
    await rescan();
    assert.deepEqual(repoFirstSeen()[recorded![0]], recorded![1], "still the same arrival once readable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a walk is recorded at the roots it listed from, even if a symlinked root moves before it is folded", async (t: TestContext) => {
  const base = realpathSync(tempDir("mission-first-seen-alias-"));
  const before = join(base, "before");
  const after = join(base, "after");
  makeRepo(join(before, "one"));
  mkdirSync(after);
  const alias = join(base, "alias");
  fs.symlinkSync(before, alias);
  // From the launch environment, so the root is kept as spelled - the symlink - not resolved.
  process.env.MISSION_WORKSPACE_DIRS = alias;
  // The link moves while the walk is listing the directory it resolved at its start.
  const fsp = (await import("node:fs/promises")).default;
  const readdir = fsp.readdir;
  t.mock.method(fsp, "readdir", async (...args: Parameters<typeof readdir>) => {
    const entries = await (readdir as (...a: unknown[]) => Promise<unknown>)(...args);
    if (String(args[0]) === before && fs.realpathSync(alias) === before) {
      fs.unlinkSync(alias);
      fs.symlinkSync(after, alias);
    }
    return entries;
  });
  syncBuiltinESMExports();
  try {
    // Settled, so its snapshot write never lands in the next test's (`settled`).
    await settled(await rescan());
    const roots = arrivalState().reached.map(({ root }) => root);
    assert.ok(roots.includes(before), "recorded where it listed");
    assert.ok(!roots.includes(after), "never where the link points afterwards, which it did not search");
  } finally {
    delete process.env.MISSION_WORKSPACE_DIRS;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test("a baseline seeded from the previous walk uses the roots it walked, not where a symlinked root points now", async () => {
  const base = realpathSync(tempDir("mission-first-seen-seed-"));
  const before = join(base, "before");
  const after = join(base, "after");
  makeRepo(join(before, "one"));
  mkdirSync(after);
  const alias = join(base, "alias");
  fs.symlinkSync(before, alias);
  process.env.MISSION_WORKSPACE_DIRS = alias;
  try {
    await settled(await rescan());
    // No record now, so the next walk is compared with the one before it, which walked `before`.
    clearArrivalState();
    fs.unlinkSync(alias);
    fs.symlinkSync(after, alias);
    const two = join(after, "two");
    makeRepo(two);
    await settled(await rescan());
    assert.equal(repoFirstSeen()[two], undefined, "no earlier walk searched `after`: the baseline, not an arrival");
  } finally {
    delete process.env.MISSION_WORKSPACE_DIRS;
    rmSync(base, { recursive: true, force: true });
  }
});

test("a persisted scan whose key is not a scan key never fails the next walk", async () => {
  const root = indexedWorkspace(["alpha"]);
  try {
    writeFileSync(SNAPSHOT, JSON.stringify({ version: 3, at: 1, startedAt: 1, key: "null", repos: [] }));
    const restarted = await import(`../src/server/repos.ts?null-key-${Date.now()}`) as typeof import("../src/server/repos.ts");
    const scan = await restarted.listReposScan({ rescan: true });
    await settled(scan);
    assert.deepEqual(scan.repos, [join(root, "alpha")]);
  } finally {
    rmSync(SNAPSHOT, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("a repository removed from disk is dropped from the record", async () => {
  const root = indexedWorkspace(["alpha"]);
  try {
    await rescan();
    makeRepo(join(root, "beta"));
    await rescan();
    assert.deepEqual(Object.keys(repoFirstSeen()), [join(root, "beta")]);

    rmSync(join(root, "beta"), { recursive: true, force: true });
    assert.deepEqual((await rescan()).repos, [join(root, "alpha")]);
    assert.deepEqual(repoFirstSeen(), {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a repository cloned while the daemon was down is found by the first walk after the restart", async () => {
  const root = indexedWorkspace(["alpha"]);
  try {
    rmSync(SNAPSHOT, { force: true });
    await rescan();
    await waitForSnapshotWith(join(root, "alpha"));

    const cloned = join(root, "cloned-while-down");
    makeRepo(cloned);
    // A fresh module instance is a fresh daemon: nothing in memory, the snapshot on disk.
    const restarted = await import(`../src/server/repos.ts?first-seen-${Date.now()}`) as typeof import("../src/server/repos.ts");
    const scan = await restarted.listReposScan({ rescan: true });
    await settled(scan);
    assert.ok(scan.repos.includes(cloned));
    assert.deepEqual(Object.keys(repoFirstSeen()), [cloned]);
  } finally {
    rmSync(SNAPSHOT, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("the baseline is stored, so a restart with no persisted scan still finds an arrival", async () => {
  const root = indexedWorkspace(["alpha"]);
  try {
    await rescan();
    // Let this walk's snapshot write land before removing it, so none arrives behind the removal.
    await waitForSnapshotWith(join(root, "alpha"));
    rmSync(SNAPSHOT, { force: true });
    const cloned = join(root, "beta");
    makeRepo(cloned);
    const restarted = await import(`../src/server/repos.ts?first-seen-fresh-${Date.now()}`) as typeof import("../src/server/repos.ts");
    await settled(await restarted.listReposScan({ rescan: true }));
    assert.deepEqual(Object.keys(repoFirstSeen()), [cloned]);
  } finally {
    rmSync(SNAPSHOT, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("after the upgrade that brings this in, the scan the previous daemon persisted is the baseline", async () => {
  const root = indexedWorkspace(["alpha"]);
  try {
    rmSync(SNAPSHOT, { force: true });
    // The previous build's last scan, persisted as every build persists it; it keeps no record.
    await rescan();
    await waitForSnapshotWith(join(root, "alpha"));
    clearArrivalState();
    // Cloned after that scan, then the upgraded daemon starts and walks for the first time.
    const cloned = join(root, "cloned-across-the-upgrade");
    makeRepo(cloned);
    const upgraded = await import(`../src/server/repos.ts?first-seen-upgrade-${Date.now()}`) as typeof import("../src/server/repos.ts");
    await settled(await upgraded.listReposScan({ rescan: true }));
    assert.deepEqual(Object.keys(repoFirstSeen()), [cloned], "the clone is an arrival, alpha is not");
    assert.ok(arrivalState().known.includes(join(root, "alpha")));
  } finally {
    rmSync(SNAPSHOT, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("after the upgrade, a first save that fails keeps the previous daemon's scan as the baseline for the retry", async (t: TestContext) => {
  const root = indexedWorkspace(["alpha"]);
  const warn = t.mock.method(console, "warn", () => {});
  try {
    rmSync(SNAPSHOT, { force: true });
    // The previous build's last scan, persisted; it keeps no record.
    await rescan();
    await waitForSnapshotWith(join(root, "alpha"));
    clearArrivalState();
    const cloned = join(root, "cloned-across-the-upgrade");
    makeRepo(cloned);
    // The upgraded daemon's first save is refused: there is no record yet.
    refuseArrivalWrites();
    const upgraded = await import(`../src/server/repos.ts?first-seen-upgrade-retry-${Date.now()}`) as typeof import("../src/server/repos.ts");
    try {
      const scan = await upgraded.listReposScan({ rescan: true });
      assert.deepEqual(scan.repos, [join(root, "alpha"), cloned], "the scan answers while the save fails");
      assert.equal(existsSync(ARRIVALS_STATE), false);
      assert.equal(warn.mock.calls.filter((call) => String(call.arguments[0]).includes("Trust will not tag them new")).length, 1);
    } finally {
      allowArrivalWrites();
    }
    // Saving works again. The walk just done already lists the clone, so it must not become the
    // baseline: the previous daemon's scan still is, and the clone is still an arrival.
    await settled(await upgraded.listReposScan({ rescan: true }));
    assert.deepEqual(Object.keys(repoFirstSeen()), [cloned]);
    assert.equal(repoFirstSeen()[cloned]!.seen, false);
  } finally {
    allowArrivalWrites();
    rmSync(SNAPSHOT, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("after the upgrade, a failed first save survives a restart: the retry still uses the previous daemon's scan", async (t: TestContext) => {
  const root = indexedWorkspace(["alpha"]);
  t.mock.method(console, "warn", () => {});
  try {
    rmSync(SNAPSHOT, { force: true });
    // The previous build's last scan, persisted; it keeps no record.
    await rescan();
    await waitForSnapshotWith(join(root, "alpha"));
    clearArrivalState();
    const cloned = join(root, "cloned-across-the-upgrade");
    makeRepo(cloned);
    // The upgraded daemon's first save is refused, and the scan that found the clone is persisted.
    refuseArrivalWrites();
    const upgraded = await import(`../src/server/repos.ts?first-seen-upgrade-restart-a-${Date.now()}`) as typeof import("../src/server/repos.ts");
    try {
      assert.ok((await upgraded.listReposScan({ rescan: true })).repos.includes(cloned));
      await waitForSnapshotWith(cloned);
    } finally {
      allowArrivalWrites();
    }
    assert.equal(existsSync(ARRIVALS_STATE), false);

    // Restarted before any save succeeded: nothing in memory, and the persisted scan lists the
    // clone. The clone must still be an arrival when the restarted daemon saves.
    const restarted = await import(`../src/server/repos.ts?first-seen-upgrade-restart-b-${Date.now()}`) as typeof import("../src/server/repos.ts");
    await settled(await restarted.listReposScan({ rescan: true }));
    assert.deepEqual(Object.keys(repoFirstSeen()), [cloned]);
    assert.equal(repoFirstSeen()[cloned]!.seen, false);
    assert.ok(!Object.hasOwn(repoFirstSeen(), join(root, "alpha")), "what the previous daemon saw is not an arrival");
  } finally {
    allowArrivalWrites();
    rmSync(SNAPSHOT, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("on a fresh install, with no record and no earlier scan, the first walk records nothing and becomes the baseline", async () => {
  const root = indexedWorkspace(["alpha", "beta"]);
  try {
    rmSync(SNAPSHOT, { force: true });
    const fresh = await import(`../src/server/repos.ts?first-seen-fresh-install-${Date.now()}`) as typeof import("../src/server/repos.ts");
    await fresh.listReposScan({ rescan: true });
    assert.deepEqual(repoFirstSeen(), {});
    assert.deepEqual(arrivalState().known, [join(root, "alpha"), join(root, "beta")]);
    // Stored even though nothing arrived, so the next clone is one.
    const after = join(root, "after");
    makeRepo(after);
    await settled(await fresh.listReposScan({ rescan: true }));
    assert.deepEqual(Object.keys(repoFirstSeen()), [after]);
  } finally {
    rmSync(SNAPSHOT, { force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("a clone into a trusted folder made while the folder was out of the index is tagged when it is indexed again", async () => {
  const first = indexedWorkspace(["alpha"]);
  const second = realpathSync(tempDir("mission-first-seen-"));
  makeRepo(join(second, "gamma"));
  try {
    setRepoIndexConfig({ directories: [{ path: first }, { path: second }] });
    await rescan();
    // The folder leaves the index and a walk runs; only then is a repository cloned into it.
    setRepoIndexConfig({ directories: [{ path: first }] });
    await rescan();
    const cloned = join(second, "cloned-while-unindexed");
    makeRepo(cloned);
    await rescan();
    assert.deepEqual(repoFirstSeen(), {}, "out of the index, it is not seen yet");

    setRepoIndexConfig({ directories: [{ path: first }, { path: second }] });
    assert.ok((await rescan()).repos.includes(cloned));
    assert.deepEqual(Object.keys(repoFirstSeen()), [cloned]);
    assert.equal(repoFirstSeen()[cloned]!.seen, false);
    // `gamma` was there when the folder was first walked: still not an arrival.
    assert.ok(!Object.hasOwn(repoFirstSeen(), join(second, "gamma")));
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});
