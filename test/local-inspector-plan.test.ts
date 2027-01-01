// A submission may exist only as a synthetic commit. A complete plan must be reproducible
// from the sealed objects even when the checkout has moved on.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, copyFileSync, mkdirSync, renameSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fixture, signal } from "./helpers/repository-artifact-fixture.ts";
import { locateExecutable } from "../src/server/executables/locator.ts";
import { buildInspectorUnitPrompt, buildLocalReviewPrompt } from "../src/server/inspector/prompt.ts";
import { planLocalInspector } from "../src/server/workflows/local-inspector-plan.ts";
import { enumerate, nulRecords, openInventory, type Subject } from "../src/server/workflows/local-inspector-inventory.ts";
import { contentItem, serialCapacity } from "../src/server/workflows/local-inspector-assignment.ts";
import { indexEdits } from "../src/server/workflows/local-inspector-edits.ts";
import { repositoryGit, RepositoryGitOutputLimit, streamRepositoryGit } from "../src/server/workflows/persona-workload/git.ts";
import { resolveReviewComparison } from "../src/server/workflows/review-comparison.ts";

async function collect<T>(items: AsyncIterable<T>) {
  const result: T[] = [];
  for await (const item of items) result.push(item);
  return result;
}

type Options = Parameters<typeof planLocalInspector>[0];
type Repo = ReturnType<typeof fixture>;
const capacity = { window: 2_000_000, tools: 50000, reasoning: 20000, reply: 8000 };
const pipe = (f: Repo, data: string | Buffer, ...args: string[]) =>
  execFileSync("git", args, { cwd: f.checkout, input: data, encoding: "utf8" }).trim();
function baseCommit(f: Repo, files: Record<string, string> = {}) {
  const list = Object.entries(files).map(([name, text]) =>
    "100644 blob " + pipe(f, text, "hash-object", "-w", "--stdin") + "\t" + name + "\0");
  const tree = pipe(f, list.join(""), "mktree", "-z");
  return f.git("commit-tree", tree, "-m", "base");
}
async function capture(t: TestContext, f: Repo, base: string, synthetic = false, configuredBase?: string): Promise<Options> {
  if (!synthetic) f.git("add", "-A");
  const commit = f.git("commit-tree", f.git("write-tree"), "-p", base, "-m", "committed");
  f.git("update-ref", "HEAD", commit);
  const snap = await f.service.promote(await f.prepare(base), f.submission());
  f.activate(snap);
  const lease = await f.service.materialize(f.request(snap), signal);
  if (synthetic) f.git("add", "-A");
  const publicationTree = f.git("write-tree");
  const reviewedCommit = synthetic ? f.git("commit-tree", publicationTree, "-p", commit, "-m", "snapshot") : commit;
  const comparison = await resolveReviewComparison({ repoRoot: f.checkout, headSha: reviewedCommit, streamingInventory: true,
    stackBase: configuredBase ? undefined : async () => ({ branch: "stack", sha: base, repoRoot: f.checkout }) }, configuredBase ?? "other");
  assert.equal(comparison.baseRef, configuredBase ?? "refs/remotes/origin/stack");
  return { lease, submissionId: snap.submissionId, artifactDigest: snap.digest, comparison, reviewedCommit, publicationTree,
    snapshotCommit: synthetic ? execFileSync("git", ["cat-file", "commit", reviewedCommit], { cwd: f.checkout }) : undefined,
    goal: "Check deleted helpers and remaining callers", open: [], round: 1, model: "gpt-6.1-terra", signal, capacity };
}
async function plan(t: TestContext, input: Options) {
  const p = await planLocalInspector(input);
  assert.ok(p.kind !== "refused", JSON.stringify(p));
  t.after(p.close);
  return p;
}

async function referencePatch(f: Repo, input: Options) {
  const git = await locateExecutable("git");
  assert.ok(git);
  return repositoryGit(git.path, join(f.checkout, ".git"), ["diff", "--minimal", "--text", "--no-ext-diff", "--no-textconv",
    "--unified=" + (input.context ?? 3), "--inter-hunk-context=0", input.comparison.mergeBase!, input.reviewedCommit, "--"],
    signal, 5000, 2 << 20);
}

for (const empty of [true, false]) {
  test("configured base resolves " + (empty ? "distinct commits with identical trees" : "one changed path"), async t => {
    const f = fixture(t);
    const base = baseCommit(f, { "app.ts": "before\n" });
    const ref = "refs/heads/configured";
    f.git("update-ref", ref, base);
    f.write("app.ts", empty ? "before\n" : "after\n");
    const input = await capture(t, f, base, false, ref);
    assert.notEqual(input.reviewedCommit, base);
    assert.deepEqual(input.comparison, { baseRef: ref, baseTip: base, mergeBase: base,
      head: input.reviewedCommit, empty, error: null });
    const p = await plan(t, input);
    assert.equal(p.kind, "planned");
    assert.equal(p.count, empty ? 0 : 1);
    assert.equal(p.unitCount, empty ? 0 : 1);
    assert.deepEqual([...p.pages()].map(page => page.map(entry => entry.path)), empty ? [] : [["app.ts"]]);
    assert.equal((await collect(p.units())).length, p.unitCount);
  });
}

test("streaming comparison rejects a resolvable abbreviated stacked base despite a valid configured base", async t => {
  const f = fixture(t);
  const base = baseCommit(f, { "app.ts": "before\n" });
  const ref = "refs/heads/configured";
  f.git("update-ref", ref, base);
  f.write("app.ts", "after\n");
  const { reviewedCommit, comparison } = await capture(t, f, base, false, ref);
  assert.equal(comparison.error, null);
  assert.equal(comparison.mergeBase, base);
  const short = f.git("rev-parse", "--short=12", base);
  assert.ok(short.length < base.length);
  assert.equal(f.git("merge-base", short, reviewedCommit), base);
  const stacked = await resolveReviewComparison({
    repoRoot: f.checkout, headSha: reviewedCommit, streamingInventory: true,
    stackBase: async () => ({ branch: "stack", sha: short, repoRoot: f.checkout }),
  }, ref);
  assert.equal(stacked.baseRef, "refs/remotes/origin/stack");
  assert.equal(stacked.error, "Expected a full stacked base");
  assert.equal(stacked.mergeBase, null);
});

function gitOutput(chunks: Buffer[], stderr?: string, code = 0) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: Readable.from(chunks, { objectMode: true }),
    stderr: new PassThrough(), kill: () => false,
  });
  // A reader can reject a chunk before the readable end event.
  child.stdout.once("close", () => {
    child.stderr.end(stderr);
    child.emit("close", code);
  });
  return child;
}

// Let Git produce the real bytes in the planner's private wrapper. Replay just the
// selected output through pipes so a late failure can follow the final stdout byte
// deterministically, even when stderr would normally race process termination.
async function withGitFault(t: TestContext, input: Options, flag: "--raw" | "--patch" | "--numstat",
  change: (text: string) => { stdout: string; stderr?: string; code?: number }) {
  const spawn = childProcess.spawn;
  let completed = 0;
  const hook = t.mock.method(childProcess, "spawn", (command: string, args: string[], options: SpawnOptions) => {
    if (!args.includes(flag) || options.env?.GIT_OBJECT_DIRECTORY !== join(input.lease.objectDirectory, "objects"))
      return spawn(command, args, options);
    const text = execFileSync(command, args, { cwd: options.cwd, env: options.env, encoding: "utf8" });
    const output = change(text);
    const child = gitOutput([Buffer.from(output.stdout)], output.stderr, output.code);
    child.once("close", () => { completed++; });
    return child;
  });
  syncBuiltinESMExports();
  try {
    const result = await planLocalInspector(input);
    if (result.kind !== "refused") t.after(result.close);
    assert.equal(completed, 1, "the injected Git stream closed exactly once");
    return result;
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
}

for (const fault of ["nonzero exit after valid output", "stderr after valid output", "missing record on clean exit",
  "a wrong object ID with all paths present"]) {
  test("raw enumeration refuses " + fault + " without releasing a partial plan", async t => {
    const f = fixture(t);
    f.write("a", "first\n");
    f.write("b", "second\n");
    const input = await capture(t, f, baseCommit(f));
    const result = await withGitFault(t, input, "--raw", stdout => {
      const records = stdout.split("\0");
      assert.equal(records.length, 5);
      assert.deepEqual([records[1], records[3], records[4]], ["a", "b", ""]);
      if (fault === "a wrong object ID with all paths present") {
        // Substitute b's real blob ID for a's, keeping both paths, modes and statuses.
        const first = records[0]!.split(" "), second = records[2]!.split(" ");
        assert.notEqual(first[3], second[3]);
        first[3] = second[3]!;
        assert.deepEqual(first, second);
        records[0] = first.join(" ");
        return { stdout: records.join("\0") };
      }
      if (fault === "missing record on clean exit") return { stdout: records[0] + "\0a\0" };
      if (fault === "stderr after valid output") return { stdout, stderr: "fixture warning\n" };
      return { stdout, code: 1 };
    });
    assert.deepEqual(result, { kind: "refused", reason: "enumeration", entryId: undefined });
  });
}

test("Git stdout counts chunks cumulatively and withholds the first chunk exceeding the inclusive byte limit", async t => {
  const f = fixture(t);
  const git = await locateExecutable("git");
  assert.ok(git);
  const spawn = childProcess.spawn;
  const hook = t.mock.method(childProcess, "spawn", (command: string, args: string[], options: SpawnOptions) => {
    const target = command === "/usr/sbin/taskpolicy" && args[0] === "-b" && args[1] === "--" ? args[2] : command;
    if (target !== git.path || !args.includes("cat-file")) return spawn(command, args, options);
    const bytes = execFileSync(command, args, { cwd: options.cwd, env: options.env });
    // Preserve the three chunk boundaries regardless of OS pipe buffering.
    return gitOutput([bytes.subarray(0, 3), bytes.subarray(3, 6), bytes.subarray(6)]);
  });
  syncBuiltinESMExports();
  try {
    const limit = 8;
    for (const size of [limit - 1, limit, limit + 1]) {
      const text = "abcdefghi".slice(0, size);
      const id = pipe(f, text, "hash-object", "-w", "--stdin");
      const consumed: string[] = [];
      const read = streamRepositoryGit(git.path, join(f.checkout, ".git"), ["cat-file", "blob", id],
        signal, 5000, limit, chunk => consumed.push(chunk.toString()));
      if (size <= limit) {
        assert.equal(await read, undefined);
        assert.deepEqual(consumed, ["abc", "def", text.slice(6)]);
      } else {
        await assert.rejects(read, { name: "RangeError", message: "Inventory output limit" });
        assert.deepEqual(consumed, ["abc", "def"]);
      }
    }
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test("streaming Git preserves a launch error without pipes and waits for close", async t => {
  const f = fixture(t);
  const git = await locateExecutable("git");
  assert.ok(git);
  const failure = Object.assign(new Error("no file descriptors"), { code: "EMFILE" });
  let closed = false;
  const hook = t.mock.method(childProcess, "spawn", () => {
    const child = Object.assign(new EventEmitter(), { kill: () => false });
    process.nextTick(() => {
      child.emit("error", failure);
      setImmediate(() => {
        closed = true;
        child.emit("close", -1);
      });
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    const read = streamRepositoryGit(git.path, join(f.checkout, ".git"), ["version"], signal, 5000, 64,
      () => assert.fail("failed launch produced output"));
    await assert.rejects(read, error => error === failure);
    assert.ok(closed);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const [stop, response, expectedExit] of [
  ["caller cancellation", "23", "23"],
  ["timeout with a clean exit", "0", "0"],
  ["timeout with SIGTERM ignored", "ignore", "SIGKILL"],
] as const) {
  test("streaming Git waits for the child to stop after " + stop + " mid-read", async t => {
    const f = fixture(t);
    const git = await locateExecutable("git");
    assert.ok(git);
    const controller = new AbortController();
    const events: string[] = [];
    const spawn = childProcess.spawn;
    const hook = t.mock.method(childProcess, "spawn", (command: string, args: string[], options: SpawnOptions) => {
      const target = command === "/usr/sbin/taskpolicy" && args[0] === "-b" && args[1] === "--" ? args[2] : command;
      if (target !== git.path || !args.includes("cat-file")) return spawn(command, args, options);
      // EOF can precede exit. A stubborn child instead keeps the pipe open until forced to stop.
      const child = spawn(process.execPath, ["-e", `
        const fs = require("node:fs");
        process.on("SIGTERM", () => {
          if (process.argv[1] === "ignore") return;
          fs.closeSync(1);
          setTimeout(() => process.exit(Number(process.argv[1])), 100);
        });
        fs.writeSync(1, "ready");
        setTimeout(() => process.exit(42), 6000);
      `, response], options);
      child.once("close", (code, signal) => events.push("closed " + (code ?? signal)));
      return child;
    });
    syncBuiltinESMExports();
    try {
      const cancel = stop === "caller cancellation";
      const read = streamRepositoryGit(git.path, join(f.checkout, ".git"), ["cat-file", "blob", "HEAD"],
        controller.signal, cancel ? 10000 : 1500, 64, chunk => {
          events.push(chunk.toString());
          if (cancel) controller.abort();
        });
      if (cancel) await assert.rejects(read, error => error === controller.signal.reason);
      else await assert.rejects(read, { name: "TimeoutError" });
      assert.deepEqual(events, ["ready", "closed " + expectedExit]);
      assert.equal(controller.signal.aborted, cancel);
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test("edit indexing saves ranges to their original rows across gaps in scratch keys", async t => {
  const f = fixture(t);
  const base = baseCommit(f, { "a.ts": "one\n", "b.ts": "two\n" });
  f.write("a.ts", "first\n");
  f.write("b.ts", "second\n");
  const input = await capture(t, f, base);
  const store = openInventory(input);
  t.after(store.close);
  // Simulate nonconsecutive store-assigned keys without changing raw path order.
  store.db.exec(`CREATE TEMP TRIGGER sparse_keys AFTER INSERT ON inventory BEGIN
    UPDATE inventory SET n = NEW.n + 10 WHERE n = NEW.n;
  END`);
  await indexEdits(await enumerate(input, store), store, 3, signal);
  assert.deepEqual([...store.entries()].map(e => [e.path, e.ranges.map(r => [r.side, r.end])]), [
    ["a.ts", [["old", 4], ["new", 6]]],
    ["b.ts", [["old", 4], ["new", 7]]],
  ]);
});

test("aggregate patch proves a mode-only transition and refuses reversed or missing mode headers", async t => {
  const f = fixture(t);
  const base = baseCommit(f, { "script.sh": "echo ok\n" });
  f.write("script.sh", "echo ok\n");
  chmodSync(join(f.checkout, "script.sh"), 0o755);
  const input = await capture(t, f, base);
  const control = await plan(t, input);
  const [entry] = [...control.pages()].flat();
  assert.equal(entry!.oldId, entry!.newId);
  assert.deepEqual(entry!.ranges, []);
  const header = "diff --git a/script.sh b/script.sh\n";
  const modes = "old mode 100644\nnew mode 100755\n";
  const [unit] = await collect(control.units());
  assert.ok(unit!.prompt.includes(header + modes));
  assert.deepEqual(unit!.ids, [entry!.id]);
  for (const forged of ["old mode 100755\nnew mode 100644\n", ""]) {
    const result = await withGitFault(t, input, "--patch", patch => {
      assert.equal(patch, header + modes);
      return { stdout: header + forged };
    });
    assert.deepEqual(result, { kind: "refused", reason: "patch", entryId: entry!.id });
  }
});

test("aggregate patch binds file names, object IDs and modes to sealed entries before replay", async t => {
  const f = fixture(t, "sha256");
  const base = baseCommit(f, { "old.ts": "removed\n", "my file.ts": "before\n", "empty": "" });
  f.write("my file.ts", "after\n");
  chmodSync(join(f.checkout, "my file.ts"), 0o755);
  f.write("added.ts", "new\n");
  f.write("blank", "");
  const input = await capture(t, f, base);
  const control = await plan(t, input);
  assert.equal(control.kind, "planned");
  const entries = [...control.pages()].flat();
  const [unit] = await collect(control.units());
  assert.ok(unit!.prompt.includes("diff --git a/my file.ts b/my file.ts"));
  for (const [path, original, forged] of [
    ["my file.ts", "new mode 100755", "new mode 100644"],
    ["my file.ts", "--- a/my file.ts", "--- a/other.ts"],
    ["added.ts", "+++ b/added.ts", "+++ b/other.ts"],
    ["added.ts", "new file mode 100644", "new file mode 100755"],
    ["old.ts", "deleted file mode 100644", "deleted file mode 100755"],
    ["added.ts", "index 0000000", "index abcdef0"],
  ] as const) {
    const entry = entries.find(e => e.path === path)!;
    const result = await withGitFault(t, input, "--patch", patch => {
      const header = "diff --git a/" + path + " b/" + path + "\n";
      const start = patch.indexOf(header);
      assert.ok(start >= 0);
      const end = patch.indexOf("\ndiff --git ", start);
      const section = patch.slice(start, end < 0 ? undefined : end);
      assert.ok(section.includes(original));
      return { stdout: patch.replace(section, section.replace(original, forged)) };
    });
    assert.deepEqual(result, { kind: "refused", reason: "patch", entryId: entry.id });
  }
});

test("aggregate patch refuses a missing file section even when the remaining section is complete", async t => {
  const f = fixture(t);
  const base = baseCommit(f, { "a.ts": "old a\n", "b.ts": "old b\n" });
  f.write("a.ts", "new a\n");
  f.write("b.ts", "new b\n");
  const input = await capture(t, f, base);
  const control = await plan(t, input);
  assert.equal(control.kind, "planned");
  assert.equal(control.count, 2);
  assert.equal(control.unitCount, 1);
  const result = await withGitFault(t, input, "--patch", patch => {
    const headers = ["diff --git a/a.ts b/a.ts", "diff --git a/b.ts b/b.ts"];
    assert.deepEqual(patch.match(/^diff --git .*$/gm), headers);
    const first = patch.slice(0, patch.indexOf(headers[1]!));
    assert.ok(first.endsWith("\n-old a\n+new a\n"));
    return { stdout: first };
  });
  assert.deepEqual(result, { kind: "refused", reason: "patch", entryId: undefined });
});

// A plus sign selects per-blob Git rendering instead of the aggregate tree patch.
for (const path of ["app.ts", "app+file.ts"]) for (const added of [true, false]) {
  const renderer = path.includes("+") ? "per-file" : "aggregate";
  test(renderer + " patch replay refuses context hiding a final newline " + (added ? "addition" : "removal"), async t => {
    const f = fixture(t);
    const old = added ? "tail" : "tail\n";
    const next = added ? "tail\n" : "tail";
    const base = baseCommit(f, { [path]: old });
    f.write(path, next);
    const input = await capture(t, f, base);
    const control = await plan(t, input);
    const [entry] = [...control.pages()].flat();
    assert.deepEqual(entry!.ranges.map(r => [r.side, r.start, r.end]), [
      ["old", 0, old.length], ["new", 0, next.length],
    ]);
    const result = await withGitFault(t, input, "--patch", patch => {
      assert.equal(patch.startsWith("diff --git a/app.ts b/app.ts\n"), renderer === "aggregate");
      const marker = "\\ No newline at end of file\n";
      const edit = added ? "-tail\n" + marker + "+tail\n" : "-tail\n+tail\n" + marker;
      assert.ok(patch.endsWith("@@ -1 +1 @@\n" + edit));
      // Preserve the real file and hunk headers. Match only the new side's LF state.
      return { stdout: patch.replace(edit, " tail\n" + (added ? "" : marker)) };
    });
    assert.deepEqual(result, { kind: "refused", reason: "patch", entryId: entry!.id });
  });
}

test("patch replay refuses a byte-identical no-op hunk before or after a genuine edit", async t => {
  const f = fixture(t);
  const base = baseCommit(f, { "app.ts": "first\nkeep\nbefore\nkeep\nlast\n" });
  f.write("app.ts", "first\nkeep\nafter\nkeep\nlast\n");
  const input: Options = { ...await capture(t, f, base), context: 0 };
  const control = await plan(t, input);
  const [entry] = [...control.pages()].flat();
  assert.deepEqual(entry!.ranges.map(r => [r.side, r.line]), [["old", 3], ["new", 3]]);
  for (const before of [true, false]) {
    const result = await withGitFault(t, input, "--patch", patch => {
      // Git can append a function label to the real hunk header.
      const edit = "@@ -3 +3 @@";
      assert.ok(patch.includes(edit) && patch.endsWith("\n-before\n+after\n"));
      return { stdout: before
        ? patch.replace(edit, "@@ -1 +1 @@\n-first\n+first\n" + edit)
        : patch + "@@ -5 +5 @@\n-last\n+last\n" };
    });
    assert.deepEqual(result, { kind: "refused", reason: "patch", entryId: entry!.id });
  }
});

for (const [fault, forged] of [
  ["a redundant declaration edit after context", "-before\n+after\n keep\n-function stable() {}\n+function stable() {}\n"],
  ["an unchanged trailing line in a replacement", "-before\n-keep\n+after\n+keep\n function stable() {}\n"],
] as const) {
  test("patch replay refuses " + fault + " within a genuine hunk", async t => {
    const f = fixture(t);
    const unchanged = "keep\nfunction stable() {}\n";
    const base = baseCommit(f, { "app.ts": "before\n" + unchanged });
    f.write("app.ts", "after\n" + unchanged);
    const input = await capture(t, f, base);
    const control = await plan(t, input);
    const [entry] = [...control.pages()].flat();
    assert.deepEqual(entry!.ranges.map(r => [r.side, r.line, r.lines]), [["old", 1, 1], ["new", 1, 1]]);
    assert.deepEqual(entry!.removedDeclarations, []);
    const result = await withGitFault(t, input, "--patch", patch => {
      const body = "-before\n+after\n keep\n function stable() {}\n";
      assert.ok(patch.endsWith("@@ -1,3 +1,3 @@\n" + body));
      return { stdout: patch.replace(body, forged) };
    });
    assert.deepEqual(result, { kind: "refused", reason: "patch", entryId: entry!.id });
  });
}

test("patch replay refuses a redundant line split across adjacent hunks without context", async t => {
  const f = fixture(t);
  const base = baseCommit(f, { "app.ts": "before\nkeep\n" });
  f.write("app.ts", "after\nkeep\n");
  const input = await capture(t, f, base);
  const control = await plan(t, input);
  const [entry] = [...control.pages()].flat();
  assert.deepEqual(entry!.ranges.map(r => [r.side, r.line, r.lines]), [["old", 1, 1], ["new", 1, 1]]);
  const result = await withGitFault(t, input, "--patch", patch => {
    const edit = "@@ -1,2 +1,2 @@\n-before\n+after\n keep\n";
    assert.ok(patch.endsWith(edit));
    return { stdout: patch.replace(edit, "@@ -1,2 +1 @@\n-before\n-keep\n+after\n@@ -2,0 +2 @@\n+keep\n") };
  });
  assert.deepEqual(result, { kind: "refused", reason: "patch", entryId: entry!.id });
});

test("patch replay refuses redundant edits hidden by duplicate context lines", async t => {
  const f = fixture(t);
  const base = baseCommit(f, { "app.ts": "before\nkeep\nkeep\n" });
  f.write("app.ts", "after\nkeep\nkeep\n");
  const input = await capture(t, f, base);
  const control = await plan(t, input);
  const [entry] = [...control.pages()].flat();
  assert.deepEqual(entry!.ranges.map(r => [r.side, r.line, r.lines]), [["old", 1, 1], ["new", 1, 1]]);
  for (const context of [3, 0] as const) {
    const result = await withGitFault(t, { ...input, context }, "--patch", patch => {
      // Shift the matched copy of keep by one line, explicitly or in a skipped span.
      const edit = context ? "@@ -1,3 +1,3 @@\n-before\n+after\n keep\n keep\n" : "@@ -1 +1 @@\n-before\n+after\n";
      assert.ok(patch.endsWith(edit));
      const forged = context ? "@@ -1,3 +1,3 @@\n-before\n-keep\n+after\n keep\n+keep\n"
        : "@@ -1,2 +1 @@\n-before\n-keep\n+after\n@@ -3,0 +3 @@\n+keep\n";
      return { stdout: patch.replace(edit, forged) };
    });
    assert.deepEqual(result, { kind: "refused", reason: "patch", entryId: entry!.id });
  }
});

for (const [renderer, path] of [["aggregate", "app.ts"], ["per-file", "a+b.ts"]] as const) {
  test(renderer + " replay uses minimal alignment when Git's default diff overcounts repeated lines", async t => {
    const f = fixture(t);
    // Default Git can discard the isolated match among many copies of keep.
    const old = "left\n".repeat(32) + "keep\n" + "right\n".repeat(32) + "anchor\nend\n";
    const base = baseCommit(f, { [path]: old });
    f.write(path, "keep\n".repeat(64) + "anchor\nlast\n");
    const input = await capture(t, f, base);
    const counts = (...flags: string[]) => f.git("diff", "--numstat", ...flags, base, input.reviewedCommit, "--");
    assert.equal(counts(), "65\t66\t" + path);
    assert.equal(counts("--minimal"), "64\t65\t" + path);
    const p = await plan(t, input);
    assert.equal(p.kind, "planned");
    const [entry] = [...p.pages()].flat();
    const total = (side: "old" | "new") => entry!.ranges.reduce((sum, r) => sum + (r.side === side ? r.lines : 0), 0);
    assert.deepEqual([total("new"), total("old")], [64, 65]);
    const [unit] = await collect(p.units());
    assert.deepEqual(unit!.ranges, entry!.ranges);
  });
}

test("aggregate replay omits an unverified hunk label without changing coordinates or body bytes", async t => {
  const f = fixture(t);
  const prefix = "function original() {\n  one();\n  two();\n";
  const base = baseCommit(f, { "app.ts": prefix + "  before();\n}\n" });
  f.write("app.ts", prefix + "  after();\n}\n");
  const input: Options = { ...await capture(t, f, base), context: 0 };
  const control = await plan(t, input);
  const result = await withGitFault(t, input, "--patch", patch => {
    const header = "@@ -4 +4 @@ function original() {";
    assert.ok(patch.includes(header + "\n"));
    return { stdout: patch.replace(header, "@@ -4 +4 @@ function unrelated() {") };
  });
  assert.equal(result.kind, "planned");
  const [unit] = await collect(result.units());
  assert.ok(unit!.prompt.includes("@@ -4 +4 @@\n-  before();\n+  after();\n"));
  assert.ok(!unit!.prompt.includes("function unrelated"));
  assert.deepEqual([unit], await collect(control.units()));
});

test("per-file alignment binds minimal edit counts to both sealed SHA-256 blobs", async t => {
  const f = fixture(t, "sha256");
  const base = baseCommit(f, { "a+b.ts": "before\nkeep\nkeep\nlast\n" });
  f.write("a+b.ts", "after\nkeep\nkeep\nnew\nend\n");
  const input = await capture(t, f, base);
  const control = await plan(t, input);
  const [entry] = [...control.pages()].flat();
  assert.deepEqual(entry!.ranges.map(r => [r.side, r.line, r.lines]), [
    ["old", 1, 1], ["new", 1, 1], ["old", 4, 1], ["new", 4, 2],
  ]);
  const result = await withGitFault(t, input, "--numstat", stats => {
    assert.equal(stats, "3\t2\t\0" + entry!.oldId + "\0" + entry!.newId + "\0");
    return { stdout: stats.replace(entry!.newId, entry!.oldId) };
  });
  assert.deepEqual(result, { kind: "refused", reason: "patch", entryId: entry!.id });
});

test("patch replay allows a moved line across explicit context or a verified gap between hunks", async t => {
  const f = fixture(t);
  const base = baseCommit(f, { "app.ts": "moved\nfirst\nsecond\n" });
  f.write("app.ts", "first\nsecond\nmoved\n");
  const input = await capture(t, f, base);
  const control = await plan(t, input);
  const [entry] = [...control.pages()].flat();
  assert.deepEqual(entry!.ranges.map(r => [r.side, r.line, r.lines]), [["old", 1, 1], ["new", 3, 1]]);
  const [unit] = await collect(control.units());
  assert.ok(unit!.prompt.includes("-moved\n first\n second\n+moved\n"));
  const compact = await plan(t, { ...input, context: 0 });
  const [split] = await collect(compact.units());
  assert.equal(split!.prompt.match(/^@@ /gm)?.length, 2);
  assert.deepEqual(split!.ranges, unit!.ranges);
});

for (const fault of ["a forged removal", "a forged addition", "an omitted final hunk",
  "corrupted context", "a missing final-newline marker"]) {
  test("patch replay refuses " + fault + " against unchanged sealed blobs", async t => {
    const f = fixture(t);
    const middle = "keep\n".repeat(10);
    f.write("app.ts", "after\n" + middle + "new tail\n");
    const unterminated = fault === "a missing final-newline marker";
    const oldTail = unterminated ? "old tail" : "old tail\n";
    const input = await capture(t, f, baseCommit(f, { "app.ts": "before\n" + middle + oldTail }));
    const control = await plan(t, input);
    const [entry] = [...control.pages()].flat();
    assert.equal(entry!.path, "app.ts");
    const result = await withGitFault(t, input, "--patch", patch => {
      assert.equal(patch.match(/^@@ /gm)?.length, 2);
      assert.match(patch, /\n-before\n\+after\n/);
      if (unterminated) {
        const marker = "\\ No newline at end of file\n";
        assert.ok(patch.endsWith("-old tail\n" + marker + "+new tail\n"));
        return { stdout: patch.replace(marker, "") };
      }
      assert.match(patch, /\n-old tail\n\+new tail\n$/);
      if (fault === "corrupted context") {
        assert.match(patch, /\n keep\n/);
        return { stdout: patch.replace("\n keep\n", "\n nope\n") };
      }
      if (fault === "a forged removal") return { stdout: patch.replace("\n-before\n", "\n-forged\n") };
      if (fault === "a forged addition") return { stdout: patch.replace("\n+after\n", "\n+bogus\n") };
      // Leave the first hunk complete so only the unconsumed blob tails expose the omission.
      return { stdout: patch.slice(0, patch.lastIndexOf("\n@@ ") + 1) };
    });
    assert.deepEqual(result, { kind: "refused", reason: "patch", entryId: entry!.id });
    assert.equal((await plan(t, input)).root, control.root);
  });
}

test("the root and rendered units use the same prior findings across asynchronous planning", async t => {
  const f = fixture(t);
  f.write("app.ts", "added\n");
  const finding = { fingerprint: "prior", path: "app.ts", line: 1, severity: "major" as const,
    title: "Earlier finding", body: "Check the caller." };
  const input = { ...await capture(t, f, baseCommit(f)), open: [finding] };
  const baseline = await plan(t, input);
  const pending = plan(t, input);
  finding.body = "Updated during enumeration.";
  const result = await pending;
  assert.equal(result.root, baseline.root);
  const units = await collect(result.units());
  assert.ok(units[0]!.prompt.includes("Check the caller."));
  assert.ok(baseline.matchesPlan(units));
  assert.notEqual((await plan(t, input)).root, baseline.root);
});

test("a byte-eligible Git patch fits its exact prompt budget and repacks one token below it", async t => {
  const f = fixture(t);
  // Many small edits make the per-range framing larger than the compact Git patch.
  const source = (value: string) => Array.from({ length: 16 }, (_, i) => value + i + "\n  keep " + i + "\n").join("");
  const base = baseCommit(f, { "app.ts": source("old") });
  f.write("app.ts", source("après"));
  const input: Options = { ...await capture(t, f, base), context: 0, model: "unknown",
    open: [{ fingerprint: "prior", path: "app.ts", line: 1, severity: "major", title: "Earlier finding", body: "Check the caller." }] };
  // Budget the verified coordinates and edits without the fixture's optional oldN labels.
  const diff = (await referencePatch(f, input)).toString().replace(/ @@ old\d+\n/g, " @@\n");
  assert.ok(Buffer.byteLength(diff) < 400_000);
  const { prompt } = buildLocalReviewPrompt({ ...input, diff, changedPaths: ["app.ts"] });
  const reserved = capacity.tools + capacity.reasoning + capacity.reply;
  const window = Buffer.byteLength(prompt) + reserved;
  const exact = await plan(t, { ...input, capacity: { ...capacity, window } });
  assert.equal(exact.unitCount, 1);
  const [single] = await collect(exact.units());
  assert.equal(single!.prompt, prompt);
  assert.equal(single!.sizing.tokenBound + single!.sizing.reservedTokens, window);
  assert.equal(single!.ranges.length, 32);

  const limited = await plan(t, { ...input, capacity: { ...capacity, window: window - 1 } });
  const units = await collect(limited.units());
  assert.ok(units.length > 1);
  for (const unit of units) {
    assert.ok(Buffer.byteLength(unit.prompt) + reserved <= window - 1);
    assert.ok(unit.sizing.patchBytes <= 400_000);
    assert.ok(!unit.prompt.includes(diff));
  }
  assert.deepEqual(units.flatMap(u => u.ranges), single!.ranges);
});

test("unit replay stops at an unreadable later sealed blob without yielding its entry", async t => {
  const f = fixture(t);
  f.write("a.ts", "a".repeat(100_000));
  f.write("b.ts", "later\n");
  const input = await capture(t, f, baseCommit(f));
  const p = await plan(t, { ...input, capacity: undefined });
  const [first, later] = [...p.pages()].flat();
  const control = await collect(p.units());
  assert.ok(control.length > 1);
  assert.deepEqual(control[0]!.ids, [first!.id]);
  assert.ok(control.at(-1)!.ids.includes(later!.id));

  const replay = p.units();
  assert.deepEqual(await replay.next(), { done: false, value: control[0] });
  // Move only the fixture lease's loose object. The original checkout remains readable.
  const oid = later!.newId;
  const blob = join(input.lease.objectDirectory, "objects", oid.slice(0, 2), oid.slice(2));
  renameSync(blob, blob + ".held");
  try {
    const emitted: string[] = [];
    await assert.rejects(async () => {
      for await (const unit of replay) emitted.push(...unit.ids);
    }, { reason: "object", check: "object_missing", entryId: later!.id });
    assert.ok(!emitted.includes(later!.id));
  } finally {
    renameSync(blob + ".held", blob);
  }
  assert.deepEqual(await collect(p.units()), control);
});

async function smallSerialPlan(t: TestContext, f: Repo, base: string) {
  const input = await capture(t, f, base);
  // Keep the whole patch well below the byte budget so only the item counts can force a split.
  assert.ok(Buffer.byteLength(f.git("diff", "--unified=0", base, input.reviewedCommit)) < 10_000);
  const p = await plan(t, { ...input, serial: true, context: 0, capacity: undefined });
  const entries = [...p.pages()].flat();
  const units = await collect(p.units());
  assert.ok(p.matchesPlan(units));
  assert.deepEqual(units.flatMap(u => u.ranges), entries.flatMap(e => e.ranges));
  return { entries, units, assignmentFor: p.assignmentFor };
}

test("serial assignment counts cross-file hits beyond the first page of distinct terms and demotes saturated terms to advisory", async t => {
  const f = fixture(t);
  const base = baseCommit(f);
  f.write("caller.ts", "zzTarget();\n".repeat(49));
  for (let i = 0; i < 8; i++) {
    const names = Array.from({ length: 32 }, (_, j) => "const key" + String(32 * i + j).padStart(3, "0") + " = 1;\n");
    f.write("part" + i + ".ts", names.join(""));
  }
  f.write("source.ts", "export function zzTarget() {}\n");
  const input = await capture(t, f, base);
  const p = await plan(t, { ...input, serial: true, context: 0, capacity: undefined });
  const entries = [...p.pages()].flat();
  const source = entries.find(e => e.path === "source.ts")!;
  assert.equal(source.searchHits?.zzTarget, 50);
  const units = await collect(p.units());
  assert.ok(p.matchesPlan(units));
  const unit = units.find(u => u.ids.includes(source.id))!;
  const item = contentItem(unit, source);
  assert.ok(!item.searches.includes("zzTarget"));
  assert.deepEqual(item.advisorySearches, ["zzTarget"]);
  assert.ok(item.searches.includes("source"));
});

for (const count of [49, 50, 51]) {
  test(`serial assignment packs ${count} mandatory hits into ${count < 50 ? "one unit" : "two units"}`, async t => {
    const f = fixture(t);
    const base = baseCommit(f);
    for (const [prefix, size] of [["Left", 25], ["Right", count - 25]] as const) {
      // One match per declaration line, even when the name repeats on that line.
      const lines = Array.from({ length: size }, (_, i) => {
        const name = prefix + String(i).padStart(2, "0");
        return `export interface ${name} {} // ${name}\n`;
      });
      f.write(`module${prefix}.ts`, lines.join(""));
    }
    const { entries, units } = await smallSerialPlan(t, f, base);
    assert.deepEqual(units.flatMap(u => u.ids), entries.map(e => e.id));
    assert.deepEqual(units.map(unit => unit.ids.length), count < 50 ? [2] : [1, 1]);
    const searches = units.flatMap(u => u.ids.map(id => contentItem(u, entries.find(e => e.id === id)!).searches));
    assert.deepEqual(searches.map(s => s.length), [26, count - 24]);
  });
}

for (const calls of [128, 129]) {
  test(`serial assignment packs ${calls} required queries into ${calls === 128 ? "one unit" : "two units"}`, async t => {
    const f = fixture(t);
    const files: Record<string, string> = {};
    for (let i = 0; i < 4; i++) {
      // Each unit probes both briefs and both root guidance files. Each
      // retired file also needs one absence check and a module search.
      const declarations = i === 3 ? calls - 4 - 4 * 2 - 3 * 30 : 30;
      files[`retired${i}.ts`] = Array.from({ length: declarations }, (_, j) => `export interface Old${i}_${j} {}\n`).join("");
    }
    const { entries, units, assignmentFor } = await smallSerialPlan(t, f, baseCommit(f, files));
    assert.deepEqual(units.map(u => u.ids.length), calls === 128 ? [4] : [3, 1]);
    assert.deepEqual(units.flatMap(u => u.ids), entries.map(e => e.id));
    const counts = units.map(u => {
      const items = u.ids.map(id => contentItem(u, entries.find(e => e.id === id)!));
      const rendered = assignmentFor(u.prompt, units.length === 1 ? "single" : "content", items);
      assert.equal(rendered.gap, null);
      assert.equal(u.sizing.tokenBound, Buffer.byteLength(rendered.prompt));
      assert.equal(u.sizing.transportBytes, Buffer.byteLength(JSON.stringify({ prompt: rendered.prompt })));
      return items.reduce((n, item) => n + item.searches.length + 1, 4);
    });
    assert.deepEqual(counts, calls === 128 ? [128] : [100, 33]);
  });
}

test("serial assignment splits paths when the patch fits but the search terms overflow the prompt", async t => {
  const f = fixture(t);
  const files: Record<string, string> = {};
  for (const name of ["alpha", "beta"]) {
    files[name + ".ts"] = Array.from({ length: 30 }, (_, i) => `export interface ${name}${"x".repeat(90)}${i} {}\n`).join("");
  }
  const input = { ...await capture(t, f, baseCommit(f, files)), serial: true as const, context: 0 as const, capacity: undefined };
  const full = await plan(t, input);
  assert.equal(full.unitCount, 1);
  const [single] = await collect(full.units());
  const available = Buffer.byteLength(single!.prompt) + 1024;
  assert.ok(single!.sizing.tokenBound > available);
  const { tools, reasoning, reply } = serialCapacity();
  const bounded = await plan(t, { ...input, capacity: { window: available + tools + reasoning + reply } });
  const units = await collect(bounded.units());
  assert.ok(bounded.matchesPlan(units));
  assert.deepEqual(units.map(u => u.ids.length), [1, 1]);
  assert.deepEqual(units.flatMap(u => u.ranges), single!.ranges);
  assert.ok(units.every(u => u.sizing.tokenBound <= available));
});

test("serial split keeps the first UTF-8 boundary when only a three-byte character fits before ASCII", async t => {
  const f = fixture(t);
  f.write("a.txt", ""); // A separate first unit keeps both pieces in the content role.
  f.write("b.txt", "界a");
  const input = { ...await capture(t, f, baseCommit(f)), serial: true as const, context: 0 as const, capacity: undefined };
  const probe = await plan(t, input);
  const entry = [...probe.pages()].flat()[1]!;
  assert.equal(entry.path, "b.txt");
  const first = { ...entry.ranges[0]!, end: 3 };
  const item = contentItem({ root: probe.root, n: 2, ranges: [first] }, entry);
  const diff = `File "b.txt" ${entry.status} ${entry.oldMode} -> ${entry.newMode}\nnew line 1 bytes [0,3)\n界\n`;
  const frame = buildInspectorUnitPrompt({ goal: input.goal, open: input.open, round: input.round, changedPaths: ["b.txt"], diff });
  const bytes = probe.assignmentFor(frame, "content", [item]).sizing.tokenBound;
  const { tools, reasoning, reply } = serialCapacity();
  const window = bytes + tools + reasoning + reply;
  const bounded = await plan(t, { ...input, capacity: { window } });
  const units = await collect(bounded.units());
  assert.ok(bounded.matchesPlan(units));
  const pieces = units.filter(u => u.ids.includes(entry.id));
  assert.deepEqual(pieces.flatMap(u => u.ranges.map(r => [r.start, r.end])), [[0, 3], [3, 4]]);
  assert.equal(pieces[0]!.sizing.tokenBound, bytes);
  assert.ok(pieces[0]!.prompt.includes("\n界\n"));
  assert.ok(pieces[1]!.prompt.includes("\na\n"));
  const smaller = await planLocalInspector({ ...input, capacity: { window: window - 1 } });
  assert.equal(smaller.kind, "refused");
  assert.equal(smaller.reason, "unsplittable");
});

test("serial capacity overrides cannot shrink fixed tool, reasoning or reply reserves and long-context models scale up", async t => {
  const f = fixture(t);
  f.write("long.txt", "x".repeat(66_000));
  const input = { ...await capture(t, f, baseCommit(f)), serial: true as const };
  // Even an older caller supplying the standalone planner's reserves cannot
  // increase the admission budget independently of dispatch and validation.
  const legacy = { window: 128_000, tools: 1, reasoning: 1, reply: 1 };
  const ordinary = await plan(t, { ...input, model: "unknown", capacity: undefined });
  const bounded = await plan(t, { ...input, model: "unknown", capacity: legacy });
  assert.equal(bounded.root, ordinary.root);
  assert.equal(bounded.unitCount, 2);
  assert.equal(bounded.queryBytes, 24 * 1024);
  for await (const unit of bounded.units()) {
    assert.equal(unit.sizing.reservedTokens, 64_000);
    assert.ok(unit.sizing.tokenBound <= 64_000);
  }
  const longContext = await plan(t, { ...input, model: "claude-sonnet-5-5", capacity: undefined });
  assert.equal(longContext.unitCount, 1);
  assert.equal(longContext.queryBytes, 128 * 1024);
  const [single] = await collect(longContext.units());
  assert.ok(single!.sizing.tokenBound > 64_000 && single!.sizing.tokenBound <= 341_504);
});

test("serial assignment splits one long UTF-8 edit at the rendered byte limit", async t => {
  const f = fixture(t);
  const text = "界".repeat(24_000);
  f.write("large.txt", text);
  const input = { ...await capture(t, f, baseCommit(f)), serial: true as const, context: 0 as const, model: "unknown", capacity: undefined };
  const p = await plan(t, input);
  const [entry] = [...p.pages()].flat();
  const units = await collect(p.units());
  assert.ok(p.matchesPlan(units));
  assert.equal(units.length, 2);
  let start = 0;
  for (const u of units) {
    const item = contentItem(u, entry!);
    const rendered = p.assignmentFor(u.prompt, "content", [item]);
    assert.equal(rendered.gap, null);
    assert.equal(u.sizing.tokenBound, Buffer.byteLength(rendered.prompt));
    assert.ok(u.sizing.tokenBound <= 64_000);
    assert.equal(u.ranges.length, 1);
    const r = u.ranges[0]!;
    assert.equal(r.start, start);
    assert.equal(r.end % 3, 0);
    assert.equal(item.anchor.byte, start);
    assert.ok(rendered.prompt.includes(text.slice(start / 3, r.end / 3)));
    start = r.end;
  }
  assert.ok(units[0]!.sizing.tokenBound > 64_000 - 3);
  assert.equal(start, Buffer.byteLength(text));
});

for (const count of [7, 8, 9]) {
  test(`serial path limit packs ${count} paths in order into ${count <= 8 ? "one unit" : "8 + 1"}`, async t => {
    const f = fixture(t);
    const base = baseCommit(f);
    const paths = Array.from({ length: count }, (_, i) => `file-${i}.txt`);
    for (const path of paths) f.write(path, path + "\n");
    const { entries, units } = await smallSerialPlan(t, f, base);
    assert.deepEqual(entries.map(e => e.path), paths);
    assert.ok(entries.every(e => e.ranges.length === 1));
    assert.deepEqual(units.map(u => u.ids.length), count <= 8 ? [count] : [8, 1]);
    assert.deepEqual(units.flatMap(u => u.ids), entries.map(e => e.id));
  });
}

for (const count of [63, 64, 65]) {
  test(`serial range limit packs ${count} ranges in order into ${count <= 64 ? "one unit" : "64 + 1"}`, async t => {
    const f = fixture(t);
    const kept = Array.from({ length: count }, (_, i) => `keep ${i}\n`);
    const added = kept.map((_, i) => `insert ${i}\n`);
    const base = baseCommit(f, { "one.txt": kept.join("") });
    const next = kept.map((line, i) => added[i] + line).join("");
    f.write("one.txt", next);
    const { entries, units } = await smallSerialPlan(t, f, base);
    assert.equal(entries.length, 1);
    assert.ok(units.every(u => u.ids.length === 1 && u.ids[0] === entries[0]!.id));
    assert.deepEqual(units.map(u => u.ranges.length), count <= 64 ? [count] : [64, 1]);
    if (count > 64) {
      for (const unit of units) {
        const headers = unit.prompt.match(/^new line \d+ bytes \[\d+,\d+\)$/gm);
        assert.deepEqual(headers, unit.ranges.map(r => `new line ${r.line} bytes [${r.start},${r.end})`));
      }
    }
    assert.deepEqual(units.flatMap(u => u.ranges.map(r => next.slice(r.start, r.end))), added);
  });
}

test("Phase 5 shape: 67 paths, 25 deletions, 627 additions and 10937 removals with untracked and generated text", async t => {
  const f = fixture(t);
  const files: Record<string, string> = {};
  for (let i = 0; i < 25; i++) files["deleted" + i] = ("retired " + "a".repeat(66) + "\n").repeat(420);
  const generated = "x".repeat(128_529);
  const context = ("keep " + "k".repeat(350) + "\n").repeat(3);
  for (let i = 0; i < 41; i++) {
    files["code" + i] = context + "old\n".repeat(i ? 10 : 37) + context;
    f.write("code" + i, context + (i ? "new\n".repeat(14) : generated + "\n" + "new\n".repeat(18)) + context);
  }
  const base = baseCommit(f, files);
  f.git("add", "-A");
  f.write("untracked.ts", "untracked\n".repeat(48));
  const input = await capture(t, f, base, true);
  f.write("untracked.ts", "not submitted");
  const normal = await plan(t, input);
  const compact = await plan(t, { ...input, context: 0 });
  assert.equal(compact.kind, "planned");
  assert.equal(compact.count, 67);
  const rows = [...compact.pages()].flat();
  assert.equal(rows.filter(e => e.status === "D").length, 25);
  assert.deepEqual(rows, [...normal.pages()].flat());
  const sum = (side: string) => rows.flatMap(e => e.ranges).reduce((n, r) => n + (r.side === side ? r.lines : 0), 0);
  assert.equal(sum("old"), 10937);
  assert.equal(sum("new"), 627);
  assert.ok(rows.some(e => e.path === "untracked.ts"));
  assert.ok(normal.unitCount > 1);
  assert.equal(compact.unitCount, 1);
  const [unit] = await collect(compact.units());
  assert.ok(unit!.prompt.includes(generated));
  assert.ok(!unit!.prompt.includes("not submitted"));
  const low = await plan(t, { ...input, context: 0, model: "unknown" });
  assert.ok(low.unitCount >= 3);
  assert.deepEqual([...low.pages()].flat(), rows);
  for await (const u of low.units()) assert.ok(u.sizing.patchBytes <= 400_000);
  assert.equal((await plan(t, { ...input, context: 0 })).root, compact.root);
  const serial = await plan(t, { ...input, serial: true, context: 0, capacity: undefined });
  const units = await collect(serial.units());
  assert.ok(serial.matchesPlan(units));
  assert.ok(units.length > 4);
  assert.equal(new Set(units.flatMap(u => u.ids)).size, 67);
  assert.equal(units.flatMap(u => u.ranges).filter(r => r.side === "old").reduce((n, r) => n + r.lines, 0), 10937);
  assert.equal(units.flatMap(u => u.ranges).filter(r => r.side === "new").reduce((n, r) => n + r.lines, 0), 627);
});

test("raw identities, old and new coordinates, literal links, modes, forged headers and no newline", async t => {
  const f = fixture(t, "sha256");
  const base = baseCommit(f, { "old": "moved", "mode": "same", "link": "regular", file: "a\nb\nc\nd\ne\nf\ng\nh\ni", swap: "file" });
  f.write("new", "moved");
  f.write("mode", "same");
  chmodSync(join(f.checkout, "mode"), 0o755);
  symlinkSync("literal-target", join(f.checkout, "link"));
  f.write("file", "a\n@@ -1 +9 @@\ndiff --git a/f b/f\nc\nd\ne\nf\ng\nh\nlast");
  mkdirSync(join(f.checkout, "swap"));
  f.write("swap/child", "ok");
  const p = await plan(t, await capture(t, f, base));
  const entries = [...p.pages()].flat();
  assert.deepEqual(entries.map(e => [e.path, e.status]), [["file","M"],["link","T"],["mode","M"],["new","A"],["old","D"],["swap","D"],["swap/child","A"]]);
  assert.equal(entries[2]!.ranges.length, 0);
  assert.deepEqual(entries[0]!.ranges.map(r => r.line), [2,2,9,10]);
  const [u] = await collect(p.units());
  assert.match(u!.prompt, /literal-target/);
  assert.match(u!.prompt, /diff --git a\/f b\/f/);
  assert.match(u!.prompt, /100644 -> 100755/);
});

test("inventory names the refusing snapshot check without echoing inputs", async t => {
  const f = fixture(t);
  f.write("private-name.ts", "private-body\n");
  const input = await capture(t, f, baseCommit(f), true);
  const { lease, comparison } = input;
  const cases: [string, Partial<Subject>][] = [
    ["submission", { submissionId: "different" }],
    ["digest_format", { lease: { ...lease, identity: { ...lease.identity, digest: "short" } } }],
    // @ts-expect-error - a future policy version must also be rejected at runtime.
    ["policy_version", { lease: { ...lease, descriptor: { ...lease.descriptor, policyVersion: 2 } } }],
    ["missing_base", { comparison: { ...comparison, mergeBase: null } }],
    ["comparison_error", { comparison: { ...comparison, error: "private-body" } }],
    ["view_head", { lease: { ...lease, descriptor: { ...lease.descriptor, head: null } } }],
    ["base_tip", { comparison: { ...comparison, baseTip: null } }],
    ["tree_id", { publicationTree: "short" }],
    ["head_id", { reviewedCommit: "short", comparison: { ...comparison, head: "short" } }],
    ["base_id", { comparison: { ...comparison, mergeBase: "short" } }],
    ["view_head_id", { lease: { ...lease, descriptor: { ...lease.descriptor, head: "short" } } }],
    ["base_tip_id", { comparison: { ...comparison, baseTip: "short" } }],
    ["id_width", { comparison: { ...comparison, baseTip: "1".repeat(64) } }],
    ["artifact_digest", { artifactDigest: "different" }],
    ["view_digest", { lease: { ...lease, descriptor: { ...lease.descriptor, snapshotDigest: "different" } } }],
    ["comparison_head", { comparison: { ...comparison, head: lease.descriptor.head } }],
    ["merge_base", { comparison: { ...comparison, mergeBase: input.reviewedCommit } }],
    ["publication_tree", { publicationTree: comparison.mergeBase! }],
    ["commit_body", { snapshotCommit: undefined }],
    ["commit_size", { snapshotCommit: Buffer.alloc((1 << 20) + 1) }],
    ["commit_tree", { snapshotCommit: Buffer.from("private-body") }],
    ["comparison_empty", { comparison: { ...comparison, empty: true } }],
  ];
  for (const [check, fields] of cases) {
    assert.deepEqual(await planLocalInspector({ ...input, ...fields }),
      { kind: "refused", reason: "incompatible", check, entryId: undefined }, check);
  }
});

test("sealed object refusals distinguish blob_hash, object_missing and commit_missing", async t => {
  const f = fixture(t);
  const base = baseCommit(f, { "file.ts": "before\n" });
  f.write("file.ts", "after\n");
  const input = await capture(t, f, base);
  const store = openInventory(input);
  t.after(store.close);
  const source = await enumerate(input, store);
  const [pair] = [...source.pairs()];
  assert.ok(pair);
  const loose = (oid: string) => join(input.lease.objectDirectory, "objects", oid.slice(0, 2), oid.slice(2));
  const blob = loose(pair.newId);
  renameSync(blob, blob + ".held");
  try {
    await assert.rejects(indexEdits(source, store, 3, signal),
      { reason: "object", check: "object_missing", entryId: pair.id });
    // A valid loose blob under the wrong ID must reach hash verification, not fail decompression.
    copyFileSync(loose(pair.oldId), blob);
    await assert.rejects(indexEdits(source, store, 3, signal),
      { reason: "object", check: "blob_hash", entryId: pair.id });
  } finally {
    renameSync(blob + ".held", blob);
  }

  const commit = loose(base);
  renameSync(commit, commit + ".held");
  try {
    assert.deepEqual(await planLocalInspector(input),
      { kind: "refused", reason: "object", check: "commit_missing", entryId: undefined });
  } finally {
    renameSync(commit + ".held", commit);
  }
  assert.equal((await plan(t, input)).kind, "planned");
});

test("inventory distinguishes a malformed base tree ID from a malformed tree line", async t => {
  const f = fixture(t);
  const input = await capture(t, f, baseCommit(f), true);
  const store = openInventory(input);
  t.after(store.close);
  const tree = input.publicationTree;
  for (const [check, line] of [["base_tree_id", "tree short"], ["base_tree", "oops " + tree]]) {
    const read = async () => Buffer.from(line + "\n");
    await assert.rejects(enumerate(input, { ...store, read }), { reason: "incompatible", check });
  }
});

test("synthetic publication proof binds the commit hash and captured parent independently", async t => {
  const f = fixture(t);
  const base = baseCommit(f);
  f.write("untracked.ts", "published\n");
  const input = await capture(t, f, base, true);
  assert.equal((await plan(t, input)).kind, "planned");

  // Change only the message, leaving the tree and captured parent intact.
  const altered = Buffer.concat([input.snapshotCommit!, Buffer.from("different message\n")]);
  assert.notEqual(pipe(f, altered, "hash-object", "-t", "commit", "--stdin"), input.reviewedCommit);
  assert.deepEqual(await planLocalInspector({ ...input, snapshotCommit: altered }),
    { kind: "refused", reason: "object", check: "commit_hash", entryId: undefined });

  // Pin the new ID on both sides of the comparison so only the parent is wrong.
  assert.notEqual(base, input.lease.descriptor.head);
  const reviewedCommit = f.git("commit-tree", input.publicationTree, "-p", base, "-m", "snapshot");
  const snapshotCommit = execFileSync("git", ["cat-file", "commit", reviewedCommit], { cwd: f.checkout });
  assert.equal(pipe(f, snapshotCommit, "hash-object", "-t", "commit", "--stdin"), reviewedCommit);
  const comparison = { ...input.comparison, head: reviewedCommit };
  assert.deepEqual(await planLocalInspector({ ...input, reviewedCommit, snapshotCommit, comparison }),
    { kind: "refused", reason: "incompatible", check: "synthetic_parent", entryId: undefined });
});

test("serial CRLF anchors follow mixed line endings across the range split and replay", async t => {
  const f = fixture(t);
  f.git("config", "core.autocrlf", "input");
  const kept = Array.from({ length: 65 }, (_, i) => "keep " + i + "\n");
  const base = baseCommit(f, { "mixed.txt": kept.join("") });
  const raw = kept.map((line, i) => "insert " + i + (i % 2 ? "\r\n" : "\n") + line).join("");
  f.write("mixed.txt", raw);
  const input = await capture(t, f, base);
  const p = await plan(t, { ...input, serial: true, context: 0, capacity: undefined });
  const [entry] = [...p.pages()].flat();
  const units = await collect(p.units());
  assert.deepEqual(units.map(u => u.ranges.length), [64, 1]);
  assert.deepEqual(units.map(u => contentItem(u, entry!).anchor.byte), [0, raw.indexOf("insert 64")]);
  assert.equal(units[1]!.ranges[0]!.start, raw.replaceAll("\r\n", "\n").indexOf("insert 64"));
  assert.deepEqual(await collect(p.units()), units);
});

test("serial anchors refuse a sealed worktree difference that CRLF conversion cannot explain", async t => {
  const f = fixture(t);
  const base = baseCommit(f, { "only": "before\n" });
  f.write("only", "staged\n");
  f.git("add", "only");
  f.git("update-index", "--assume-unchanged", "only");
  f.write("only", "different\n");
  const input = await capture(t, f, base);
  assert.equal(input.publicationTree, input.lease.descriptor.worktreeDiffTree);
  assert.notEqual(input.publicationTree, input.lease.descriptor.worktreeTree);
  const result = await planLocalInspector({ ...input, serial: true });
  assert.equal(result.kind, "refused");
  assert.equal(result.reason, "incompatible");
  assert.equal(result.check, "blob_digest");
});

test("serial CRLF anchors distinguish missing worktree blobs from out-of-bounds offsets", async t => {
  const f = fixture(t);
  f.git("config", "core.autocrlf", "input");
  const base = baseCommit(f, { "only": "before\n" });
  f.write("only", "after\r\n");
  const input: Options = { ...await capture(t, f, base), serial: true, capacity: undefined };
  const { lease } = input;
  const p = await plan(t, input);
  const entries = [...p.pages()].flat();
  const [unit] = await collect(p.units());
  const entryId = entries[0]!.id;
  const missing = await planLocalInspector({ ...input,
    lease: { ...lease, descriptor: { ...lease.descriptor, worktree: [] } } });
  assert.deepEqual(missing, { kind: "refused", reason: "incompatible", check: "blob_missing", entryId });

  // The split must translate the new side's anchor against the sealed raw bytes.
  const ranges = unit!.ranges.map(range => range.side === "new" ? { ...range, start: range.end } : range);
  await assert.rejects(p.split({ ...unit!, ranges }, entries),
    { reason: "incompatible", check: "blob_offset", entryId });
});

test("stale comparison, missing synthetic proof, normalization mismatch, quota and cancellation fail closed", async t => {
  const f = fixture(t);
  const base = baseCommit(f);
  f.git("config", "core.autocrlf", "input");
  f.write("only", "a\r\n");
  const input = await capture(t, f, base, true);
  assert.notEqual(input.publicationTree, input.lease.descriptor.worktreeTree);
  assert.equal((await plan(t, input)).kind, "planned");
  for (const fields of [{ comparison: { ...input.comparison, mergeBase: input.reviewedCommit } }, { snapshotCommit: undefined },
    { publicationTree: input.lease.descriptor.worktreeTree }, { artifactDigest: "0".repeat(64) }]) {
    assert.equal((await planLocalInspector({ ...input, ...fields })).kind, "refused");
  }
  for (const [reason, fields] of [["deadline", { signal: AbortSignal.abort() }], ["deadline", { signal: AbortSignal.abort(null) }],
    ["capacity", { capacity: { ...capacity, window: 1 } }],
    ["quota", { goal: "x".repeat(2_000_001) }]] as const) {
    const result = await planLocalInspector({ ...input, ...fields });
    assert.equal(result.kind === "refused" && result.reason, reason);
  }
});

test("reviewer withholds changed secrets and ambiguous armour while reviewing safe edits next to unchanged fixtures", async t => {
  const f = fixture(t);
  const fixtureLine = 'const secret = "unchanged-fixture";\n';
  const base = baseCommit(f, { "test.ts": fixtureLine + "before();\n", "keys.ts": fixtureLine });
  f.write("test.ts", "inserted();\n" + fixtureLine + "after();\n");
  f.write("keys.ts", 'const secret = "different-fixture";\n');
  f.write("armour", "-----BEGIN PRIVATE KEY-----\nwithheld-value\n");
  f.write("binary", Buffer.from([0, 1]));
  f.write(".env.private", "withheld-body");
  const p = await plan(t, { ...await capture(t, f, base), serial: true, context: 0, capacity: undefined, reviewerEvidence: "" });
  const entries = [...p.pages()].flat();
  assert.equal(entries.filter(e => e.withheld === "body" && !e.ranges.length).length, 4);
  assert.equal(entries.find(e => e.path === "test.ts")?.withheld, "context");
  const units = await collect(p.units());
  assert.ok(p.matchesPlan(units));
  const prompt = units.map(u => u.prompt).join("");
  assert.match(prompt, /inserted\(\)/);
  assert.match(prompt, /after\(\)/);
  assert.doesNotMatch(prompt, /unchanged-fixture|different-fixture|PRIVATE KEY|withheld-value|withheld-body|\.env/);
});

test("reviewer avoids indivisible 27 module and 34 declaration hits and the declaration quota", async t => {
  const f = fixture(t);
  const callers = 'import "./layout";\n'.repeat(27) + "use(EDGE_MARGIN);\n".repeat(33);
  const base = baseCommit(f, { "callers.ts": callers });
  f.write("callers.ts", callers);
  f.write("layout.ts", "export const EDGE_MARGIN = 1;\n");
  f.write("types.ts", Array.from({ length: 40 }, (_, i) => "export interface Shape" + i + " {}\n").join(""));
  const p = await plan(t, { ...await capture(t, f, base), serial: true, context: 0, capacity: undefined, reviewerEvidence: "" });
  assert.equal(p.unitCount, 1);
  const [unit] = await collect(p.units());
  assert.match(unit!.prompt, /EDGE_MARGIN/);
  assert.match(unit!.prompt, /Shape39/);
  for (const entry of [...p.pages()].flat()) assert.deepEqual(contentItem(unit!, entry, true).searches, []);
});

test("reviewer partitions a 3.36 MB patch and accounts for every byte through the last edit", async t => {
  const f = fixture(t);
  const base = baseCommit(f);
  const text = "0123456789abcdef\n".repeat(198000) + "last-edit\n";
  f.write("generated.txt", text);
  const p = await plan(t, { ...await capture(t, f, base), serial: true, context: 0, capacity: undefined, reviewerEvidence: "" });
  const units = await collect(p.units());
  assert.ok(units.length > 1);
  assert.ok(p.matchesPlan(units));
  assert.equal(units.flatMap(u => u.ranges).reduce((sum, r) => sum + r.end - r.start, 0), text.length);
  assert.match(units.at(-1)!.prompt, /last-edit/);
});

test("opaque obligations for denied, tag-like, colliding, binary, invalid, split secret and LFS paths", async t => {
  const f = fixture(t);
  const base = baseCommit(f, { "Case": "earlier" });
  f.write("case", "later");
  f.write("<tag>", "markup");
  f.write(".env.private", "hidden");
  f.write("raw", Buffer.from([0xff]));
  f.write("bin", Buffer.from([0]));
  f.write("pointer", "version https://git-lfs.github.com/spec/v1\noid sha256:" + "1".repeat(64) + "\nsize 1\n");
  f.write("split", "a".repeat(399_992) + " ghp_" + "b".repeat(80));
  const input = await capture(t, f, base);
  const p = await plan(t, input);
  assert.equal(p.kind, "incomplete");
  const rows = [...p.pages()].flat();
  assert.equal(rows.length, 8);
  assert.equal(rows.filter(r => r.path === null && r.gap === "policy").length, 4);
  assert.doesNotMatch(JSON.stringify(rows), /\.env|hidden|<tag>|ghp_|[Cc]ase/);
  assert.deepEqual(rows.filter(e => e.path).map(e => e.gap).sort(), ["binary", "binary", "lfs", "redaction"]);
  assert.deepEqual(await collect(p.units()), []);
  assert.ok(!p.matchesPlan([]));
});

test("raw parser bounds partial records and refuses truncated streams", () => {
  const r = nulRecords(() => assert.fail());
  r.feed(Buffer.alloc(65536, 1));
  assert.throws(() => r.feed(Buffer.from("a")), /quota/);
  assert.throws(() => r.finish(), /enumeration/);
});

for (const [model, limit] of [["unknown", 400_000], ["gpt-6.1-terra", 1_000_000]] as const) {
  for (const delta of [-1, 0, 1]) {
    test("one-pass UTF-8 patch admission at " + (limit + delta) + " bytes for " + model, async t => {
      const f = fixture(t);
      const path = "bytes";
      const prefix = "diff --git a/bytes b/bytes\nnew file mode 100644\nindex 0000000..1234567\n--- /dev/null\n+++ b/bytes\n@@ -0,0 +1 @@\n+";
      const bytes = limit + delta - prefix.length - 1;
      f.write(path, "é".repeat(Math.floor(bytes / 2)) + "a".repeat(bytes % 2) + "\n");
      const input = await capture(t, f, baseCommit(f));
      const patch = await referencePatch(f, input);
      assert.equal(patch.length, limit + delta);
      const p = await plan(t, { ...input, model });
      const units = await collect(p.units());
      if (delta <= 0) {
        assert.equal(units.length, 1);
        assert.ok(units[0]!.prompt.includes(patch.toString()));
        assert.equal(units[0]!.sizing.patchBytes, limit + delta);
      } else {
        assert.ok(units[0]!.sizing.patchBytes <= 400_000);
        assert.ok(!units[0]!.prompt.includes(patch.toString()));
      }
    });
  }
}

test("packed prompt headers match the starting line and byte offsets of added and deleted pieces", async t => {
  const f = fixture(t);
  // Nine complete lines fit the 400,000-byte cap. The next piece starts on line 10.
  const rowBytes = 42_000;
  const text = (char: string) => (char.repeat(rowBytes - 1) + "\n").repeat(10);
  const base = baseCommit(f, { "deleted.ts": text("d") });
  f.write("added.ts", text("a"));
  const p = await plan(t, { ...await capture(t, f, base), model: "unknown" });
  const units = await collect(p.units());
  for (const side of ["new", "old"]) {
    const pieces = units.flatMap(u => u.ranges.filter(r => r.side === side));
    assert.deepEqual(pieces.map(r => [r.line, r.start, r.end]), [
      [1, 0, 9 * rowBytes], [10, 9 * rowBytes, 10 * rowBytes],
    ]);
  }
  for (const unit of units) {
    const headers = unit.prompt.match(/^(?:old|new) line \d+ bytes \[\d+,\d+\)$/gm);
    assert.deepEqual(headers, unit.ranges.map(r => r.side + " line " + r.line + " bytes [" + r.start + "," + r.end + ")"));
    assert.ok(unit.sizing.patchBytes <= 400_000);
  }
});

test("irreducible deletion: ordered UTF-8 slices, bounded framing with prior findings, and shuffled ownership", async t => {
  const f = fixture(t);
  const text = "🧩".repeat(300_000) + "tail without newline";
  const bytes = Buffer.from(text);
  const input = await capture(t, f, baseCommit(f, { "discard.ts": text }));
  const open = [{ fingerprint: "f", title: "prior", body: "b".repeat(5000), path: "prior.ts", line: 1, severity: "major" as const }];
  const p = await plan(t, { ...input, capacity: undefined, open });
  const units = await collect(p.units());
  assert.ok(units.length > 15);
  const oldRanges = [...p.pages()].flat().flatMap(entry => entry.ranges).filter(r => r.side === "old");
  const oldLines = oldRanges.reduce((total, r) => total + r.lines, 0);
  assert.equal(oldLines, 1);
  let start = 0, completed = 0;
  for (const u of units) {
    assert.equal(u.ranges.length, 1);
    const r = u.ranges[0]!;
    assert.equal(r.start, start);
    assert.equal(r.side, "old");
    assert.equal(r.line, 1);
    assert.equal(r.lines, u === units.at(-1) ? 1 : 0);
    completed += r.lines;
    assert.ok(u.prompt.includes(open[0]!.body));
    assert.ok(u.prompt.includes(bytes.toString("utf8", start, r.end)));
    assert.equal(u.sizing.promptChars, u.prompt.length);
    assert.ok(u.sizing.tokenBound + u.sizing.reservedTokens <= 128000);
    assert.ok(!u.prompt.includes("\uFFFD"));
    start = r.end;
  }
  assert.equal(start, bytes.length);
  assert.equal(completed, oldLines);
  // Reverse once so the mutated piece has a preceding range to overlap.
  const reversed = units.toReversed();
  assert.ok(p.matchesPlan(reversed));
  const [head, ...tail] = reversed;
  assert.ok(!p.matchesPlan(tail));
  assert.ok(!p.matchesPlan([head!, ...reversed]));
  assert.ok(!p.matchesPlan([{ ...head!, prompt: head!.prompt + " " }, ...tail]));
  const r = head!.ranges[0]!;
  for (const ranges of [[], [r, r], [{ ...r, start: r.start - 1 }], [{ ...r, end: r.end - 1 }]])
    assert.ok(!p.matchesPlan([{ ...head!, ranges }, ...tail]));
});

test("large raw listing exceeds both legacy buffers, preserves pages and keeps policy names opaque", async t => {
  const f = fixture(t);
  const blob = pipe(f, "denied", "hash-object", "-w", "--stdin");
  const count = 20_000;
  const names = Array.from({ length: count }, (_, i) => ".env-" + i + "-".repeat(210));
  assert.ok(names.join("\0").length > 4 << 20);
  const tree = pipe(f, names.map(n => "100644 blob " + blob + "\t" + n + "\0").join(""), "mktree", "-z");
  const input = await capture(t, f, f.git("commit-tree", tree, "-m", "many"));
  const before = process.resourceUsage().maxRSS;
  const p = await plan(t, input);
  let seen = 0;
  for (const page of p.pages()) {
    assert.ok(page.length > 0 && page.length <= 128 && page.every(e => e.path === null));
    seen += page.length;
  }
  assert.equal(seen, count);
  assert.equal(p.gaps, count);
  const growth = process.resourceUsage().maxRSS - before;
  t.diagnostic("20,000-path inventory peak RSS increase " + growth + " KiB over sealed fixture");
  assert.ok(growth < 192 * 1024);
});

test("binary-only submission and a gitlink without a nested repository cannot become empty text", async t => {
  for (const mode of ["binary", "gitlink"]) {
    await t.test(mode, async t => {
      const f = fixture(t);
      const base = baseCommit(f);
      if (mode === "binary") f.write("data", Buffer.from([0]));
      else {
        mkdirSync(join(f.checkout, "nested"));
        f.git("update-index", "--add", "--cacheinfo", "160000," + base + ",nested");
      }
      const p = await plan(t, await capture(t, f, base));
      assert.equal(p.kind, "incomplete");
      assert.equal([...p.pages()][0]![0]!.gap, mode);
      assert.equal(p.unitCount, 0);
    });
  }
});

for (const delta of [-1, 0, 1]) {
  const bytes = (4 << 20) + delta;
  test("paired source at " + bytes + " bytes uses " + (delta > 0 ? "full replacement extents" : "precise edits"), async t => {
    const f = fixture(t);
    const prefix = "shared\n", oldLine = "old\n", newLine = "n".repeat(3 + delta) + "\n";
    const suffix = "x".repeat((2 << 20) - prefix.length - oldLine.length - 1) + "\n";
    const old = prefix + oldLine + suffix, next = prefix + newLine + suffix;
    assert.equal(Buffer.byteLength(old) + Buffer.byteLength(next), bytes);
    // A plus sign selects the individual blob renderer even when the pair fits.
    const path = "pair+edit.ts";
    const base = baseCommit(f, { [path]: old });
    f.write(path, next);
    const p = await plan(t, { ...await capture(t, f, base), context: 0 });
    assert.equal(p.kind, "planned");
    const [entry] = [...p.pages()].flat();
    assert.equal(entry!.status, "M");
    assert.equal(entry!.replacement, delta > 0);
    assert.deepEqual(entry!.ranges.map(r => [r.side, r.start, r.end, r.line, r.lines]), delta > 0 ? [
      ["old", 0, old.length, 1, 3],
      ["new", 0, next.length, 1, 3],
    ] : [
      ["old", prefix.length, prefix.length + oldLine.length, 2, 1],
      ["new", prefix.length, prefix.length + newLine.length, 2, 1],
    ]);
  });
}

for (const path of ["many.ts", "many-α.ts"]) {
  const renderer = path === "many.ts" ? "aggregate" : "per-file";
  test(renderer + " zero-context patch over 12 MiB uses both sealed replacement extents", async t => {
    const f = fixture(t);
    const old = "keep\n".repeat(4097);
    const next = "insert\nkeep\n".repeat(4097);
    const base = baseCommit(f, { [path]: old });
    f.write(path, next);
    const input = { ...await capture(t, f, base), context: 0 as const };
    // Exercise the stream limit without making Git compute hundreds of thousands of hunks.
    const result = await withGitFault(t, input, "--patch", patch => {
      assert.equal(patch.startsWith("diff --git a/" + path + " "), renderer === "aggregate");
      assert.equal(patch.match(/^@@ /gm)?.length, 4097);
      return { stdout: patch.padEnd((12 << 20) + 1, "x") };
    });
    assert.equal(result.kind, "planned");
    const [entry] = [...result.pages()].flat();
    assert.equal(entry!.replacement, true);
    assert.deepEqual(entry!.ranges.map(r => [r.side, r.start, r.end]), [["old", 0, old.length], ["new", 0, next.length]]);
    const units = await collect(result.units());
    assert.ok(result.matchesPlan(units));
    assert.deepEqual(units.flatMap(u => u.ranges), entry!.ranges);
  });
}

test("aggregate overflow preserves precise edits for files whose own patches fit", async t => {
  const f = fixture(t);
  const base = baseCommit(f, { "a.ts": "old\nkeep\n", "b.ts": "old\nkeep\n" });
  f.write("a.ts", "first\nkeep\n");
  f.write("b.ts", "second\nkeep\n");
  const input = await capture(t, f, base);
  const store = openInventory(input);
  t.after(store.close);
  const source = await enumerate(input, store);
  const first = [...source.pairs()][0]!;
  const result = await indexEdits({ ...source, run: async (args, max, consume) => {
    if (args.includes(source.tree) || args.includes(first.newId)) throw new RepositoryGitOutputLimit();
    await source.run(args, max, consume);
  } }, store, 0, signal);
  assert.equal(result.patch, undefined);
  assert.deepEqual([...store.entries()].map(e => [e.path, e.replacement, e.ranges.map(r => r.end)]), [
    ["a.ts", true, [9, 11]],
    ["b.ts", false, [4, 7]],
  ]);
});

for (const count of [4096, 4097]) {
  test(count + " disjoint insertions yield " + (count === 4096 ? "precise ranges" : "full replacement extents"), async t => {
    const f = fixture(t);
    // Unique unchanged lines separate the runs, including context after the final insertion.
    const kept = Array.from({ length: count }, (_, i) => "keep " + i + "\n");
    const old = kept.join("");
    let next = "";
    const expected = kept.map((line, i) => {
      const start = next.length;
      next += "insert " + i + "\n";
      const end = next.length;
      next += line;
      return ["new", start, end, 2 * i + 1, 1];
    });
    assert.ok(old.length + next.length < 4 << 20);
    const base = baseCommit(f, { "many.ts": old });
    f.write("many.ts", next);
    const input = await capture(t, f, base);
    // With zero context the final run ends at patch EOF instead of a context row.
    for (const context of [3, 0] as const) {
      const p = await plan(t, { ...input, context });
      assert.equal(p.kind, "planned");
      const [entry] = [...p.pages()].flat();
      assert.equal(entry!.status, "M");
      assert.equal(entry!.replacement, count > 4096, "context " + context);
      assert.equal(entry!.ranges.length, count === 4096 ? count : 2);
      assert.deepEqual(entry!.ranges.map(r => [r.side, r.start, r.end, r.line, r.lines]), count === 4096 ? expected : [
        ["old", 0, old.length, 1, count],
        ["new", 0, next.length, 1, 2 * count],
      ]);
      if (count === 4097) {
        if (context === 3) await t.test("patch replay refuses a padded block at the replacement threshold", async t => {
          const result = await withGitFault(t, { ...input, context }, "--patch", patch => {
            const last = "+insert 4096\n keep 4096\n";
            assert.ok(patch.endsWith(last));
            return { stdout: patch.replace(last, "-keep 4096\n+insert 4096\n+keep 4096\n") };
          });
          assert.deepEqual(result, { kind: "refused", reason: "patch", entryId: entry!.id });
        });
        if (context === 0) await t.test("patch replay refuses a no-op hunk after replacement fallback", async t => {
          const result = await withGitFault(t, { ...input, context }, "--patch", patch => {
            assert.ok(patch.endsWith("\n+insert 4096\n"));
            // Zero context left the final unchanged line outside the last insertion.
            return { stdout: patch + "@@ -4097 +8194 @@\n-keep 4096\n+keep 4096\n" };
          });
          assert.deepEqual(result, { kind: "refused", reason: "patch", entryId: entry!.id });
        });
        await t.test("patch replay refuses a forged final insertion after fallback with context " + context, async t => {
          const result = await withGitFault(t, { ...input, context }, "--patch", patch => {
            assert.equal(patch.match(/^\+insert /gm)?.length, count);
            assert.ok(patch.endsWith("\n+insert 4096\n" + (context ? " keep 4096\n" : "")));
            return { stdout: patch.replace("\n+insert 4096\n", "\n+forged 4096\n") };
          });
          assert.deepEqual(result, { kind: "refused", reason: "patch", entryId: entry!.id });
        });
      }
    }
  });
}

for (const [oldCount, newCount] of [[31, 31], [32, 32], [32, 33], [33, 32]] as const) {
  const capped = oldCount > 32 || newCount > 32;
  const expected = capped ? "caps seeded declarations at 32 per side without quota refusal" : "requires one search per distinct name in each assignment";
  test(`serial planner with ${oldCount} old and ${newCount} new declarations ${expected}`, async t => {
    const f = fixture(t);
    const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => prefix + i);
    const removed = names("Removed", oldCount), added = names("Added", newCount);
    // Repeat a name after the 32nd distinct declaration using interface merging.
    const declarations = (ids: string[]) => ids.map(name => "export interface " + name + " {}\n").join("")
      + (ids.length === 32 ? "export interface " + ids[0] + " { extra: boolean }\n" : "");
    const base = baseCommit(f, { "api.ts": declarations(removed) });
    f.write("api.ts", declarations(added));
    const input = { ...await capture(t, f, base), serial: true as const };
    const p = await plan(t, input);
    const [entry] = [...p.pages()].flat();
    const offsets = entry!.removedDeclarations;
    const expectedOld = removed.slice(0, 32);
    const expectedNew = added.slice(0, 32);
    assert.deepEqual(offsets.map(seed => seed.name), oldCount === 32 ? [...expectedOld, expectedOld[0]] : expectedOld);
    if (oldCount === 32) assert.ok(offsets.at(-1)!.offset > offsets[0]!.offset);
    assert.deepEqual(entry!.addedDeclarations?.map(seed => seed.name), newCount === 32 ? [...expectedNew, expectedNew[0]] : expectedNew);
    if (newCount === 32) assert.ok(entry!.addedDeclarations!.at(-1)!.offset > entry!.addedDeclarations![0]!.offset);
    const searched = new Set<string>();
    const advisory = new Set<string>();
    const units = await collect(p.units());
    assert.ok(p.matchesPlan(units));
    for (const unit of units) {
      const item = contentItem(unit, entry!);
      const required = new Set(["api"]);
      for (const [side, start, end] of item.ranges) {
        const seeds = side === "old" ? offsets : entry!.addedDeclarations!;
        for (const { name, offset, nameEnd } of seeds) if (start < nameEnd! && offset < end) required.add(name);
      }
      assert.deepEqual(item.searches.sort(), [...required].sort());
      for (const name of item.searches) searched.add(name);
      for (const name of item.advisorySearches ?? []) advisory.add(name);
    }
    assert.deepEqual(searched, new Set(["api", ...expectedOld, ...expectedNew]));
    const expectedOverflow = new Set([
      ...(oldCount > 32 ? removed.slice(32) : []),
      ...(newCount > 32 ? added.slice(32) : []),
    ]);
    assert.deepEqual(advisory, expectedOverflow);
  });
}

test("serial planner ignores prose inside single-line generated strings, local bindings, and markdown docs", async t => {
  const f = fixture(t);
  const prose = "First-class emulator support. Only if you let it. Before you type anything, let it ask. ";
  const hugeLine = "export const COPILOT_DIGEST = " + JSON.stringify(prose + "a".repeat(132_000)) + ";\n";
  const base = baseCommit(f, {
    "knowledge.generated.ts": "export const COPILOT_DIGEST = " + JSON.stringify(prose + "b".repeat(132_000)) + ";\n",
    "feature-flags.ts": "export const FLAG_COUNT = 1;\n",
  });
  f.write("knowledge.generated.ts", hugeLine);
  // 80 indented local const/let bindings + 100 lines containing "it" + 40 top-level exports.
  const locals = Array.from({ length: 80 }, (_, i) => `  const localVar${i} = "with item ${i}";\n  let localMut${i} = ${i};\n`).join("");
  const exports = Array.from({ length: 40 }, (_, i) => `export interface FlagSpec${i} { id: string }\n`).join("");
  f.write("feature-flags.ts", `export function evaluateFlags() {\n${locals}  return 0;\n}\n${exports}`);
  f.write("guide.md", Array.from({ length: 60 }, (_, i) => `Let users type option${i} and class name${i} freely.\n`).join(""));
  const input = { ...await capture(t, f, base), serial: true as const, context: 0 as const, capacity: undefined };

  const sonnet = await plan(t, { ...input, model: "claude-sonnet-5-5" });
  const entries = [...sonnet.pages()].flat();
  const kg = entries.find(e => e.path === "knowledge.generated.ts")!;
  assert.deepEqual(kg.addedDeclarations?.map(d => d.name), ["COPILOT_DIGEST"]);
  assert.deepEqual(kg.removedDeclarations.map(d => d.name), ["COPILOT_DIGEST"]);
  const guide = entries.find(e => e.path === "guide.md")!;
  assert.deepEqual(guide.addedDeclarations ?? [], []);
  const flags = entries.find(e => e.path === "feature-flags.ts")!;
  assert.ok(flags.addedDeclarations!.every(d => !d.name.startsWith("local")));
  assert.equal(new Set(flags.addedDeclarations!.map(d => d.name)).size, 32);
  const units = await collect(sonnet.units());
  assert.ok(sonnet.matchesPlan(units));
  assert.equal(units.filter(u => u.ids.includes(kg.id)).length, 1,
    "1M-context serial capacity fits the 265 KB single-line diff in one unit");

  // Even on a small 128k-window model, the oversized single-line string splits cleanly without unsplittable/quota.
  const small = await plan(t, { ...input, model: "unknown" });
  const smallUnits = await collect(small.units());
  assert.ok(small.matchesPlan(smallUnits));
  assert.ok(smallUnits.filter(u => u.ids.includes(kg.id)).length > 1);
});

test("serial planner counts hits in unchanged worktree files and demotes high-fan-out symbols to advisory", async t => {
  const f = fixture(t);
  const base = baseCommit(f, {
    "unchanged-callers.ts": "sharedHelper();\n".repeat(60),
    "helpers.ts": "export function sharedHelper() { return 1; }\nexport function uniqueHelper() { return 1; }\n",
  });
  f.write("unchanged-callers.ts", "sharedHelper();\n".repeat(60));
  f.write("helpers.ts", "export function sharedHelper() { return 2; }\nexport function uniqueHelper() { return 2; }\n");
  const input = { ...await capture(t, f, base), serial: true as const, context: 0 as const, capacity: undefined };
  const p = await plan(t, input);
  const [entry] = [...p.pages()].flat();
  assert.equal(entry!.searchHits?.sharedHelper, 50);
  assert.equal(entry!.searchHits?.uniqueHelper, 1);
  const [unit] = await collect(p.units());
  const item = contentItem(unit!, entry!);
  assert.ok(item.searches.includes("uniqueHelper"));
  assert.ok(!item.searches.includes("sharedHelper"));
  assert.deepEqual(item.advisorySearches, ["sharedHelper"]);
});

test("serial planner masks nested templates and regex literals and stores __proto__/toString hits safely", async t => {
  const f = fixture(t);
  const base = baseCommit(f, {
    "callers.ts": "__proto__();\n".repeat(55) + "toString();\n".repeat(55),
    "nested.ts": "export const initial = 1;\n",
  });
  f.write("callers.ts", "__proto__();\n".repeat(55) + "toString();\n".repeat(55));
  f.write("nested.ts", [
    "export const tpl = `${cond ? `let fakeInInner = 1;` : `const fakeAlt = 2;`}`;",
    "export function afterNestedTemplate() { return 1; }",
    "const backtickRe = /`/g;",
    "const classRe = /[`/]/g;",
    "const ratio = of / `/`.length;",
    "const memberRatio = object.if(true) / `/`.length;",
    "if (ok) /`/.test('');",
    "export function afterRegexLiteral() { return backtickRe.test('') || classRe.test('') || ratio > 0 || memberRatio > 0; }",
    "export function __proto__() { return 0; }",
    "export function toString() { return ''; }",
    "",
  ].join("\n"));
  const input = { ...await capture(t, f, base), serial: true as const, context: 0 as const, capacity: undefined };
  const p = await plan(t, input);
  const [entry] = [...p.pages()].flat();
  assert.deepEqual(entry!.addedDeclarations?.map(d => d.name), [
    "tpl",
    "afterNestedTemplate",
    "backtickRe",
    "classRe",
    "ratio",
    "memberRatio",
    "afterRegexLiteral",
    "__proto__",
    "toString",
  ]);
  assert.equal(Object.hasOwn(entry!.searchHits!, "__proto__"), true);
  assert.equal(entry!.searchHits!["__proto__"], 50);
  assert.equal(entry!.searchHits!["toString"], 50);
  const [unit] = await collect(p.units());
  const item = contentItem(unit!, entry!);
  assert.ok(item.searches.includes("afterNestedTemplate"));
  assert.ok(item.searches.includes("afterRegexLiteral"));
  assert.ok(!item.searches.includes("__proto__"));
  assert.ok(!item.searches.includes("toString"));
  assert.ok(item.advisorySearches?.includes("__proto__"));
  assert.ok(item.advisorySearches?.includes("toString"));

  // >160 distinct declarations on one side caps mandatory (32) + advisory (128) and reports omittedDeclarations.
  const fMany = fixture(t);
  const baseMany = baseCommit(fMany, { "many-decls.ts": "export const start = 0;\n" });
  fMany.write("many-decls.ts", Array.from({ length: 165 }, (_, i) => `export interface Decl${i} {}\n`).join(""));
  const pMany = await plan(t, { ...await capture(t, fMany, baseMany), serial: true as const, context: 0 as const });
  const [manyEntry] = [...pMany.pages()].flat();
  assert.equal(manyEntry!.addedDeclarations?.length, 32);
  assert.equal(manyEntry!.overflowDeclarations?.length, 128);
  assert.equal(manyEntry!.omittedDeclarations, 5);
  const [manyUnit] = await collect(pMany.units());
  assert.equal(contentItem(manyUnit!, manyEntry!).omittedDeclarations, 5);
});

test("oversized replacement windows retain both byte streams and seed removed-helper checks against surviving callers", async t => {
  const f = fixture(t);
  const old = "export function removedHelper() {}\n" + "x".repeat(2_200_000);
  const next = "y".repeat(2_200_000);
  const caller = "removedHelper()\n";
  const base = baseCommit(f, { "lib.ts": old, "caller.ts": caller });
  f.write("lib.ts", next);
  f.write("caller.ts", caller);
  const input = await capture(t, f, base);
  const p = await plan(t, input);
  const [entry] = [...p.pages()].flat();
  assert.equal(entry!.replacement, true);
  assert.ok(entry!.checks.includes("surviving-callers"));
  assert.deepEqual(entry!.removedDeclarations, [{ name: "removedHelper", offset: 7 }]);
  const units = await collect(p.units());
  assert.ok(p.matchesPlan(units));
  assert.ok(!p.matchesPlan(units.map(u => ({ ...u, root: "stale" }))));
  for (const side of ["old", "new"] as const) {
    const original = side === "old" ? old : next;
    let cursor = 0;
    for (const u of units) for (const r of u.ranges) {
      if (r.side !== side) continue;
      assert.equal(cursor, r.start);
      assert.ok(u.prompt.includes(original.slice(cursor, r.end)));
      cursor = r.end;
    }
    assert.equal(cursor, original.length);
  }
});

test("unsplittable override remains distinct from stale emptiness proof", async t => {
  const f = fixture(t);
  f.write("x", "publish");
  const input = await capture(t, f, baseCommit(f));
  const prior = process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES;
  t.after(() => {
    if (prior === undefined) delete process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES;
    else process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = prior;
  });
  process.env.MISSION_INSPECTOR_MAX_DIFF_BYTES = "1";
  const small = await planLocalInspector(input);
  assert.equal(small.kind === "refused" && small.reason, "unsplittable");
  const mismatch = await planLocalInspector({ ...input, comparison: { ...input.comparison, empty: true } });
  assert.equal(mismatch.kind === "refused" && mismatch.reason, "incompatible");
});

test("non-UTF8 Git names stay opaque without dropping a second raw identity", async t => {
  const f = fixture(t);
  const blob = pipe(f, "protected", "hash-object", "-w", "--stdin");
  const fields = [0xff, 0xfe].map(b => Buffer.concat([Buffer.from("100644 blob " + blob + "\tbad"), Buffer.from([b, 0])]));
  const tree = pipe(f, Buffer.concat(fields), "mktree", "-z");
  const p = await plan(t, await capture(t, f, f.git("commit-tree", tree, "-m", "raw names")));
  const rows = [...p.pages()].flat();
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0]!.id, rows[1]!.id);
  assert.ok(rows.every(e => e.path === null && e.gap === "policy"));
});
