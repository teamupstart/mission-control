// Trusted folders (`src/server/trust/`): the `/api/trust/folders` routes, their refusals, the
// all-lists-first cap check and its boundary, indexing in the same transaction and its rollback,
// an unavailable repository scan, the folder view, and the broad-entry refusal the existing
// allowlist writers share while the preview is on. In process, against a private HOME and state.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { chmodSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, beforeEach, test, type TestContext } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `homedir()` reads HOME on every call, and `openDb` refuses a state home
// this file did not name. The state home sits inside HOME so a folder can contain it without
// also being at or above home.
const root = realpathSync(tempDir("mission-trusted-folders-"));
const home = join(root, "home");
const box = join(home, "box");
const state = join(box, "state");
mkdirSync(box, { recursive: true });
process.env.HOME = home;
process.env.MISSION_HOME = state;
// Short enough for the stalled-scan case to finish quickly, long enough that no ordinary walk of
// these small fixture trees reaches it. Read when `repos.ts` loads.
process.env.MISSION_REPOS_SCAN_TIMEOUT_MS = "2000";
for (const name of ["MISSION_WORKSPACE_DIRS", "MISSION_WORKSPACE_DIR", "FLEET_WORKSPACE_DIRS", "FLEET_WORKSPACE_DIR", "HARNESS_WORKSPACE_DIRS", "HARNESS_WORKSPACE_DIR"]) {
  delete process.env[name];
}

const { closeDb, openDb } = await import("../src/server/db.ts");
const { ARRIVALS_DIR, arrivalState, clearArrivalState, writeArrivalState } = await import("../src/server/repo-first-seen.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { getForemanConfig, setForemanConfig } = await import("../src/server/foreman/config.ts");
const { getWorkflowPolicy, patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { getShippingConfig, setShippingConfig } = await import("../src/server/shipping/config.ts");
const { getRepoIndexConfig } = await import("../src/server/repo-index-config.ts");
const { setRepoIndexConfig } = await import("../src/server/repo-index.ts");
const { TRUSTED_FOLDERS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { REPO_ALLOWLIST_MAX } = await import("../src/shared/protocol.ts");
const { indexedRootFor, TRUSTED_FOLDER_GRANTS } = await import("../src/shared/trusted-folders.ts");
const { isRepositoryDirectory } = await import("../src/server/trust/folder-validation.ts");
const { listRepos, scanRepos, walkBeforeTrustChange } = await import("../src/server/repos.ts");
const { trustedFolderCoverage, untrustFolder } = await import("../src/server/trust/folders.ts");
const { TrustedFolderArrivalsSeenSchema } = await import("../src/shared/trusted-folders.ts");
const { DEFAULT_ADD_GRANTS } = await import("../src/web/lib/trust.ts");
type ServerEvent = import("../src/shared/types.ts").ServerEvent;
type TrustedFolderWriteResult = import("../src/shared/trusted-folders.ts").TrustedFolderWriteResult;

openDb();
// The fixture lives in the worker's private temp root, which the preload removes when the worker
// exits; removing it here would race the repository scan cache a rescan writes behind its answer.
after(() => closeDb());

const git = (...args: string[]) => execFileSync("git", args, { stdio: "ignore" });
const code = join(home, "code");
const repoA = join(code, "a");
const repoCli = join(code, "tools", "cli");
git("init", "-q", repoA);
git("init", "-q", repoCli);
const bare = join(home, "bare.git");
git("init", "-q", "--bare", bare);
const dotfiles = join(home, "dot");
git("init", "-q", dotfiles);
const insideWorkTree = join(dotfiles, "projects");
mkdirSync(insideWorkTree);
const pools = join(state, "worktree-pools");
mkdirSync(join(pools, "slot"), { recursive: true });
const file = join(home, "notes.txt");
writeFileSync(file, "not a folder");

const registry = new Registry();
const events: ServerEvent[] = [];
registry.subscribe((event) => events.push(event));
const app = buildApp({ registry, reviews: {} as never, tasks: {} as never, queues: {} as never });
const request = (path: string, method: string, body?: unknown) => app.request(path, {
  method,
  headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const folders = (method: "GET" | "POST" | "DELETE", body?: unknown) => request("/api/trust/folders", method, body);

const lists = () => ({
  foreman: getForemanConfig().repoAllowlist,
  workflows: getWorkflowPolicy().repoAllowlist,
  inspector: getInspectorConfig().repoAllowlist,
});
const configChanges = () => events.flatMap((e) => (e.type === "settings_config_changed" ? [e.domain] : []));

beforeEach(() => {
  setForemanConfig({ repoAllowlist: [] });
  patchWorkflowPolicy({ repoAllowlist: [] });
  setInspectorConfig({ repoAllowlist: [] });
  setShippingConfig({ repoAllowlist: [] });
  setRepoIndexConfig({ directories: [] });
  applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled: true });
  events.length = 0;
});

test("with the flag off every route answers 404 and nothing is written", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled: false });
  for (const [method, body] of [["GET"], ["POST", { path: code }], ["DELETE", { path: code }]] as const) {
    const res = await folders(method, body);
    assert.equal(res.status, 404, method);
    assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: TRUSTED_FOLDERS_FLAG_ID });
  }
  assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
});

test("adding a folder writes its resolved path to all three lists, indexes it, and announces both", async () => {
  const res = await folders("POST", { path: "~/code/" });
  assert.equal(res.status, 200);
  const body = await res.json() as TrustedFolderWriteResult;
  assert.deepEqual(lists(), { foreman: [code], workflows: [code], inspector: [code] });
  assert.deepEqual(getShippingConfig().repoAllowlist, [], "a folder never grants YOLO merges");
  assert.deepEqual(getRepoIndexConfig().directories, [{ path: "~/code" }]);
  assert.equal(body.indexWarning, null);
  assert.equal(body.repositoryScanError, null, "the covered repositories come from a scan that answered");
  assert.equal(body.indexManagedBy, "settings");
  assert.deepEqual(body.folders, [{
    path: code,
    displayPath: "~/code",
    resolvedNow: code,
    drift: false,
    grants: { foreman: true, workflows: true, inspector: true },
    indexed: true,
    coveredRepos: [{ path: repoA, firstSeenAt: null }, { path: repoCli, firstSeenAt: null }],
    unsafe: false,
  }]);
  assert.deepEqual(configChanges().sort(), ["foreman", "inspector", "repoIndex", "workflows"]);
  assert.ok(events.some((e) => e.type === "repo_index_changed"), "windows are told the index changed");

  const read = await (await folders("GET")).json() as TrustedFolderWriteResult;
  assert.deepEqual(read.folders, body.folders);
});

test("a covered repository carries the time a walk found it arriving until that arrival is marked seen", async () => {
  assert.equal((await folders("POST", { path: code })).status, 200);
  // What a walk records when it finds `tools/cli` after one that did not (`repo-first-seen.ts`),
  // plus an arrival outside every trusted folder that Trust is not showing.
  const elsewhere = join(home, "elsewhere", "repo");
  writeArrivalState({
    arrivals: {
      [repoCli]: { at: 1_797_000_000_000, seen: false },
      [elsewhere]: { at: 1_796_000_000_000, seen: false },
    },
    known: [],
    reached: [],
  });
  const storedArrivals = () => arrivalState().arrivals;
  const seen = (body: unknown) => request("/api/trust/folders/arrivals/seen", "POST", body);
  try {
    const read = await (await folders("GET")).json() as TrustedFolderWriteResult;
    assert.deepEqual(read.folders[0]!.coveredRepos, [
      { path: repoA, firstSeenAt: null },
      { path: repoCli, firstSeenAt: 1_797_000_000_000 },
    ]);

    // Shown with a time it no longer has (it left and arrived again): nothing is marked.
    const stale = await seen({ arrivals: [{ path: repoCli, firstSeenAt: 1 }] });
    assert.equal(stale.status, 200);
    assert.equal(((await stale.json()) as TrustedFolderWriteResult).folders[0]!.coveredRepos[1]!.firstSeenAt, 1_797_000_000_000);

    // Shown and marked seen: its time is no longer served, so it is no longer tagged. The arrival
    // that was not shown is still unseen.
    const marked = await seen({ arrivals: [{ path: repoCli, firstSeenAt: 1_797_000_000_000 }] });
    assert.equal(marked.status, 200);
    const after = (await marked.json()) as TrustedFolderWriteResult;
    assert.deepEqual(after.folders[0]!.coveredRepos, [
      { path: repoA, firstSeenAt: null },
      { path: repoCli, firstSeenAt: null },
    ]);
    assert.equal(after.repositoryScanError, null);
    assert.deepEqual(storedArrivals(), {
      [repoCli]: { at: 1_797_000_000_000, seen: true },
      [elsewhere]: { at: 1_796_000_000_000, seen: false },
    });
    assert.deepEqual(lists(), { foreman: [code], workflows: [code], inspector: [code] }, "no allowlist changes");

    // A body that is not a list of shown arrivals is refused; so is the route with the flag off.
    assert.equal((await seen({ arrivals: [] })).status, 400);
    assert.equal((await seen({ arrivals: [{ path: repoCli }] })).status, 400);
    applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled: false });
    assert.equal((await seen({ arrivals: [{ path: elsewhere, firstSeenAt: 1_796_000_000_000 }] })).status, 404);
    assert.equal(storedArrivals()![elsewhere]!.seen, false);
  } finally {
    clearArrivalState();
  }
});

/** One unseen arrival in a trusted folder, recorded as a walk would record it. */
async function withOneArrival(run: (seen: (body: unknown) => Promise<Response>) => Promise<void>): Promise<void> {
  assert.equal((await folders("POST", { path: code })).status, 200);
  writeArrivalState({
    arrivals: { [repoCli]: { at: 1_797_000_000_000, seen: false } },
    known: [],
    reached: [],
  });
  try {
    await run(async (body) => await request("/api/trust/folders/arrivals/seen", "POST", body));
  } finally {
    clearArrivalState();
  }
}

const cliSeen = () => arrivalState().arrivals[repoCli]?.seen;

test("a repository cloned into a folder before it is trusted is not tagged when the folder is trusted; one cloned after is", async () => {
  clearArrivalState();
  const before = join(code, "cloned-before-trust");
  const after = join(code, "cloned-after-trust");
  try {
    // Indexed, walked, and not trusted by anything.
    setRepoIndexConfig({ directories: [{ path: "~/code" }] });
    await listRepos({ rescan: true });
    git("init", "-q", before);
    assert.ok((await listRepos({ rescan: true })).includes(before));
    assert.deepEqual(arrivalState().arrivals, {}, "an arrival into an untrusted folder is not one");

    // Trusting the folder now does not present the earlier clone as new.
    assert.equal((await folders("POST", { path: code })).status, 200);
    const trusted = await (await folders("GET")).json() as TrustedFolderWriteResult;
    assert.equal(trusted.folders[0]!.coveredRepos.find((c) => c.path === before)!.firstSeenAt, null);

    // A clone into it while it is trusted is.
    git("init", "-q", after);
    assert.ok((await listRepos({ rescan: true })).includes(after));
    const read = await (await folders("GET")).json() as TrustedFolderWriteResult;
    assert.equal(typeof read.folders[0]!.coveredRepos.find((c) => c.path === after)!.firstSeenAt, "number");
    assert.equal(read.folders[0]!.coveredRepos.find((c) => c.path === before)!.firstSeenAt, null);
  } finally {
    rmSync(before, { recursive: true, force: true });
    rmSync(after, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("a clone into a folder that is then trusted, with no scan in between, is not tagged", async () => {
  clearArrivalState();
  const cloned = join(code, "cloned-then-trusted");
  try {
    setRepoIndexConfig({ directories: [{ path: "~/code" }] });
    await listRepos({ rescan: true });
    // Cloned while nothing trusts the folder, then trusted straight away: the trust write walks
    // first, under the trust in force when the clone landed.
    git("init", "-q", cloned);
    assert.equal((await folders("POST", { path: code })).status, 200);
    assert.ok((await listRepos({ rescan: true })).includes(cloned));
    const read = await (await folders("GET")).json() as TrustedFolderWriteResult;
    assert.equal(read.folders[0]!.coveredRepos.find((c) => c.path === cloned)!.firstSeenAt, null);
  } finally {
    rmSync(cloned, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("a clone into a folder that is then trusted through a grant change, with no scan in between, is not tagged", async () => {
  clearArrivalState();
  const cloned = join(code, "cloned-then-granted");
  try {
    setRepoIndexConfig({ directories: [{ path: "~/code" }] });
    await listRepos({ rescan: true });
    git("init", "-q", cloned);
    const res = await request("/api/trust/grants", "POST", {
      changes: TRUSTED_FOLDER_GRANTS.map((grant) => ({ grant, add: [code] })),
    });
    assert.equal(res.status, 200);
    assert.ok((await listRepos({ rescan: true })).includes(cloned));
    const read = await (await folders("GET")).json() as TrustedFolderWriteResult;
    assert.equal(read.folders[0]!.coveredRepos.find((c) => c.path === cloned)!.firstSeenAt, null);
  } finally {
    rmSync(cloned, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("a clone made while a folder is trusted stays new across untrusting and trusting it again, with no scan in between", async () => {
  clearArrivalState();
  const cloned = join(code, "cloned-while-trusted");
  try {
    assert.equal((await folders("POST", { path: code })).status, 200);
    await listRepos({ rescan: true });
    git("init", "-q", cloned);
    // Untrusted before anything walked, then trusted again: the clone landed while trusted.
    assert.equal((await folders("DELETE", { path: code })).status, 200);
    assert.equal((await folders("POST", { path: code })).status, 200);
    const read = await (await folders("GET")).json() as TrustedFolderWriteResult;
    assert.equal(typeof read.folders[0]!.coveredRepos.find((c) => c.path === cloned)!.firstSeenAt, "number");
  } finally {
    rmSync(cloned, { recursive: true, force: true });
    clearArrivalState();
  }
});

/** The arrival time Trust shows for `repo` in the folder view, or null. */
async function shownArrivalAt(repo: string): Promise<number | null | undefined> {
  const read = await (await folders("GET")).json() as TrustedFolderWriteResult;
  return read.folders.find((f) => f.path === code)?.coveredRepos.find((c) => c.path === repo)?.firstSeenAt;
}

/**
 * Refuse writes to the arrival record for the length of `run`, as a full disk or a read-only
 * state directory would: its directory read-only, so the temporary file cannot be created. The
 * database is untouched, so allowlist writes still land.
 */
async function withArrivalWritesRefused(run: () => Promise<void>): Promise<void> {
  mkdirSync(ARRIVALS_DIR, { recursive: true });
  chmodSync(ARRIVALS_DIR, 0o555);
  try {
    await run();
  } finally {
    chmodSync(ARRIVALS_DIR, 0o755);
  }
}

test("a clone made while a trusted folder is out of the index stays new across untrusting, re-indexing and trusting it again", async () => {
  clearArrivalState();
  const cloned = join(code, "cloned-while-trusted-unindexed");
  try {
    assert.equal((await folders("POST", { path: code })).status, 200);
    await listRepos({ rescan: true });
    // Out of the index, a walk runs, then a repository lands while the folder is still trusted.
    setRepoIndexConfig({ directories: [] });
    await listRepos({ rescan: true });
    git("init", "-q", cloned);
    // Stopping trust walks the folder first, though no indexed directory covers it.
    assert.equal((await folders("DELETE", { path: code })).status, 200);
    setRepoIndexConfig({ directories: [{ path: "~/code" }] });
    assert.ok((await listRepos({ rescan: true })).includes(cloned), "walked again while untrusted");
    assert.equal((await folders("POST", { path: code })).status, 200);
    assert.equal(typeof await shownArrivalAt(cloned), "number");
  } finally {
    rmSync(cloned, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("a clone made while an untrusted folder is out of the index is not tagged when the folder is trusted", async () => {
  clearArrivalState();
  const cloned = join(code, "cloned-while-untrusted-unindexed");
  try {
    setRepoIndexConfig({ directories: [{ path: "~/code" }] });
    await listRepos({ rescan: true });
    setRepoIndexConfig({ directories: [] });
    await listRepos({ rescan: true });
    git("init", "-q", cloned);
    // Trusting it indexes it again; the walk before the change finds the clone untrusted.
    assert.equal((await folders("POST", { path: code })).status, 200);
    assert.ok((await listRepos({ rescan: true })).includes(cloned));
    assert.equal(await shownArrivalAt(cloned), null);
  } finally {
    rmSync(cloned, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("a trust change whose walk cannot record what it found is refused and changes nothing, then goes ahead once it can", async () => {
  clearArrivalState();
  const cloned = join(code, "cloned-before-refused-trust");
  try {
    setRepoIndexConfig({ directories: [{ path: "~/code" }] });
    await listRepos({ rescan: true });
    git("init", "-q", cloned);
    await withArrivalWritesRefused(async () => {
      const res = await folders("POST", { path: code });
      assert.equal(res.status, 503);
      assert.match(((await res.json()) as { error: string }).error, /could not be recorded \(EACCES[^)]*\), so nothing was changed/);
      assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
    });
    // Writes work again: trusting walks first and records the clone as having landed untrusted.
    assert.equal((await folders("POST", { path: code })).status, 200);
    assert.equal(await shownArrivalAt(cloned), null);
  } finally {
    rmSync(cloned, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("stopping trust goes ahead when the arrival record cannot be saved, indexed or not", async (t) => {
  t.mock.method(console, "warn", () => {});
  clearArrivalState();
  const cloned = join(code, "cloned-before-unsaved-untrust");
  try {
    // Indexed: the walk before the change cannot save, and trust is removed anyway.
    assert.equal((await folders("POST", { path: code })).status, 200);
    await listRepos({ rescan: true });
    git("init", "-q", cloned);
    await withArrivalWritesRefused(async () => {
      assert.equal((await folders("DELETE", { path: code })).status, 200);
      assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] }, "revoked");
    });

    // Out of the index: the folder's own walk cannot save, and trust is removed anyway.
    assert.equal((await folders("POST", { path: code })).status, 200);
    await listRepos({ rescan: true });
    setRepoIndexConfig({ directories: [] });
    await listRepos({ rescan: true });
    await withArrivalWritesRefused(async () => {
      assert.equal((await folders("DELETE", { path: code })).status, 200);
      assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] }, "revoked");
    });

    // A grant change that only removes a folder entry is never refused for it either.
    assert.equal((await folders("POST", { path: code })).status, 200);
    await withArrivalWritesRefused(async () => {
      const res = await request("/api/trust/grants", "POST", {
        changes: TRUSTED_FOLDER_GRANTS.map((grant) => ({ grant, remove: [code] })),
      });
      assert.equal(res.status, 200);
      assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] }, "revoked");
    });
  } finally {
    rmSync(cloned, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("a grant change that adds one folder and removes another removes it even when the arrival record cannot be saved", async (t) => {
  t.mock.method(console, "warn", () => {});
  clearArrivalState();
  const other = join(home, "other-folder");
  const cloned = join(code, "cloned-before-mixed-change");
  mkdirSync(other, { recursive: true });
  try {
    assert.equal((await folders("POST", { path: code })).status, 200);
    await listRepos({ rescan: true });
    // Something landed, so the walk before the change has an arrival to save, and cannot.
    git("init", "-q", cloned);
    await withArrivalWritesRefused(async () => {
      const res = await request("/api/trust/grants", "POST", {
        changes: TRUSTED_FOLDER_GRANTS.map((grant) => ({ grant, add: [other], remove: [code] })),
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { error: string; lists: Record<string, string[]> };
      assert.match(body.error, /^The folder entries this request removed were removed, but nothing it added was: /);
      assert.deepEqual(body.lists, { foreman: [], workflows: [], inspector: [] });
      assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] }, "the revocation landed; the addition did not");
    });
  } finally {
    rmSync(cloned, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("a grant change that adds a partly unreadable folder and removes another removes it, and says why the addition was refused", async () => {
  clearArrivalState();
  const other = join(home, "other-folder");
  const area = join(code, "area");
  mkdirSync(other, { recursive: true });
  mkdirSync(area, { recursive: true });
  try {
    setRepoIndexConfig({ directories: [{ path: "~/code" }] });
    assert.equal((await folders("POST", { path: other })).status, 200);
    await listRepos({ rescan: true });
    chmodSync(area, 0o000);
    const res = await request("/api/trust/grants", "POST", {
      changes: TRUSTED_FOLDER_GRANTS.map((grant) => ({ grant, add: [code], remove: [other] })),
    });
    chmodSync(area, 0o755);
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string; lists: Record<string, string[]> };
    assert.match(body.error, /^The folder entries this request removed were removed, but nothing it added was: /);
    assert.match(body.error, /could not be read just now/);
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
  } finally {
    chmodSync(area, 0o755);
    rmSync(area, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("a grant change whose folder addition is refused still removes a repository's own grant", async () => {
  clearArrivalState();
  const area = join(code, "area");
  mkdirSync(area, { recursive: true });
  setForemanConfig({ repoAllowlist: [repoA] });
  patchWorkflowPolicy({ repoAllowlist: [repoA] });
  setInspectorConfig({ repoAllowlist: [repoA] });
  try {
    setRepoIndexConfig({ directories: [{ path: "~/code" }] });
    await listRepos({ rescan: true });
    chmodSync(area, 0o000);
    // Only the repository's own entry is removed: no folder entry, so no folder removal to walk for.
    const res = await request("/api/trust/grants", "POST", {
      changes: TRUSTED_FOLDER_GRANTS.map((grant) => ({ grant, add: [code], remove: [repoA] })),
    });
    chmodSync(area, 0o755);
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /^The folder entries this request removed were removed, but nothing it added was: /);
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] }, "the repository's grant is revoked, the folder not trusted");
  } finally {
    chmodSync(area, 0o755);
    rmSync(area, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("a repository's own grant is not a trusted folder for arrivals, even for a clone nested below it", (t) => {
  const nested = join(repoA, "team", "nested");
  // Told apart by the repositories walks know, never by reading the disk.
  const sync = t.mock.method(fs, "statSync", () => { throw new Error("no disk access while building coverage"); });
  const list = t.mock.method(fs, "readdirSync", () => { throw new Error("no disk access while building coverage"); });
  syncBuiltinESMExports();
  try {
    setForemanConfig({ repoAllowlist: [repoA] });
    assert.equal(trustedFolderCoverage(new Set([repoA]))(nested), false, "below a granted repository");
    setForemanConfig({ repoAllowlist: [`${code}/`] });
    assert.equal(trustedFolderCoverage(new Set([repoA]))(nested), true, "below a trusted folder, however it is spelled");
    assert.equal(trustedFolderCoverage()(code), false, "a folder's own entry does not cover itself");
  } finally {
    sync.mock.restore();
    list.mock.restore();
    syncBuiltinESMExports();
  }
});

test("Mark seen matches the path exactly: a name ending in a space is kept", () => {
  const parsed = TrustedFolderArrivalsSeenSchema.parse({ arrivals: [{ path: "/w/repo ", firstSeenAt: 1 }] });
  assert.equal(parsed.arrivals[0]!.path, "/w/repo ");
});

test("trusting a folder below a directory that cannot be read is refused, naming that directory", async () => {
  clearArrivalState();
  const tools = join(code, "tools");
  try {
    setRepoIndexConfig({ directories: [{ path: "~/code" }] });
    await listRepos({ rescan: true });
    // The indexed root above `tools` cannot be read: nothing inside it was searched.
    chmodSync(code, 0o000);
    const res = await folders("POST", { path: tools });
    chmodSync(code, 0o755);
    assert.equal(res.status, 409);
    // Named first; the folder itself, walked directly since the index stopped above it, may follow.
    assert.match(((await res.json()) as { error: string }).error, new RegExp(`was not trusted: ${code.replaceAll("/", "\\/")}(, [^ ]+)? could not be read just now`));
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
    assert.equal((await folders("POST", { path: tools })).status, 200);
  } finally {
    chmodSync(code, 0o755);
    clearArrivalState();
  }
});

test("stopping trust in a folder below a directory that cannot be read goes ahead, and what landed there while trusted stays new", async () => {
  clearArrivalState();
  const tools = join(code, "tools");
  const cloned = join(tools, "cloned-while-trusted-above-unreadable");
  const toolsArrivalAt = async (): Promise<number | null | undefined> => {
    const read = await (await folders("GET")).json() as TrustedFolderWriteResult;
    return read.folders.find((f) => f.path === tools)?.coveredRepos.find((c) => c.path === cloned)?.firstSeenAt;
  };
  try {
    setRepoIndexConfig({ directories: [{ path: "~/code" }] });
    assert.equal((await folders("POST", { path: tools })).status, 200);
    await listRepos({ rescan: true });
    git("init", "-q", cloned);
    chmodSync(code, 0o000);
    const res = await folders("DELETE", { path: tools });
    chmodSync(code, 0o755);
    assert.equal(res.status, 200);
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
    assert.ok((await listRepos({ rescan: true })).includes(cloned), "found while untrusted");
    assert.equal((await folders("POST", { path: tools })).status, 200);
    assert.equal(typeof await toolsArrivalAt(), "number", "it landed while trusted");
  } finally {
    chmodSync(code, 0o755);
    rmSync(cloned, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("trusting a folder part of which cannot be read is refused, naming it; once readable it goes ahead", async () => {
  clearArrivalState();
  const area = join(code, "area");
  mkdirSync(area, { recursive: true });
  try {
    setRepoIndexConfig({ directories: [{ path: "~/code" }] });
    await listRepos({ rescan: true });
    chmodSync(area, 0o000);
    const res = await folders("POST", { path: code });
    assert.equal(res.status, 409);
    const { error } = (await res.json()) as { error: string };
    assert.match(error, new RegExp(`${area.replaceAll("/", "\\/")} could not be read just now`));
    assert.match(error, /Nothing was changed/);
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
    chmodSync(area, 0o755);
    assert.equal((await folders("POST", { path: code })).status, 200);
  } finally {
    chmodSync(area, 0o755);
    rmSync(area, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("stopping trust while part of the folder cannot be read goes ahead, and what landed there while trusted stays new", async () => {
  clearArrivalState();
  const area = join(code, "area");
  const cloned = join(area, "cloned-while-trusted");
  mkdirSync(area, { recursive: true });
  try {
    assert.equal((await folders("POST", { path: code })).status, 200);
    await listRepos({ rescan: true });
    git("init", "-q", cloned);
    chmodSync(area, 0o000);
    // Never refused: a folder can always stop being trusted.
    assert.equal((await folders("DELETE", { path: code })).status, 200);
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
    chmodSync(area, 0o755);
    assert.ok((await listRepos({ rescan: true })).includes(cloned), "found while untrusted");
    assert.equal((await folders("POST", { path: code })).status, 200);
    assert.equal(typeof await shownArrivalAt(cloned), "number");
  } finally {
    chmodSync(area, 0o755);
    rmSync(area, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("stopping trust in a folder the depth limit reaches but not inside walks it as deep as walks went before", async () => {
  clearArrivalState();
  const tools = join(code, "tools");
  const cloned = join(tools, "cloned-below-the-limit");
  const saved = process.env.MISSION_REPOS_MAX_DEPTH;
  const toolsArrivalAt = async (): Promise<number | null | undefined> => {
    const read = await (await folders("GET")).json() as TrustedFolderWriteResult;
    return read.folders.find((f) => f.path === tools)?.coveredRepos.find((c) => c.path === cloned)?.firstSeenAt;
  };
  try {
    setRepoIndexConfig({ directories: [{ path: "~/code" }] });
    await listRepos({ rescan: true });
    assert.equal((await folders("POST", { path: tools })).status, 200);
    // The limit now reaches `tools` itself but nothing inside it.
    process.env.MISSION_REPOS_MAX_DEPTH = "1";
    await listRepos({ rescan: true });
    git("init", "-q", cloned);
    assert.equal((await folders("DELETE", { path: tools })).status, 200);
    delete process.env.MISSION_REPOS_MAX_DEPTH;
    assert.ok((await listRepos({ rescan: true })).includes(cloned), "found while untrusted");
    assert.equal((await folders("POST", { path: tools })).status, 200);
    assert.equal(typeof await toolsArrivalAt(), "number", "it landed while trusted");
  } finally {
    if (saved === undefined) delete process.env.MISSION_REPOS_MAX_DEPTH;
    else process.env.MISSION_REPOS_MAX_DEPTH = saved;
    rmSync(cloned, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("a clone made after the walk before stopping trust, but before trust is removed, stays new when the folder is trusted again", async () => {
  clearArrivalState();
  const cloned = join(code, "cloned-between-walk-and-write");
  try {
    assert.equal((await folders("POST", { path: code })).status, 200);
    await listRepos({ rescan: true });
    // The route's two steps, with the clone landing between them: the walk has passed the folder,
    // and the allowlists still trust it.
    await walkBeforeTrustChange([{ folder: code, adding: false }]);
    git("init", "-q", cloned);
    assert.equal(untrustFolder(code, { repos: [] }).ok, true);
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
    assert.ok((await listRepos({ rescan: true })).includes(cloned), "found while untrusted");
    assert.equal((await folders("POST", { path: code })).status, 200);
    assert.equal(typeof await shownArrivalAt(cloned), "number", "it landed while trusted");
  } finally {
    rmSync(cloned, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("a repository below the depth limit when trust was removed over an unreadable area stays new once the limit is raised", async () => {
  clearArrivalState();
  const area = join(code, "area");
  const cloned = join(area, "cloned-below-the-limit");
  const saved = process.env.MISSION_REPOS_MAX_DEPTH;
  try {
    // Trusted and walked deeply; a repository lands in `area`, which then cannot be read.
    assert.equal((await folders("POST", { path: code })).status, 200);
    await listRepos({ rescan: true });
    git("init", "-q", cloned);
    chmodSync(area, 0o000);
    assert.equal((await folders("DELETE", { path: code })).status, 200);
    // Readable again, but the limit now reaches `area` and nothing inside it.
    chmodSync(area, 0o755);
    process.env.MISSION_REPOS_MAX_DEPTH = "1";
    assert.ok(!(await listRepos({ rescan: true })).includes(cloned));
    // The limit raised while the folder is untrusted: the repository landed trusted.
    delete process.env.MISSION_REPOS_MAX_DEPTH;
    assert.ok((await listRepos({ rescan: true })).includes(cloned));
    assert.equal((await folders("POST", { path: code })).status, 200);
    assert.equal(typeof await shownArrivalAt(cloned), "number");
  } finally {
    if (saved === undefined) delete process.env.MISSION_REPOS_MAX_DEPTH;
    else process.env.MISSION_REPOS_MAX_DEPTH = saved;
    chmodSync(area, 0o755);
    rmSync(area, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("a clone made after the walk before stopping trust with Keep each, but before trust is removed, stays new when the folder is trusted again", async () => {
  clearArrivalState();
  const cloned = join(code, "cloned-before-keep-each-write");
  try {
    assert.equal((await folders("POST", { path: code })).status, 200);
    await listRepos({ rescan: true });
    // The route's steps in its order: read what the folder covers, walk and mark it, then write,
    // with the clone landing between the walk and the write.
    const repos = await listRepos({ fresh: true });
    await walkBeforeTrustChange([{ folder: code, adding: false }]);
    git("init", "-q", cloned);
    assert.equal(untrustFolder(code, { keepRepositories: true, repos }).ok, true);
    assert.ok((await listRepos({ rescan: true })).includes(cloned), "found while untrusted");
    assert.equal((await folders("POST", { path: code })).status, 200);
    assert.equal(typeof await shownArrivalAt(cloned), "number", "it landed while trusted");
  } finally {
    rmSync(cloned, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("one Mark seen takes at most 10,000 arrivals: 10,000 are marked, 10,001 are refused and nothing changes", async () => {
  const { TRUSTED_FOLDER_ARRIVALS_SEEN_MAX } = await import("../src/shared/trusted-folders.ts");
  assert.equal(TRUSTED_FOLDER_ARRIVALS_SEEN_MAX, 10_000);
  // Filler the daemon does not hold, with the one real arrival first or last.
  const filler = (n: number) => Array.from({ length: n }, (_, i) => ({ path: join(code, "gone", `r${i}`), firstSeenAt: 1 }));
  const real = { path: repoCli, firstSeenAt: 1_797_000_000_000 };
  await withOneArrival(async (seen) => {
    // First, inside the first 10,000: a handler that marked what fits before refusing would mark it.
    const refused = await seen({ arrivals: [real, ...filler(10_000)] });
    assert.equal(refused.status, 400);
    assert.equal(cliSeen(), false, "a refused batch marks nothing, not even the arrivals inside the limit");

    // Last of exactly 10,000: a cut-off batch would miss it.
    const accepted = await seen({ arrivals: [...filler(9_999), real] });
    assert.equal(accepted.status, 200);
    const view = (await accepted.json()) as TrustedFolderWriteResult;
    assert.equal(view.folders[0]!.coveredRepos.find((c) => c.path === repoCli)!.firstSeenAt, null);
    assert.equal(cliSeen(), true);
  });
});

test("a Mark seen whose write fails answers 500 with the reason, and the arrival stays unseen", async () => {
  await withOneArrival(async (seen) => {
    await withArrivalWritesRefused(async () => {
      const res = await seen({ arrivals: [{ path: repoCli, firstSeenAt: 1_797_000_000_000 }] });
      assert.equal(res.status, 500);
      assert.match(((await res.json()) as { error: string }).error, /^The record of which repositories were seen could not be saved: EACCES/);
      assert.equal(cliSeen(), false);
      const read = await (await folders("GET")).json() as TrustedFolderWriteResult;
      assert.equal(read.folders[0]!.coveredRepos.find((c) => c.path === repoCli)!.firstSeenAt, 1_797_000_000_000, "still tagged");
    });
    // Once writes work, the same request marks it.
    assert.equal((await seen({ arrivals: [{ path: repoCli, firstSeenAt: 1_797_000_000_000 }] })).status, 200);
    assert.equal(cliSeen(), true);
  });
});

test("marking arrivals seen refuses a request another site's page could send", async () => {
  const res = await app.request("/api/trust/folders/arrivals/seen", {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "text/plain", origin: "https://evil.example" },
    body: JSON.stringify({ arrivals: [{ path: repoCli, firstSeenAt: 1 }] }),
  });
  assert.equal(res.status, 403);
});

test("adding a folder again changes nothing and announces nothing", async () => {
  assert.equal((await folders("POST", { path: code })).status, 200);
  events.length = 0;
  const res = await folders("POST", { path: `${code}/` });
  assert.equal(res.status, 200);
  assert.deepEqual(lists(), { foreman: [code], workflows: [code], inspector: [code] });
  assert.deepEqual(getRepoIndexConfig().directories, [{ path: "~/code" }]);
  assert.deepEqual(configChanges(), []);
});

test("a folder an indexed directory already covers is not indexed twice", async () => {
  setRepoIndexConfig({ directories: [{ path: "~/code" }] });
  mkdirSync(join(code, "tools"), { recursive: true });
  assert.equal((await folders("POST", { path: join(code, "tools") })).status, 200);
  assert.deepEqual(getRepoIndexConfig().directories, [{ path: "~/code" }]);
  assert.ok(!configChanges().includes("repoIndex"));
});

test("each unsafe or unsuitable folder is refused with its own sentence and writes nothing", async () => {
  const cases: [string, RegExp][] = [
    ["code", /is not an absolute path/],
    [join(home, "missing"), /does not exist/],
    [file, /is not a folder/],
    ["/", /is the filesystem root/],
    ["~", /is at or above your home directory/],
    [root, /is at or above your home directory/],
    [state, /is Mission Control's state directory\./],
    [box, /contains Mission Control's state directory/],
    [pools, /is Mission Control's worktree pools\./],
    [join(pools, "slot"), /is inside Mission Control's state directory/],
    [repoA, /is a repository; add it in Add repositories/],
    [bare, /is a repository; add it in Add repositories/],
  ];
  for (const [path, sentence] of cases) {
    const res = await folders("POST", { path });
    assert.equal(res.status, 400, path);
    const { error } = await res.json() as { error: string };
    assert.match(error, sentence, path);
  }
  assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
  assert.deepEqual(getRepoIndexConfig().directories, []);
  assert.deepEqual(configChanges(), []);
});

test("folder validation and the index walk agree on what is a repository", async () => {
  const kinds = join(home, "kinds");
  const linked = join(kinds, "linked");
  const dangling = join(kinds, "dangling");
  const plain = join(kinds, "plain");
  mkdirSync(dangling, { recursive: true });
  mkdirSync(plain);
  symlinkSync(join(kinds, "nowhere"), join(dangling, ".git"));
  execFileSync("git", ["-C", repoA, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "base"]);
  execFileSync("git", ["-C", repoA, "worktree", "add", "-q", linked], { stdio: "ignore" });
  try {
    const cases: [string, string, boolean][] = [
      ["work tree", repoA, true],
      ["linked worktree", linked, true],
      ["bare repository", bare, true],
      ["dangling .git", dangling, true],
      [".git directory of a work tree", join(repoA, ".git"), false],
      ["plain folder", plain, false],
      ["folder inside a work tree", insideWorkTree, false],
    ];
    for (const [name, path, repository] of cases) {
      const indexed = (await scanRepos([path])).length > 0;
      assert.equal(indexed, repository, `index walk: ${name}`);
      assert.equal(isRepositoryDirectory(path), indexed, `validation agrees with the index walk: ${name}`);
    }
  } finally {
    execFileSync("git", ["-C", repoA, "worktree", "remove", "--force", linked], { stdio: "ignore" });
    rmSync(kinds, { recursive: true, force: true });
  }
});

test("a write from another site, or not declared as JSON, is refused before the body is read", async () => {
  const send = (method: "POST" | "DELETE", headers: Record<string, string>) => app.request("/api/trust/folders", {
    method, headers: { host: "127.0.0.1:7317", ...headers }, body: JSON.stringify({ path: code }),
  });
  for (const method of ["POST", "DELETE"] as const) {
    const refused: Record<string, string>[] = [{ "content-type": "text/plain" }, { "content-type": "application/json", origin: "https://evil.example" }];
    for (const headers of refused) {
      const res = await send(method, headers);
      assert.equal(res.status, 403, `${method} ${JSON.stringify(headers)}`);
    }
  }
  assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
  const sameOrigin = await send("POST", { "content-type": "application/json", origin: "http://127.0.0.1:7317" });
  assert.equal(sameOrigin.status, 200, "the dashboard's own origin is accepted");
});

test("on a case-insensitive volume, a case alias of home is refused and a folder is stored as spelled on disk", async (t) => {
  const alias = join(root, "HOME");
  let caseInsensitive = false;
  try { caseInsensitive = realpathSync(alias) !== undefined; } catch { /* case-sensitive volume */ }
  if (!caseInsensitive) {
    t.skip("the fixture volume is case-sensitive");
    return;
  }
  const res = await folders("POST", { path: alias });
  assert.equal(res.status, 400);
  assert.match((await res.json() as { error: string }).error, /is at or above your home directory/);
  const writer = await request("/api/foreman/config", "PUT", { repoAllowlist: [alias] });
  assert.equal(writer.status, 400, "the existing writers compare home by identity too");
  // The home sentence, not the state-directory one this fixture's layout would also produce.
  assert.match((await writer.json() as { error: string }).error, /is at or above your home directory/);
  assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });

  assert.equal((await folders("POST", { path: join(home, "CODE") })).status, 200);
  assert.deepEqual(lists().foreman, [code], "the entry the matcher compares is the folder's on-disk spelling");
});

test("a plain folder inside another work tree is trusted: the entry covers only what is beneath it", async () => {
  const res = await folders("POST", { path: insideWorkTree });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(lists().workflows, [insideWorkTree]);
});

test("a symlinked folder is stored as the folder it resolves to", async () => {
  const link = join(home, "code-link");
  symlinkSync(code, link);
  try {
    assert.equal((await folders("POST", { path: link })).status, 200);
    assert.deepEqual(lists().foreman, [code]);
  } finally {
    rmSync(link);
  }
});

test("a list at the cap refuses the folder before any list is written", async () => {
  const full = Array.from({ length: REPO_ALLOWLIST_MAX }, (_, i) => `/r/${i}`);
  patchWorkflowPolicy({ repoAllowlist: full });
  const res = await folders("POST", { path: code });
  assert.equal(res.status, 409);
  assert.match((await res.json() as { error: string }).error, /Workflows allowlist already holds 500 entries/);
  assert.deepEqual(lists(), { foreman: [], workflows: full, inspector: [] });
  assert.deepEqual(getRepoIndexConfig().directories, []);
  assert.deepEqual(configChanges(), []);
});

test("a list one short of the cap and an index one short of full still take the folder", async () => {
  const almost = Array.from({ length: REPO_ALLOWLIST_MAX - 1 }, (_, i) => `/r/${i}`);
  patchWorkflowPolicy({ repoAllowlist: almost });
  const fifteen = Array.from({ length: 15 }, (_, i) => ({ path: join(root, `indexed-${i}`) }));
  setRepoIndexConfig({ directories: fifteen });
  const res = await folders("POST", { path: code });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(lists(), { foreman: [code], workflows: [...almost, code], inspector: [code] });
  assert.equal(lists().workflows.length, REPO_ALLOWLIST_MAX);
  assert.deepEqual(getRepoIndexConfig().directories, [...fifteen, { path: "~/code" }]);
});

test("an index the environment sets refuses a folder it does not cover, and trusts one it does", async () => {
  process.env.MISSION_WORKSPACE_DIRS = join(home, "elsewhere");
  try {
    const res = await folders("POST", { path: code });
    assert.equal(res.status, 409);
    assert.match((await res.json() as { error: string }).error,
      /"~\/code" is not in the indexed directories, which MISSION_WORKSPACE_DIRS sets, so it was not trusted/);
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
    assert.deepEqual(getRepoIndexConfig().directories, []);
    assert.deepEqual(configChanges(), []);

    process.env.MISSION_WORKSPACE_DIRS = code;
    const covered = await folders("POST", { path: code });
    assert.equal(covered.status, 200);
    const body = await covered.json() as TrustedFolderWriteResult;
    assert.equal(body.indexManagedBy, "environment");
    assert.equal(body.folders[0]?.indexed, true);
    assert.equal(body.indexWarning, null);
    assert.deepEqual(lists(), { foreman: [code], workflows: [code], inspector: [code] });
    assert.deepEqual(getRepoIndexConfig().directories, [], "the saved index is not touched while the environment sets it");
    assert.ok(!configChanges().includes("repoIndex"));
  } finally {
    delete process.env.MISSION_WORKSPACE_DIRS;
  }
});

test("a full index refuses the folder and changes nothing", async () => {
  const sixteen = Array.from({ length: 16 }, (_, i) => ({ path: join(root, `indexed-${i}`) }));
  setRepoIndexConfig({ directories: sixteen });
  const res = await folders("POST", { path: code });
  assert.equal(res.status, 409);
  assert.match((await res.json() as { error: string }).error, /"~\/code" cannot be indexed: the repository index already holds 16 directories/);
  assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
  assert.deepEqual(getRepoIndexConfig().directories, sixteen);
  assert.deepEqual(configChanges(), []);
});

test("a write that fails after the allowlists are written rolls all of them back", async () => {
  // A saved index row that has since become a link to home: the read skips it, so the folder is
  // not covered, but the index write re-validates every row and refuses it. That write runs after
  // the three allowlists in the same transaction, so their writes must roll back with it.
  const later = join(home, "later");
  setRepoIndexConfig({ directories: [{ path: "~/later" }] });
  symlinkSync(home, later);
  try {
    const res = await folders("POST", { path: code });
    assert.equal(res.status, 409);
    assert.match((await res.json() as { error: string }).error, /"~\/code" cannot be indexed: "~\/later" is at or above your home directory/);
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
    assert.deepEqual(getRepoIndexConfig().directories, [{ path: "~/later" }]);
    assert.deepEqual(configChanges(), []);
  } finally {
    rmSync(later);
  }
});

test("removing a folder takes its entry out of all three lists and leaves the rest", async () => {
  await folders("POST", { path: code });
  setForemanConfig({ repoAllowlist: [...getForemanConfig().repoAllowlist, "/other/repo"] });
  events.length = 0;
  const res = await folders("DELETE", { path: code });
  assert.equal(res.status, 200);
  assert.deepEqual(lists(), { foreman: ["/other/repo"], workflows: [], inspector: [] });
  assert.deepEqual((await res.json() as TrustedFolderWriteResult).folders, []);
  assert.deepEqual(configChanges().sort(), ["foreman", "inspector", "workflows"]);

  events.length = 0;
  assert.equal((await folders("DELETE", { path: code })).status, 200, "removing it again is a no-op");
  assert.deepEqual(configChanges(), []);
});

test("removing with keepRepositories gives every covered repository its own entry first", async () => {
  await folders("POST", { path: code });
  // Inspector already covers one repository by its own entry, which is not duplicated.
  setInspectorConfig({ repoAllowlist: [code, repoA] });
  const res = await folders("DELETE", { path: code, keepRepositories: true });
  assert.equal(res.status, 200);
  assert.deepEqual(lists(), { foreman: [repoA, repoCli], workflows: [repoA, repoCli], inspector: [repoA, repoCli] });
});

test("adding a folder one list already holds fills only the missing grants, without a duplicate", async () => {
  setRepoIndexConfig({ directories: [{ path: "~/code" }] });
  setForemanConfig({ repoAllowlist: ["/other/repo", `${code}/`] });
  events.length = 0;
  const res = await folders("POST", { path: code });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(lists(), { foreman: ["/other/repo", `${code}/`], workflows: [code], inspector: [code] });
  assert.deepEqual(getShippingConfig().repoAllowlist, []);
  assert.deepEqual(configChanges().sort(), ["inspector", "workflows"], "the list that already held it is not rewritten");
  const [folder] = (await res.json() as TrustedFolderWriteResult).folders;
  assert.deepEqual(folder?.grants, { foreman: true, workflows: true, inspector: true });
});

test("removing with keepRepositories grants the covered repositories only in the lists that held the folder", async () => {
  setRepoIndexConfig({ directories: [{ path: "~/code" }] });
  setForemanConfig({ repoAllowlist: ["/other/repo"] });
  patchWorkflowPolicy({ repoAllowlist: [code] });
  const view = await (await folders("GET")).json() as TrustedFolderWriteResult;
  assert.deepEqual(view.folders.map((f) => [f.path, f.grants]), [[code, { foreman: false, workflows: true, inspector: false }]]);
  events.length = 0;
  const res = await folders("DELETE", { path: code, keepRepositories: true });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(lists(), { foreman: ["/other/repo"], workflows: [repoA, repoCli], inspector: [] });
  assert.deepEqual(getShippingConfig().repoAllowlist, []);
  assert.deepEqual(configChanges(), ["workflows"]);
});

test("keepRepositories that would pass the cap refuses before anything changes", async () => {
  await folders("POST", { path: code });
  // 500 entries: the folder plus 499 others. Swapping the folder for its two repositories leaves 501.
  const foreman = [code, ...Array.from({ length: REPO_ALLOWLIST_MAX - 1 }, (_, i) => `/r/${i}`)];
  setForemanConfig({ repoAllowlist: foreman });
  const before = lists();
  events.length = 0;
  const res = await folders("DELETE", { path: code, keepRepositories: true });
  assert.equal(res.status, 409);
  assert.match((await res.json() as { error: string }).error, /would put 501 entries in the Foreman allowlist/);
  assert.deepEqual(lists(), before);
  assert.deepEqual(configChanges(), []);
});

test("keepRepositories that leaves exactly 500 entries is accepted", async () => {
  await folders("POST", { path: code });
  const others = Array.from({ length: REPO_ALLOWLIST_MAX - 2 }, (_, i) => `/r/${i}`);
  // The folder plus 498 others; the folder leaves and its two repositories arrive: 500.
  setForemanConfig({ repoAllowlist: [code, ...others] });
  const res = await folders("DELETE", { path: code, keepRepositories: true });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(getForemanConfig().repoAllowlist, [...others, repoA, repoCli]);
  assert.equal(getForemanConfig().repoAllowlist.length, REPO_ALLOWLIST_MAX);
});

test("a full list can still swap its folder for the one repository it does not already hold", async () => {
  await folders("POST", { path: code });
  const others = Array.from({ length: REPO_ALLOWLIST_MAX - 2 }, (_, i) => `/r/${i}`);
  // Already at the cap: the folder, one of its repositories by its own entry, and 498 others.
  const full = [code, repoA, ...others];
  setForemanConfig({ repoAllowlist: full });
  assert.equal(full.length, REPO_ALLOWLIST_MAX);
  const res = await folders("DELETE", { path: code, keepRepositories: true });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(getForemanConfig().repoAllowlist, [repoA, ...others, repoCli]);
});

test("a repository scan that cannot answer is a 503, and keepRepositories then changes nothing", async (t) => {
  // Trusted straight to the stores, with the index naming a directory whose walk stalls.
  const stalled = join(home, "stalled");
  mkdirSync(join(stalled, "inner"), { recursive: true });
  setForemanConfig({ repoAllowlist: [code] });
  patchWorkflowPolicy({ repoAllowlist: [code] });
  setInspectorConfig({ repoAllowlist: [code] });
  const fsPromises = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const realReaddir = fsPromises.readdir;
  let recover!: () => void;
  const recovered = new Promise<void>((resolve) => { recover = resolve; });
  t.mock.method(fsPromises, "readdir", async (...args: Parameters<typeof realReaddir>) => {
    if (String(args[0]) === stalled) await recovered;
    return await (realReaddir as (...a: unknown[]) => Promise<unknown>)(...args);
  });
  syncBuiltinESMExports();
  t.mock.method(console, "warn", () => {});
  try {
    setRepoIndexConfig({ directories: [{ path: "~/stalled" }] });
    const read = await folders("GET");
    assert.equal(read.status, 503);
    assert.match((await read.json() as { error: string }).error, /^workspace scan unavailable: .*did not finish within 2 s/);

    const before = lists();
    const removed = await folders("DELETE", { path: code, keepRepositories: true });
    assert.equal(removed.status, 503);
    assert.match((await removed.json() as { error: string }).error, /^workspace scan unavailable: /);
    assert.deepEqual(lists(), before);
    assert.deepEqual(configChanges().filter((d) => d !== "repoIndex"), []);
  } finally {
    recover();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

/**
 * Stall every `readdir` of `dir` while armed, as a hung mount would. Re-armable: each trust change
 * meets a fresh stall, released before the next is set up, so a walk abandoned by one change has
 * finished before the next walk starts.
 */
async function stallableReaddir(t: TestContext, dir: string) {
  const fsPromises = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const realReaddir = fsPromises.readdir;
  let recover: () => void = () => {};
  let recovered: Promise<void> | null = null;
  let stalls = 0;
  let reads = 0;
  t.mock.method(fsPromises, "readdir", async (...args: Parameters<typeof realReaddir>) => {
    if (String(args[0]) === dir) {
      // A stalled read is the abandoned walk's; only an unstalled one shows a new walk got through.
      if (recovered) {
        stalls += 1;
        await recovered;
      } else {
        reads += 1;
      }
    }
    return await (realReaddir as (...a: unknown[]) => Promise<unknown>)(...args);
  });
  syncBuiltinESMExports();
  t.mock.method(console, "warn", () => {});
  const release = () => { recover(); recovered = null; };
  return {
    stall: () => { recovered = new Promise<void>((resolve) => { recover = resolve; }); },
    release,
    stalls: () => stalls,
    reads: () => reads,
    /**
     * Release the stall and wait until `probe` - a walk of `dir` - reads it again: the abandoned
     * walk has returned, since until then a new walk of it is not started (`stuckFolderWalks`).
     */
    settleWalk: async (probe: () => Promise<unknown>) => {
      release();
      const deadline = Date.now() + 5_000;
      for (;;) {
        const before = reads;
        await probe();
        if (reads > before) return;
        assert.ok(Date.now() < deadline, "the abandoned walk returned and the folder was walked again");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    /**
     * Release the stall and wait for a rescan that reads `dir` again. A timed-out indexed walk
     * leaves its directories refused (`ReposScanStuckError`) until its blocked `readdir` returns,
     * so the next change's walk would otherwise be refused without reaching the stall at all.
     */
    settle: async () => {
      release();
      const deadline = Date.now() + 5_000;
      for (;;) {
        const before = reads;
        await listRepos({ rescan: true }).catch(() => undefined);
        if (reads > before) return;
        assert.ok(Date.now() < deadline, "the abandoned walk returned and a rescan read the folder again");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
    restore: async () => {
      release();
      t.mock.restoreAll();
      syncBuiltinESMExports();
    },
  };
}

test("a walk before a trust change that times out holds up neither trusting a folder nor stopping trust in it", async (t) => {
  // A folder walked before and now out of the index, so the walk before each change scans the
  // folder itself - and that walk stalls on a hung mount until it times out.
  const drift = join(home, "drift");
  const elsewhere = join(home, "drift-elsewhere");
  git("init", "-q", join(drift, "inner"));
  mkdirSync(elsewhere, { recursive: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/drift" }] });
  await listRepos({ rescan: true });
  setRepoIndexConfig({ directories: [{ path: "~/drift-elsewhere" }] });
  await listRepos({ rescan: true });

  const stalled = await stallableReaddir(t, drift);
  const { stall } = stalled;
  try {
    stall();
    const started = Date.now();
    const trusted = await folders("POST", { path: drift });
    assert.equal(trusted.status, 200, "trusting goes ahead once the walk is abandoned");
    assert.ok(Date.now() - started >= 2_000, "the walk before the write ran and timed out");
    assert.ok(stalled.stalls() >= 1, "the walk reached the stalled folder");
    for (const list of Object.values(lists())) assert.ok(list.includes(drift), "the folder is trusted in every list");

    // Let the abandoned walks finish, put the folder back out of the index, and stall again.
    setRepoIndexConfig({ directories: [{ path: "~/drift-elsewhere" }] });
    await stalled.settleWalk(() => walkBeforeTrustChange([{ folder: drift, adding: true }]));
    stall();
    const before = stalled.stalls();
    const removing = Date.now();
    const removed = await folders("DELETE", { path: drift });
    assert.equal(removed.status, 200, "stopping trust goes ahead once the walk is abandoned");
    assert.ok(stalled.stalls() > before, "the walk before the removal reached the stalled folder too");
    assert.ok(Date.now() - removing >= 2_000, "and timed out");
    for (const list of Object.values(lists())) assert.ok(!list.includes(drift), "the folder is no longer trusted in any list");
    assert.ok((arrivalState().trustedWhenUnsearched ?? []).includes(drift), "the removal still marks the folder");
  } finally {
    await stalled.restore();
  }
});

test("trusting a folder walks a root indexed on its own inside it before, so a clone made then is not tagged", async () => {
  // `group/team` was indexed alone, then taken out of the index; `group` itself was never walked.
  const group = join(home, "group");
  const team = join(group, "team");
  git("init", "-q", join(team, "existing"));
  mkdirSync(join(home, "group-elsewhere"), { recursive: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/group/team" }] });
  await listRepos({ rescan: true });
  setRepoIndexConfig({ directories: [{ path: "~/group-elsewhere" }] });
  await listRepos({ rescan: true });
  // Cloned while nothing trusts it, then the folder above is trusted with no walk in between.
  const before = join(team, "cloned-before");
  git("init", "-q", before);
  assert.equal((await folders("POST", { path: group })).status, 200);
  const after = join(team, "cloned-after");
  git("init", "-q", after);
  setRepoIndexConfig({ directories: [{ path: "~/group" }] });
  await listRepos({ rescan: true });
  assert.equal(arrivalState().arrivals[before], undefined, "landed before the folder was trusted");
  assert.equal(arrivalState().arrivals[after]?.seen, false, "landed after");
});

test("trusting a folder walks an earlier root inside a repository the folder's own walk cannot enter", async () => {
  // `w6` is indexed, its walk stops at the repository `w6/outer`; `w6/outer/team` was indexed alone.
  const w6 = join(home, "w6");
  const outer = join(w6, "outer");
  const team = join(outer, "team");
  git("init", "-q", outer);
  git("init", "-q", join(team, "existing"));
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/w6/outer/team" }] });
  await listRepos({ rescan: true });
  setRepoIndexConfig({ directories: [{ path: "~/w6" }] });
  await listRepos({ rescan: true });
  const before = join(team, "cloned-before");
  git("init", "-q", before);
  assert.equal((await folders("POST", { path: w6 })).status, 200);
  setRepoIndexConfig({ directories: [{ path: "~/w6" }, { path: "~/w6/outer/team" }] });
  await listRepos({ rescan: true });
  assert.equal(arrivalState().arrivals[before], undefined, "landed before the folder was trusted");
});

test("trusting a folder is refused for an earlier root inside it that cannot be reached just now", async () => {
  const g = join(home, "g-locked");
  const gate = join(g, "gate");
  const inner = join(gate, "root");
  git("init", "-q", join(inner, "r"));
  mkdirSync(join(home, "g-elsewhere"), { recursive: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/g-locked/gate/root" }] });
  await listRepos({ rescan: true });
  setRepoIndexConfig({ directories: [{ path: "~/g-elsewhere" }] });
  await listRepos({ rescan: true });
  // Not missing: a directory above it denies entry, so it cannot be told missing or searched.
  chmodSync(gate, 0o000);
  try {
    const res = await folders("POST", { path: g });
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /could not be read just now/);
  } finally {
    chmodSync(gate, 0o755);
  }
});

test("a removal that removes no trust marks nothing; one that does marks the folder", async () => {
  const plain = join(home, "plain-untrusted");
  git("init", "-q", join(plain, "r"));
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/plain-untrusted" }] });
  await listRepos({ rescan: true });
  await walkBeforeTrustChange([{ folder: plain, adding: false }]);
  assert.ok(!(arrivalState().trustedWhenUnsearched ?? []).includes(plain), "not trusted: nothing to mark");
  setForemanConfig({ repoAllowlist: [plain] });
  await walkBeforeTrustChange([{ folder: plain, adding: false }]);
  assert.ok((arrivalState().trustedWhenUnsearched ?? []).includes(plain), "trusted: marked");
});

test("an entry that cannot be read just now still counts as the trusted folder it was", () => {
  const unreadable = join(home, "cov-gate");
  const entry = join(unreadable, "folder");
  mkdirSync(entry, { recursive: true });
  setForemanConfig({ repoAllowlist: [entry] });
  chmodSync(unreadable, 0o000);
  try {
    assert.equal(trustedFolderCoverage()(join(entry, "clone")), true);
  } finally {
    chmodSync(unreadable, 0o755);
  }
});

test("trusting a folder is refused when the record cannot be read, even if the walk before it times out", async (t) => {
  const held3 = join(home, "held3");
  git("init", "-q", join(held3, "inner"));
  mkdirSync(join(home, "held3-a"), { recursive: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/held3" }] });
  await listRepos({ rescan: true });
  // No held scan of the edited index, so the stalled rescan answers nothing and records nothing.
  setRepoIndexConfig({ directories: [{ path: "~/held3" }, { path: "~/held3-a" }] });
  writeFileSync(join(ARRIVALS_DIR, "state.json"), "{ not a record");
  const stalled = await stallableReaddir(t, held3);
  try {
    stalled.stall();
    const res = await folders("POST", { path: held3 });
    assert.equal(res.status, 503);
    assert.match(((await res.json()) as { error: string }).error, /could not be read/);
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
  } finally {
    await stalled.restore();
    clearArrivalState();
  }
});

test("the walk before a trust change never touches a target's disk synchronously", async (t) => {
  const sync = join(home, "sync-free");
  const inner = join(sync, "inner");
  git("init", "-q", join(inner, "r"));
  mkdirSync(join(home, "sync-elsewhere"), { recursive: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/sync-free/inner" }] });
  await listRepos({ rescan: true });
  setRepoIndexConfig({ directories: [{ path: "~/sync-elsewhere" }] });
  await listRepos({ rescan: true });
  // A synchronous call on a stalled mount blocks the daemon outright, before any deadline.
  const touched: string[] = [];
  const record = (name: "statSync" | "realpathSync" | "lstatSync" | "existsSync") => {
    const real = fs[name] as (...a: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => {
      touched.push(String(args[0]));
      return real(...args);
    });
  };
  for (const name of ["statSync", "realpathSync", "lstatSync", "existsSync"] as const) record(name);
  syncBuiltinESMExports();
  try {
    await walkBeforeTrustChange([{ folder: sync, adding: true }]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  // The folder and the roots walked for it are probed under the walk's deadline. (What the walk
  // itself then reads inside a repository it finds is the scanner's, as on every scan.)
  assert.deepEqual(touched.filter((path) => path === sync || path === inner), []);
});

test("stopping trust with Keep each never keeps a grant for a repository the walk no longer finds", async () => {
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/code" }] });
  assert.equal((await folders("POST", { path: code })).status, 200);
  const stale = join(code, "stale");
  git("init", "-q", stale);
  // Cached with the repository in it, then the repository is deleted within the cache window.
  assert.ok((await listRepos({ rescan: true })).includes(stale));
  rmSync(stale, { recursive: true, force: true });
  const res = await folders("DELETE", { path: code, keepRepositories: true });
  assert.equal(res.status, 200);
  assert.ok(getForemanConfig().repoAllowlist.includes(repoA), "a repository still there keeps its grant");
  assert.ok(!getForemanConfig().repoAllowlist.includes(stale), "no grant for a path the walk found gone");
});

test("trusting a folder is refused for a part searched before at a lower depth limit that cannot be read now", async () => {
  clearArrivalState();
  const shallow = join(home, "shallow-root");
  const part = join(shallow, "part");
  mkdirSync(join(part, "deeper"), { recursive: true });
  const saved = process.env.MISSION_REPOS_MAX_DEPTH;
  try {
    // Walked one level deep: `part` itself was searched.
    process.env.MISSION_REPOS_MAX_DEPTH = "1";
    setRepoIndexConfig({ directories: [{ path: "~/shallow-root" }] });
    await listRepos({ rescan: true });
    // The limit is raised, and `part` cannot be read: this change's own walk records what is below
    // it as never searched, but `part` was searched before, so trusting the folder is refused.
    delete process.env.MISSION_REPOS_MAX_DEPTH;
    chmodSync(part, 0o000);
    const res = await folders("POST", { path: shallow });
    chmodSync(part, 0o755);
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /could not be read just now/);
  } finally {
    chmodSync(part, 0o755);
    if (saved === undefined) delete process.env.MISSION_REPOS_MAX_DEPTH;
    else process.env.MISSION_REPOS_MAX_DEPTH = saved;
    clearArrivalState();
  }
});

test("a repository granted on its own outside the index is no trusted folder for a clone nested in it", async () => {
  const outside = join(home, "outside-repo");
  const team = join(outside, "team");
  git("init", "-q", outside);
  mkdirSync(team, { recursive: true });
  clearArrivalState();
  // Granted from the Dispatch trust card; no index root lists it, only one inside it.
  assert.equal((await request("/api/trust/repositories", "POST", { path: outside })).status, 200);
  setRepoIndexConfig({ directories: [{ path: "~/outside-repo/team" }] });
  await listRepos({ rescan: true });
  const nested = join(team, "nested");
  git("init", "-q", nested);
  await listRepos({ rescan: true });
  assert.ok((await listRepos()).includes(nested));
  assert.equal(arrivalState().arrivals[nested], undefined, "a repository's own grant is not a trusted folder");
  rmSync(outside, { recursive: true, force: true });
  clearArrivalState();
});

test("stopping trust with Keep each keeps the grant of a repository below a directory the walk cannot read", async () => {
  clearArrivalState();
  const area = join(code, "locked-area");
  const hiddenRepo = join(area, "r");
  git("init", "-q", hiddenRepo);
  try {
    setRepoIndexConfig({ directories: [{ path: "~/code" }] });
    assert.equal((await folders("POST", { path: code })).status, 200);
    assert.ok((await listRepos({ rescan: true })).includes(hiddenRepo));
    // Out of sight, not gone: the walk before the removal stops at the directory above it.
    chmodSync(area, 0o000);
    const res = await folders("DELETE", { path: code, keepRepositories: true });
    chmodSync(area, 0o755);
    assert.equal(res.status, 200);
    assert.ok(getForemanConfig().repoAllowlist.includes(hiddenRepo), "it keeps its own grant");
  } finally {
    chmodSync(area, 0o755);
    rmSync(area, { recursive: true, force: true });
    clearArrivalState();
  }
});

test("a grant change adding a folder that cannot be listed just now walks for it and is refused", async () => {
  const u5 = join(home, "u5");
  mkdirSync(join(u5, "sub"), { recursive: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/u5" }] });
  await listRepos({ rescan: true });
  // Entry still allowed, listing refused: not a folder the route could tell apart from a repository.
  chmodSync(u5, 0o111);
  try {
    const res = await grants({ changes: TRUSTED_FOLDER_GRANTS.map((grant) => ({ grant, add: [u5] })) });
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /could not be read just now/);
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
  } finally {
    chmodSync(u5, 0o755);
  }
});

test("trusting a folder is not refused for a root walked inside it before that has since been removed", async () => {
  const parent = join(home, "parent-of-removed");
  const removed = join(parent, "removed");
  git("init", "-q", join(removed, "r"));
  mkdirSync(join(home, "parent-elsewhere"), { recursive: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/parent-of-removed/removed" }] });
  await listRepos({ rescan: true });
  setRepoIndexConfig({ directories: [{ path: "~/parent-elsewhere" }] });
  await listRepos({ rescan: true });
  rmSync(removed, { recursive: true, force: true });
  assert.equal((await folders("POST", { path: parent })).status, 200);
});

test("a grant change adding a too-broad entry is refused for that, without walking what is below it", async () => {
  // A root inside home that was walked before and cannot be read now: walking home for the
  // addition would refuse it as unreadable instead of as too broad.
  const locked = join(home, "locked-root");
  git("init", "-q", join(locked, "r"));
  mkdirSync(join(home, "locked-elsewhere"), { recursive: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/locked-root" }] });
  await listRepos({ rescan: true });
  setRepoIndexConfig({ directories: [{ path: "~/locked-elsewhere" }] });
  await listRepos({ rescan: true });
  chmodSync(locked, 0o000);
  try {
    const res = await grants({ changes: [{ grant: "inspector", add: [home] }] });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /at or above your home directory/);
  } finally {
    chmodSync(locked, 0o755);
  }
});

test("an earlier root below a directory the index could not search is walked directly before a trust change", async (t) => {
  // `w7/locked` can be entered but not listed, so the index walk of `w7` stops there; `team` inside
  // it was indexed on its own before and can still be listed.
  const w7 = join(home, "w7");
  const locked = join(w7, "locked");
  const team = join(locked, "team");
  git("init", "-q", join(team, "existing"));
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/w7/locked/team" }] });
  await listRepos({ rescan: true });
  chmodSync(locked, 0o111);
  try {
    setRepoIndexConfig({ directories: [{ path: "~/w7" }] });
    await listRepos({ rescan: true });
    const counted = await stallableReaddir(t, team);
    try {
      await walkBeforeTrustChange([{ folder: w7, adding: false }]);
      assert.ok(counted.reads() >= 1, "the index stopped above it, so it is walked on its own");
    } finally {
      await counted.restore();
    }
  } finally {
    chmodSync(locked, 0o755);
    clearArrivalState();
  }
});

test("one change for each of the three lists walks the folder once", async (t) => {
  // A folder walked before and now out of the index, so each change would walk it on its own.
  const once = join(home, "once");
  git("init", "-q", join(once, "inner"));
  mkdirSync(join(home, "once-elsewhere"), { recursive: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/once" }] });
  await listRepos({ rescan: true });
  setRepoIndexConfig({ directories: [{ path: "~/once-elsewhere" }] });
  await listRepos({ rescan: true });
  const counted = await stallableReaddir(t, once);
  try {
    await walkBeforeTrustChange(TRUSTED_FOLDER_GRANTS.map(() => ({ folder: once, adding: false })));
    assert.equal(counted.reads(), 1, "one walk of the folder, not one per list");
  } finally {
    await counted.restore();
  }
});

test("a folder walk that timed out is not started again while it is still blocked", async (t) => {
  const stuck = join(home, "stuck-folder");
  git("init", "-q", join(stuck, "inner"));
  mkdirSync(join(home, "stuck-elsewhere"), { recursive: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/stuck-folder" }] });
  await listRepos({ rescan: true });
  setRepoIndexConfig({ directories: [{ path: "~/stuck-elsewhere" }] });
  await listRepos({ rescan: true });
  const stalled = await stallableReaddir(t, stuck);
  try {
    stalled.stall();
    const first = Date.now();
    await walkBeforeTrustChange([{ folder: stuck, adding: false }]);
    assert.ok(Date.now() - first >= 2_000, "the first walk ran and timed out");
    assert.equal(stalled.stalls(), 1);
    // The blocked walk has not returned: the next change neither waits for another timeout nor
    // starts a second walk beside it.
    const second = Date.now();
    await walkBeforeTrustChange([{ folder: stuck, adding: true }]);
    assert.ok(Date.now() - second < 1_000, "the next change goes ahead at once");
    assert.equal(stalled.stalls(), 1, "no second walk of the stalled folder");
    // Once the blocked walk returns, a later change walks the folder again.
    await stalled.settleWalk(() => walkBeforeTrustChange([{ folder: stuck, adding: true }]));
    assert.equal(stalled.reads(), 1, "one new walk of the folder, once the blocked one returned");
  } finally {
    await stalled.restore();
  }
});

test("an indexed walk before a trust change that times out holds up neither trusting a folder nor stopping trust in it", async (t) => {
  // The folder is indexed, so the walk before each change is the rescan of the index, which
  // covers the folder and stalls on it; no separate walk of the folder runs. Each change follows
  // an index edit, so no scan of the edited index is held to answer with: the rescan's timeout is
  // then an unavailable scan, not a held answer, as on a fresh start or right after an edit.
  const held = join(home, "held");
  git("init", "-q", join(held, "inner"));
  for (const other of ["held-a", "held-b"]) mkdirSync(join(home, other), { recursive: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/held" }] });
  await listRepos({ rescan: true });
  setRepoIndexConfig({ directories: [{ path: "~/held" }, { path: "~/held-a" }] });

  const stalled = await stallableReaddir(t, held);
  const { stall } = stalled;
  try {
    stall();
    const started = Date.now();
    const trusted = await folders("POST", { path: held });
    assert.equal(trusted.status, 200, "trusting goes ahead once the indexed walk is abandoned");
    assert.ok(Date.now() - started >= 2_000, "the indexed walk before the write ran and timed out");
    assert.ok(stalled.stalls() >= 1, "the indexed walk reached the stalled folder");
    for (const list of Object.values(lists())) assert.ok(list.includes(held), "the folder is trusted in every list");

    // Let the abandoned walk return, edit the index again, then stall the next indexed walk.
    await stalled.settle();
    setRepoIndexConfig({ directories: [{ path: "~/held" }, { path: "~/held-b" }] });
    stall();
    const before = stalled.stalls();
    const removing = Date.now();
    const removed = await folders("DELETE", { path: held });
    assert.equal(removed.status, 200, "stopping trust goes ahead once the indexed walk is abandoned");
    assert.ok(stalled.stalls() > before, "the indexed walk before the removal reached the stalled folder too");
    assert.ok(Date.now() - removing >= 2_000, "and timed out");
    for (const list of Object.values(lists())) assert.ok(!list.includes(held), "the folder is no longer trusted in any list");
    assert.ok((arrivalState().trustedWhenUnsearched ?? []).includes(held), "the removal still marks the folder");
  } finally {
    await stalled.restore();
  }
});

test("a write that commits and then finds the scan unavailable still answers success with its view", async (t) => {
  // The folder sits under an indexed directory, so trusting it needs no index write and nothing
  // is scanned before the write; only the view read after the commit meets the stalled walk.
  const stalled = join(home, "stalled-after");
  const inner = join(stalled, "inner");
  mkdirSync(inner, { recursive: true });
  setRepoIndexConfig({ directories: [{ path: "~/stalled-after" }] });
  events.length = 0;
  const fsPromises = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const realReaddir = fsPromises.readdir;
  let recover!: () => void;
  const recovered = new Promise<void>((resolve) => { recover = resolve; });
  t.mock.method(fsPromises, "readdir", async (...args: Parameters<typeof realReaddir>) => {
    if (String(args[0]) === stalled) await recovered;
    return await (realReaddir as (...a: unknown[]) => Promise<unknown>)(...args);
  });
  syncBuiltinESMExports();
  t.mock.method(console, "warn", () => {});
  try {
    const added = await folders("POST", { path: inner });
    assert.equal(added.status, 200, await added.clone().text());
    const addedView = await added.json() as TrustedFolderWriteResult;
    assert.deepEqual(lists(), { foreman: [inner], workflows: [inner], inspector: [inner] });
    assert.deepEqual(addedView.folders.map((f) => [f.path, f.indexed, f.coveredRepos]), [[inner, true, []]],
      "the view is drawn without a repository list rather than failing the committed write");
    assert.match(addedView.repositoryScanError ?? "", /^workspace scan unavailable: /,
      "an unknown repository list is told apart from a scan that found none");
    assert.equal(addedView.indexWarning, null);
    assert.deepEqual(configChanges().sort(), ["foreman", "inspector", "workflows"]);

    const removed = await folders("DELETE", { path: inner });
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
    const removedView = await removed.json() as TrustedFolderWriteResult;
    assert.deepEqual(removedView.folders, []);
    assert.match(removedView.repositoryScanError ?? "", /^workspace scan unavailable: /);
  } finally {
    recover();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("removing a folder that now resolves to another trusted folder removes only the one named", async () => {
  const first = join(home, "first");
  const second = join(home, "second");
  mkdirSync(first);
  mkdirSync(second);
  try {
    assert.equal((await folders("POST", { path: first })).status, 200);
    assert.equal((await folders("POST", { path: second })).status, 200);
    rmSync(first, { recursive: true });
    symlinkSync(second, first);
    const res = await folders("DELETE", { path: first });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(lists(), { foreman: [second], workflows: [second], inspector: [second] });
  } finally {
    rmSync(first, { force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test("removing through a symlinked spelling of a trusted folder finds the stored entry", async () => {
  const link = join(home, "code-alias");
  await folders("POST", { path: code });
  symlinkSync(code, link);
  try {
    const res = await folders("DELETE", { path: link });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
  } finally {
    rmSync(link);
  }
});

test("a trusted folder that has since become a repository can still be removed", async () => {
  const project = join(home, "project");
  mkdirSync(project);
  try {
    assert.equal((await folders("POST", { path: project })).status, 200);
    git("init", "-q", project);
    const rescan = await (await request("/api/repo-index/rescan", "POST")).json() as { directories: { path: string; repoCount: number | null }[] };
    assert.equal(rescan.directories.find((d) => d.path === "~/project")?.repoCount, 1, "the index now lists the folder itself as a repository");
    // Now a repository: the view leaves it to the matrix's ordinary rows, but its grant stands.
    assert.deepEqual((await (await folders("GET")).json() as TrustedFolderWriteResult).folders, []);
    assert.deepEqual(lists(), { foreman: [project], workflows: [project], inspector: [project] });
    for (const keepRepositories of [true, false]) {
      const res = await folders("DELETE", { path: project, keepRepositories });
      assert.equal(res.status, 200, await res.clone().text());
      // The index now lists the folder itself as a repository; keeping repositories must not
      // re-add the very entry being removed.
      assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] }, `keepRepositories: ${keepRepositories}`);
      // Restore the grant for the next pass.
      setForemanConfig({ repoAllowlist: [project] });
      patchWorkflowPolicy({ repoAllowlist: [project] });
      setInspectorConfig({ repoAllowlist: [project] });
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("naming a repository's own entry removes it from the three folder lists and never from Shipping", async () => {
  setForemanConfig({ repoAllowlist: [repoA, "/other/repo"] });
  setShippingConfig({ repoAllowlist: [repoA] });
  const res = await folders("DELETE", { path: repoA });
  assert.equal(res.status, 200, await res.clone().text());
  assert.deepEqual(lists(), { foreman: ["/other/repo"], workflows: [], inspector: [] });
  assert.deepEqual(getShippingConfig().repoAllowlist, [repoA]);
});

test("the view flags an entry written before the refusal existed, and a folder that now resolves elsewhere", async () => {
  const moving = join(home, "moving");
  const target = join(home, "target");
  mkdirSync(moving);
  mkdirSync(target);
  try {
    await folders("POST", { path: moving });
    rmSync(moving, { recursive: true });
    symlinkSync(target, moving);
    // The home directory, stored by a build without the refusal; and a repository entry, which is
    // a grant of its own rather than a folder.
    setForemanConfig({ repoAllowlist: [...getForemanConfig().repoAllowlist, home, repoA] });
    const view = await (await folders("GET")).json() as TrustedFolderWriteResult;
    const byPath = new Map(view.folders.map((f) => [f.path, f]));
    assert.deepEqual([...byPath.keys()], [home, moving]);
    assert.equal(byPath.get(home)?.unsafe, true);
    assert.deepEqual(byPath.get(home)?.grants, { foreman: true, workflows: false, inspector: false });
    assert.equal(byPath.get(home)?.displayPath, "~");
    assert.equal(byPath.get(moving)?.drift, true);
    assert.equal(byPath.get(moving)?.resolvedNow, target);
    assert.equal(byPath.get(moving)?.unsafe, false);
  } finally {
    rmSync(moving, { force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test("the existing allowlist writers refuse a new broad entry and keep one already stored", async () => {
  const refused: [string, string, unknown, RegExp][] = [
    ["/api/foreman/config", "PUT", { repoAllowlist: [home] }, /at or above your home directory/],
    ["/api/workflows/config", "PATCH", { repoAllowlist: ["/"] }, /is the filesystem root/],
    ["/api/inspector/config", "PUT", { repoAllowlist: [box] }, /contains Mission Control's state directory/],
    ["/api/shipping/config", "PUT", { repoAllowlist: [state] }, /is Mission Control's state directory/],
  ];
  for (const [path, method, body, sentence] of refused) {
    const res = await request(path, method, body);
    assert.equal(res.status, 400, path);
    assert.match((await res.json() as { error: string }).error, sentence, path);
  }
  assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
  assert.deepEqual(getShippingConfig().repoAllowlist, []);

  // A repository inside a worktree pool is an ordinary grant.
  assert.equal((await request("/api/foreman/config", "PUT", { repoAllowlist: [join(pools, "slot")] })).status, 200);
  // An entry stored before the refusal does not block an unrelated save of the same list.
  setForemanConfig({ repoAllowlist: [home] });
  assert.equal((await request("/api/foreman/config", "PUT", { repoAllowlist: [home, repoA] })).status, 200);
  assert.deepEqual(getForemanConfig().repoAllowlist, [home, repoA]);
});

test("the legacy Workflows PUT refuses a broad entry with the preview on and accepts it with it off", async () => {
  const current = await (await request("/api/workflows/config", "GET")).json() as Record<string, unknown>;
  const refused = await request("/api/workflows/config", "PUT", { ...current, repoAllowlist: [home] });
  assert.equal(refused.status, 400);
  assert.match((await refused.json() as { error: string }).error, /is at or above your home directory/);
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, []);
  assert.equal((await request("/api/workflows/config", "PUT", { ...current, repoAllowlist: [repoA] })).status, 200);
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, [repoA]);

  applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled: false });
  const accepted = await request("/api/workflows/config", "PUT", { ...current, repoAllowlist: [repoA, home] });
  assert.equal(accepted.status, 200, await accepted.clone().text());
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, [repoA, home]);
});

test("with the preview off the existing writers accept a broad entry, as before", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled: false });
  assert.equal((await request("/api/foreman/config", "PUT", { repoAllowlist: [home] })).status, 200);
  assert.equal((await request("/api/workflows/config", "PATCH", { repoAllowlist: ["/"] })).status, 200);
  assert.equal((await request("/api/inspector/config", "PUT", { repoAllowlist: [box] })).status, 200);
  assert.equal((await request("/api/shipping/config", "PUT", { repoAllowlist: [state] })).status, 200);
  assert.deepEqual(lists(), { foreman: [home], workflows: ["/"], inspector: [box] });
  assert.deepEqual(getShippingConfig().repoAllowlist, [state]);
});

test("the grant set is shared with Add repositories, and indexedRootFor picks the deepest root", () => {
  assert.equal(DEFAULT_ADD_GRANTS, TRUSTED_FOLDER_GRANTS);
  assert.deepEqual([...TRUSTED_FOLDER_GRANTS], ["foreman", "workflows", "inspector"]);
  assert.equal(indexedRootFor("/w/code/a", ["/w", "/w/code/", "/w/co"]), "/w/code/");
  assert.equal(indexedRootFor("/w/code-backup/a", ["/w/code"]), null);
  assert.equal(indexedRootFor("/w/code", ["/w/code"]), "/w/code");
});

// ---- POST /api/trust/grants ------------------------------------------------------------------

const grants = (body: unknown) => request("/api/trust/grants", "POST", body);

test("grant changes are additions and removals against the lists as the daemon holds them", async () => {
  // Another client trusts the folder after this one last read the lists...
  assert.equal((await folders("POST", { path: code })).status, 200);
  events.length = 0;
  // ...and this one then adds a repository and removes nothing it did not hold.
  const res = await grants({ changes: TRUSTED_FOLDER_GRANTS.map((grant) => ({ grant, add: [repoA] })) });
  assert.equal(res.status, 200);
  const body = await res.json() as { lists: Record<string, string[]> };
  // The folder entry survives beside the repository's: nothing was replaced wholesale.
  assert.deepEqual(lists(), { foreman: [code, repoA], workflows: [code, repoA], inspector: [code, repoA] });
  assert.deepEqual(body.lists, lists());
  assert.deepEqual(configChanges().sort(), ["foreman", "inspector", "workflows"]);

  // A removal takes only the named entry, and adding one already held adds nothing.
  assert.equal((await grants({ changes: [{ grant: "workflows", remove: [repoA] }, { grant: "foreman", add: [repoA] }] })).status, 200);
  assert.deepEqual(lists(), { foreman: [code, repoA], workflows: [code], inspector: [code, repoA] });
  assert.deepEqual(getShippingConfig().repoAllowlist, []);
});

test("a refused grant change writes nothing to any list", async () => {
  setForemanConfig({ repoAllowlist: [repoA] });
  // A broad entry is refused with its sentence, and the other list's change does not land either.
  const broad = await grants({ changes: [{ grant: "workflows", add: [repoCli] }, { grant: "inspector", add: [home] }] });
  assert.equal(broad.status, 400);
  assert.match((await broad.json() as { error: string }).error, /at or above your home directory/);
  assert.deepEqual(lists(), { foreman: [repoA], workflows: [], inspector: [] });
  // A list that would pass the cap is refused before anything is written.
  const full = Array.from({ length: REPO_ALLOWLIST_MAX }, (_, i) => join(root, "r" + String(i)));
  setInspectorConfig({ repoAllowlist: full });
  const capped = await grants({ changes: [{ grant: "foreman", add: [repoCli] }, { grant: "inspector", add: [repoCli] }] });
  assert.equal(capped.status, 409);
  assert.deepEqual(getForemanConfig().repoAllowlist, [repoA]);
  assert.equal(getInspectorConfig().repoAllowlist.length, REPO_ALLOWLIST_MAX);
});

test("grant changes are gated, loopback-only, and name each list once", async () => {
  assert.equal((await grants({ changes: [{ grant: "foreman", add: [repoA] }, { grant: "foreman", add: [repoCli] }] })).status, 400);
  assert.equal((await grants({ changes: [{ grant: "shipping", add: [repoA] }] })).status, 400);
  assert.equal((await grants({ changes: [] })).status, 400);
  const foreign = await app.request("/api/trust/grants", {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "text/plain" },
    body: JSON.stringify({ changes: [{ grant: "foreman", add: [repoA] }] }),
  });
  assert.equal(foreign.status, 403);
  applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled: false });
  assert.equal((await grants({ changes: [{ grant: "foreman", add: [repoA] }] })).status, 404);
  assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
});
