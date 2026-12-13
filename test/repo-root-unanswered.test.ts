import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// What is at stake: `POST /api/tasks` telling an operator their checkout is "not a git
// repository" when git simply did not answer. On a loaded machine the task seed's `rev-parse`
// was stopped at `run`'s 4s default and the route refused a real repository.

const home = realpathSync(tempDir("mission-repo-root-"));
process.env.HARNESS_HOME = join(home, "state");

const { resolveRepoPath, resolveRepoRoot, resolveTaskRepoRoot, REPO_ROOT_TIMEOUT_MS } = await import("../src/server/repos.ts");
const originalGitOverride = process.env.MISSION_GIT_BIN;

after(() => {
  if (originalGitOverride === undefined) delete process.env.MISSION_GIT_BIN;
  else process.env.MISSION_GIT_BIN = originalGitOverride;
  rmSync(home, { recursive: true, force: true });
});

function mkRepo(name: string): string {
  const repo = join(home, name);
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "file.txt"), "first\n");
  return realpathSync(repo);
}

/** Run `fn` with git replaced by a Node script whose body is `script`. */
async function withFakeGit<T>(name: string, script: string, fn: () => Promise<T>): Promise<T> {
  const bin = join(home, name, "git");
  mkdirSync(join(home, name), { recursive: true });
  writeFileSync(bin, `#!/usr/bin/env node\n${script}`);
  chmodSync(bin, 0o755);
  process.env.MISSION_GIT_BIN = bin;
  try {
    return await fn();
  } finally {
    if (originalGitOverride === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = originalGitOverride;
  }
}

test("a rev-parse that is stopped is reported as unanswered, not as 'not a git repository'", async () => {
  const repo = mkRepo("stopped");
  // Killed rather than left to time out: the same `outcomeUnknown` without spending the full
  // 15s budget, and the death an OOM killer or an operator's `pkill` produces.
  const dies = 'process.kill(process.pid, "SIGKILL");\n';
  const resolved = await withFakeGit("bin-dies", dies, () => resolveTaskRepoRoot(repo));
  assert.equal(resolved.ok, false);
  assert.ok(!resolved.ok);
  assert.doesNotMatch(resolved.error, /not a git repository/);
  assert.match(resolved.error, /could not tell whether .* is a git repository/);
  assert.match(resolved.error, /`git rev-parse --show-toplevel` was stopped/);
  assert.match(resolved.error, new RegExp(`allowed ${REPO_ROOT_TIMEOUT_MS / 1000}s`));
  // Callers that only want a root still get none: nothing was established.
  assert.equal(await withFakeGit("bin-dies", dies, () => resolveRepoRoot(repo)), null);
});

test("a bare-repository rev-parse that is stopped is also unanswered, and names that command", async () => {
  const repo = mkRepo("bare-stopped");
  // `--show-toplevel` answers "no" the way git does outside a work tree, so the probe moves on
  // to the bare-repository question, and that one is killed.
  const bareDies = [
    'if (process.argv.includes("--show-toplevel")) {',
    '  process.stderr.write("fatal: this operation must be run in a work tree\\n");',
    "  process.exit(128);",
    "}",
    'process.kill(process.pid, "SIGKILL");',
    "",
  ].join("\n");
  const resolved = await withFakeGit("bin-bare-dies", bareDies, () => resolveTaskRepoRoot(repo));
  assert.ok(!resolved.ok);
  assert.doesNotMatch(resolved.error, /not a git repository/);
  assert.match(resolved.error, /could not tell whether .* is a git repository/);
  assert.match(resolved.error, /`git rev-parse --is-bare-repository --absolute-git-dir` was stopped/);
  assert.equal(await withFakeGit("bin-bare-dies", bareDies, () => resolveRepoRoot(repo)), null);
});

test("a rev-parse slower than run's 4s default still resolves the repository", async () => {
  const repo = mkRepo("slow");
  // Answers as `rev-parse --show-toplevel` would, five seconds late.
  const slow = `setTimeout(() => process.stdout.write(${JSON.stringify(`${repo}\n`)}), 5_000);\n`;
  const resolved = await withFakeGit("bin-slow", slow, () => resolveTaskRepoRoot(repo));
  assert.deepEqual(resolved, { ok: true, repoRoot: repo });
});

test("a directory git answers 'no' for is still not a git repository", async () => {
  const plain = join(home, "plain");
  mkdirSync(plain, { recursive: true });
  assert.deepEqual(await resolveTaskRepoRoot(plain), {
    ok: false,
    error: `not a git repository: ${plain}`,
  });
});

/** A fake `git` that answers `--show-toplevel` with `repo`, and on its second call runs `second`. */
function secondCall(name: string, repo: string, second: string): string {
  const count = join(home, name, "calls");
  return [
    'const { existsSync, readFileSync, writeFileSync } = require("node:fs");',
    `const count = ${JSON.stringify(count)};`,
    'const calls = existsSync(count) ? Number(readFileSync(count, "utf8")) : 0;',
    "writeFileSync(count, String(calls + 1));",
    `const answer = () => process.stdout.write(${JSON.stringify(`${repo}\n`)});`,
    `if (calls >= 1) { ${second} } else answer();`,
    "",
  ].join("\n");
}

test("a subdirectory whose second rev-parse is stopped is not reported as the repository root", async () => {
  const repo = mkRepo("path-stopped");
  const sub = join(repo, "packages", "web");
  mkdirSync(sub, { recursive: true });
  const script = secondCall("bin-path-dies", repo, 'process.kill(process.pid, "SIGKILL");');
  assert.equal(await withFakeGit("bin-path-dies", script, () => resolveRepoPath(sub)), null);
});

test("a subdirectory whose second rev-parse is slower than run's 4s default keeps its subpath", async () => {
  const repo = mkRepo("path-slow");
  const sub = join(repo, "packages", "web");
  mkdirSync(sub, { recursive: true });
  const script = secondCall("bin-path-slow", repo, "setTimeout(answer, 5_000);");
  assert.deepEqual(await withFakeGit("bin-path-slow", script, () => resolveRepoPath(sub)), {
    repoRoot: repo,
    path: realpathSync(sub),
  });
});

test("a git that cannot start is unanswered, not 'not a git repository'", async () => {
  const repo = mkRepo("cannot-start");
  const previous = process.env.MISSION_GIT_BIN;
  process.env.MISSION_GIT_BIN = join(home, "no-such-git", "git");
  try {
    const resolved = await resolveTaskRepoRoot(repo);
    assert.ok(!resolved.ok);
    assert.equal(resolved.unanswered, true);
    assert.doesNotMatch(resolved.error, /not a git repository/);
    assert.match(resolved.error, /`git rev-parse --show-toplevel` could not start/);
    assert.equal(await resolveRepoRoot(repo), null);
  } finally {
    if (previous === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = previous;
  }
});

test("a subdirectory whose second rev-parse cannot start is not reported as the repository root", async () => {
  const repo = mkRepo("path-cannot-start");
  const sub = join(repo, "packages", "web");
  mkdirSync(sub, { recursive: true });
  // Answers the first probe, then removes itself, so the second one finds no git to start.
  const script = `process.stdout.write(${JSON.stringify(`${repo}\n`)});\nrequire("node:fs").unlinkSync(__filename);\n`;
  assert.equal(await withFakeGit("bin-path-vanishes", script, () => resolveRepoPath(sub)), null);
});
