// The Dispatch trust card's routes (`src/server/trust/folder-routes.ts`): `GET` and
// `POST /api/trust/repositories`. The write trusts one repository with the Add repositories set,
// keeps the broad-entry refusal every allowlist writer shares, and checks every list against the
// cap before writing any. The read offers the indexed folder only when the folder routes would
// accept it. In process, against a private HOME and state.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `homedir()` reads HOME on every call, and `openDb` refuses a state home this
// file did not name. The state home sits inside HOME, in a folder a repository can contain.
const root = realpathSync(tempDir("mission-trusted-repositories-"));
const home = join(root, "home");
const box = join(home, "box");
const state = join(box, "state");
mkdirSync(state, { recursive: true });
process.env.HOME = home;
process.env.MISSION_HOME = state;
// Short enough for the stalled-scan case to finish quickly, long enough that no ordinary walk of
// these small fixture trees reaches it. Read when `repos.ts` loads.
process.env.MISSION_REPOS_SCAN_TIMEOUT_MS = "2000";
for (const name of ["MISSION_WORKSPACE_DIRS", "MISSION_WORKSPACE_DIR", "FLEET_WORKSPACE_DIRS", "FLEET_WORKSPACE_DIR", "HARNESS_WORKSPACE_DIRS", "HARNESS_WORKSPACE_DIR"]) {
  delete process.env[name];
}

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { getForemanConfig, setForemanConfig } = await import("../src/server/foreman/config.ts");
const { getWorkflowPolicy, patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { getShippingConfig, setShippingConfig } = await import("../src/server/shipping/config.ts");
const { setRepoIndexConfig } = await import("../src/server/repo-index.ts");
const { TRUSTED_FOLDERS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { REPO_ALLOWLIST_MAX } = await import("../src/shared/protocol.ts");
type ServerEvent = import("../src/shared/types.ts").ServerEvent;
type TrustedRepositoryOffer = import("../src/shared/trusted-folders.ts").TrustedRepositoryOffer;
type TrustedRepositoryWriteResult = import("../src/shared/trusted-folders.ts").TrustedRepositoryWriteResult;

openDb();
after(() => closeDb());

const git = (...args: string[]) => execFileSync("git", args, { stdio: "ignore" });
const code = join(home, "code");
const repoA = join(code, "a");
const repoB = join(code, "tools", "b");
git("init", "-q", repoA);
git("init", "-q", repoB);
// A plain folder, and a repository whose work tree holds Mission Control's state directory.
const plain = join(home, "plain");
mkdirSync(plain);
git("init", "-q", box);

const registry = new Registry();
const events: ServerEvent[] = [];
registry.subscribe((event) => events.push(event));
const app = buildApp({ registry, reviews: {} as never, tasks: {} as never, queues: {} as never });
const request = (path: string, method: string, body?: unknown, headers: Record<string, string> = {}) => app.request(path, {
  method,
  headers: { host: "127.0.0.1:7317", "content-type": "application/json", ...headers },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const trust = (path: string) => request("/api/trust/repositories", "POST", { path });
const offer = (path: string) => request(`/api/trust/repositories?path=${encodeURIComponent(path)}`, "GET");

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
  setRepoIndexConfig({ directories: [{ path: "~/code" }] });
  applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled: true });
  events.length = 0;
});

test("with the flag off both routes answer 404 and nothing is written", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled: false });
  for (const res of [await trust(repoA), await offer(repoA)]) {
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: TRUSTED_FOLDERS_FLAG_ID });
  }
  assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
});

test("trusting a repository writes its main checkout to the three Add lists, never YOLO merges, and announces each", async () => {
  // A subdirectory resolves to the repository that owns it, and `~` expands.
  mkdirSync(join(repoA, "src"), { recursive: true });
  const res = await trust("~/code/a/src");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    repoRoot: repoA,
    changed: ["foreman", "workflows", "inspector"],
  } satisfies TrustedRepositoryWriteResult);
  assert.deepEqual(lists(), { foreman: [repoA], workflows: [repoA], inspector: [repoA] });
  assert.deepEqual(getShippingConfig().repoAllowlist, [], "the Add set never includes YOLO merges");
  assert.deepEqual(configChanges().sort(), ["foreman", "inspector", "workflows"]);
});

test("trusting again, or where a folder already covers it, appends nothing", async () => {
  setForemanConfig({ repoAllowlist: [code] });
  const res = await trust(repoA);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json() as TrustedRepositoryWriteResult).changed, ["workflows", "inspector"]);
  assert.deepEqual(lists(), { foreman: [code], workflows: [repoA], inspector: [repoA] });

  events.length = 0;
  const again = await trust(repoA);
  assert.equal(again.status, 200);
  assert.deepEqual((await again.json() as TrustedRepositoryWriteResult).changed, []);
  assert.deepEqual(lists(), { foreman: [code], workflows: [repoA], inspector: [repoA] });
  assert.deepEqual(configChanges(), [], "a write that changed nothing announces nothing");
});

test("a path that is not a repository is refused, and nothing is written", async () => {
  for (const path of [plain, join(home, "missing"), "   "]) {
    const res = await trust(path);
    assert.equal(res.status, 400, path);
    assert.ok((await res.json() as { error: string }).error, path);
  }
  assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
});

test("a repository at home, or one containing Mission Control's state, is refused like every broad entry", async () => {
  const containing = await trust(box);
  assert.equal(containing.status, 400);
  assert.match((await containing.json() as { error: string }).error, /contains Mission Control's state directory/);

  // A repository AT home is created last and removed after, so it cannot swallow the others.
  git("init", "-q", home);
  try {
    const atHome = await trust(home);
    assert.equal(atHome.status, 400);
    assert.match((await atHome.json() as { error: string }).error, /at or above your home directory/);
  } finally {
    rmSync(join(home, ".git"), { recursive: true, force: true });
  }
  assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
});

test("one full list refuses the write and leaves all three lists as they were", async () => {
  const full = Array.from({ length: REPO_ALLOWLIST_MAX }, (_, i) => join(root, "elsewhere", String(i)));
  patchWorkflowPolicy({ repoAllowlist: full });
  const res = await trust(repoA);
  assert.equal(res.status, 409);
  assert.match((await res.json() as { error: string }).error, /The Workflows allowlist already holds 500 entries/);
  assert.deepEqual(lists(), { foreman: [], workflows: full, inspector: [] });
  assert.deepEqual(configChanges(), []);
});

test("a full list that already covers the repository does not refuse it", async () => {
  const full = [code, ...Array.from({ length: REPO_ALLOWLIST_MAX - 1 }, (_, i) => join(root, "elsewhere", String(i)))];
  patchWorkflowPolicy({ repoAllowlist: full });
  const res = await trust(repoA);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json() as TrustedRepositoryWriteResult).changed, ["foreman", "inspector"]);
});

test("a write from another site's page is refused before the body is read", async () => {
  const res = await request("/api/trust/repositories", "POST", { path: repoA }, { "content-type": "text/plain" });
  assert.equal(res.status, 403);
  assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
});

test("the offer names the indexed folder the daemon would accept, with how many repositories it covers", async () => {
  const res = await offer(repoB);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    repoRoot: repoB,
    grants: { foreman: false, workflows: false, inspector: false },
    folder: { path: code, displayPath: "~/code", repoCount: 2 },
  } satisfies TrustedRepositoryOffer);
});

test("the offer reports the grants already covering the repository, and drops a folder already trusted everywhere", async () => {
  setForemanConfig({ repoAllowlist: [code] });
  const partly = await (await offer(repoA)).json() as TrustedRepositoryOffer;
  assert.deepEqual(partly.grants, { foreman: true, workflows: false, inspector: false });
  assert.equal(partly.folder?.path, code, "a folder some list still lacks is still offered");

  patchWorkflowPolicy({ repoAllowlist: [code] });
  setInspectorConfig({ repoAllowlist: [code] });
  const covered = await (await offer(repoA)).json() as TrustedRepositoryOffer;
  assert.deepEqual(covered.grants, { foreman: true, workflows: true, inspector: true });
  assert.equal(covered.folder, null, "the folder button would change nothing");
});

test("the offer has no folder for a repository outside the index, or under one the folder routes refuse", async () => {
  setRepoIndexConfig({ directories: [] });
  assert.equal((await (await offer(repoA)).json() as TrustedRepositoryOffer).folder, null);

  // An indexed directory that is itself a repository is an ordinary grant, never a folder.
  setRepoIndexConfig({ directories: [{ path: "~/code/a" }] });
  assert.equal((await (await offer(repoA)).json() as TrustedRepositoryOffer).folder, null);
});

test("the offer refuses a path that is not a repository", async () => {
  const res = await offer(plain);
  assert.equal(res.status, 400);
  assert.match((await res.json() as { error: string }).error, /not a git repository/);
});

test("a scan that cannot answer keeps the folder offer, with its repository count unknown rather than zero", async (t) => {
  // An indexed folder holding a repository, and a directory whose walk stalls past the scan's
  // limit. The repository itself still resolves: that asks git, not the walk.
  const stall = join(home, "stall");
  const stalled = join(stall, "inner");
  const repo = join(stall, "r");
  mkdirSync(stalled, { recursive: true });
  git("init", "-q", repo);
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
    setRepoIndexConfig({ directories: [{ path: "~/stall" }] });
    const res = await offer(repo);
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(await res.json(), {
      repoRoot: repo,
      grants: { foreman: false, workflows: false, inspector: false },
      folder: { path: stall, displayPath: "~/stall", repoCount: null },
    } satisfies TrustedRepositoryOffer);
  } finally {
    recover();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("repository resolution that git cannot answer is a 503 on both routes, and the write changes nothing", async () => {
  // A git that is stopped before it answers `rev-parse`, the way an OOM kill or a stalled
  // machine leaves it. That says nothing about the path, so it must not read as "not a git
  // repository" (400), and must never be taken as leave to write.
  const bin = join(root, "git-dies");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "git"), '#!/usr/bin/env node\nprocess.kill(process.pid, "SIGKILL");\n');
  chmodSync(join(bin, "git"), 0o755);
  const original = process.env.MISSION_GIT_BIN;
  process.env.MISSION_GIT_BIN = join(bin, "git");
  try {
    const read = await offer(repoA);
    assert.equal(read.status, 503);
    const readError = (await read.json() as { error: string }).error;
    assert.match(readError, /could not tell whether .* is a git repository/);
    assert.doesNotMatch(readError, /not a git repository/);

    const write = await trust(repoA);
    assert.equal(write.status, 503);
    const writeError = (await write.json() as { error: string }).error;
    assert.match(writeError, /could not tell whether .* is a git repository/);
    assert.doesNotMatch(writeError, /not a git repository/);
    assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
    assert.deepEqual(getShippingConfig().repoAllowlist, []);
    assert.deepEqual(configChanges(), [], "a write that never happened announces nothing");
  } finally {
    if (original === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = original;
  }
});

test("a linked worktree trusts the main checkout that owns it", async () => {
  const main = join(home, "wt-main");
  const linked = join(root, "wt-linked");
  git("init", "-q", main);
  git("-C", main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init");
  git("-C", main, "worktree", "add", "-q", linked);
  const res = await trust(linked);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await res.json() as TrustedRepositoryWriteResult).repoRoot, realpathSync(main));
  assert.deepEqual(lists(), { foreman: [realpathSync(main)], workflows: [realpathSync(main)], inspector: [realpathSync(main)] });
  const read = await offer(linked);
  assert.equal((await read.json() as TrustedRepositoryOffer).repoRoot, realpathSync(main));
});

test("a checkout whose main checkout cannot be proven is refused, and nothing is written", async () => {
  // Git metadata relocated outside `<root>/.git` names no main checkout the daemon can prove,
  // so a task filed against it could never be scheduled; trust must not be granted to it either.
  const relocated = join(home, "wt-relocated");
  const metadata = join(root, "wt-relocated-metadata");
  git("init", "-q", `--separate-git-dir=${metadata}`, relocated);
  for (const res of [await trust(relocated), await offer(relocated)]) {
    assert.equal(res.status, 400, await res.clone().text());
    assert.match((await res.json() as { error: string }).error, /not a repo's main checkout/);
  }
  assert.deepEqual(lists(), { foreman: [], workflows: [], inspector: [] });
  assert.deepEqual(configChanges(), []);
});

test("with nested indexed directories the offer names the deepest one covering the repository", async () => {
  const tools = join(code, "tools");
  // Both orders, so the answer cannot depend on which directory was indexed first.
  for (const directories of [[{ path: "~/code" }, { path: "~/code/tools" }], [{ path: "~/code/tools" }, { path: "~/code" }]]) {
    setRepoIndexConfig({ directories });
    const nested = await (await offer(repoB)).json() as TrustedRepositoryOffer;
    assert.deepEqual(nested.folder, { path: tools, displayPath: "~/code/tools", repoCount: 1 },
      "repoB sits under both; the deeper ~/code/tools is offered, counting only what it covers");
    const outer = await (await offer(repoA)).json() as TrustedRepositoryOffer;
    assert.deepEqual(outer.folder, { path: code, displayPath: "~/code", repoCount: 2 },
      "repoA sits only under ~/code, which covers both repositories");
  }
});

test("a fresh offer read counts a repository cloned since the cached scan; a plain read may not", async () => {
  const later = join(code, "later");
  try {
    // Answered once, so the scan is cached for what the folder held then.
    const before = await (await offer(repoA)).json() as TrustedRepositoryOffer;
    assert.equal(before.folder?.repoCount, 2);
    git("init", "-q", later);
    const cached = await (await offer(repoA)).json() as TrustedRepositoryOffer;
    assert.equal(cached.folder?.repoCount, 2, "the cached scan predates the clone");
    const fresh = await (await request(`/api/trust/repositories?path=${encodeURIComponent(repoA)}&fresh=1`, "GET")).json() as TrustedRepositoryOffer;
    assert.deepEqual(fresh.folder, { path: code, displayPath: "~/code", repoCount: 3 },
      "a fresh read waits for a scan that started after it, so the clone is counted");
  } finally {
    rmSync(later, { recursive: true, force: true });
  }
});

test("a fresh offer read whose new scan stalls reports the count unknown, not the held scan's", async (t) => {
  // Cached once, so there is a held scan the stalled walk could fall back to. Its count is
  // whatever the last scan saw, which earlier cases in this file may have moved.
  const before = await (await offer(repoA)).json() as TrustedRepositoryOffer;
  const held = before.folder?.repoCount;
  assert.equal(typeof held, "number");
  const fsPromises = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const realReaddir = fsPromises.readdir;
  let recover!: () => void;
  const recovered = new Promise<void>((resolve) => { recover = resolve; });
  t.mock.method(fsPromises, "readdir", async (...args: Parameters<typeof realReaddir>) => {
    if (String(args[0]) === code) await recovered;
    return await (realReaddir as (...a: unknown[]) => Promise<unknown>)(...args);
  });
  syncBuiltinESMExports();
  t.mock.method(console, "warn", () => {});
  try {
    const fresh = await (await request(`/api/trust/repositories?path=${encodeURIComponent(repoA)}&fresh=1`, "GET")).json() as TrustedRepositoryOffer;
    assert.deepEqual(fresh.folder, { path: code, displayPath: "~/code", repoCount: null },
      "the new scan did not finish, so the count it would confirm is unknown");
    const plain = await (await offer(repoA)).json() as TrustedRepositoryOffer;
    assert.equal(plain.folder?.repoCount, held, "a plain read still answers from the held scan, as before");
  } finally {
    recover();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
