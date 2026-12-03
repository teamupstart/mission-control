import assert from "node:assert/strict";
import childProcess, { execFileSync, type SpawnOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { computeSessionDiff } from "../src/server/diff.ts";
import { parsePatch } from "../src/web/lib/diff.ts";
import { resolveBinPath } from "../src/server/util/exec.ts";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { waitForWorkerObservation } from "./helpers/worker-observation.ts";
import { tempDir } from "./temp-root.mjs";

test("untracked diff reads overlap within a bound, preserve order, and fail closed", async (t) => {
  const root = realpathSync(tempDir("mission-diff-parallel-"));
  const previous = process.env.MISSION_GIT_BIN;
  t.after(() => {
    if (previous === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const realGit = await resolveBinPath("git");
  assert.ok(realGit);
  const git = (...args: string[]) => execFileSync(realGit, ["-C", root, ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(join(root, "tracked.txt"), "before\n");
  git("add", "tracked.txt");
  git("commit", "-qm", "base");
  writeFileSync(join(root, "tracked.txt"), "after\n");
  const paths = Array.from({ length: 19 }, (_, i) => `new-${String(i).padStart(2, "0")}.txt`);
  for (const path of paths) writeFileSync(join(root, path), `content for ${path}\n`);
  const expected = await computeSessionDiff(root);
  assert.equal(expected.ok, true);

  // Instrument the executable boundary, keeping real Git's output and exit semantics.
  // Deliberately finish the first file last; elapsed-time thresholds would flake on CI.
  const log = join(root, ".git", "reads.jsonl");
  const fail = join(root, ".git", "fail");
  const wrapper = join(root, ".git", "git-wrapper");
  writeFileSync(wrapper, `#!${process.execPath}
const { appendFileSync, existsSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const path = args.at(-1);
const untracked = args.includes('--no-index');
const record = (event) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ event, path }) + '\\n');
if (untracked) record('start');
setTimeout(() => {
  if (untracked && existsSync(${JSON.stringify(fail)}) && /new-0[01]/.test(path)) {
    record('end');
    process.exit(1); // A partial batch must never become a successful partial patch.
  }
  const result = spawnSync(${JSON.stringify(realGit)}, args, { encoding: 'utf8' });
  if (untracked) record('end');
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  process.exit(result.status ?? 2);
}, untracked && path === 'new-00.txt' ? 250 : 0);
`);
  chmodSync(wrapper, 0o755);
  process.env.MISSION_GIT_BIN = wrapper;
  const actual = await computeSessionDiff(root);
  assert.deepEqual(actual, expected, "parallel completion must retain the exact patch, stats and metadata");
  assert.deepEqual(parsePatch(actual.patch).map((file) => file.path), ["tracked.txt", ...paths]);
  const events = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { event: string; path: string });
  let active = 0;
  let peak = 0;
  for (const { event } of events) {
    active += event === "start" ? 1 : -1;
    peak = Math.max(peak, active);
  }
  assert.ok(peak > 1, "new-file reads must overlap instead of serializing the whole list");
  assert.ok(peak <= 8, `untracked reads must stay bounded, saw ${peak}`);
  assert.equal(active, 0);
  assert.notEqual(events.find((event) => event.event === "end")?.path, paths[0]);

  writeFileSync(fail, "fail the first two files\n");
  const failed = await computeSessionDiff(root);
  assert.equal(failed.ok, false);
  assert.equal(failed.patch, "");
  assert.equal(failed.filesChanged, 0);
  assert.equal(failed.error, "could not read untracked file new-00.txt", "report the first path in Git order, not the first process to fail");
});

for (const [name, leaderExits] of [
  ["late patch failure discards evidence and timeout kills the stalled Git helper", false],
  ["timeout discards the patch and kills the helper holding stdout after Git exits successfully", true],
] as const) test(name, { timeout: 35_000 }, async (t) => {
  const root = realpathSync(tempDir("mission-diff-late-failure-"));
  const realGit = await resolveBinPath("git");
  assert.ok(realGit);
  execFileSync(realGit, ["init", "-q", "-b", "main", root]);
  execFileSync(realGit, ["-C", root, "-c", "user.name=T", "-c", "user.email=t@test",
    "commit", "-qm", "base", "--allow-empty"]);
  const wrapper = join(root, ".git", "git-wrapper");
  const previous = process.env.MISSION_GIT_BIN;
  t.after(() => {
    if (previous === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = previous;
  });
  process.env.MISSION_GIT_BIN = wrapper;
  const helperPid = join(root, ".git", "helper.pid");
  const endings = leaderExits
    ? [`sleep 60 & echo $! > "${helperPid}"; exit 0`]
    : ["exit 2", `sleep 60 & echo $! > "${helperPid}"; wait`];
  for (const ending of endings) {
    writeFileSync(wrapper, `#!/bin/sh
if [ "$3" = diff ] && [ "$4" != --numstat ]; then
  head -c 1500000 /dev/zero
  ${ending}
fi
exec "${realGit}" "$@"
`, { mode: 0o755 });
    const started = performance.now();
    const result = await computeSessionDiff(root);
    if (leaderExits) {
      assert.ok(performance.now() - started >= 14_900, "an exit without pipe EOF must wait for the read timeout");
    }
    assert.equal(result.ok, false, ending);
    assert.equal(result.error, "could not read the diff", ending);
    assert.equal(result.patch, "", ending);
    assert.equal(result.truncated, false, ending);
  }
  const pid = Number(readFileSync(helperPid, "utf8").trim());
  assert.ok(Number.isInteger(pid) && pid > 1);
  const gone = await waitForWorkerObservation(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      return true;
    }
  }, 2000);
  if (!gone) process.kill(pid, "SIGKILL"); // Clean up the fixture even on regression.
  assert.ok(gone, "the stalled helper must exit with the timed-out patch producer");
});

test("clipped untracked statistics follow the emitted version through a rewrite and fail closed on producer error", async (t) => {
  const root = realpathSync(tempDir("mission-diff-rewrite-"));
  seedGitRepo(root, { branch: "main", files: { "tracked.txt": "old\n" } });
  const realGit = await resolveBinPath("git");
  assert.ok(realGit);
  const wrapper = join(root, ".git", "git-wrapper");
  // Rewrite after Git finishes emitting its patch but before the caller sees the
  // exit status. A separate stats read would now see the single replacement line.
  writeFileSync(wrapper, `#!/bin/sh
case " $* " in
  *" --no-index "*)
    "${realGit}" "$@"
    status=$?
    printf 'replacement\\n' > "$2/new.txt"
    if [ -e "$2/.git/fail" ]; then exit 2; fi
    exit "$status"
    ;;
esac
exec "${realGit}" "$@"
`, { mode: 0o755 });
  const previous = process.env.MISSION_GIT_BIN;
  t.after(() => {
    if (previous === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = previous;
  });
  process.env.MISSION_GIT_BIN = wrapper;
  for (const budgetSpent of [false, true]) {
    writeFileSync(join(root, "tracked.txt"), budgetSpent ? "x".repeat(1_200_000) + "\n" : "edit\n");
    writeFileSync(join(root, "new.txt"), "original\n".repeat(150_000));
    const diff = await computeSessionDiff(root);
    assert.equal(readFileSync(join(root, "new.txt"), "utf8"), "replacement\n");
    assert.equal(diff.ok, true, diff.error ?? "");
    assert.equal(diff.truncated, true);
    assert.deepEqual([diff.filesChanged, diff.insertions, diff.deletions], [2, 150_001, 1]);
    if (!budgetSpent) assert.match(diff.patch, /\+original\n/);
  }
  writeFileSync(join(root, "tracked.txt"), "edit\n");
  writeFileSync(join(root, "new.txt"), "original\n".repeat(150_000));
  writeFileSync(join(root, ".git", "fail"), "");
  const failed = await computeSessionDiff(root);
  assert.equal(failed.ok, false);
  assert.equal(failed.error, "could not read untracked file new.txt");
  assert.equal(failed.patch, "");
  assert.equal(failed.truncated, false);
  assert.deepEqual([failed.filesChanged, failed.insertions, failed.deletions], [0, 0, 0]);
});

test("untracked exit 1 with empty stdout discards the patch and all stats after the budget is exhausted", async (t) => {
  const root = realpathSync(tempDir("mission-diff-empty-exit-"));
  seedGitRepo(root, { branch: "main", files: { "tracked.txt": "old\n" } });
  writeFileSync(join(root, "tracked.txt"), "x".repeat(1_200_000) + "\n");
  writeFileSync(join(root, "new.txt"), "new\n");

  const realGit = await resolveBinPath("git");
  assert.ok(realGit);
  const wrapper = join(root, ".git", "git-wrapper");
  writeFileSync(wrapper, `#!/bin/sh
case " $* " in
  *" --no-index "*) exit 1 ;;
esac
exec "${realGit}" "$@"
`, { mode: 0o755 });
  const previous = process.env.MISSION_GIT_BIN;
  t.after(() => {
    if (previous === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = previous;
  });
  process.env.MISSION_GIT_BIN = wrapper;
  const result = await computeSessionDiff(root);
  assert.equal(result.ok, false);
  assert.equal(result.error, "could not read untracked file new.txt");
  assert.equal(result.patch, "");
  assert.equal(result.truncated, false);
  assert.deepEqual([result.filesChanged, result.insertions, result.deletions], [0, 0, 0]);
});

test("checkout discards statistics promptly when only the patch subprocess fails to launch", { timeout: 10_000 }, async (t) => {
  const root = realpathSync(tempDir("mission-diff-launch-failure-"));
  const base = seedGitRepo(root, { branch: "main", files: { "tracked.txt": "old\n" } });
  writeFileSync(join(root, "tracked.txt"), "new\n");
  const spawn = childProcess.spawn;
  let launchError: string | undefined;
  const fault = t.mock.method(childProcess, "spawn", (bin: string, args: string[], options: SpawnOptions) => {
    if (args[0] !== "-C" || args[1] !== root || args[2] !== "diff" || args[3] !== base) {
      return spawn(bin, args, options);
    }
    // Let Node emit the actual asynchronous ENOENT. All metadata and numstat reads use Git.
    const child = spawn(join(root, ".git", "missing-git"), args, options);
    child.once("error", (error: NodeJS.ErrnoException) => { launchError = error.code; });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { fault.mock.restore(); syncBuiltinESMExports(); });

  const result = await computeSessionDiff(root);
  assert.equal(launchError, "ENOENT");
  assert.equal(result.ok, false);
  assert.equal(result.error, "could not read the diff");
  assert.equal(result.patch, "");
  assert.equal(result.truncated, false);
  assert.deepEqual([result.filesChanged, result.insertions, result.deletions], [0, 0, 0]);
});
