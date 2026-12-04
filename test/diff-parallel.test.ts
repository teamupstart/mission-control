import assert from "node:assert/strict";
import childProcess, { execFileSync, type SpawnOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Transform } from "node:stream";
import test, { type TestContext } from "node:test";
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

function fixtureProcessStopped(pid: number): boolean {
  try {
    if (process.platform === "linux") {
      // An orphan can remain in /proc until PID 1 reaps it. It can no longer run.
      return /^State:\s+Z\b/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
    }
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH" || code === "ENOENT") return true;
    throw error;
  }
}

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
  const warnings = t.mock.method(console, "warn", () => {});
  const endings = leaderExits
    ? [`sleep 60 & echo $! > "${helperPid}"; exit 0`]
    : ["exit 2", `sleep 60 & echo $! > "${helperPid}"; wait`];
  for (const ending of endings) {
    warnings.mock.resetCalls();
    writeFileSync(wrapper, `#!/bin/sh
if [ "$3" = diff ] && [ "$4" != --numstat ]; then
  head -c 1500000 /dev/zero
  echo "helper diagnostic" >&2
  head -c 131072 /dev/zero | tr '\\000' x >&2
  ${ending}
fi
exec "${realGit}" "$@"
`, { mode: 0o755 });
    const started = performance.now();
    const result = await computeSessionDiff(root);
    if (leaderExits) {
      assert.ok(performance.now() - started >= 14_900, "an exit without pipe EOF must wait for the read timeout");
    }
    assert.equal(warnings.mock.callCount(), 1);
    const warning = String(warnings.mock.calls[0]!.arguments[0]);
    assert.match(warning, ending === "exit 2" ? /exited with code 2: helper diagnostic/ : /timed out after 15 s: helper diagnostic/);
    assert.ok(Buffer.byteLength(warning) <= Buffer.byteLength("[checkout diff] git diff ") + 4096);
    assert.equal(result.ok, false, ending);
    assert.equal(result.error, "could not read the diff", ending);
    assert.equal(result.patch, "", ending);
    assert.equal(result.truncated, false, ending);
  }
  const pid = Number(readFileSync(helperPid, "utf8").trim());
  assert.ok(Number.isInteger(pid) && pid > 1);
  const gone = await waitForWorkerObservation(() => fixtureProcessStopped(pid), 2000);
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

test("SIGTERM after a clipped Git patch prefix discards the patch and statistics", { timeout: 10_000 }, async (t) => {
  const root = realpathSync(tempDir("mission-diff-signal-"));
  const base = seedGitRepo(root, { branch: "main", files: { "tracked.txt": "old\n" } });
  writeFileSync(join(root, "tracked.txt"), "x".repeat(1_300_000) + "\n");
  const git = await stubGitCommands(t, root, `
if [ "$3" = diff ] && [ "$4" = "${base}" ]; then
  "$git" "$@" | head -c 1200001
  kill -TERM "$$"
fi`);

  const control = childProcess.spawnSync(git, ["-C", root, "diff", base], { maxBuffer: 2_000_000 });
  assert.equal(control.stdout.length, 1_200_001);
  assert.equal(control.signal, "SIGTERM");
  assert.equal(control.status, null);
  assert.equal(execFileSync(git, ["-C", root, "diff", "--numstat", base], { encoding: "utf8" }), "1\t1\ttracked.txt\n");

  const result = await computeSessionDiff(root, base);
  assert.equal(result.ok, false);
  assert.equal(result.error, "could not read the diff");
  assert.equal(result.patch, "");
  assert.equal(result.truncated, false);
  assert.deepEqual([result.filesChanged, result.insertions, result.deletions], [0, 0, 0]);
});

test("checkout discards statistics promptly when only the patch subprocess fails to launch", { timeout: 10_000 }, async (t) => {
  const root = realpathSync(tempDir("mission-diff-launch-failure-"));
  const base = seedGitRepo(root, { branch: "main", files: { "tracked.txt": "old\n" } });
  writeFileSync(join(root, "tracked.txt"), "new\n");
  const spawn = childProcess.spawn;
  const warnings = t.mock.method(console, "warn", () => {});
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
  assert.equal(warnings.mock.callCount(), 1);
  assert.match(String(warnings.mock.calls[0]!.arguments[0]), /could not run Git: .*ENOENT/);
  assert.equal(result.ok, false);
  assert.equal(result.error, "could not read the diff");
  assert.equal(result.patch, "");
  assert.equal(result.truncated, false);
  assert.deepEqual([result.filesChanged, result.insertions, result.deletions], [0, 0, 0]);
});

test("tracked numstat totals survive counts and tab delimiters delivered in separate stdout chunks", async (t) => {
  const root = realpathSync(tempDir("mission-split-numstat-"));
  seedGitRepo(root, { branch: "main", files: { "tracked.txt": "old\n".repeat(34) } });
  writeFileSync(join(root, "tracked.txt"), "new\n".repeat(12));
  const spawn = childProcess.spawn;
  const delivered: string[] = [];
  const splitStats = t.mock.method(childProcess, "spawn", (bin: string, args: string[], opts: SpawnOptions) => {
    const child = spawn(bin, args, opts);
    if (args[1] === root && args[2] === "diff" && args[3] === "--numstat") {
      // Split real Git output at the consumer's pipe, independent of OS write coalescing.
      child.stdout = child.stdout!.pipe(new Transform({
        transform(chunk: Buffer, _encoding, done) {
          for (let i = 0; i < chunk.length; i++) this.push(chunk.subarray(i, i + 1));
          done();
        },
      }));
      child.stdout.on("data", (chunk: Buffer) => delivered.push(chunk.toString()));
    }
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { splitStats.mock.restore(); syncBuiltinESMExports(); });

  const result = await computeSessionDiff(root);
  assert.deepEqual(delivered, Array.from("12\t34\ttracked.txt\n"));
  assert.equal(result.ok, true, result.error ?? "");
  assert.deepEqual([result.filesChanged, result.insertions, result.deletions], [1, 12, 34]);
});

test("checkout streams more than 8 MiB of numstat and untracked names and rejects late metadata failures", async (t) => {
  const root = realpathSync(tempDir("mission-large-diff-metadata-"));
  seedGitRepo(root, { branch: "main", files: { "tracked.txt": "before\n" } });
  writeFileSync(join(root, "tracked.txt"), "after\n");
  const realGit = await resolveBinPath("git");
  assert.ok(realGit);
  const wrapper = join(root, ".git", "metadata-git");
  const rows = 40_000;
  const suffix = "x".repeat(220);
  const names = Array.from({ length: rows }, (_, index) => `${index}-${suffix}`);
  for (const name of names.slice(0, 100)) writeFileSync(join(root, name), "included\n");
  const stats = names.map(name => `3\t2\t${name}\n`).join("") + "-\t-\tbinary\n";
  const others = names.join("\0") + "\0";
  assert.ok(stats.length > 8 * 1024 * 1024 && others.length > 8 * 1024 * 1024);
  writeFileSync(join(root, ".git", "numstat"), stats);
  writeFileSync(join(root, ".git", "others"), others);
  writeFileSync(wrapper, `#!/bin/sh
case "$3:$4" in
  diff:--numstat) stream=numstat ;;
  ls-files:--others) stream=others ;;
  *) exec "${realGit}" "$@" ;;
esac
cat "$2/.git/$stream" || exit 2
test ! -e "$2/.git/$stream.fail"
`, { mode: 0o755 });
  const previous = process.env.MISSION_GIT_BIN;
  t.after(() => {
    if (previous === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = previous;
  });
  process.env.MISSION_GIT_BIN = wrapper;
  const result = await computeSessionDiff(root);
  assert.equal(result.ok, true, result.error ?? "");
  assert.deepEqual([result.filesChanged, result.insertions, result.deletions], [rows + 101, rows * 3 + 100, rows * 2]);
  assert.deepEqual(parsePatch(result.patch).map(file => file.path), ["tracked.txt", ...names.slice(0, 100)]);
  assert.equal(result.truncated, true, "the patch fits, but untracked files were omitted");
  for (const [stream, error] of [["numstat", "could not read the diff stats"], ["others", "could not enumerate untracked files"]]) {
    const marker = join(root, ".git", stream + ".fail");
    writeFileSync(marker, "");
    const failed = await computeSessionDiff(root);
    assert.equal(failed.ok, false);
    assert.equal(failed.error, error);
    assert.equal(failed.patch, "");
    assert.deepEqual([failed.filesChanged, failed.insertions, failed.deletions], [0, 0, 0]);
    rmSync(marker);
  }
});

test("successful empty untracked output leaves tracked evidence intact", async (t) => {
  const root = realpathSync(tempDir("mission-diff-empty-success-"));
  seedGitRepo(root, { branch: "main", files: { "tracked": "old\n" } });
  writeFileSync(join(root, "tracked"), "new\n");
  const expected = await computeSessionDiff(root);
  assert.equal(expected.ok, true);
  assert.deepEqual([expected.filesChanged, expected.insertions, expected.deletions], [1, 1, 1]);
  writeFileSync(join(root, "untracked"), "ignored by fixture\n");
  const realGit = await resolveBinPath("git");
  assert.ok(realGit);
  const wrapper = join(root, ".git", "empty-git");
  writeFileSync(wrapper, `#!/bin/sh
case " $* " in *" --no-index "*) exit 0 ;; esac
exec "${realGit}" "$@"
`, { mode: 0o755 });
  const previous = process.env.MISSION_GIT_BIN;
  t.after(() => {
    if (previous === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = previous;
  });
  process.env.MISSION_GIT_BIN = wrapper;
  assert.deepEqual(await computeSessionDiff(root), expected);
});

for (const pipe of ["stdout", "stderr"] as const) test(`${pipe} error after patch bytes discards evidence and kills the producer`, { timeout: 10_000 }, async (t) => {
  const root = realpathSync(tempDir(`mission-diff-${pipe}-error-`));
  const base = seedGitRepo(root, { branch: "main", files: { "tracked": "old\n" } });
  writeFileSync(join(root, "tracked"), "new\n");
  const spawn = childProcess.spawn;
  const warnings = t.mock.method(console, "warn", () => {});
  let delivered = 0;
  let closed: Promise<NodeJS.Signals | null> | undefined;
  const fault = t.mock.method(childProcess, "spawn", (bin: string, args: string[], opts: SpawnOptions) => {
    if (args[1] !== root || args[2] !== "diff" || args[3] !== base) return spawn(bin, args, opts);
    const child = spawn(process.execPath, ["-e", 'process.stdout.write("partial patch"); setInterval(() => {}, 60000)'], opts);
    closed = new Promise(resolve => child.once("close", (_code, signal) => resolve(signal)));
    t.after(() => { child.kill("SIGKILL"); });
    child.stdout!.once("data", (chunk: Buffer) => {
      delivered += chunk.length;
      // Deliver data to the reader's listener before raising the separate pipe error.
      setImmediate(() => child[pipe]!.destroy(new Error("fixture pipe failure")));
    });
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { fault.mock.restore(); syncBuiltinESMExports(); });
  const result = await computeSessionDiff(root);
  assert.equal(delivered, Buffer.byteLength("partial patch"));
  assert.equal(result.error, "could not read the diff");
  assert.equal(result.ok, false);
  assert.equal(result.patch, "");
  assert.equal(result.truncated, false);
  assert.deepEqual([result.filesChanged, result.insertions, result.deletions], [0, 0, 0]);
  assert.equal(await closed, "SIGKILL");
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(warnings.mock.calls[0]!.arguments[0], `[checkout diff] git diff ${pipe} read failed: fixture pipe failure`);
});

function assertEnumerationError(result: Awaited<ReturnType<typeof computeSessionDiff>>) {
  assert.equal(result.ok, false);
  assert.equal(result.error, "could not enumerate untracked files");
  assert.equal(result.patch, "");
  assert.equal(result.truncated, false);
  assert.deepEqual([result.filesChanged, result.insertions, result.deletions], [0, 0, 0]);
}

async function stubGitCommands(t: TestContext, root: string, script: string) {
  const realGit = await resolveBinPath("git");
  assert.ok(realGit);
  const wrapper = join(root, ".git", "enumerate");
  writeFileSync(wrapper, `#!/bin/sh
git="${realGit}"
${script}
exec "$git" "$@"
`, { mode: 0o755 });
  const previous = process.env.MISSION_GIT_BIN;
  t.after(() => {
    if (previous === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = previous;
  });
  process.env.MISSION_GIT_BIN = wrapper;
  return wrapper;
}

test("untracked insertions use Git's unified patch with a configured external context diff", async () => {
  const root = realpathSync(tempDir("mission-untracked-external-"));
  seedGitRepo(root, { branch: "main" });
  const helper = ".git/context-diff";
  writeFileSync(join(root, helper), '#!/bin/sh\ndiff -c "$2" "$5"\ntest "$?" -le 1\n', { mode: 0o755 });
  execFileSync("git", ["-C", root, "config", "diff.external", helper]);
  writeFileSync(join(root, "new.txt"), "first\nsecond\n");
  const control = childProcess.spawnSync("git", ["-C", root, "diff", "--no-index", "--", "/dev/null", "new.txt"], { encoding: "utf8" });
  assert.equal(control.status, 1, control.stderr);
  assert.match(control.stdout, /\n\+ first\n\+ second\n$/);
  assert.doesNotMatch(control.stdout, /^@@/m);

  const result = await computeSessionDiff(root);
  assert.equal(result.ok, true, result.error ?? "");
  assert.deepEqual([result.filesChanged, result.insertions, result.deletions], [1, 2, 0]);
  assert.match(result.patch, /^@@ -0,0 \+1,2 @@\n\+first\n\+second\n$/m);
});

test("untracked insertions stay exact when Git uses a custom addition marker", async (t) => {
  const root = realpathSync(tempDir("mission-untracked-addition-marker-"));
  seedGitRepo(root, { branch: "main" });
  execFileSync("git", ["-C", root, "config", "diff.outputIndicatorNew", ">"]);
  const path = "new.txt";
  writeFileSync(join(root, path), "first\n\nlast\n");

  // Git 2.54 and 2.55 accept this config key but only apply the CLI option.
  // Supply it as the fixture default before the caller's diff options.
  const git = await stubGitCommands(t, root, `
if [ "$3:$4" = diff:--no-index ]; then
  repo=$2
  shift 3
  marker=$("$git" -C "$repo" config --get diff.outputIndicatorNew) || exit 2
  exec "$git" -C "$repo" diff "--output-indicator-new=$marker" "$@"
fi`);
  const control = childProcess.spawnSync(git, ["-C", root, "diff", "--no-index", "--", "/dev/null", path], { encoding: "utf8" });
  assert.equal(control.status, 1, control.stderr);
  assert.match(control.stdout, /\n>first\n>\n>last\n$/);

  const result = await computeSessionDiff(root);
  assert.equal(result.ok, true, result.error ?? "");
  assert.deepEqual([result.filesChanged, result.insertions, result.deletions], [1, 3, 0]);
  assert.match(result.patch, /\n\+first\n\+\n\+last\n$/);
  assert.equal(result.truncated, false);
});

test("unterminated untracked names fail at EOF before and after 100 paths or stop the producer on overflow", { timeout: 10_000 }, async (t) => {
  const root = realpathSync(tempDir("mission-untracked-record-"));
  seedGitRepo(root, { branch: "main", files: { "tracked": "old\n" } });
  writeFileSync(join(root, "tracked"), "new\n");
  writeFileSync(join(root, "complete"), "would be included\n");
  const pidFile = join(root, ".git", "producer.pid");
  await stubGitCommands(t, root, `
if [ "$3" = ls-files ]; then
  "$git" "$@" || exit 2
  if [ -f "$2/.git/oversized" ]; then
    echo $$ > "$2/.git/producer.pid"
    cat "$2/.git/oversized"
    exec sleep 60
  fi
  printf 'incomplete'
  exit 0
fi`);
  for (const oversized of [false, true]) {
    if (oversized) writeFileSync(join(root, ".git", "oversized"), Buffer.alloc(1024 * 1024, 0x61));
    assertEnumerationError(await computeSessionDiff(root));
  }
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(pid) && pid > 1);
  const gone = await waitForWorkerObservation(() => fixtureProcessStopped(pid), 2000);
  if (!gone) process.kill(pid, "SIGKILL");
  assert.ok(gone, "overflow must terminate the producer before the 15-second Git timeout");

  rmSync(join(root, ".git", "oversized"));
  for (let i = 1; i < 100; i++) writeFileSync(join(root, `complete-${i}`), "included\n");
  assertEnumerationError(await computeSessionDiff(root));
});

test("a raw 0xff untracked name cannot alias a valid replacement-character filename", async (t) => {
  const root = realpathSync(tempDir("mission-untracked-utf8-"));
  seedGitRepo(root, { branch: "main" });
  writeFileSync(join(root, "name-\uFFFD"), "one\ntwo\n");
  const valid = await computeSessionDiff(root);
  assert.equal(valid.ok, true, valid.error ?? "");
  assert.deepEqual([valid.filesChanged, valid.insertions, valid.deletions], [1, 2, 0]);

  if (process.platform === "linux") {
    const raw = Buffer.concat([Buffer.from(join(root, "name-")), Buffer.from([0xff])]);
    writeFileSync(raw, "different file\n");
    t.after(() => rmSync(raw));
  } else {
    // Supply the raw name at Git's output boundary on filesystems that require UTF-8.
    // The real ls-files output following it contains the valid replacement character.
    await stubGitCommands(t, root, `if [ "$3" = ls-files ]; then printf 'name-\\377\\000'; fi`);
  }
  assertEnumerationError(await computeSessionDiff(root));
});

test("untracked names of 65535 and 65536 bytes reach Git intact and 65537 bytes fail enumeration", async (t) => {
  const root = realpathSync(tempDir("mission-untracked-name-cutoff-"));
  seedGitRepo(root, { branch: "main" });
  const listing = join(root, ".git", "names");
  await stubGitCommands(t, root, `
case "$3:$4" in
  ls-files:--others) exec cat "$2/.git/names" ;;
  diff:--no-index)
    for path do :; done
    printf '+++ b/%s\\n@@ -0,0 +1 @@\\n+added\\n' "$path"
    exit 1 ;;
esac`);
  for (const length of [65_535, 65_536, 65_537]) {
    // Include a multibyte suffix so a character count cannot substitute for byte length.
    const name = "a".repeat(length - 3) + "\uFFFD";
    writeFileSync(listing, name + "\0");
    const result = await computeSessionDiff(root);
    if (length > 65_536) {
      assertEnumerationError(result);
    } else {
      assert.equal(result.ok, true, result.error ?? "");
      assert.equal(result.patch, `+++ b/${name}\n@@ -0,0 +1 @@\n+added\n`);
      assert.equal(result.truncated, false);
      assert.deepEqual([result.filesChanged, result.insertions, result.deletions], [1, 1, 0]);
    }
  }
});
