import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { tempDir } from "./temp-root.mjs";
import { FIXTURE_GIT_ENV } from "./helpers/fixture-git-env.ts";

// The fixture git environment (test/helpers/fixture-git-env.ts) is what keeps a test's
// repositories its own. `git -C <dir>` does not override an exported GIT_DIR, GIT_WORK_TREE or
// GIT_INDEX_FILE, so a fixture that inherits them from a developer's shell or a hook would init
// and commit into the repository they name. This runs the shared fixture in a child that inherits
// all three, pointed at a sentinel repository, and requires the sentinel to come back unchanged.

const home = tempDir("mission-fixture-git-env-");
after(() => rmSync(home, { recursive: true, force: true }));

const HELPER = pathToFileURL(join(import.meta.dirname, "helpers", "fixture-git-env.ts")).href;

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { env: FIXTURE_GIT_ENV, stdio: "pipe" }).toString().trim();
}

/** Everything a stray init, add or commit would change in a repository. */
function snapshot(dir: string): { refs: string; status: string; index: string; config: string; head: string } {
  return {
    refs: git(dir, "for-each-ref", "--format=%(refname) %(objectname)"),
    status: git(dir, "status", "--porcelain=v1", "--untracked-files=all"),
    index: createHash("sha256").update(readFileSync(join(dir, ".git", "index"))).digest("hex"),
    config: readFileSync(join(dir, ".git", "config"), "utf8"),
    head: readFileSync(join(dir, ".git", "HEAD"), "utf8"),
  };
}

test("a fixture run with an inherited GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE leaves the repository they name unchanged", () => {
  const sentinel = join(home, "sentinel");
  mkdirSync(sentinel);
  execFileSync("git", ["init", "-q", "-b", "trunk", sentinel], { env: FIXTURE_GIT_ENV });
  writeFileSync(join(sentinel, "kept.txt"), "kept\n");
  git(sentinel, "add", "kept.txt");
  git(sentinel, "-c", "user.email=t@test", "-c", "user.name=t", "commit", "-q", "-m", "sentinel");
  writeFileSync(join(sentinel, "staged.txt"), "staged\n");
  git(sentinel, "add", "staged.txt");
  const before = snapshot(sentinel);

  const fixture = join(home, "fixture");
  mkdirSync(fixture);
  const poisoned = {
    ...FIXTURE_GIT_ENV,
    GIT_DIR: join(sentinel, ".git"),
    GIT_WORK_TREE: sentinel,
    GIT_INDEX_FILE: join(sentinel, ".git", "index"),
  };
  execFileSync(
    process.execPath,
    [
      "--import", "tsx",
      "--input-type=module",
      "-e", `const { initRepoNeedingSetup } = await import(${JSON.stringify(HELPER)}); initRepoNeedingSetup(process.argv[1]);`,
      fixture,
    ],
    { env: poisoned, stdio: "pipe" },
  );

  assert.deepEqual(snapshot(sentinel), before, "the sentinel's refs, index, status, config and HEAD are untouched");
  assert.equal(git(fixture, "rev-parse", "--abbrev-ref", "HEAD"), "main", "the fixture is its own repository on main");
  assert.equal(git(fixture, "log", "--format=%s"), "seed", "with exactly the fixture's one commit");
  assert.equal(git(fixture, "ls-tree", "--name-only", "HEAD"), "", "and no files, so it needs setup");
});
