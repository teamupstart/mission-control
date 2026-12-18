// A repository already on this machine is offered instead of a duplicate, wherever it is indexed:
// folders named `<name>` or `<owner>-<name>` are checked first, then every other indexed checkout,
// so a checkout kept under a name of its own is still found. Origins are read afresh on every
// lookup, never cached: git's answer can change without the checkout's own config changing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `homedir()` reads HOME on every call, and `openDb` refuses a state home this
// file did not name.
const root = realpathSync(tempDir("mission-repo-clone-on-disk-"));
const home = join(root, "home");
mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.MISSION_HOME = join(root, "state");
for (const name of ["MISSION_WORKSPACE_DIRS", "MISSION_WORKSPACE_DIR", "FLEET_WORKSPACE_DIRS", "FLEET_WORKSPACE_DIR", "HARNESS_WORKSPACE_DIRS", "HARNESS_WORKSPACE_DIR"]) {
  delete process.env[name];
}

const { closeDb, openDb } = await import("../src/server/db.ts");
const { locateExecutableSync } = await import("../src/server/executables/locator.ts");
const { setRepoIndexConfig } = await import("../src/server/repo-index.ts");
const { invalidateReposCache, listRepos } = await import("../src/server/repos.ts");
const { findCheckoutOnDisk, judgeDestination, resolveRepoClone } = await import("../src/server/repo-clone/resolve.ts");
const { forgetRepoCloneViewer } = await import("../src/server/repo-clone/viewer.ts");

openDb();
const realGit = locateExecutableSync("git")?.path;
assert.ok(realGit, "these tests need a real git");
const originalGitOverride = process.env.MISSION_GIT_BIN;
after(() => {
  if (originalGitOverride === undefined) delete process.env.MISSION_GIT_BIN;
  else process.env.MISSION_GIT_BIN = originalGitOverride;
  closeDb();
});

// Every git the daemon starts goes through this wrapper, which logs the folder it ran in.
const gitLog = join(root, "git-calls.log");
const countingGit = join(root, "counting-git");
writeFileSync(countingGit, `#!/bin/sh\npwd >> "${gitLog}"\nexec "${realGit}" "$@"\n`);
chmodSync(countingGit, 0o755);
const originReads = (): string[] => readFileSync(gitLog, "utf8").split("\n").filter(Boolean);

function checkout(path: string, repository: string): string {
  mkdirSync(path, { recursive: true });
  execFileSync(realGit!, ["init", "-q", "-b", "main", path], { stdio: "pipe" });
  execFileSync(realGit!, ["-C", path, "remote", "add", "origin", `https://github.com/${repository}.git`], { stdio: "pipe" });
  return realpathSync(path);
}

const src = join(home, "src");
// A folder named for the repository that is a different one, a renamed checkout of ada/widgets,
// and a dozen unrelated checkouts, so the wider pass spans more than one batch.
const namedButOther = checkout(join(src, "widgets"), "acme/widgets");
const renamed = checkout(join(src, "my-project"), "ada/widgets");
const unrelated = Array.from({ length: 12 }, (_, index) => checkout(join(src, `unrelated-${index}`), `acme/tool-${index}`));
setRepoIndexConfig({ directories: [{ path: src }] });
invalidateReposCache();
assert.equal((await listRepos()).length, 14);

beforeEach(() => {
  writeFileSync(gitLog, "");
  process.env.MISSION_GIT_BIN = countingGit;
});

test("a checkout kept under a name of its own is found by its origin, not offered again", async () => {
  assert.deepEqual(await findCheckoutOnDisk("ada", "widgets"), { path: renamed });
});

test("a repository with no indexed checkout is still not found, after every checkout is read", async () => {
  assert.equal(await findCheckoutOnDisk("ada", "gadgets"), null);
  assert.equal(new Set(originReads()).size, 14);
});

test("a folder named for the repository is read first, and a match there ends the search", async () => {
  // Two checkouts of acme/tool-3: one under its own name, one under the usual `<name>` folder.
  const match = checkout(join(src, "tool-3"), "acme/tool-3");
  invalidateReposCache();
  process.env.MISSION_GIT_BIN = realGit;
  assert.ok((await listRepos({ fresh: true })).map((repo) => realpathSync(repo)).includes(match));
  process.env.MISSION_GIT_BIN = countingGit;
  writeFileSync(gitLog, "");
  assert.deepEqual(await findCheckoutOnDisk("acme", "tool-3"), { path: match });
  // Only the named folder was read: the wider pass never started, so unrelated-3 was not asked.
  assert.deepEqual(originReads().map((path) => realpathSync(path)), [match]);
  assert.ok(!originReads().map((path) => realpathSync(path)).includes(unrelated[3]!));
});

test("origins are read afresh on every lookup, so a remote changed since the last one is seen at once", async () => {
  assert.equal(await findCheckoutOnDisk("ada", "gadgets"), null);
  assert.ok(new Set(originReads()).size >= 14);
  // namedButOther becomes ada/gadgets; the very next lookup reads it again, and finds it.
  execFileSync(realGit!, ["-C", namedButOther, "remote", "set-url", "origin", "https://github.com/ada/gadgets.git"], { stdio: "pipe" });
  writeFileSync(gitLog, "");
  assert.deepEqual(await findCheckoutOnDisk("ada", "gadgets"), { path: namedButOther });
  assert.ok(originReads().map((path) => realpathSync(path)).includes(namedButOther));
});

test("an origin set in an included config file is seen as soon as that file changes, though .git/config itself does not", async () => {
  // The checkout's own config only includes another file, which is where its origin is set.
  const shared = join(root, "shared-remote.inc");
  writeFileSync(shared, "[remote \"origin\"]\n\turl = https://github.com/acme/elsewhere.git\n");
  const included = join(src, "via-include");
  mkdirSync(included, { recursive: true });
  execFileSync(realGit!, ["init", "-q", "-b", "main", included], { stdio: "pipe" });
  execFileSync(realGit!, ["-C", included, "config", "include.path", shared], { stdio: "pipe" });
  const real = realpathSync(included);
  process.env.MISSION_GIT_BIN = realGit;
  invalidateReposCache();
  assert.ok((await listRepos({ fresh: true })).map((repo) => realpathSync(repo)).includes(real));
  process.env.MISSION_GIT_BIN = countingGit;
  const config = join(included, ".git", "config");
  const configMtime = statSync(config).mtimeMs;

  assert.equal(await findCheckoutOnDisk("ada", "included"), null);
  // Only the included file changes: the checkout's .git/config is untouched.
  writeFileSync(shared, "[remote \"origin\"]\n\turl = https://github.com/ada/included.git\n");
  assert.equal(statSync(config).mtimeMs, configMtime);
  assert.deepEqual(await findCheckoutOnDisk("ada", "included"), { path: real });
});

/**
 * A git that fails, as a transient error does, the next `times` calls made in `target`, then
 * answers normally. Every other call goes straight to the real git.
 */
function flakyGit(target: string, times: number): string {
  const count = join(root, `flaky-left-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(count, String(times));
  const script = join(root, `flaky-git-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(script, [
    "#!/bin/sh",
    `if [ "$(pwd -P)" = "${target}" ]; then`,
    `  left=$(cat "${count}")`,
    "  if [ \"$left\" -gt 0 ]; then",
    `    expr "$left" - 1 > "${count}"`,
    "    echo 'fatal: transient failure (test)' >&2",
    "    exit 1",
    "  fi",
    "fi",
    `pwd >> "${gitLog}"`,
    `exec "${realGit}" "$@"`,
    "",
  ].join("\n"));
  chmodSync(script, 0o755);
  return script;
}

test("an origin read that fails once is tried again in the same lookup, and the checkout is found", async () => {
  process.env.MISSION_GIT_BIN = flakyGit(renamed, 1);
  assert.deepEqual(await findCheckoutOnDisk("ada", "widgets"), { path: renamed });
});

/** Index a new checkout of `repository` at `src/<folder>`, read with the real git. */
async function indexed(folder: string, repository: string): Promise<string> {
  const path = checkout(join(src, folder), repository);
  process.env.MISSION_GIT_BIN = realGit;
  invalidateReposCache();
  assert.ok((await listRepos({ fresh: true })).map((repo) => realpathSync(repo)).includes(path));
  process.env.MISSION_GIT_BIN = countingGit;
  return path;
}

test("a folder named for the repository that git never answers for is reported as unread, not as a miss, and the next lookup finds it", async () => {
  const sprocket = await indexed("sprocket", "ada/sprocket");
  process.env.MISSION_GIT_BIN = flakyGit(sprocket, 2);
  // Both tries fail: it is very likely this repository, so the lookup says it cannot tell, rather
  // than answering "not on this machine", which would offer a duplicate clone...
  assert.deepEqual(await findCheckoutOnDisk("ada", "sprocket"), { unread: [sprocket] });
  // ...and nothing about it was cached, so once git answers again it is found, not cloned twice.
  process.env.MISSION_GIT_BIN = countingGit;
  assert.deepEqual(await findCheckoutOnDisk("ada", "sprocket"), { path: sprocket });
});

test("an unreadable checkout under some other name is skipped, so one broken checkout never refuses every clone", async () => {
  // A checkout git refuses on every try, as it does one it finds of dubious ownership.
  process.env.MISSION_GIT_BIN = flakyGit(unrelated[0]!, 1000);
  assert.equal(await findCheckoutOnDisk("ada", "gadgets-not-here"), null);
  // The renamed checkout of ada/widgets unreadable too: it is skipped like any other, the cost of
  // not letting an unrelated broken checkout block every clone.
  process.env.MISSION_GIT_BIN = flakyGit(renamed, 2);
  assert.equal(await findCheckoutOnDisk("ada", "widgets"), null);
});

test("a destination whose origin git cannot read is never overwritten, and no owner-name folder is offered beside it", async () => {
  const clones = join(home, "clones-unread");
  const held = checkout(join(clones, "gizmo"), "ada/gizmo");
  process.env.MISSION_GIT_BIN = flakyGit(held, 2);
  const unread = await judgeDestination("ada", "gizmo", clones, "name");
  // It may well be this repository: refused, with no second clone offered.
  assert.equal(unread.collision, "other");
  assert.equal(unread.alternative, null);
  // Once git answers, it is the same repository, used rather than cloned.
  process.env.MISSION_GIT_BIN = countingGit;
  const read = await judgeDestination("ada", "gizmo", clones, "name");
  assert.equal(read.collision, "same-repository");
  assert.equal(read.path, held);
});

test("a destination that is a plain folder is a definite answer: refused, with the owner-name folder offered", async () => {
  const clones = join(home, "clones-plain");
  mkdirSync(join(clones, "gizmo"), { recursive: true });
  writeFileSync(join(clones, "gizmo", "notes.txt"), "mine");
  const destination = await judgeDestination("ada", "gizmo", clones, "name");
  assert.equal(destination.collision, "other");
  assert.equal(destination.alternative, join(clones, "ada-gizmo"));
});

test("a clone is refused, with origin-unread and Retry, while a folder named for the repository cannot be read, and only then", async () => {
  // The clone service's own fake gh: these repositories are readable, and the signed-in account is ada.
  const fakeGh = join(root, "gh");
  copyFileSync(new URL("./fixtures/fake-gh-clone.sh", import.meta.url), fakeGh);
  chmodSync(fakeGh, 0o755);
  const originalGh = process.env.MISSION_GH_BIN;
  Object.assign(process.env, { MISSION_GH_BIN: fakeGh, FAKE_GH_KNOWN: "ada/cog ada/gizmo", FAKE_GH_LOG: join(root, "gh.log") });
  forgetRepoCloneViewer();
  const clones = join(home, "clones-resolve");
  mkdirSync(clones, { recursive: true });
  try {
    const cog = await indexed("cog", "ada/cog");
    // The folder named cog cannot be read on either try: no destination is offered.
    process.env.MISSION_GIT_BIN = flakyGit(cog, 2);
    const refused = await resolveRepoClone({ repository: "ada/cog", directory: clones });
    assert.equal(refused.ok, false);
    assert.equal(refused.ok ? null : refused.error.code, "origin-unread");
    assert.equal(refused.ok ? null : refused.status, 503);
    assert.match(refused.ok ? "" : refused.error.message, /\/cog /);
    // Once git answers there, the same lookup finds the checkout instead of offering a clone.
    process.env.MISSION_GIT_BIN = countingGit;
    const resolved = await resolveRepoClone({ repository: "ada/cog", directory: clones });
    assert.ok(resolved.ok);
    assert.deepEqual(resolved.resolution.onDisk, { path: cog });
    // An unrelated checkout git refuses every time does not stop a clone of another repository.
    process.env.MISSION_GIT_BIN = flakyGit(unrelated[1]!, 1000);
    const fresh = await resolveRepoClone({ repository: "ada/gizmo", directory: clones });
    assert.ok(fresh.ok, fresh.ok ? "" : fresh.error.message);
    assert.equal(fresh.resolution.onDisk, null);
  } finally {
    if (originalGh === undefined) delete process.env.MISSION_GH_BIN;
    else process.env.MISSION_GH_BIN = originalGh;
  }
});

test("a checkout whose GitHub origin git rewrites with insteadOf is still that repository", async () => {
  // Fetches go to a local mirror, as `url.<mirror>.insteadOf` makes them; the configured origin is
  // still the GitHub repository, and that is what identifies the checkout.
  const mirrored = checkout(join(src, "mirrored-checkout"), "ada/mirrored");
  execFileSync(realGit!, ["-C", mirrored, "config", `url.${join(root, "mirror.git")}.insteadOf`, "https://github.com/ada/mirrored.git"], { stdio: "pipe" });
  assert.equal(execFileSync(realGit!, ["-C", mirrored, "remote", "get-url", "origin"], { encoding: "utf8" }).trim(), join(root, "mirror.git"));
  process.env.MISSION_GIT_BIN = realGit;
  invalidateReposCache();
  assert.ok((await listRepos({ fresh: true })).map((repo) => realpathSync(repo)).includes(mirrored));
  process.env.MISSION_GIT_BIN = countingGit;
  assert.deepEqual(await findCheckoutOnDisk("ada", "mirrored"), { path: mirrored });
});
