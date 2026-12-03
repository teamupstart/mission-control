// A clean Git status must not vouch for ignored source left in a reusable check slot.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, open, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { nativePlanFiles } from "../src/server/plans/native.ts";
import { gatedFs, NODE_REPOSITORY_FILES_FS, REPOSITORY_FILES_GATE } from "../src/server/shaping/builtin/repository-files.ts";
import {
  inspectPooledCheckInputs,
  nodePackageLocation,
  SHIPPED_NODE_PACKAGE_GO,
  type ShippedNodePackageGo,
} from "../src/server/worktrees/check-inputs.ts";
import { gitIn, mkOriginAndClone } from "./helpers/git-fixture.ts";
import { deferred } from "./helpers/deferred.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { stallCheckWalk, stalledCheckWalkUrl } from "./helpers/stalled-check-walk.ts";

ensureNativeStateLockAddon();

function fixture(t: TestContext) {
  const repo = mkOriginAndClone("mission-check-inputs-");
  t.after(() => rmSync(repo.root, { recursive: true, force: true }));
  writeFileSync(join(repo.clone, ".gitignore"), ".local/\n.pipeline/\ndeps/\nnode_modules/\n*.go\n");
  gitIn(repo.clone, "add", ".gitignore");
  gitIn(repo.clone, "commit", "-qm", "ignore fixtures");
  return repo.clone;
}

test("tracked Go and ignored non-source caches do not contaminate a check", async (t) => {
  const path = fixture(t);
  writeFileSync(join(path, "main.go"), "package main\n");
  gitIn(path, "add", "-f", "main.go");
  gitIn(path, "commit", "-qm", "tracked Go");
  mkdirSync(join(path, "deps"));
  writeFileSync(join(path, "deps/cache"), "warm");
  assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
  assert.equal(readFileSync(join(path, "deps/cache"), "utf8"), "warm");
});

function nestedRepository(path: string): string {
  const nested = join(path, "deps", "Checkout");
  mkdirSync(nested, { recursive: true });
  gitIn(nested, "init", "-q");
  return nested;
}

test("an ignored nested repository without Go source passes", async (t) => {
  const path = fixture(t);
  const nested = nestedRepository(path);
  writeFileSync(join(nested, "main.swift"), "let x = 1\n");
  writeFileSync(join(nested, ".git/metadata.go"), "not working tree source");
  mkdirSync(join(nested, "directory.go"));
  symlinkSync(join(nested, ".git"), join(nested, "linked-directory"));
  assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
});

test("the walker prunes the actual Git metadata entry and inspects distinct .GIT directories", async (t) => {
  const path = fixture(t);
  const nested = nestedRepository(path);
  const metadata = join(nested, ".git");
  const upper = join(nested, ".GIT");
  if (existsSync(upper)) {
    // Rename through another name so case-insensitive filesystems record the new spelling.
    const intermediate = join(nested, "renaming-metadata");
    renameSync(metadata, intermediate);
    renameSync(intermediate, upper);
    assert.ok(readdirSync(nested).includes(".GIT"));
    writeFileSync(join(upper, "metadata.go"), "not working tree source");
    writeFileSync(join(nested, "tracked.go"), "package dependency\n");
    gitIn(nested, "add", "tracked.go");
    assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
  } else {
    mkdirSync(upper);
    writeFileSync(join(upper, "residue.go"), "package residue\n");
    const result = await inspectPooledCheckInputs(path);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.category, "state");
      assert.match(result.reason, /"deps\/Checkout\/\.GIT\/residue\.go"/);
    }
  }
});

test("a clean nested repository passes when the checkout parent is spelled through a symlink", async (t) => {
  const path = fixture(t);
  nestedRepository(path);
  const alias = join(dirname(path), "alias");
  symlinkSync(dirname(path), alias);
  assert.deepEqual(await inspectPooledCheckInputs(join(alias, "clone")), { ok: true });
});

test("an ignored nested repository with untracked or ignored Go source names the actual files", async (t) => {
  const path = fixture(t);
  const nested = nestedRepository(path);
  writeFileSync(join(nested, ".gitignore"), "ignored.go\n");
  writeFileSync(join(nested, "committed.go"), "package dependency\n");
  gitIn(nested, "add", ".gitignore", "committed.go");
  gitIn(nested, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "pinned dependency");
  assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
  writeFileSync(join(nested, "ignored.go"), "package old\n");
  writeFileSync(join(nested, "untracked.go"), "package old\n");
  const result = await inspectPooledCheckInputs(path);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "state");
  assert.doesNotMatch(result.reason, /committed\.go/);
  assert.match(result.reason, /2 ignored Go source file\(s\): "deps\/Checkout\/ignored\.go", "deps\/Checkout\/untracked\.go"/);
});

test("a repository inside a nested checkout uses its own Git index", async (t) => {
  const path = fixture(t);
  const parent = nestedRepository(path);
  const child = join(parent, "vendor/Child");
  mkdirSync(child, { recursive: true });
  gitIn(child, "init", "-q");
  for (const repo of [parent, child]) {
    writeFileSync(join(repo, "tracked.go"), "package dependency\n");
    gitIn(repo, "add", "tracked.go");
  }
  assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
  writeFileSync(join(child, "residue.go"), "package residue\n");
  const result = await inspectPooledCheckInputs(path);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.category, "state");
    assert.match(result.reason, /1 ignored Go source file\(s\): "deps\/Checkout\/vendor\/Child\/residue\.go"/);
    assert.doesNotMatch(result.reason, /tracked\.go/);
  }
});

test("exceeding the nested repository walk entry limit fails closed", async (t) => {
  const path = fixture(t);
  const nested = nestedRepository(path);
  writeFileSync(join(nested, "one.swift"), "let x = 1\n");
  symlinkSync("one.swift", join(nested, "linked.go"));
  assert.deepEqual(await inspectPooledCheckInputs(path, undefined, { maxEntries: 4 }), { ok: true });
  const result = await inspectPooledCheckInputs(path, undefined, { maxEntries: 3 });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "observation");
  assert.match(result.reason, /inspection could not complete.*entry limit/);
});

test("nested roots share one entry budget", async (t) => {
  const path = fixture(t);
  const first = nestedRepository(path);
  const second = join(path, "deps/ZCheckout");
  mkdirSync(second);
  gitIn(second, "init", "-q");
  for (const directory of [first, second]) writeFileSync(join(directory, "cache.txt"), "cache\n");
  // Each root costs three entries: itself, .git, and cache.txt.
  assert.deepEqual(await inspectPooledCheckInputs(path, undefined, { maxEntries: 6 }), { ok: true });
  const overBudget = await inspectPooledCheckInputs(path, undefined, { maxEntries: 5 });
  assert.equal(overBudget.ok, false);
  if (overBudget.ok) return;
  assert.equal(overBudget.category, "observation");
  assert.match(overBudget.reason, /entry limit/);
});

function observeDescriptors(paths: string[]) {
  const key = ({ dev, ino }: { dev: bigint; ino: bigint }) => `${dev}:${ino}`;
  const observed = new Set(paths.map((entry) => key(lstatSync(entry, { bigint: true }))));
  return () => readdirSync("/dev/fd").filter((entry) => {
    if (!/^\d+$/.test(entry)) return false;
    try { return observed.has(key(fstatSync(Number(entry), { bigint: true }))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EBADF") return false;
      throw error;
    }
  }).sort();
}

test("the production walker closes its directory descriptors on success and entry exhaustion", async (t) => {
  const path = fixture(t);
  const nested = nestedRepository(path);
  const child = join(nested, "child");
  mkdirSync(child);
  writeFileSync(join(child, "cache.txt"), "cache\n");
  writeFileSync(join(child, "tracked.go"), "package dependency\n");
  gitIn(nested, "add", "child/tracked.go");
  const held = observeDescriptors(["/", path, join(path, "deps"), nested, child, join(nested, ".git/index")]);
  const baseline = held();
  assert.deepEqual(await inspectPooledCheckInputs(path, undefined, { maxEntries: 5 }), { ok: true });
  assert.deepEqual(held(), baseline);
  const result = await inspectPooledCheckInputs(path, undefined, { maxEntries: 4 });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.category, "observation");
  assert.deepEqual(held(), baseline);
});

test("the production walker closes a directory opened after its caller timed out", { timeout: 10_000 }, async (t) => {
  const path = fixture(t);
  const nested = nestedRepository(path);
  const child = join(nested, "late-open");
  mkdirSync(child);
  const stall = stallCheckWalk(nested);
  const held = observeDescriptors(["/", path, join(path, "deps"), nested, child]);
  const baseline = held();
  try {
    const result = await inspectPooledCheckInputs(path, undefined, {
      timeoutMs: 1_000,
      workerUrl: new URL("./helpers/delay-production-walk-open.mjs", import.meta.url),
    });
    assert.ok(stall.started(), "the production walk reached the delayed open");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.category, "observation");
      assert.match(result.reason, /nested repository walk exceeded its time limit/);
    }
    assert.ok(held().length > baseline.length, "the walk still owns its ancestor descriptors");
  } finally {
    await stall.release();
  }
  assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true },
    "a new nested scan can finish after the late open returns");
  assert.deepEqual(held(), baseline);
});

test("a deep nested repository fails closed at the directory descriptor limit below the entry limit", async (t) => {
  const path = fixture(t);
  let directory = nestedRepository(path);
  // The filesystem root, checkout, nested root and 29 descendants use 32 descriptors.
  for (let depth = 0; depth < 29; depth++) {
    directory = join(directory, "d");
    mkdirSync(directory);
  }
  assert.deepEqual(await inspectPooledCheckInputs(path, undefined, { maxEntries: 100 }), { ok: true });
  mkdirSync(join(directory, "d"));
  const result = await inspectPooledCheckInputs(path, undefined, { maxEntries: 100 });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "observation");
  assert.match(result.reason, /inspection could not complete.*directory descriptor limit/);
});

test("a timed-out nested walk allows unrelated shaping and a healthy nested pool", { timeout: 10_000 }, async (t) => {
  const path = fixture(t);
  const stall = stallCheckWalk(nestedRepository(path));
  const clean = fixture(t);
  const shaping = gatedFs(NODE_REPOSITORY_FILES_FS, undefined);
  const handle = await shaping.open(join(clean, "keep.txt"), constants.O_RDONLY);
  let closing: Promise<void> | undefined;
  const attempt = () => inspectPooledCheckInputs(path, undefined, {
    timeoutMs: 500,
    workerUrl: stalledCheckWalkUrl,
    poolId: "stalled-walk",
  });
  try {
    const first = await attempt();
    assert.ok(stall.started(), "the worker reached its blocking filesystem call");
    assert.equal(first.ok, false);
    if (!first.ok) {
      assert.equal(first.category, "observation");
      assert.match(first.reason, /walk exceeded its time limit/);
    }

    closing = handle.close();
    const unrelated = Promise.all([
      closing,
      shaping.lstat(join(clean, "keep.txt")),
      fsPromises.readFile(join(clean, "keep.txt"), "utf8"),
      inspectPooledCheckInputs(clean, undefined, { timeoutMs: 500 }),
    ]);
    const result = await Promise.race([unrelated, delay(2_000, null, { ref: false })]);
    assert.ok(result, "unrelated filesystem work must finish while the isolated walk is stalled");
    assert.ok(result[1].isFile());
    assert.equal(result[2], "base\n");
    assert.deepEqual(result[3], { ok: true });
    nestedRepository(clean);
    assert.deepEqual(await inspectPooledCheckInputs(clean, undefined, { poolId: "healthy-walk", timeoutMs: 1_500 }), { ok: true });

    const later = await Promise.all(Array.from({ length: 5 }, attempt));
    for (const reply of later) {
      assert.equal(reply.ok, false);
      if (!reply.ok) assert.equal(reply.category, "capacity");
    }
  } finally {
    await stall.release();
    await (closing ?? handle.close());
  }
});

test("stalled nested proof verification leaves another pool available and keeps the daemon worker cap", { timeout: 10_000 }, async (t) => {
  const first = fixture(t);
  const second = fixture(t);
  const clean = fixture(t);
  const healthy = fixture(t);
  nestedRepository(healthy);
  const firstStall = stallCheckWalk(nestedRepository(first));
  const secondStall = stallCheckWalk(nestedRepository(second));
  let cleanCheck: ReturnType<typeof inspectPooledCheckInputs> | undefined;
  const verify = (path: string, poolId: string) => inspectPooledCheckInputs(path, undefined, {
    poolId, timeoutMs: 700, identityWorkerUrl: stalledCheckWalkUrl,
  });
  try {
    const firstResult = await verify(first, "first-stalled-proof");
    assert.ok(firstStall.started());
    assert.equal(firstResult.ok, false);
    if (!firstResult.ok) {
      assert.equal(firstResult.category, "observation");
      assert.match(firstResult.reason, /identity verification exceeded its time limit/);
    }
    assert.deepEqual(await inspectPooledCheckInputs(healthy, undefined, { poolId: "healthy-proof", timeoutMs: 1_500 }), { ok: true });

    const secondResult = await verify(second, "second-stalled-proof");
    assert.ok(secondStall.started(), "the second pool can start verification");
    assert.equal(secondResult.ok, false);
    if (!secondResult.ok) assert.equal(secondResult.category, "observation");

    const deferredScan = await inspectPooledCheckInputs(healthy, undefined, { poolId: "healthy-proof", timeoutMs: 500 });
    assert.equal(deferredScan.ok, false);
    if (!deferredScan.ok) {
      assert.equal(deferredScan.category, "capacity");
      assert.match(deferredScan.reason, /waiting for nested repository scan capacity/);
    }
    cleanCheck = inspectPooledCheckInputs(clean);
    const completed = await Promise.race([cleanCheck, delay(2_000, null, { ref: false })]);
    assert.deepEqual(completed, { ok: true });
  } finally {
    await Promise.all([firstStall.release(), secondStall.release()]);
    await cleanCheck;
  }
  assert.deepEqual(await inspectPooledCheckInputs(healthy, undefined, { poolId: "healthy-proof", timeoutMs: 1_500 }), { ok: true });
});

test("a stalled shaping lookup leaves a worker free and an isolated nested check can finish", { timeout: 10_000 }, async (t) => {
  const path = fixture(t);
  const nested = nestedRepository(path);
  const fifo = join(nested, "shaping-open");
  execFileSync("mkfifo", [fifo]);
  const started = deferred();
  const shaping = REPOSITORY_FILES_GATE.run(async () => {
    const pending = promisify(open)(fifo, constants.O_RDONLY);
    started.resolve();
    closeSync(await pending);
  });
  try {
    await started.promise;
    assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
    assert.equal(await fsPromises.readFile(join(path, "keep.txt"), "utf8"), "base\n");
  } finally {
    const writer = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
    try { await shaping; }
    finally { closeSync(writer); }
  }
});

test("a queued nested walk has its full time budget after admission", { timeout: 10_000 }, async (t) => {
  const blocked = fixture(t);
  const stall = stallCheckWalk(nestedRepository(blocked));
  const next = fixture(t);
  nestedRepository(next);
  let released = false;
  try {
    const first = await inspectPooledCheckInputs(blocked, undefined, {
      poolId: "shared-pool", timeoutMs: 500, workerUrl: stalledCheckWalkUrl,
    });
    assert.equal(first.ok, false);
    assert.ok(stall.started());

    const marker = join(dirname(next), "git-scanned");
    const queued = inspectAfterGitMutation(next, `: > "$(dirname "$MC_CHECK_TEST_CHECKOUT")/git-scanned"`, "", () =>
      inspectPooledCheckInputs(next, undefined, {
        poolId: "shared-pool",
        timeoutMs: 1_200,
        workerUrl: new URL("./helpers/slow-check-walk.mjs", import.meta.url),
      }));
    while (!existsSync(marker)) await delay(10, undefined, { signal: t.signal });
    await delay(750);
    await stall.release();
    released = true;
    assert.deepEqual(await queued, { ok: true });
  } finally {
    if (!released) await stall.release();
  }
});

test("a pending checkout identity probe leaves unrelated shaping and check lookups available", { timeout: 10_000 }, async (t) => {
  const path = fixture(t);
  const ignored = join(path, "deps/Checkout");
  mkdirSync(ignored, { recursive: true });
  const stall = stallCheckWalk(ignored);
  const other = fixture(t);
  const shaping = gatedFs(NODE_REPOSITORY_FILES_FS, undefined);
  try {
    const result = await inspectPooledCheckInputs(path, undefined, {
      timeoutMs: 500,
      identityWorkerUrl: stalledCheckWalkUrl,
    });
    assert.ok(stall.started(), "the identity worker reached its blocking filesystem call");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.category, "observation");
      assert.match(result.reason, /checkout identity verification exceeded its time limit/);
    }
    const unrelated = Promise.all([
      shaping.lstat(join(other, "keep.txt")),
      inspectPooledCheckInputs(other, undefined, { timeoutMs: 500 }),
    ]);
    const completed = await Promise.race([unrelated, delay(2_000, null, { ref: false })]);
    assert.ok(completed, "unrelated lookups must finish while the identity worker is blocked");
    assert.ok(completed[0].isFile());
    assert.deepEqual(completed[1], { ok: true });
  } finally {
    await stall.release();
  }
});

test("a non-UTF-8 directory does not alias its replacement-character sibling", async (t) => {
  const path = fixture(t);
  const nested = nestedRepository(path);
  const rawDirectory = Buffer.concat([Buffer.from(nested + "/"), Buffer.from([0xff])]);
  try {
    mkdirSync(rawDirectory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EILSEQ" && !(process.platform === "darwin" && code === "EPERM")) throw error;
    t.skip("filesystem rejects non-UTF-8 filenames");
    return;
  }
  const go = Buffer.concat([rawDirectory, Buffer.from("/foreign.go")]);
  try {
    writeFileSync(go, "package foreign\n");
    mkdirSync(join(nested, "\uFFFD"));
    const result = await inspectPooledCheckInputs(path);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.category, "state");
    assert.match(result.reason, /1 ignored Go source file\(s\).*\\xff\/foreign\.go/i);
  } finally {
    unlinkSync(go);
    rmdirSync(rawDirectory);
  }
});

test("native directory lookup distinguishes raw bytes from a literal replacement-character name", async (t) => {
  const path = fixture(t);
  mkdirSync(join(path, "\uFFFD"));
  const native = nativePlanFiles();
  const parent = await fsPromises.open(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const entries = await native.readPlanDirectoryEntriesStrict(parent.fd, 100, 5_000);
    const replacement = Buffer.from("\uFFFD");
    assert.ok(entries.some(({ name, directory }) => directory && name.equals(replacement)));
    assert.throws(() => native.openPlanDirectory(parent.fd, Buffer.from([0xff])));
    const child = await native.openPlanDirectory(parent.fd, replacement);
    closeSync(child);
  } finally {
    await parent.close();
  }
});

async function inspectAfterGitMutation(
  path: string,
  mutation: string,
  before = "",
  inspect = () => inspectPooledCheckInputs(path),
  repeated = 'PATH="$MC_CHECK_TEST_ORIGINAL_PATH" exec git "$@"',
) {
  const bin = join(path, "../bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh
if [ -e "$MC_CHECK_TEST_MUTATION_MARKER" ]; then
  ${repeated}
  exit $?
fi
: > "$MC_CHECK_TEST_MUTATION_MARKER" || exit
${before}
PATH="$MC_CHECK_TEST_ORIGINAL_PATH" git "$@" || exit $?
${mutation}
`, { mode: 0o755 });
  const originalPath = process.env.PATH ?? "";
  process.env.MC_CHECK_TEST_ORIGINAL_PATH = originalPath;
  process.env.MC_CHECK_TEST_CHECKOUT = path;
  process.env.MC_CHECK_TEST_MUTATION_MARKER = join(bin, "mutated");
  process.env.PATH = bin + delimiter + originalPath;
  try {
    return await inspect();
  } finally {
    process.env.PATH = originalPath;
    delete process.env.MC_CHECK_TEST_ORIGINAL_PATH;
    delete process.env.MC_CHECK_TEST_CHECKOUT;
    delete process.env.MC_CHECK_TEST_MUTATION_MARKER;
  }
}

test("replacing a nested repository ancestor with a symlink after Git scans fails as observation", async (t) => {
  const path = fixture(t);
  nestedRepository(path);
  const outside = join(path, "../outside");
  mkdirSync(join(outside, "Checkout"), { recursive: true });
  writeFileSync(join(outside, "Checkout/foreign.go"), "package foreign\n");
  const result = await inspectAfterGitMutation(path, `p="$MC_CHECK_TEST_CHECKOUT"
mv "$p/deps" "$p/previous-deps" && ln -s "$p/../outside" "$p/deps"`);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "observation");
  assert.match(result.reason, /inspection could not complete/);
  assert.doesNotMatch(result.reason, /foreign\.go/);
});

test("a real nested repository replacement leaving the original under an ignored path fails closed", async (t) => {
  const path = fixture(t);
  writeFileSync(join(nestedRepository(path), "residue.go"), "package residue\n");
  const result = await inspectAfterGitMutation(path, `p="$MC_CHECK_TEST_CHECKOUT"
mv "$p/deps/Checkout" "$p/deps/Checkout.old" && mkdir "$p/deps/Checkout"`);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "observation");
  assert.match(result.reason, /outer ignored Go inventory changed/);
  assert.equal(readFileSync(join(path, "deps/Checkout.old/residue.go"), "utf8"), "package residue\n");
});

test("a nested checkout swap with unchanged Git paths is detected when the original returns", async (t) => {
  const path = fixture(t);
  writeFileSync(join(nestedRepository(path), "residue.go"), "package residue\n");
  const clean = join(dirname(path), "replacement");
  mkdirSync(clean);
  gitIn(clean, "init", "-q");
  const result = await inspectAfterGitMutation(path, `p="$MC_CHECK_TEST_CHECKOUT"; parent="$(dirname "$p")"
mv "$p/deps/Checkout" "$parent/saved-component" && mv "$parent/replacement" "$p/deps/Checkout"`, "", () =>
    inspectPooledCheckInputs(path, undefined, {
      identityWorkerUrl: new URL("./helpers/restore-scan-component.mjs", import.meta.url),
    }));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "observation");
  assert.match(result.reason, /nested repository paths changed/);
  assert.equal(readFileSync(join(path, "deps/Checkout/residue.go"), "utf8"), "package residue\n");
});

test("a change in an already scanned descendant invalidates the nested result", async (t) => {
  const path = fixture(t);
  const nested = nestedRepository(path);
  const descendant = join(nested, "older", "leaf");
  mkdirSync(descendant, { recursive: true });
  const gitPaths = () => gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", "*.go");
  const before = gitPaths();
  const result = await inspectPooledCheckInputs(path, undefined, {
    identityWorkerUrl: new URL("./helpers/mutate-scanned-descendant.mjs", import.meta.url),
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "observation");
  assert.match(result.reason, /nested repository paths changed after traversal/);
  assert.equal(gitPaths(), before);
  assert.equal(readFileSync(join(descendant, "late.go"), "utf8"), "package residue\n");
});

for (const { label, crossRoot } of [
  { label: "Go written to a descendant during its final nested index check invalidates the result", crossRoot: false },
  { label: "Go written in the first root during the second root's final nested index check invalidates the result", crossRoot: true },
]) {
  test(label, async (t) => {
    const path = fixture(t);
    const nested = nestedRepository(path);
    mkdirSync(join(nested, "older/leaf"), { recursive: true });
    const indexed = crossRoot ? join(path, "deps/ZCheckout") : nested;
    if (crossRoot) {
      mkdirSync(indexed);
      gitIn(indexed, "init", "-q");
    }
    for (const directory of new Set([nested, indexed])) {
      writeFileSync(join(directory, "committed.go"), "package dependency\n");
      gitIn(directory, "add", "committed.go");
      gitIn(directory, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "pinned dependency");
    }
    const gitPaths = () => gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", "*.go");
    const before = gitPaths();
    const nestedBefore = await fsPromises.lstat(nested, { bigint: true });
    const result = await inspectAfterGitMutation(path, ":", "", undefined, `
if [ "$6" = "--cached" ] && [ "$(basename "$(pwd -P)")" = "${crossRoot ? "ZCheckout" : "Checkout"}" ]; then
  if [ -e "$MC_CHECK_TEST_MUTATION_MARKER.cached" ]; then
    printf 'package residue\\n' > "$MC_CHECK_TEST_CHECKOUT/deps/Checkout/older/leaf/late.go" || exit
  else
    : > "$MC_CHECK_TEST_MUTATION_MARKER.cached" || exit
  fi
fi
PATH="$MC_CHECK_TEST_ORIGINAL_PATH" exec git "$@"`);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.category, "observation");
    assert.match(result.reason, /nested repository paths changed after traversal/);
    assert.equal(gitPaths(), before);
    const nestedAfter = await fsPromises.lstat(nested, { bigint: true });
    assert.equal(nestedAfter.ctimeNs, nestedBefore.ctimeNs);
    assert.equal(nestedAfter.mtimeNs, nestedBefore.mtimeNs);
    assert.equal(readFileSync(join(nested, "older/leaf/late.go"), "utf8"), "package residue\n");
  });
}

test("an earlier index changed during another root's final index read invalidates the scan", async (t) => {
  const path = fixture(t);
  const first = nestedRepository(path);
  const second = join(path, "deps/ZCheckout");
  mkdirSync(second);
  gitIn(second, "init", "-q");
  for (const nested of [first, second]) {
    writeFileSync(join(nested, "committed.go"), "package dependency\n");
    gitIn(nested, "add", "committed.go");
    gitIn(nested, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "pinned dependency");
  }
  gitIn(first, "update-index", "--split-index");
  assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
  const before = await fsPromises.lstat(first, { bigint: true });
  const result = await inspectAfterGitMutation(path, ":", "", undefined, `
if [ "$6" = "--cached" ] && [ "$(basename "$(pwd -P)")" = "ZCheckout" ]; then
  if [ -e "$MC_CHECK_TEST_MUTATION_MARKER.cached" ]; then
    PATH="$MC_CHECK_TEST_ORIGINAL_PATH" git -C "$MC_CHECK_TEST_CHECKOUT/deps/Checkout" rm --cached -q -- committed.go || exit
  else
    : > "$MC_CHECK_TEST_MUTATION_MARKER.cached" || exit
  fi
fi
PATH="$MC_CHECK_TEST_ORIGINAL_PATH" exec git "$@"`);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "observation");
  assert.match(result.reason, /nested repository index changed/);
  const after = await fsPromises.lstat(first, { bigint: true });
  assert.equal(after.ctimeNs, before.ctimeNs);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(gitIn(first, "ls-files", "--others", "--exclude-standard"), "committed.go");
  assert.equal(readFileSync(join(first, "committed.go"), "utf8"), "package dependency\n");
});

test("Go written in the first root during the second root's final index-file digest invalidates the result", async (t) => {
  const path = fixture(t);
  const first = nestedRepository(path);
  const descendant = join(first, "older/leaf");
  mkdirSync(descendant, { recursive: true });
  const second = join(path, "deps/ZCheckout");
  mkdirSync(second);
  gitIn(second, "init", "-q");
  for (const nested of [first, second]) {
    writeFileSync(join(nested, "tracked.go"), "package dependency\n");
    gitIn(nested, "add", "tracked.go");
  }
  const gitPaths = () => gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", "*.go");
  const before = gitPaths();
  const root = lstatSync(first, { bigint: true });
  const result = await inspectPooledCheckInputs(path, undefined, {
    identityWorkerUrl: new URL("./helpers/mutate-during-final-index-read.mjs", import.meta.url),
  });
  assert.equal(readFileSync(join(descendant, "late.go"), "utf8"), "package residue\n");
  assert.equal(gitPaths(), before);
  const after = lstatSync(first, { bigint: true });
  assert.equal(after.ctimeNs, root.ctimeNs);
  assert.equal(after.mtimeNs, root.mtimeNs);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.category, "observation");
    assert.match(result.reason, /nested repository paths changed after traversal/);
  }
});

test("ignored Go written beside a nested checkout during the final index digest invalidates the outer inventory", async (t) => {
  const path = fixture(t);
  const nested = join(path, "deps/ZCheckout");
  mkdirSync(nested, { recursive: true });
  gitIn(nested, "init", "-q");
  writeFileSync(join(nested, "tracked.go"), "package dependency\n");
  gitIn(nested, "add", "tracked.go");
  const file = "deps/sibling/late.go";
  mkdirSync(join(path, "deps/sibling"));
  assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
  writeFileSync(join(dirname(path), "final-index-mutation.json"), JSON.stringify({ edit: file }));
  const identityWorkerUrl = new URL("./helpers/mutate-during-final-index-read.mjs", import.meta.url);
  const result = await inspectPooledCheckInputs(path, undefined, { identityWorkerUrl });
  assert.equal(readFileSync(join(path, file), "utf8"), "package residue\n");
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.category, "observation");
    assert.match(result.reason, /outer ignored Go inventory changed/);
  }
});

test("ignored Go written beside a nested checkout after Git returns invalidates the outer inventory", async (t) => {
  const path = fixture(t);
  const nested = nestedRepository(path);
  mkdirSync(join(nested, "deeper/leaf"), { recursive: true });
  mkdirSync(join(path, "deps/sibling"));
  const result = await inspectPooledCheckInputs(path, undefined, {
    identityWorkerUrl: new URL("./helpers/mutate-during-final-directory-check.mjs", import.meta.url),
  });
  assert.equal(readFileSync(join(path, "deps/sibling/late.go"), "utf8"), "package residue\n");
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.category, "observation");
    assert.match(result.reason, /outer ignored Go inventory changed/);
  }
});

function writeDuringFinalOuterGit(file: string) {
  return `
PATH="$MC_CHECK_TEST_ORIGINAL_PATH" git "$@" || exit
if [ "$3" = "ls-files" ] && [ "$4" = "--others" ]; then
  if [ -e "$MC_CHECK_TEST_MUTATION_MARKER.outer" ]; then
    printf 'package residue\\n' > "$MC_CHECK_TEST_CHECKOUT/${file}" || exit
  else
    : > "$MC_CHECK_TEST_MUTATION_MARKER.outer" || exit
  fi
fi`;
}

test("Go written inside a nested checkout during the final outer Git scan invalidates its proof", async (t) => {
  const path = fixture(t);
  const nested = nestedRepository(path);
  const file = "deps/Checkout/deeper/leaf/late.go";
  mkdirSync(join(nested, "deeper/leaf"), { recursive: true });
  const listing = () => gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", "*.go");
  const before = listing();
  const result = await inspectAfterGitMutation(path, ":", "", undefined, writeDuringFinalOuterGit(file));
  assert.equal(readFileSync(join(path, file), "utf8"), "package residue\n");
  assert.equal(listing(), before, "outer Git sees only the opaque nested repository entry");
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.category, "observation");
    assert.match(result.reason, /nested repository paths changed after traversal/);
  }
});

test("replacing the first root's index during the second root's final digest invalidates the tracked exclusion", async (t) => {
  const path = fixture(t);
  const first = nestedRepository(path);
  const second = join(path, "deps/ZCheckout");
  mkdirSync(second);
  gitIn(second, "init", "-q");
  for (const nested of [first, second]) {
    writeFileSync(join(nested, "tracked.go"), "package dependency\n");
    gitIn(nested, "add", "tracked.go");
  }
  const index = join(first, ".git/index");
  copyFileSync(index, index + ".next");
  execFileSync("git", ["-C", first, "update-index", "--force-remove", "tracked.go"], {
    env: { ...process.env, GIT_INDEX_FILE: index + ".next" },
  });
  const root = lstatSync(first, { bigint: true });
  writeFileSync(join(dirname(path), "final-index-mutation.json"), JSON.stringify({ replace: "deps/Checkout/.git/index" }));
  const identityWorkerUrl = new URL("./helpers/mutate-during-final-index-read.mjs", import.meta.url);
  const result = await inspectPooledCheckInputs(path, undefined, { identityWorkerUrl });
  assert.equal(gitIn(first, "ls-files", "--others", "--exclude-standard"), "tracked.go");
  const after = lstatSync(first, { bigint: true });
  assert.equal(after.ctimeNs, root.ctimeNs);
  assert.equal(after.mtimeNs, root.mtimeNs);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.category, "observation");
    assert.match(result.reason, /nested repository index changed after verification/);
  }
});

for (const phase of ["Git listing", "index digest"]) test(`a Git pointer rewritten during the final ${phase} invalidates an earlier root's index proof`, async (t) => {
  const path = fixture(t);
  const first = join(path, "deps/Checkout");
  const second = join(path, "deps/ZCheckout");
  const original = join(realpathSync(dirname(path)), "original-git");
  const replacement = join(dirname(path), "replacement-git");
  mkdirSync(first, { recursive: true });
  mkdirSync(second);
  gitIn(first, "init", "-q", "--separate-git-dir", original);
  gitIn(second, "init", "-q");
  gitIn(dirname(path), "init", "-q", "--bare", replacement);
  const marker = join(first, ".git");
  for (const nested of [first, second]) {
    writeFileSync(join(nested, "committed.go"), "package dependency\n");
    gitIn(nested, "add", "committed.go");
    gitIn(nested, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "pinned dependency");
  }
  assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
  const originalIndex = readFileSync(join(original, "index"));
  const directoryBefore = await fsPromises.lstat(first, { bigint: true });
  const markerBefore = await fsPromises.lstat(marker, { bigint: true });
  let result;
  if (phase === "index digest") {
    writeFileSync(join(dirname(path), "final-index-mutation.json"), JSON.stringify({
      edit: "deps/Checkout/.git", content: `gitdir: ${replacement}\n`,
    }));
    const identityWorkerUrl = new URL("./helpers/mutate-during-final-index-read.mjs", import.meta.url);
    result = await inspectPooledCheckInputs(path, undefined, { identityWorkerUrl });
  } else {
    result = await inspectAfterGitMutation(path, ":", "", undefined, `
if [ "$6" = "--cached" ] && [ "$(basename "$(pwd -P)")" = "ZCheckout" ]; then
  if [ -e "$MC_CHECK_TEST_MUTATION_MARKER.cached" ]; then
    printf 'gitdir: %s\\n' "$(cd "$(dirname "$MC_CHECK_TEST_CHECKOUT")" && pwd -P)/replacement-git" > "$MC_CHECK_TEST_CHECKOUT/deps/Checkout/.git" || exit
  else
    : > "$MC_CHECK_TEST_MUTATION_MARKER.cached" || exit
  fi
fi
PATH="$MC_CHECK_TEST_ORIGINAL_PATH" exec git "$@"`);
  }
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "observation");
  assert.match(result.reason, /nested repository Git metadata changed/);
  const directoryAfter = await fsPromises.lstat(first, { bigint: true });
  assert.equal(directoryAfter.ctimeNs, directoryBefore.ctimeNs);
  assert.equal(directoryAfter.mtimeNs, directoryBefore.mtimeNs);
  assert.equal((await fsPromises.lstat(marker, { bigint: true })).ino, markerBefore.ino);
  assert.deepEqual(readFileSync(join(original, "index")), originalIndex);
  assert.equal(gitIn(first, "--work-tree=.", "ls-files", "--others", "--exclude-standard"), "committed.go");
});

for (const { route, target, label } of [
  { route: "git-selector", target: "metadata/repo.git", label: "a symlinked target" },
  { route: "git-selector/repo.git", target: "metadata", label: "a symlinked parent" },
  { route: "git-selector/../repo.git", target: "metadata/spare", label: "a symlink followed by .." },
]) {
  test(`a nested Git pointer through ${label} fails closed`, async (t) => {
    const path = fixture(t);
    const nested = join(path, "deps/Checkout");
    const base = realpathSync(dirname(path));
    const metadataParent = join(base, "metadata");
    const metadata = join(metadataParent, "repo.git");
    mkdirSync(nested, { recursive: true });
    mkdirSync(metadataParent);
    mkdirSync(join(metadataParent, "spare"));
    gitIn(nested, "init", "-q", "--separate-git-dir", metadata);
    writeFileSync(join(nested, ".git"), "gitdir: ../../../metadata/repo.git\n");
    writeFileSync(join(nested, "tracked.go"), "package dependency\n");
    gitIn(nested, "add", "tracked.go");
    assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
    symlinkSync(join(base, target), join(base, "git-selector"));
    writeFileSync(join(nested, ".git"), `gitdir: ../../../${route}\n`);
    assert.equal(gitIn(nested, "--work-tree=.", "ls-files", "--cached"), "tracked.go");
    const result = await inspectPooledCheckInputs(path);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.category, "observation");
      assert.match(result.reason, /nested repository Git metadata path could not be verified/);
    }
  });
}

test("a valid nested index is accepted at the byte limit and rejected just above it", async (t) => {
  const path = fixture(t);
  const nested = join(path, "deps/Checkout");
  mkdirSync(nested, { recursive: true });
  gitIn(nested, "init", "-q", "--object-format=sha1");
  writeFileSync(join(nested, "tracked.go"), "package dependency\n");
  const oid = gitIn(nested, "hash-object", "-w", "tracked.go");
  const index = join(nested, ".git/index");
  const updateIndex = (input: string) => execFileSync("git", [
    "-C", nested, "-c", "core.splitIndex=false", "-c", "core.untrackedCache=false", "-c", "index.threads=1",
    "update-index", "--index-version=2", "--index-info",
  ], { input });
  const record = (name: string) => `100644 ${oid}\t${name}\n`;
  // A v2 SHA-1 index has 32 bytes of header and checksum. Its entries have
  // 62 fixed bytes plus the path and NUL, padded to a multiple of eight.
  const indexPadding = "a".repeat(200) + "/";
  const filler = Array.from({ length: 16_383 }, (_, i) =>
    record(indexPadding.repeat(4) + String(i).padStart(5, "0") + "b".repeat(152)));
  const tail = indexPadding.repeat(4) + "z".repeat(45);
  updateIndex(record("tracked.go") + filler.join("") + record(tail));
  const byteLimit = 16 * 1024 * 1024;
  assert.equal(lstatSync(index).size, byteLimit);
  assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });

  updateIndex(`0 ${"0".repeat(40)}\t${tail}\n` + record(tail + "z".repeat(8)));
  assert.equal(lstatSync(index).size, byteLimit + 8);
  assert.equal(gitIn(nested, "ls-files", "--cached", "--", "*.go"), "tracked.go");
  const result = await inspectPooledCheckInputs(path);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.category, "observation");
    assert.match(result.reason, /nested repository index is not a bounded regular file/);
  }
});

for (const { label, ending, reason } of [
  { label: "a warning and exit zero", ending: "printf 'incomplete nested index observation\\n' >&2\n  exit 0", reason: "incomplete nested index observation" },
  { label: "a nonzero exit and empty stderr", ending: "exit 23", reason: "23" },
]) {
  test(`a nested Git index listing with ${label} is an observation failure`, async (t) => {
    const path = fixture(t);
    const nested = nestedRepository(path);
    writeFileSync(join(nested, "tracked.go"), "package dependency\n");
    gitIn(nested, "add", "tracked.go");
    const result = await inspectAfterGitMutation(path, ":", "", undefined, `
if [ "$6" = "--cached" ]; then
  PATH="$MC_CHECK_TEST_ORIGINAL_PATH" git "$@" || exit
  ${ending}
fi
PATH="$MC_CHECK_TEST_ORIGINAL_PATH" exec git "$@"`);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.category, "observation");
    assert.match(result.reason, new RegExp(`nested repository git ls-files could not complete: ${reason}`));
    assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
  });
}

test("replacing the checkout root with a different real directory after Git scans fails as observation", async (t) => {
  const path = fixture(t);
  writeFileSync(join(nestedRepository(path), "residue.go"), "package residue\n");
  mkdirSync(join(path, "../replacement/deps/Checkout"), { recursive: true });
  const result = await inspectAfterGitMutation(path, `p="$MC_CHECK_TEST_CHECKOUT"
mv "$p" "$p.saved" && mv "$(dirname "$p")/replacement" "$p"`);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "observation");
  assert.match(result.reason, /checkout anchor changed/);
});

test("an empty Git result is rejected when a contaminated checkout replaces the root", async (t) => {
  const path = fixture(t);
  const replacement = join(path, "../replacement");
  mkdirSync(join(replacement, "deps"), { recursive: true });
  writeFileSync(join(replacement, "deps/residue.go"), "package residue\n");
  const result = await inspectAfterGitMutation(path, `p="$MC_CHECK_TEST_CHECKOUT"
mv "$p" "$p.saved" && mv "$(dirname "$p")/replacement" "$p"`);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "observation");
  assert.match(result.reason, /checkout anchor changed/);
});

test("Git still scans the original checkout when its pathname is swapped and restored during the scan", async (t) => {
  const path = fixture(t);
  const replacement = join(dirname(path), "replacement");
  mkdirSync(replacement);
  gitIn(replacement, "init", "-q");
  mkdirSync(join(path, "deps"));
  writeFileSync(join(path, "deps/residue.go"), "package residue\n");
  const result = await inspectAfterGitMutation(path, `mv "$p" "$p.clean" && mv "$p.saved" "$p"`, `p="$MC_CHECK_TEST_CHECKOUT"
mv "$p" "$p.saved" && mv "$(dirname "$p")/replacement" "$p" || exit $?`);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "state");
  assert.match(result.reason, /"deps\/residue\.go"/);
});

test("ignored source is detected anywhere, including dependencies, with bounded quoted diagnostics", async (t) => {
  const path = fixture(t);
  mkdirSync(join(path, "deps"));
  for (let i = 0; i < 12; i++) writeFileSync(join(path, `deps/${String(i).padStart(2, "0")}.go`), "package old\n");
  // Sort the unusual filename into the sample so escaping is actually observable.
  writeFileSync(join(path, "00-line\nbreak.go"), "package old\n");
  const result = await inspectPooledCheckInputs(path);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "state");
  assert.match(result.reason, /13 ignored Go source/);
  assert.ok(result.reason.includes('"00-line\\nbreak.go"'), "the filename newline must be escaped");
  assert.equal(result.reason.includes("\n"), false, "a filename must not introduce a raw diagnostic line");
  assert.deepEqual(result.reason.match(/"[^"]*"/g), [
    '"00-line\\nbreak.go"',
    '"deps/00.go"', '"deps/01.go"', '"deps/02.go"', '"deps/03.go"',
    '"deps/04.go"', '"deps/05.go"', '"deps/06.go"',
  ], "the diagnostic must list exactly the first eight paths, stopping before deps/07.go");
  assert.doesNotMatch(result.reason, /deps\/(?:07|08|09|10|11)\.go/);
  assert.match(result.reason, /\.\.\./);
  assert.ok(result.reason.length < 2500);
  assert.equal(readFileSync(join(path, "00-line\nbreak.go"), "utf8"), "package old\n");
});

test("the same Go paths in different Git listing orders produce equal contamination fingerprints", async (t) => {
  async function scan(order: string[]) {
    const path = fixture(t);
    for (const file of order) writeFileSync(join(path, file), "package residue\n");
    const listing = order.map((file) => `'${file}'`).join(" ");
    const result = await inspectAfterGitMutation(path, ":", `printf '%s\\0' ${listing}\nexit 0`);
    assert.equal(result.ok, false);
    if (result.ok) return assert.fail("expected the Git listing to produce a finding");
    assert.equal(result.category, "state");
    if (result.category !== "state") return assert.fail("expected a state finding");
    assert.match(result.summary, /2 ignored Go source file\(s\)/);
    return result.fingerprint;
  }

  const paths = ["a.go", "z.go"];
  assert.equal(await scan(paths), await scan([...paths].reverse()));
});

// The exact files a clean slot held when two reviews quarantined it (issue #1837).
const SHIPPED_GO = [
  "node_modules/aws-cdk/lib/init-templates/app/go/%name%.template.go",
  "node_modules/aws-cdk/lib/init-templates/app/go/%name%_test.template.go",
  "node_modules/aws-cdk/lib/init-templates/sample-app/go/%name%.template.go",
  "node_modules/aws-cdk/lib/init-templates/sample-app/go/%name%_test.template.go",
  "node_modules/flatted/golang/pkg/flatted/flatted.go",
];

// Stand-in tarball bytes, pinned the way the built-in list pins the real ones.
const shippedBytes = (inner: string) => `package shipped // ${inner}\n`;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const inside = (file: string) => file.split("node_modules/").at(-1)!.split("/").slice(1).join("/");
const PINNED: ShippedNodePackageGo[] = [
  { name: "aws-cdk", version: "2.1149.0", files: Object.fromEntries(SHIPPED_GO.slice(0, 4)
    .map((file) => [inside(file), sha256(shippedBytes(inside(file)))])) },
  { name: "flatted", version: "3.4.4", files: { [inside(SHIPPED_GO[4]!)]: sha256(shippedBytes(inside(SHIPPED_GO[4]!))) } },
];
const VERSIONS: Record<string, string> = { "aws-cdk": "2.1149.0", flatted: "3.4.4" };

function install(path: string, root: string, files: string[], name = root.split("node_modules/").at(-1)!,
  version = VERSIONS[name] ?? "1.0.0") {
  mkdirSync(join(path, root), { recursive: true });
  writeFileSync(join(path, root, "package.json"), JSON.stringify({ name, version }));
  for (const file of files) {
    mkdirSync(join(path, file, ".."), { recursive: true });
    writeFileSync(join(path, file), shippedBytes(inside(file)));
  }
}

test("a shipped Go file edited during the final nested index digest loses its exemption", async (t) => {
  const path = fixture(t);
  const second = join(path, "deps/ZCheckout");
  mkdirSync(second, { recursive: true });
  gitIn(second, "init", "-q");
  writeFileSync(join(second, "tracked.go"), "package dependency\n");
  gitIn(second, "add", "tracked.go");
  const file = SHIPPED_GO[4]!;
  install(path, "node_modules/flatted", [file]);
  assert.deepEqual(await inspectPooledCheckInputs(path, PINNED), { ok: true });
  writeFileSync(join(dirname(path), "final-index-mutation.json"), JSON.stringify({ edit: file }));
  const identityWorkerUrl = new URL("./helpers/mutate-during-final-index-read.mjs", import.meta.url);
  const result = await inspectPooledCheckInputs(path, PINNED, { identityWorkerUrl });
  assert.equal(readFileSync(join(path, file), "utf8"), "package residue\n");
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.category, "state");
    assert.ok(result.reason.includes(JSON.stringify(file)));
  }
});

test("a shipped Go file edited during the final outer Git scan loses its exemption", async (t) => {
  const path = fixture(t);
  nestedRepository(path);
  const file = SHIPPED_GO[4]!;
  install(path, "node_modules/flatted", [file]);
  const result = await inspectAfterGitMutation(path, ":", "", () => inspectPooledCheckInputs(path, PINNED), writeDuringFinalOuterGit(file));
  assert.equal(readFileSync(join(path, file), "utf8"), "package residue\n");
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.category, "state");
    assert.ok(result.reason.includes(JSON.stringify(file)));
  }
});

test("a deeply located pinned package exempts shipped bytes and reports edited bytes", async (t) => {
  const path = fixture(t);
  const workspace = Array.from({ length: 40 }, () => "w").join("/");
  const root = `${workspace}/node_modules/flatted`;
  const file = `${workspace}/${SHIPPED_GO[4]!}`;
  install(path, root, [file]);
  assert.deepEqual(await inspectPooledCheckInputs(path, PINNED), { ok: true });

  writeFileSync(join(path, file), "package flatted // edited\n");
  const result = await inspectPooledCheckInputs(path, PINNED);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "state");
  assert.ok(result.reason.includes(JSON.stringify(file)));
});

test("a FIFO manifest stays unexplained and a subsequent pinned check can run", { timeout: 10_000 }, async (t) => {
  const path = fixture(t);
  const clean = fixture(t);
  const file = SHIPPED_GO[4]!;
  install(path, "node_modules/flatted", [file]);
  install(clean, "node_modules/flatted", [file]);
  const fifo = join(path, "node_modules/flatted/package.json");
  unlinkSync(fifo);
  execFileSync("mkfifo", [fifo]);
  try {
    const result = await inspectPooledCheckInputs(path, PINNED, { timeoutMs: 1_000 });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.category, "state");
    assert.ok(result.reason.includes(JSON.stringify(file)));
    assert.deepEqual(await inspectPooledCheckInputs(clean, PINNED, { timeoutMs: 1_000 }), { ok: true });
  } finally {
    // If the regression reappears, let the timed-out reader unwind before fixture cleanup.
    closeSync(openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK));
  }
});

test("a stalled shipped-file read holds its pool permit while another pool verifies pinned files", { timeout: 10_000 }, async (t) => {
  const stalled = fixture(t);
  const samePool = fixture(t);
  const healthy = fixture(t);
  for (const path of [stalled, samePool, healthy]) install(path, "node_modules/flatted", [SHIPPED_GO[4]!]);
  const fifoParent = join(stalled, "deps/Checkout");
  mkdirSync(fifoParent, { recursive: true });
  const stall = stallCheckWalk(fifoParent);
  const shippedWorkerUrl = new URL("./helpers/stall-shipped-manifest-read.mjs", import.meta.url);
  try {
    const blocked = await inspectPooledCheckInputs(stalled, PINNED, {
      poolId: "stalled-package-pool", shippedWorkerUrl, timeoutMs: 1_000,
    });
    assert.ok(stall.started(), "the production verifier reached the stalled manifest read");
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.category, "observation");
      assert.match(blocked.reason, /shipped Go file verification exceeded its time limit/);
    }
    const waiting = await inspectPooledCheckInputs(samePool, PINNED, {
      poolId: "stalled-package-pool", timeoutMs: 500,
    });
    assert.equal(waiting.ok, false);
    if (!waiting.ok) {
      assert.equal(waiting.category, "capacity");
      assert.match(waiting.reason, /waiting for shipped-file verification capacity/);
    }
    assert.deepEqual(await inspectPooledCheckInputs(healthy, PINNED, {
      poolId: "healthy-package-pool", timeoutMs: 1_000,
    }), { ok: true });
  } finally {
    await stall.release();
  }
  assert.deepEqual(await inspectPooledCheckInputs(samePool, PINNED, {
    poolId: "stalled-package-pool", timeoutMs: 1_000,
  }), { ok: true });
});

test("the shipped Go exemption refuses to borrow matching bytes from a replacement checkout", async (t) => {
  const path = fixture(t);
  const replacement = join(dirname(path), "replacement");
  const file = SHIPPED_GO[4]!;
  install(path, "node_modules/flatted", [file]);
  install(replacement, "node_modules/flatted", [file]);
  writeFileSync(join(path, file), "package flatted // modified\n");
  const result = await inspectAfterGitMutation(path, `p="$MC_CHECK_TEST_CHECKOUT"
mv "$p" "$p.saved" && mv "$(dirname "$p")/replacement" "$p"`, "", () =>
    inspectPooledCheckInputs(path, PINNED, {
      identityWorkerUrl: new URL("./helpers/restore-checkout-identity.mjs", import.meta.url),
    }));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "observation");
  assert.match(result.reason, /checkout anchor changed/);
  assert.match(readFileSync(join(path + ".saved", file), "utf8"), /modified/);
});

test("the shipped Go exemption is withdrawn when the original package returns before verification", async (t) => {
  const path = fixture(t);
  const root = "node_modules/flatted";
  const file = SHIPPED_GO[4]!;
  const replacement = join(dirname(path), "replacement");
  install(path, root, [file]);
  install(replacement, root, [file]);
  writeFileSync(join(path, file), "package flatted // modified\n");
  const result = await inspectAfterGitMutation(path, `p="$MC_CHECK_TEST_CHECKOUT"; parent="$(dirname "$p")"
mv "$p/node_modules/flatted" "$parent/saved-component" &&
mv "$parent/replacement/node_modules/flatted" "$p/node_modules/flatted"`, "", () =>
    inspectPooledCheckInputs(path, PINNED, {
      identityWorkerUrl: new URL("./helpers/restore-scan-component.mjs?path=node_modules/flatted", import.meta.url),
    }));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "state");
  assert.match(result.reason, /"node_modules\/flatted\/golang\/pkg\/flatted\/flatted\.go"/);
  assert.match(readFileSync(join(path, file), "utf8"), /modified/);
});

test("the shipped Go exemption rechecks the file when the package directory is unchanged", async (t) => {
  const path = fixture(t);
  const file = SHIPPED_GO[4]!;
  install(path, "node_modules/flatted", [file]);
  writeFileSync(join(dirname(path), "replacement.go"), shippedBytes(inside(file)));
  writeFileSync(join(path, file), "package flatted // modified\n");
  const result = await inspectAfterGitMutation(path, `p="$MC_CHECK_TEST_CHECKOUT"; parent="$(dirname "$p")"
file="$p/${file}"
mv "$file" "$parent/saved-component" && mv "$parent/replacement.go" "$file"`, "", () =>
    inspectPooledCheckInputs(path, PINNED, {
      identityWorkerUrl: new URL("./helpers/restore-scan-component.mjs", import.meta.url),
    }));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "state");
  assert.match(result.reason, /"node_modules\/flatted\/golang\/pkg\/flatted\/flatted\.go"/);
});

test("Go files installed Node packages ship, with their pinned bytes, do not contaminate a clean slot", async (t) => {
  const path = fixture(t);
  install(path, "node_modules/aws-cdk", SHIPPED_GO.slice(0, 4));
  install(path, "node_modules/flatted", SHIPPED_GO.slice(4));
  // Nested, pnpm-style and workspace layouts resolve to their innermost installed package.
  install(path, "node_modules/outer/node_modules/flatted",
    ["node_modules/outer/node_modules/flatted/golang/pkg/flatted/flatted.go"]);
  install(path, "node_modules/.pnpm/flatted@3.4.4/node_modules/flatted",
    ["node_modules/.pnpm/flatted@3.4.4/node_modules/flatted/golang/pkg/flatted/flatted.go"]);
  install(path, "apps/web/node_modules/flatted", ["apps/web/node_modules/flatted/golang/pkg/flatted/flatted.go"]);
  assert.equal(gitIn(path, "status", "--porcelain"), "");
  assert.deepEqual(await inspectPooledCheckInputs(path, PINNED), { ok: true });
  for (const file of SHIPPED_GO) assert.equal(readFileSync(join(path, file), "utf8"), shippedBytes(inside(file)));
});

test("a listed Go file whose bytes changed still quarantines, named and preserved", async (t) => {
  const path = fixture(t);
  install(path, "node_modules/aws-cdk", SHIPPED_GO.slice(0, 4));
  install(path, "node_modules/flatted", SHIPPED_GO.slice(4));
  // A task overwrote the dependency's own source; node_modules is ignored, so Git stays clean.
  const edited = "package flatted\n// leftover diagnostic edit\n";
  writeFileSync(join(path, SHIPPED_GO[4]!), edited);
  assert.equal(gitIn(path, "status", "--porcelain"), "");
  const result = await inspectPooledCheckInputs(path, PINNED);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "state");
  assert.match(result.reason, /1 ignored Go source file\(s\): "node_modules\/flatted\/golang\/pkg\/flatted\/flatted\.go"/);
  assert.match(result.reason, /4 more shipped by installed Node packages were not counted/);
  assert.match(result.reason, /files preserved in place/);
  assert.equal(readFileSync(join(path, SHIPPED_GO[4]!), "utf8"), edited);
});

test("Go in node_modules that no installed package version is pinned to ship still quarantines, naming only those files", async (t) => {
  const path = fixture(t);
  install(path, "node_modules/flatted", SHIPPED_GO.slice(4));
  // A package that ships no pinned Go, a directory that claims the wrong package, and a
  // listed path under a version whose bytes were never pinned.
  install(path, "node_modules/other", ["node_modules/other/go/x.go"]);
  install(path, "node_modules/aws-cdk", ["node_modules/aws-cdk/lib/init-templates/app/go/%name%.template.go"], "not-aws-cdk");
  install(path, "apps/web/node_modules/flatted", ["apps/web/node_modules/flatted/golang/pkg/flatted/flatted.go"],
    "flatted", "3.4.5");
  const residue = [
    // Unrelated work written beside a package's own shipped Go sources.
    "node_modules/flatted/scratch.go",
    "node_modules/flatted/golang/pkg/flatted/diagnostic.go",
    "node_modules/flatted/golang/pkg/flatted/flatted.go.go",
    "node_modules/scratch.go",
    "node_modules/@scope/loose.go",
    "node_modules/leftover/golang/pkg/flatted/flatted.go",
    "node_modules/flatted/node_modules/stray.go",
  ];
  for (const file of residue) {
    mkdirSync(join(path, file, ".."), { recursive: true });
    writeFileSync(join(path, file), "package old\n");
  }
  // A linked manifest is not an installed package's own, and a linked file is not its bytes.
  mkdirSync(join(path, "node_modules/linked/node_modules/flatted/golang/pkg/flatted"), { recursive: true });
  symlinkSync(join(path, "node_modules/flatted/package.json"),
    join(path, "node_modules/linked/node_modules/flatted/package.json"));
  const linked = "node_modules/linked/node_modules/flatted/golang/pkg/flatted/flatted.go";
  writeFileSync(join(path, linked), shippedBytes(inside(linked)));
  install(path, "node_modules/.pnpm/a/node_modules/flatted", []);
  const linkedFile = "node_modules/.pnpm/a/node_modules/flatted/golang/pkg/flatted/flatted.go";
  mkdirSync(join(path, linkedFile, ".."), { recursive: true });
  symlinkSync(join(path, SHIPPED_GO[4]!), join(path, linkedFile));
  const unexplained = [...residue, linked, linkedFile, "node_modules/other/go/x.go",
    "node_modules/aws-cdk/lib/init-templates/app/go/%name%.template.go",
    "apps/web/node_modules/flatted/golang/pkg/flatted/flatted.go"];
  const result = await inspectPooledCheckInputs(path, PINNED);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "state");
  assert.match(result.reason, new RegExp(`${unexplained.length} ignored Go source file\\(s\\)`));
  const listed: string[] = result.reason.match(/"[^"]*"/g) ?? [];
  assert.equal(listed.includes(JSON.stringify(SHIPPED_GO[4])), false, "a shipped file is not listed as evidence");
  for (const entry of listed) assert.ok(unexplained.includes(JSON.parse(entry)), entry);
  assert.match(result.reason, /1 more shipped by installed Node packages were not counted/);
  for (const file of residue) assert.equal(readFileSync(join(path, file), "utf8"), "package old\n");
});

test("a slot with many pinned package copies checks every one and keeps each result", async (t) => {
  const path = fixture(t);
  const copies = 53;
  const edited: string[] = [];
  for (let i = 0; i < copies; i++) {
    const root = `apps/w${String(i).padStart(3, "0")}/node_modules/flatted`;
    const file = `${root}/golang/pkg/flatted/flatted.go`;
    install(path, root, [file]);
    // Spread the edits through the scan, so a lost or reordered result would show.
    if (i % 7 === 3) {
      writeFileSync(join(path, file), "package flatted // edited\n");
      edited.push(file);
    }
  }
  const result = await inspectPooledCheckInputs(path, PINNED);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, new RegExp(`${edited.length} ignored Go source file\\(s\\)`));
  assert.match(result.reason, new RegExp(`${copies - edited.length} more shipped by installed Node packages were not counted`));
  const listed: string[] = (result.reason.match(/"[^"]*"/g) ?? []).map((entry) => JSON.parse(entry));
  assert.deepEqual(listed, edited.slice(0, 8), "exactly the edited copies are listed, in scan order");
});

test("the built-in pins accept the bytes aws-cdk 2.1149.0 and flatted 3.4.4 actually ship", async (t) => {
  // Byte-exact copies from the registry tarballs; see test/fixtures/shipped-node-go/README.md.
  const shippedCopies = join(dirname(fileURLToPath(import.meta.url)), "fixtures/shipped-node-go");
  const path = fixture(t);
  for (const { name, version, files } of SHIPPED_NODE_PACKAGE_GO) {
    mkdirSync(join(path, "node_modules", name), { recursive: true });
    writeFileSync(join(path, "node_modules", name, "package.json"), JSON.stringify({ name, version }));
    for (const inner of Object.keys(files)) {
      const target = join(path, "node_modules", name, inner);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(shippedCopies, `${name}-${version}`, `${inner}.txt`), target);
    }
  }
  assert.deepEqual(
    gitIn(path, "ls-files", "--others", "--ignored", "--exclude-standard", "--", "*.go").split("\n").sort(),
    [...SHIPPED_GO].sort(),
    "the slot holds exactly the five files issue #1837 named",
  );
  assert.equal(gitIn(path, "status", "--porcelain"), "");
  assert.deepEqual(await inspectPooledCheckInputs(path), { ok: true });
});

for (const unreadable of ["package.json", "golang/pkg/flatted/flatted.go"]) {
  test(`a shipped file whose ${unreadable === "package.json" ? "manifest" : "Go source"} cannot be read quarantines, named and preserved`, async (t) => {
    const path = fixture(t);
    install(path, "node_modules/flatted", SHIPPED_GO.slice(4));
    const target = join(path, "node_modules/flatted", unreadable);
    const before = readFileSync(target);
    chmodSync(target, 0);
    let result: Awaited<ReturnType<typeof inspectPooledCheckInputs>>;
    try {
      // Git still lists the file; only reading its bytes fails.
      result = await inspectPooledCheckInputs(path, PINNED);
    } finally {
      chmodSync(target, 0o644);
    }
    assert.equal(result.ok, false, "a read that fails never proves a file is shipped content");
    if (result.ok) return;
    assert.equal(result.category, "state");
    assert.match(result.reason, /1 ignored Go source file\(s\): "node_modules\/flatted\/golang\/pkg\/flatted\/flatted\.go"/);
    assert.match(result.reason, /files preserved in place/);
    assert.ok(readFileSync(target).equals(before), "the unreadable file is left exactly as it was");
  });
}

// Both the shipped Go file and its package's manifest are read only up to 1 MiB.
const ONE_MIB = 1024 * 1024;
const FLATTED_GO = "golang/pkg/flatted/flatted.go";

/** Go bytes of exactly `size`, and a pin of those very bytes, so only the size limit can refuse them. */
function sizedGo(size: number): { bytes: Buffer; pin: ShippedNodePackageGo } {
  const bytes = Buffer.alloc(size, "/");
  bytes.write("package flatted\n");
  return { bytes, pin: { name: "flatted", version: "3.4.4",
    files: { [FLATTED_GO]: createHash("sha256").update(bytes).digest("hex") } } };
}

/** A valid `package.json` for flatted 3.4.4, padded with trailing whitespace to exactly `size` bytes. */
function sizedManifest(size: number): string {
  const json = JSON.stringify({ name: "flatted", version: "3.4.4" });
  return json + " ".repeat(size - json.length);
}

for (const { label, grows } of [
  { label: "a shipped Go file", grows: "go" },
  { label: "a package manifest", grows: "manifest" },
] as const) {
  test(`${label} of exactly 1 MiB is read, and one byte more quarantines with the Go file named and preserved`, async (t) => {
    for (const extra of [0, 1]) {
      const path = fixture(t);
      const go = sizedGo(grows === "go" ? ONE_MIB + extra : 64);
      const manifest = sizedManifest(grows === "manifest" ? ONE_MIB + extra : 64);
      mkdirSync(join(path, "node_modules/flatted/golang/pkg/flatted"), { recursive: true });
      writeFileSync(join(path, "node_modules/flatted/package.json"), manifest);
      writeFileSync(join(path, "node_modules/flatted", FLATTED_GO), go.bytes);
      assert.equal(gitIn(path, "status", "--porcelain"), "");
      const result = await inspectPooledCheckInputs(path, [go.pin]);
      if (extra === 0) {
        assert.deepEqual(result, { ok: true }, `${label} at the limit is inspected and exempt`);
      } else {
        assert.equal(result.ok, false, `${label} one byte over the limit is not exempt`);
        if (result.ok) return;
        assert.equal(result.category, "state");
        assert.match(result.reason, /1 ignored Go source file\(s\): "node_modules\/flatted\/golang\/pkg\/flatted\/flatted\.go"/);
        assert.match(result.reason, /files preserved in place/);
      }
      assert.ok(readFileSync(join(path, "node_modules/flatted", FLATTED_GO)).equals(go.bytes));
      assert.equal(readFileSync(join(path, "node_modules/flatted/package.json"), "utf8"), manifest);
    }
  });
}

test("the built-in pins name exact versions and SHA-256 digests, and reject other bytes", async (t) => {
  const seen = new Set<string>();
  for (const entry of SHIPPED_NODE_PACKAGE_GO) {
    assert.match(entry.version, /^\d+\.\d+\.\d+$/, `${entry.name} pins an exact version`);
    assert.equal(seen.has(`${entry.name}@${entry.version}`), false);
    seen.add(`${entry.name}@${entry.version}`);
    for (const [inner, digest] of Object.entries(entry.files)) {
      assert.match(inner, /\.go$/);
      assert.equal(nodePackageLocation(`node_modules/${entry.name}/${inner}`)?.inner, inner);
      assert.match(digest, /^[a-f0-9]{64}$/);
    }
  }
  assert.deepEqual([...seen].sort(), ["aws-cdk@2.1149.0", "flatted@3.4.4"]);
  // The issue's exact paths and versions, with anything but the tarball bytes, quarantine by default.
  const path = fixture(t);
  install(path, "node_modules/aws-cdk", SHIPPED_GO.slice(0, 4));
  install(path, "node_modules/flatted", SHIPPED_GO.slice(4));
  const result = await inspectPooledCheckInputs(path);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.reason, /5 ignored Go source file\(s\)/);
});

test("a package location is the innermost node_modules entry with something below it", () => {
  assert.deepEqual(nodePackageLocation("node_modules/flatted/golang/pkg/flatted/flatted.go"),
    { root: "node_modules/flatted", name: "flatted", inner: "golang/pkg/flatted/flatted.go" });
  assert.deepEqual(nodePackageLocation("node_modules/@scope/pkg/a.go"),
    { root: "node_modules/@scope/pkg", name: "@scope/pkg", inner: "a.go" });
  assert.deepEqual(nodePackageLocation("node_modules/a/node_modules/b/c.go"),
    { root: "node_modules/a/node_modules/b", name: "b", inner: "c.go" });
  assert.equal(nodePackageLocation("apps/web/node_modules/a/b.go")?.root, "apps/web/node_modules/a");
  for (const loose of ["main.go", "node_modules/x.go", "node_modules/@scope/x.go",
    "node_modules/a/node_modules/x.go", "vendor/node_modules.go", "Node_Modules/a/b.go"]) {
    assert.equal(nodePackageLocation(loose), null, loose);
  }
});

test("an unreadable checkout is an observation failure, never clean", async (t) => {
  const path = fixture(t);
  const result = await inspectPooledCheckInputs(join(path, "missing"));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.category, "observation");
  assert.match(result.reason, /inspection could not complete/);
});

test("an unreadable ignored directory rejects Git's successful but incomplete scan", async (t) => {
  const path = fixture(t);
  const hidden = join(path, ".local");
  mkdirSync(hidden);
  writeFileSync(join(hidden, "diagnostic.go"), "package old\n");
  chmodSync(hidden, 0);
  try {
    const result = await inspectPooledCheckInputs(path);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.category, "observation");
    assert.match(result.reason, /inspection could not complete/);
    assert.match(result.reason, /Permission denied/i);
  } finally {
    chmodSync(hidden, 0o700);
  }
  assert.equal(readFileSync(join(hidden, "diagnostic.go"), "utf8"), "package old\n");
});

for (const variable of ["GIT_LITERAL_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) {
  test(`inherited ${variable} cannot change the Go source scan`, async (t) => {
    const path = fixture(t);
    mkdirSync(join(path, ".local"));
    writeFileSync(join(path, ".local/diagnostic.go"), "package old\n");
    const previous = process.env[variable];
    process.env[variable] = "1";
    try {
      const result = await inspectPooledCheckInputs(path);
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.category, "state");
      assert.match(result.reason, /\.local\/diagnostic\.go/);
    } finally {
      if (previous === undefined) delete process.env[variable];
      else process.env[variable] = previous;
    }
  });
}

test("inherited Git selectors cannot redirect the contamination scan", async (t) => {
  const path = fixture(t);
  writeFileSync(join(path, "diagnostic.go"), "broken\n");
  const previous = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = join(path, "missing-index");
  const previousDir = process.env.GIT_DIR;
  process.env.GIT_DIR = join(path, "missing-git-dir");
  try {
    const result = await inspectPooledCheckInputs(path);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.category, "state");
      assert.match(result.reason, /diagnostic\.go/);
    }
  } finally {
    if (previous === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = previous;
    if (previousDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previousDir;
  }
});
