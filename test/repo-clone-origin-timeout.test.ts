// The clone service's origin reads wait for a slow `git`. A read that runs out is taken as "not
// this repository", which would offer a second clone of a checkout already on disk, or call a
// folder that already holds the repository something else. The PR publication hook's 400 ms
// deadline (`checkoutGitHubOrigin`'s default) is too short for a cold `git` on a busy machine, so
// the resolver passes its own. Each test here makes every `git` take longer than 400 ms and far
// less than the resolver's wait, and first shows the default deadline does miss it, so the test
// fails if the resolver ever goes back to the default.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `homedir()` reads HOME on every call, and `openDb` refuses a state home this
// file did not name.
const root = realpathSync(tempDir("mission-repo-clone-origin-"));
const home = join(root, "home");
const state = join(root, "state");
mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.MISSION_HOME = state;
for (const name of ["MISSION_WORKSPACE_DIRS", "MISSION_WORKSPACE_DIR", "FLEET_WORKSPACE_DIRS", "FLEET_WORKSPACE_DIR", "HARNESS_WORKSPACE_DIRS", "HARNESS_WORKSPACE_DIR"]) {
  delete process.env[name];
}

const { closeDb, openDb } = await import("../src/server/db.ts");
const { locateExecutableSync } = await import("../src/server/executables/locator.ts");
const { setRepoIndexConfig } = await import("../src/server/repo-index.ts");
const { invalidateReposCache, listRepos } = await import("../src/server/repos.ts");
const { checkoutGitHubOrigin } = await import("../src/server/github/repository.ts");
const { findCheckoutOnDisk, judgeDestination } = await import("../src/server/repo-clone/resolve.ts");

openDb();

const realGit = locateExecutableSync("git")?.path;
assert.ok(realGit, "these tests need a real git");
const originalGitOverride = process.env.MISSION_GIT_BIN;
after(() => {
  if (originalGitOverride === undefined) delete process.env.MISSION_GIT_BIN;
  else process.env.MISSION_GIT_BIN = originalGitOverride;
  closeDb();
});

/** How long every `git` call takes here: past the 400 ms hook deadline, well inside the resolver's wait. */
const SLOW_MS = 1_200;

const slowGit = join(root, "slow-git");
writeFileSync(slowGit, `#!/bin/sh\nsleep ${SLOW_MS / 1000}\nexec "${realGit}" "$@"\n`);
chmodSync(slowGit, 0o755);

/** A checkout at `path` whose origin is `https://github.com/<repository>.git`. */
function checkout(path: string, repository: string): string {
  mkdirSync(path, { recursive: true });
  execFileSync(realGit!, ["init", "-q", "-b", "main", path], { stdio: "pipe" });
  execFileSync(realGit!, ["-C", path, "remote", "add", "origin", `https://github.com/${repository}.git`], { stdio: "pipe" });
  return realpathSync(path);
}

const src = join(home, "src");
const existing = checkout(join(src, "widgets"), "ada/widgets");
const clones = join(home, "clones");
const held = checkout(join(clones, "gadgets"), "ada/gadgets");

// The index sees `src` (so `existing` is an indexed checkout) and is read once with the real git.
setRepoIndexConfig({ directories: [{ path: src }] });
invalidateReposCache();
assert.deepEqual((await listRepos()).map((repo) => realpathSync(repo)), [existing]);

/** Run `body` with every `git` the daemon starts going through the slow wrapper. */
async function withSlowGit<T>(body: () => Promise<T>): Promise<T> {
  process.env.MISSION_GIT_BIN = slowGit;
  try {
    return await body();
  } finally {
    process.env.MISSION_GIT_BIN = realGit;
  }
}

test("the default hook deadline misses an origin read this slow, so the tests below are past the old boundary", async () => {
  const started = Date.now();
  const origin = await withSlowGit(() => checkoutGitHubOrigin(existing));
  assert.equal(origin, null);
  assert.ok(Date.now() - started < SLOW_MS, "the default 400 ms deadline gave up before git answered");
});

test("an indexed checkout whose git answers slowly is still found as already on disk, not offered again", async () => {
  const started = Date.now();
  const found = await withSlowGit(() => findCheckoutOnDisk("ada", "widgets"));
  assert.deepEqual(found, { path: existing });
  assert.ok(Date.now() - started >= SLOW_MS, "the answer came from the slow git, not a shortcut");
});

test("a destination that already holds the repository is judged the same repository when its git answers slowly", async () => {
  const destination = await withSlowGit(() => judgeDestination("ada", "gadgets", clones, "name"));
  assert.equal(destination.path, held);
  assert.equal(destination.collision, "same-repository");
  assert.equal(destination.alternative, null);
});

test("a destination holding another repository is still a collision when its git answers slowly", async () => {
  // gadgets' folder asked for as "widgets": it holds a different repository, so it stays refused.
  const other = checkout(join(clones, "widgets"), "ada/gadgets");
  const destination = await withSlowGit(() => judgeDestination("ada", "widgets", clones, "name"));
  assert.equal(destination.path, other);
  assert.equal(destination.collision, "other");
});
