import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, relative } from "node:path";
import {
  chmodSync,
  closeSync,
  constants,
  cpSync,
  truncateSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { validateNativeSymlinkPublicationBinding } from "../src/server/symlink-publication.ts";
import { nativePlanFiles } from "../src/server/plans/native.ts";
import { WorkflowStore } from "../src/server/workflows/store.ts";
import { WorkflowRepositoryArtifactService } from "../src/server/workflows/repository-artifact/service.ts";
import { sampleCheckoutBoundary, seal } from "../src/server/workflows/repository-artifact/seal.ts";
import { DetachedDigestDirectory } from "../src/server/workflows/repository-artifact/detached-directory.ts";
import { RepositoryArtifactStorage } from "../src/server/workflows/repository-artifact/storage.ts";
import {
  manifestSchema,
  MAX_CAPTURE_OBJECT_BYTES,
  RepositoryCaptureChanged,
  verifyDirectory,
} from "../src/server/workflows/repository-artifact/format.ts";
import { createRepositoryReader } from "../src/server/workflows/persona-workload/reader.ts";
import { deferred } from "./helpers/deferred.ts";
import { tempDir } from "./temp-root.mjs";
import {
  nativeAddon,
  interceptRemovalIO,
  signal,
  SETTLED,
  interceptAllocationSync,
  fixture,
  interruptedCapture,
  interceptDigestSync,
  objects,
  cleanup,
  beforePayloadRemoval,
} from "./helpers/repository-artifact-fixture.ts";

test("a failed removal-slot open restores the private guard mode", () => {
  const guard = tempDir("removal-guard-");
  const fd = openSync(guard, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    writeFileSync(join(guard, "entries"), "fixture");
    chmodSync(guard, 0o600);
    assert.throws(() => nativePlanFiles().openRemovalSlots(fd));
    assert.equal(fstatSync(fd).mode & 0o777, 0o600);
  } finally {
    closeSync(fd);
    chmodSync(guard, 0o700);
    rmSync(guard, { recursive: true });
  }
});

test("repair stops hashing an open file when its deadline expires between reads", async t => {
  const dir = tempDir("repair-hash-");
  const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const bytes = Buffer.alloc(256 * 1024, 1);
    writeFileSync(join(dir, "leaf"), bytes, { mode: 0o600 });
    const [leaf] = await nativePlanFiles().readBoundedRemovalFiles(fd, 1);
    const controller = new AbortController();
    const check = controller.signal.throwIfAborted.bind(controller.signal);
    let checks = 0;
    t.mock.method(controller.signal, "throwIfAborted", () => {
      if (++checks === 3) controller.abort(new Error("repair timed out"));
      check();
    });
    await assert.rejects(DetachedDigestDirectory.verifyFileContents(fd, "leaf", leaf!,
      createHash("sha256").update(bytes).digest("hex"), { seal: true, signal: controller.signal }), /repair timed out/);
    assert.equal(lstatSync(join(dir, "leaf")).mode & 0o777, 0o600);
  } finally { closeSync(fd); rmSync(dir, { recursive: true }); }
});

test("portable layered capture reads and diffs after source deletion, omits sensitive history and executes no filters", async (t) => {
  const f = fixture(t);
  f.write("guide.md", "unchanged standard\n");
  f.write("a", "history\n");
  f.write(".env", "SECRET-committed");
  f.write("removed", "gone");
  f.write("before", "rename");
  f.git("add", ".");
  f.git("commit", "-qm", "base");
  const base = f.git("rev-parse", "HEAD");
  f.write("a", "commit\n");
  f.write(".env", "SECRET-head");
  f.git("commit", "-qam", "head");
  const head = f.git("rev-parse", "HEAD");
  f.git("mv", "before", "after");
  f.write("a", "index\n");
  f.write(".env", "SECRET-staged");
  f.git("add", "-u");
  f.write("a", "working\n");
  f.write(".env", "SECRET-working");
  f.git("update-index", "--split-index");
  f.write(".gitignore", "ignored\n");
  f.write("ignored", "SECRET-ignored");
  f.write("credentials.tmp", "SECRET-untracked");
  f.write("binary", Buffer.from([0, 255]));
  f.write("empty", "");
  f.write("executable", "hello");
  chmodSync(join(f.checkout, "executable"), 0o755);
  symlinkSync("ignored", join(f.checkout, "link"));
  rmSync(join(f.checkout, "removed"));
  f.write(".gitattributes", "a filter=unsafe diff=unsafe\n");
  for (const key of [
    "filter.unsafe.clean",
    "filter.unsafe.smudge",
    "filter.unsafe.process",
    "diff.unsafe.command",
    "diff.unsafe.textconv",
    "core.fsmonitor",
    "credential.helper",
  ])
    f.git("config", key, "touch EXECUTED");
  const idx = readFileSync(join(f.checkout, ".git/index"));
  const one = await f.prepare(base),
    two = await f.prepare(base);
  assert.equal(one.digest, two.digest);
  assert.equal(f.service.artifacts().length, 0);
  assert.deepEqual(idx, readFileSync(join(f.checkout, ".git/index")));
  assert.equal(readFileSync(join(f.checkout, "a"), "utf8"), "working\n");
  assert.equal(existsSync(join(f.checkout, "EXECUTED")), false);
  const first = await f.service.promote(one, f.submission());
  const second = await f.service.promote(two, f.submission());
  const request = f.request(first);
  await assert.rejects(f.service.materialize(request, signal));
  f.activate(first);
  f.activate(second);
  for (const field of ["workloadId", "attemptId", "submissionId", "digest", "locator"])
    await assert.rejects(f.service.materialize({ ...request, [field]: "stale" }, signal));
  assert.equal(existsSync(join(f.root, "leases")), false);
  const artifact = join(f.root, "digests", one.digest);
  for (const name of readdirSync(artifact))
    assert.ok(!readFileSync(join(artifact, name)).includes("SECRET-"));
  rmSync(f.checkout, { recursive: true });
  await f.service.release(second.submissionId);
  await f.service.reconcile();
  const lease = await f.service.materialize(request, signal);
  assert.deepEqual(
    lease.descriptor.retainedRevisions.map((r) => r.id),
    [head],
  );
  const reader = createRepositoryReader({
    view: lease.descriptor,
    objectDirectory: lease.objectDirectory,
    workloadId: request.workloadId,
    attemptId: request.attemptId,
    gitBinary: "git",
    budgets: {},
    signal,
    audit: async () => {},
  });
  assert.equal((await reader.query("read", { path: "a" })).items[0]?.text, "working");
  assert.equal((await reader.query("read", { path: "a", layer: "index" })).items[0]?.text, "index");
  await t.test("materialized reads preserve the untracked file bytes and literal symlink target", async () => {
    for (const [path, expected] of [["executable", "hello"], ["link", "ignored"]] as const) {
      const result = await reader.query("read", { path, unit: "byte" });
      assert.deepEqual(result.items.map(item => item.text), [Buffer.from(expected).toString("base64")], path);
    }
  });
  assert.equal((await reader.query("read", { path: ".env" })).code, "denied_path");
  for (const [pair, removed, added] of [
    ["base_head", "history", "commit"],
    ["head_index", "commit", "index"],
    ["index_worktree", "index", "working"],
    ["base_worktree", "history", "working"],
  ]) {
    const result = await reader.query("git_diff", { pair, paths: ["a"] });
    assert.equal(result.status, "ok");
    assert.deepEqual(result.items.map(item => [item.path, item.text]),
      [["a", `--- a/a\n+++ b/a\n@@ -1,1 +1,1 @@\n-${removed}\n+${added}\n`]], pair);
  }
  const log = await reader.query("git_log", {});
  assert.equal(log.itemCount, 1);
  assert.equal(log.historyTruncated, true);
  assert.equal((await reader.query("git_show", { revision: head, patch: true })).code, "history_boundary");
  assert.equal((await reader.query("git_show", { revision: base })).code, "revision_out_of_range");
  assert.equal(
    (await reader.query("git_blame", { revision: head, path: "a", startLine: 1, endLineExclusive: 2 }))
      .itemCount,
    1,
  );
  assert.equal((await reader.query("git_show", { revision: "a".repeat(40) })).code, "revision_out_of_range");
  const launch = join(f.root, "launch.json"),
    auditPath = join(f.root, "audit.jsonl");
  writeFileSync(auditPath, "");
  writeFileSync(
    launch,
    JSON.stringify({
      view: lease.descriptor,
      objectDirectory: lease.objectDirectory,
      gitBinary: "git",
      workloadId: request.workloadId,
      attemptId: request.attemptId,
      budgets: {},
      auditPath,
      deadline: Date.now() + 30000,
    }),
  );
  const client = new Client({ name: "artifact-round-trip", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "src/repository-mcp/server.ts"],
    env: { PATH: process.env.PATH!, REPOSITORY_MCP_DESCRIPTOR: launch },
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    for (const [path, expected] of [
      ["a", "working"],
      ["guide.md", "unchanged standard"],
      [".env", "denied_path"],
    ] as const) {
      const reply = await client.callTool({ name: "read", arguments: { path } });
      const content = reply.content as Array<{ text: string }>;
      const result = JSON.parse(content[0]!.text);
      assert.equal(result.code ?? result.items[0].text, expected);
    }
    for (const [name, args, expected] of [
      ["glob", { glob: "*.md" }, "guide.md"],
      ["search", { query: "unchanged standard", caseSensitive: true }, "guide.md"],
      ["git_diff", { pair: "base_worktree", paths: ["a"] }, "working"],
    ] as const) {
      const reply = await client.callTool({ name, arguments: args });
      const result = JSON.parse((reply.content as Array<{ text: string }>)[0]!.text);
      assert.equal(result.status, "ok");
      assert.ok(JSON.stringify(result.items).includes(expected), name);
    }
  } finally {
    await client.close();
    await transport.close();
  }
  const entries = lease.descriptor.worktree;
  assert.ok(entries.find((e) => e.path === "removed")?.classifications.includes("deleted"));
  assert.deepEqual(entries.find((e) => e.path === "a")?.classifications, ["committed", "staged", "unstaged"]);
  assert.equal(entries.find((e) => e.path === "link")?.kind, "symlink");
  assert.equal(entries.find((e) => e.path === "binary")?.binary, true);
  assert.ok(!entries.some((e) => e.path === "ignored"));
  assert.ok(entries.some((e) => e.path === "empty"));
  await lease.release();
  await t.waitFor(() => assert.equal(existsSync(lease.objectDirectory), false), SETTLED);
  await f.service.release(first.submissionId);
  await f.service.reconcile();
  assert.equal(existsSync(artifact), false);
});

test("startup removes only marked abandoned candidates and releases stranded provisional claims", async (t) => {
  const f = fixture(t);
  const pending = interruptedCapture(f, f.submission());
  const unowned = join(f.root, "pending", randomUUID());
  mkdirSync(unowned);
  symlinkSync(f.checkout, join(f.root, "pending", randomUUID()));
  assert.ok(existsSync(join(f.root, "digests", pending.digest)));
  const warnings = t.mock.method(console, "warn", () => {});
  const result = await f.service.reconcile();
  assert.equal(result.orphans, 2);
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]).sort(), [
    "[workflow] event=repository_orphan_cleanup error=ENOENT",
    "[workflow] event=repository_orphan_cleanup error=artifact_unavailable",
  ]);
  assert.ok(existsSync(unowned) && existsSync(f.checkout));
  assert.ok(!existsSync(join(f.root, "pending", pending.id)));
  assert.ok(!existsSync(join(f.root, "digests", pending.digest)));
});

for (const changed of [false, true]) {
  test(`restart allows a still-capturing submission to reclaim a ${changed ? "different" : "shared"} digest`, async (t) => {
    const f = fixture(t);
    f.write("a", "original");
    const holder = await f.service.promote(await f.prepare(), f.submission());
    f.activate(holder);
    const retryId = f.submission();
    const interrupted = await f.service.promote(await f.prepare(), retryId);
    assert.equal(interrupted.digest, holder.digest);
    interruptedCapture(f); // A new process runs startup reconciliation.
    await f.service.reconcile();
    const claim = () => f.db.prepare(
      "SELECT digest,state,created_at,activated_at,released_at FROM workflow_repository_snapshot_claims WHERE submission_id=?",
    ).get(retryId);
    const released = claim();
    assert.equal(released?.state, "released");
    assert.ok(released.released_at);
    if (changed) f.write("a", "updated");
    const candidate = await f.prepare();
    f.db.exec("CREATE TEMP TRIGGER refuse_retry BEFORE INSERT ON workflow_repository_snapshot_claims BEGIN SELECT RAISE(ABORT,'injected'); END");
    try {
      await assert.rejects(f.service.promote(candidate, retryId), { code: "artifact_unavailable" });
      assert.deepEqual(claim(), released);
    } finally {
      f.db.exec("DROP TRIGGER refuse_retry");
    }
    const retried = await f.service.promote(candidate, retryId);
    assert.equal(retried.digest !== holder.digest, changed);
    assert.equal(claim()?.state, "provisional");
    assert.equal(claim()?.activated_at, null);
    assert.equal(claim()?.released_at, null);
    await assert.rejects(f.service.materialize(f.request(retried), signal));
    f.activate(retried);
    for (const snapshot of [retried, holder]) {
      const lease = await f.service.materialize(f.request(snapshot), signal);
      assert.equal(lease.identity.digest, snapshot.digest);
      await lease.release();
      await f.service.release(snapshot.submissionId);
      await f.service.reconcile();
    }
  });
}

test("recovery inheritance refuses a child's conflicting digest even after its claim is released", async (t) => {
  const f = fixture(t);
  f.write("review.txt", "original");
  const parent = await f.service.promote(await f.prepare(), f.submission());
  f.activate(parent);
  f.write("review.txt", "changed");
  const child = await f.service.promote(await f.prepare(), f.submission());
  assert.notEqual(child.digest, parent.digest);
  f.db.prepare(`UPDATE workflow_submissions SET run_id=?, segment=1,
    parent_submission_id=?, refinement_reason='evidence_recovery' WHERE id=?`)
    .run(parent.submissionId, parent.submissionId, child.submissionId);
  try {
    for (const state of ["provisional", "released"]) {
      if (state === "released") await f.service.release(child.submissionId);
      assert.throws(() => f.store.inheritRepositoryClaim(child.submissionId), /repository artifact is unavailable/);
      const row = f.db.prepare("SELECT digest,state FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(child.submissionId);
      assert.equal(row?.digest, child.digest);
      assert.equal(row?.state, state);
    }
  } finally {
    await f.service.release(child.submissionId);
    await f.service.release(parent.submissionId);
    await f.service.reconcile();
  }
});

test("one service per root protects live candidates, provisional claims and leases across callers", async (t) => {
  const f = fixture(t);
  f.write("a", "submitted");
  const pending = await f.prepare();
  const first = await f.service.promote(await f.prepare(), f.submission());
  f.activate(first);
  const request = f.request(first);
  f.service.setActiveRequestLookup(undefined);
  await assert.rejects(f.service.materialize(request, signal), { code: "artifact_unavailable" });
  const supervisor = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), f.root);
  assert.equal(supervisor, f.service);
  supervisor.setActiveRequestLookup(f.lookup);
  const lease = await supervisor.materialize(request, signal);
  const second = await supervisor.promote(await f.prepare(), f.submission());
  await Promise.all([supervisor.reconcile(), f.service.reconcile()]);
  assert.ok(existsSync(join(f.root, "pending", pending.id)));
  assert.ok(existsSync(join(lease.objectDirectory, "objects")));
  f.activate(second);
  assert.ok(supervisor.activeSnapshot(second.submissionId));
  await lease.release();
  await f.discardAndWait(pending);
  await supervisor.release(first.submissionId);
  await supervisor.release(second.submissionId);
  await f.service.reconcile();
});

test("verification detects object growth after fstat within the declared size plus one byte", async (t) => {
  const f = fixture(t);
  f.write("file", "submitted");
  const blob = f.git("hash-object", "file");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  const path = realpathSync(join(f.root, "digests", snapshot.digest, blob));
  const expected = lstatSync(path).size;
  const fs = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const open = fs.open;
  let total = 0;
  const inspect = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const fd = await open(...args);
    if (String(args[0]) !== path) return fd;
    const stat = fd.stat.bind(fd);
    t.mock.method(fd, "stat", async () => {
      const observed = await stat();
      chmodSync(path, 0o600);
      truncateSync(path, expected + 4096);
      chmodSync(path, 0o400);
      return observed;
    });
    const read = fd.read.bind(fd);
    t.mock.method(fd, "read", async (buffer: Buffer, offset: number, length: number, position: number) => {
      assert.ok(length <= expected + 1 - total);
      // A short read is possible even before EOF.
      const result = await read(buffer, offset, Math.min(length, 3), position);
      total += result.bytesRead;
      return result;
    });
    return fd;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.service.verify(snapshot, signal), { code: "artifact_unavailable" });
    assert.equal(total, expected + 1);
    assert.equal(f.service.artifacts()[0]?.state, "failed");
  } finally {
    inspect.mock.restore();
    syncBuiltinESMExports();
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  }
});

test("verification authenticates an oversized manifest before allocating space for it", async (t) => {
  const f = fixture(t);
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  const path = join(f.root, "digests", snapshot.digest, "manifest.json");
  chmodSync(path, 0o600);
  truncateSync(path, MAX_CAPTURE_OBJECT_BYTES + 1);
  chmodSync(path, 0o400);
  let largest = 0;
  const allocate = Buffer.allocUnsafe;
  const sizes = t.mock.method(Buffer, "allocUnsafe", (size: number) => {
    largest = Math.max(largest, size);
    return allocate(size);
  });
  try {
    await assert.rejects(f.service.verify(snapshot, signal), { code: "artifact_unavailable" });
    assert.equal(f.service.artifacts()[0]?.state, "failed");
    assert.ok(largest < MAX_CAPTURE_OBJECT_BYTES);
  } finally {
    sizes.mock.restore();
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  }
});

test("transient verification I/O errors preserve ready claims and both submissions can retry", async (t) => {
  const f = fixture(t);
  f.write("file", "shared bytes");
  const first = await f.service.promote(await f.prepare(), f.submission());
  const second = await f.service.promote(await f.prepare(), f.submission());
  f.activate(first);
  f.activate(second);
  assert.equal(first.digest, second.digest);
  const manifest = realpathSync(join(f.root, "digests", first.digest, "manifest.json"));
  const candidate = await f.prepare();
  const incoming = f.submission();
  const before = f.service.activeSnapshot(first.submissionId)!.artifact;
  const fs = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const open = fs.open;
  for (const code of ["EMFILE", "EIO", "ETIMEDOUT"]) {
    const failRead = t.mock.method(fs, "open", (...args: Parameters<typeof open>) => {
      if (String(args[0]) === manifest) throw Object.assign(new Error("read failed"), { code });
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(f.service.verify(first, signal), { code: "artifact_unavailable" });
      await assert.rejects(f.service.materialize(f.request(second), signal), { code: "artifact_unavailable" });
      await assert.rejects(f.service.promote(candidate, incoming), { code: "artifact_unavailable" });
    } finally {
      failRead.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(f.service.activeSnapshot(first.submissionId)?.artifact, before);
    assert.deepEqual(f.service.activeSnapshot(second.submissionId)?.artifact, before);
  }
  await f.discardAndWait(candidate);
  for (const snapshot of [second, first]) {
    const lease = await f.service.materialize(f.request(snapshot), signal);
    assert.equal(lease.identity.digest, first.digest);
    await lease.release();
    assert.equal((await f.service.verify(snapshot, signal)).digest, first.digest);
    await f.service.release(snapshot.submissionId);
  }
  // The last release schedules deletion in the background.
  await f.service.settled();
  assert.deepEqual(f.service.artifacts(), []);
});

test("settled waits for a released digest's scheduled cleanup to finish on disk", async (t) => {
  const f = fixture(t);
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const published = join(f.root, "digests", snapshot.digest);
  const io = nativePlanFiles(), stalled = deferred(), resume = deferred();
  t.signal.addEventListener("abort", resume.resolve, { once: true });
  const restore = interceptRemovalIO(t, { async unlinkEntryAt(...args) {
    stalled.resolve();
    await resume.promise;
    return io.unlinkEntryAt(...args);
  } });
  try {
    await f.service.release(snapshot.submissionId);
    let done = false;
    const settled = f.service.settled().then(() => { done = true; });
    await stalled.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done, false);
    resume.resolve();
    await settled;
  } finally { resume.resolve(); restore(); }
  assert.deepEqual(f.service.artifacts(), []);
  assert.equal(existsSync(published), false);
  assert.deepEqual(readdirSync(join(f.root, "digests")), []);
});

test("oversized tracked, untracked and denied worktree files fail capture before any payload read", async (t) => {
  const f = fixture(t);
  const fs = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const open = fs.open;
  const warnings = t.mock.method(console, "warn", () => {});
  const oversized = new Set<string>();
  const read = () => assert.fail("attempted a payload read above the worktree limit");
  const inspect = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const fd = await open(...args);
    if (oversized.has(String(args[0]))) {
      t.mock.method(fd, "read", read);
      t.mock.method(fd, "readFile", read);
    }
    return fd;
  });
  syncBuiltinESMExports();
  try {
    for (const name of ["tracked", "untracked", ".env"]) {
      f.write(name, "small");
      if (name === "tracked") f.git("add", name);
      const file = realpathSync(join(f.checkout, name));
      truncateSync(file, MAX_CAPTURE_OBJECT_BYTES + 1);
      oversized.add(file);
      await assert.rejects(f.service.sampleBoundary(f.checkout, signal), { code: "artifact_unavailable" });
      await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
      rmSync(file);
    }
  } finally {
    inspect.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]), Array.from({ length: 3 }, () => [
    "[workflow] event=repository_boundary error=worktree_file_too_large",
    "[workflow] event=repository_seal error=worktree_file_too_large",
  ]).flat());
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  assert.deepEqual(f.service.artifacts(), []);
});

test("oversized required Git objects in the index, HEAD or base are rejected before payload allocation", async (t) => {
  const f = fixture(t);
  f.write("large", "");
  truncateSync(join(f.checkout, "large"), MAX_CAPTURE_OBJECT_BYTES + 1);
  f.git("add", "large");
  rmSync(join(f.checkout, "large"));
  const alloc = Buffer.allocUnsafe;
  const sizes = t.mock.method(Buffer, "allocUnsafe", (size: number) => {
    assert.ok(size <= MAX_CAPTURE_OBJECT_BYTES, "allocated oversized Git object");
    return alloc(size);
  });
  const warnings = t.mock.method(console, "warn", () => {});
  try {
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" }); // Index only.
    f.git("commit", "-qm", "large staged blob");
    const base = f.git("rev-parse", "HEAD");
    f.git("update-index", "--force-remove", "large");
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" }); // HEAD only.
    const tip = objects(f.checkout).commit(f.git("write-tree"), [], "independent tip");
    f.git("update-ref", "HEAD", tip);
    await assert.rejects(f.prepare(base), { code: "artifact_unavailable" }); // Diff-only base.
  } finally {
    sizes.mock.restore();
  }
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]),
    Array(3).fill("[workflow] event=repository_seal error=git_object_too_large"));
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  assert.deepEqual(f.service.artifacts(), []);
});

test("packed delta reconstruction enforces the allocation limit on the base as well as the selected blob", async (t) => {
  const f = fixture(t);
  const original = randomBytes(1_400_000);
  f.write("data", original);
  f.git("add", "data");
  f.git("commit", "-qm", "original");
  const baseBlob = f.git("rev-parse", ":data");
  f.write("data", original.subarray(0, 850_000));
  f.git("add", "data");
  f.git("commit", "-qm", "shorter revision");
  const selected = f.git("rev-parse", ":data");
  f.git("repack", "-adf");
  const packDir = join(f.checkout, ".git/objects/pack");
  const packIndex = readdirSync(packDir).find(path => path.endsWith(".idx"))!;
  const packed = f.git("verify-pack", "-v", join(packDir, packIndex));
  assert.equal(packed.split("\n").find(row => row.startsWith(selected + " "))?.split(/\s+/).at(-1), baseBlob);
  // Only the smaller blob is reachable from the submitted root.
  const root = objects(f.checkout).commit(f.git("write-tree"), [], "submission");
  f.git("update-ref", "HEAD", root);
  rmSync(join(f.checkout, "data")); // The required index blob must come from the pack.
  const processes = (await import("node:child_process")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const spawn = processes.spawn;
  let capped = false;
  const mock = t.mock.method(processes, "spawn", (command: string, args: string[], options: import("node:child_process").SpawnOptions) => {
    if (args.includes("--batch-command")) {
      assert.equal(options.env?.GIT_ALLOC_LIMIT, String(MAX_CAPTURE_OBJECT_BYTES + 1));
      capped = true;
      options = { ...options, env: { ...options.env, GIT_ALLOC_LIMIT: "1100000" } };
    }
    return spawn(command, args, options);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
    assert.ok(capped);
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  await f.discardAndWait(await f.prepare());
});

test("aggregate required storage is checked across layers before copying any blobs", async (t) => {
  const f = fixture(t, "sha1", new RepositoryArtifactStorage(12_000, 100_000));
  f.write("file", "a".repeat(5_000));
  f.git("add", "file");
  f.git("commit", "-qm", "first");
  f.write("file", "b".repeat(5_000));
  f.git("add", "file");
  f.write("duplicate", "b".repeat(5_000));
  f.write("extra", "c".repeat(4_000));
  const fs = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const write = fs.writeFile;
  let blobWrites = 0;
  const writes = t.mock.method(fs, "writeFile", (...args: Parameters<typeof write>) => {
    if (Buffer.isBuffer(args[1]) && args[1].toString("ascii", 0, 5) === "blob ") blobWrites++;
    return write(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
    assert.equal(blobWrites, 0);
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
    rmSync(join(f.checkout, "extra"));
    const candidate = await f.prepare();
    assert.equal(blobWrites, 2);
    await f.discardAndWait(candidate);
  } finally {
    writes.mock.restore();
    syncBuiltinESMExports();
  }
});

test("required worktree bytes stop boundary sampling and sealing before the next file is opened", async (t) => {
  const f = fixture(t, "sha1", new RepositoryArtifactStorage(2_500, 100_000));
  f.write(".env", "s".repeat(2_000));
  f.write("a", "a".repeat(1_000));
  f.write("b", "a".repeat(1_000));
  f.write("c", "c".repeat(1_000));
  f.write("d", "d".repeat(1_000));
  f.write("last", "unread after refusal");
  const fs = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const open = fs.open;
  const opened: string[] = [];
  const checkout = realpathSync(f.checkout);
  const watch = t.mock.method(fs, "open", (...args: Parameters<typeof open>) => {
    const name = relative(checkout, String(args[0]));
    if ([".env", "a", "b", "c", "d", "last"].includes(name)) opened.push(name);
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    for (const capture of [() => f.service.sampleBoundary(f.checkout, signal), () => f.prepare()]) {
      opened.length = 0;
      await assert.rejects(capture(), { code: "artifact_unavailable" });
      assert.deepEqual(opened, [".env", "a", "b", "c", "d"]);
    }
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
    rmSync(join(f.checkout, "d"));
    await f.discardAndWait(await f.prepare());
  } finally {
    watch.mock.restore();
    syncBuiltinESMExports();
  }
});

test("worktree scan read budget counts denied payloads, duplicate files and literal symlink targets", async (t) => {
  const f = fixture(t);
  f.write(".env", "s".repeat(400));
  f.git("add", "-f", ".env");
  f.write("a", "a".repeat(300));
  f.write("b", "a".repeat(300));
  symlinkSync("a", join(f.checkout, "c"));
  f.write("d", "x");
  const fs = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const open = fs.open;
  const reads: string[] = [];
  const checkout = realpathSync(f.checkout);
  const monitor = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const fd = await open(...args);
    const name = relative(checkout, String(args[0]));
    if ([".env", "a", "b", "d"].includes(name)) {
      const read = fd.read.bind(fd);
      t.mock.method(fd, "read", (buf: Buffer, pos: number, length: number, offset: number) => {
        reads.push(name);
        return read(buf, pos, length, offset);
      });
    }
    return fd;
  });
  syncBuiltinESMExports();
  const input = { checkout: f.checkout, sourceBase: null };
  const pending = () => mkdtempSync(join(dirname(f.checkout), "candidate-"));
  try {
    const limit = { worktreeReadLimit: 1001 };
    for (const capture of [() => sampleCheckoutBoundary(f.checkout, signal, limit), () => seal(input, pending(), signal, limit)]) {
      reads.length = 0;
      await assert.rejects(capture(), { code: "worktree_read_limit" });
      assert.deepEqual([...new Set(reads)], [".env", "a", "b"]);
    }
    const fits = { worktreeReadLimit: 1002 };
    const boundary = await sampleCheckoutBoundary(f.checkout, signal, fits);
    const sealed = await seal(input, pending(), signal, fits);
    assert.equal(sealed.boundary, boundary);
  } finally {
    monitor.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const packed of [false, true]) {
  test(`CRLF normalization charges ${packed ? "packed" : "loose"} staged reads before allocating allowed or denied payloads`, async (t) => {
    for (const denied of [false, true]) {
      const f = fixture(t);
      const names = ["a", "b", "c"].map(name => denied ? ".env." + name : name);
      f.git("config", "core.autocrlf", "true");
      for (const [i, name] of names.entries()) f.write(name, i === 2 ? "c".repeat(8411) : "a".repeat(8113));
      f.git("add", ".");
      f.git("commit", "-qm", "staged contents");
      if (packed) f.git("repack", "-adf");
      for (const name of names) f.write(name, name + "\r\n");
      const prepare = (worktreeReadLimit: number, requiredLimit?: number) => seal(
        { checkout: f.checkout, sourceBase: null }, mkdtempSync(join(dirname(f.checkout), "candidate-")), signal,
        { worktreeReadLimit, storage: new RepositoryArtifactStorage(requiredLimit) });
      const allocate = Buffer.allocUnsafe;
      const sizes: number[] = [];
      const allocations = t.mock.method(Buffer, "allocUnsafe", (size: number) => {
        if (size === 8113 || size === 8411) sizes.push(size);
        return allocate(size);
      });
      try {
        await assert.rejects(prepare(15_000), { code: "worktree_read_limit" });
        assert.deepEqual(sizes, [8113]); // Duplicate staged contents were tested once.
        if (!denied) {
          sizes.length = 0;
          await assert.rejects(prepare(20_000, 5_000), { code: "required_storage_limit" });
          assert.deepEqual(sizes, []);
        }
        await prepare(17_000);
      } finally { allocations.mock.restore(); }
    }
  });
}

test("concurrent and sealed candidates retain their storage reservations until cleanup", async (t) => {
  const f = fixture(t, "sha1", new RepositoryArtifactStorage(128_000, 180_000));
  f.write("file", Buffer.alloc(96_000, 0x61));
  const fs = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const write = fs.writeFile;
  let notifyWrite!: () => void, resumeWrite!: () => void;
  const reached = new Promise<void>(resolve => { notifyWrite = resolve; });
  const resumed = new Promise<void>(resolve => { resumeWrite = resolve; });
  let blobWrites = 0;
  const writes = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof write>) => {
    if (Buffer.isBuffer(args[1]) && args[1].toString("ascii", 0, 5) === "blob ") {
      blobWrites++;
      if (blobWrites === 1) {
        notifyWrite();
        await resumed;
      }
    }
    return write(...args);
  });
  syncBuiltinESMExports();
  try {
    const preparing = f.prepare();
    await Promise.race([reached, preparing.then(() => assert.fail("expected a paused object write"))]);
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
    assert.equal(blobWrites, 1);
    resumeWrite();
    const candidate = await preparing;
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
    assert.equal(blobWrites, 1);
    await f.discardAndWait(candidate);
    const holder = await f.service.promote(await f.prepare(), f.submission());
    await f.discardAndWait(await f.prepare());
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
    await f.service.release(holder.submissionId);
    await f.service.reconcile();
  } finally {
    resumeWrite();
    writes.mock.restore();
    syncBuiltinESMExports();
  }
});

test("cancellation at the manifest write does not diagnose a snapshot store failure", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const controller = new AbortController();
  const reason = new Error("cancel capture");
  const write = storage.write.bind(storage);
  t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
    if (basename(args[1]) === "manifest.tmp") controller.abort(reason);
    await write(...args);
  });
  await assert.rejects(f.service.prepare({ checkout: f.checkout, sourceBase: null }, controller.signal),
    (error: unknown) => error instanceof Error && error.cause === reason && error.message === "Repository artifact unavailable");
  assert.equal(controller.signal.aborted, true);
  await f.service.settled();
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
});

test("first capture reports a startup reconciliation failure and retries before sealing", async (t) => {
  const f = fixture(t);
  const warnings = t.mock.method(console, "warn", () => {});
  const startup = t.mock.method(f.service, "reconcile", async () => {
    throw Object.assign(new Error("private storage details"), { code: "EIO" });
  });
  const before = { ...f.service.status().failuresByCode };
  await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
  assert.deepEqual(f.service.status().failuresByCode, { ...before, artifact_unavailable: before.artifact_unavailable + 1 });
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]), ["[workflow] event=repository_seal error=EIO"]);
  assert.equal(existsSync(join(f.root, "pending")), false);
  startup.mock.restore();
  await f.discardAndWait(await f.prepare());
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
});

test("repair fills missing files from the sealed candidate within the temporary storage allowance", async t => {
  const f = fixture(t, "sha1", new RepositoryArtifactStorage(150_000, 161_000));
  f.write("file", Buffer.alloc(64_000, 0x61));
  f.write("other", Buffer.alloc(24_000, 0x62));
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const charge = f.service.status().bytes;
  const candidate = await f.prepare();
  const published = join(f.root, "digests", holder.digest);
  const surviving = join(published, f.git("hash-object", "file"));
  const inode = lstatSync(surviving, { bigint: true }).ino;
  chmodSync(surviving, 0o600);
  rmSync(join(published, "manifest.json"));
  rmSync(join(published, f.git("hash-object", "other")));

  // The worker releases the charge before it unlinks its .retired proof. Hold that unlink
  // so the charge is observed inside the window, then wait for the worker itself.
  const fsp = (await import("node:fs/promises")).default;
  const unlink = fsp.unlink.bind(fsp);
  let releaseProof!: () => void;
  const proofHeld = new Promise<void>(resolve => { releaseProof = resolve; });
  t.mock.method(fsp, "unlink", async (path: Parameters<typeof unlink>[0]) => {
    if (String(path).endsWith(".retired")) await proofHeld;
    return unlink(path);
  });
  const incoming = await f.service.promote(candidate, f.submission());
  f.activate(incoming);
  assert.ok(await f.service.verify(holder, signal));
  assert.ok(await f.service.verify(incoming, signal));
  await t.waitFor(() => assert.equal(f.service.status().bytes, charge), SETTLED);
  releaseProof();
  await Promise.all(f.service["removals"].values());
  assert.equal(lstatSync(surviving, { bigint: true }).ino, inode);
  assert.equal(lstatSync(surviving).mode & 0o777, 0o400);
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  await f.service.release(holder.submissionId);
  await f.service.release(incoming.submissionId);
  await f.service.reconcile();
});

test("restart charges both abandoned publications while pending capacity defers the second move", async (t) => {
  const f = fixture(t, "sha1", new RepositoryArtifactStorage(100_000, 100_000));
  const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    const [root, checkout] = process.argv.slice(1);
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
    const candidates = [];
    for (const fill of ["a", "b"]) {
      writeFileSync(join(checkout, "file"), fill.repeat(60_000));
      candidates.push(await service.prepare({ checkout, sourceBase: null }, new AbortController().signal));
    }
    console.log(JSON.stringify(candidates));
  `, f.root, f.checkout], { encoding: "utf8" });
  const candidates = JSON.parse(output.trimEnd().split("\n").at(-1)!) as { id: string; digest: string }[];
  const root = realpathSync(f.root);
  mkdirSync(join(root, "digests"));
  const paths = candidates.map(candidate => {
    const pending = join(root, "pending", candidate.id);
    const payload = join(pending, "artifact"), published = join(root, "digests", candidate.digest);
    writeFileSync(join(pending, "promotion"), candidate.digest);
    renameSync(payload, published);
    const bytes = readdirSync(published).reduce((sum, name) => sum + lstatSync(join(published, name)).size, 0);
    return { payload, published, digest: candidate.digest, bytes };
  });
  const restore = interceptRemovalIO(t, {
    async unlinkEntryAt() { throw Object.assign(new Error("busy"), { code: "EBUSY" }); },
  });
  try {
    for (let i = 0; i < 2; i++) {
      await f.service.reconcile();
      const charges = f.db.prepare("SELECT digest,byte_count FROM workflow_repository_digest_removals WHERE rollback_entry='artifact'").all();
      assert.deepEqual(new Map(charges.map(row => [row.digest, row.byte_count])), new Map(paths.map(p => [p.digest, p.bytes])));
      assert.equal(f.service.status().bytes, paths.reduce((sum, p) => sum + p.bytes, 0));
      assert.equal(paths.filter(p => existsSync(p.published)).length, 1);
    }
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
  } finally { restore(); }
  // Directory iteration may retry the refused rename before its peer is removed.
  await f.service.reconcile();
  assert.equal((await f.service.reconcile()).orphans, 0);
  assert.ok(paths.every(p => !existsSync(p.payload) && !existsSync(p.published)));
  assert.equal(f.service.status().bytes, 0);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  await f.discardAndWait(await f.prepare());
});

for (const repair of [false, true]) {
  test(`same-digest ${repair ? "in-place repair" : "deduplication"} attaches a readable claim while its sealed candidate unlink is stalled`, { timeout: 20_000 }, async t => {
    const f = fixture(t);
    f.write("file", "original");
    const holder = await f.service.promote(await f.prepare(), f.submission());
    f.activate(holder);
    const bytes = f.service.status().bytes;
    const candidate = await f.prepare();
    if (repair) rmSync(join(f.root, "digests", holder.digest, f.git("hash-object", "file")));
    const io = nativePlanFiles(), stalled = deferred(), resume = deferred();
    t.signal.addEventListener("abort", resume.resolve, { once: true });
    const restore = interceptRemovalIO(t, { async unlinkEntryAt(parent, name, expected) {
      if (name.startsWith(candidate.id + ".file.")) { stalled.resolve(); await resume.promise; }
      return io.unlinkEntryAt(parent, name, expected);
    } });
    try {
      const next = await f.service.promote(candidate, f.submission());
      f.activate(next);
      assert.equal(f.service.status().bytes, 2 * bytes);
      await stalled.promise;
      for (const snapshot of [holder, next]) {
        const lease = await f.service.materialize(f.request(snapshot), signal);
        assert.equal(lease.identity.digest, candidate.digest);
        await lease.release();
      }
    } finally { resume.resolve(); restore(); }
    assert.equal(await f.settledBytes(), bytes);
    assert.equal(existsSync(join(f.root, "pending", candidate.id)), false);
  });
}

for (const legacy of [false, true]) {
  test(`startup dispatches an unpublished sealed allocation (${legacy ? "legacy manifest" : "durable seal"}) and keeps its charge through unlink`, { timeout: 20_000 }, async t => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    f.write("file", "abandoned");
    const candidate = interruptedCapture(f);
    const pending = join(realpathSync(f.root), "pending", candidate.id);
    if (legacy) {
      const owner = join(pending, "owner.json");
      const marker = JSON.parse(readFileSync(owner, "utf8"));
      delete marker.sealed;
      writeFileSync(owner, JSON.stringify(marker));
    }
    const payload = join(pending, "artifact");
    const bytes = readdirSync(payload).reduce((n, file) => n + lstatSync(join(payload, file)).size, 0);
    assert.equal(existsSync(join(pending, "promotion")), false);
    const io = nativePlanFiles(), stalled = deferred(), resume = deferred();
    t.signal.addEventListener("abort", resume.resolve, { once: true });
    const restore = interceptRemovalIO(t, { async unlinkEntryAt(parent, name, expected) {
      if (name.startsWith(candidate.id + ".file.")) { stalled.resolve(); await resume.promise; }
      return io.unlinkEntryAt(parent, name, expected);
    } });
    try {
      await f.service.reconcile("startup");
      assert.equal(f.service.status().bytes, bytes);
      await stalled.promise;
      assert.equal(storage.allocationBytes(pending), bytes);
      f.write("file", "other snapshot");
      const other = await f.service.promote(await f.prepare(), f.submission());
      f.activate(other);
      assert.ok(await f.service.verify(other, signal));
    } finally { resume.resolve(); restore(); }
    await t.waitFor(() => assert.equal(f.db.prepare("SELECT id FROM workflow_repository_digest_removals WHERE id=?").get(candidate.id), undefined), SETTLED);
    assert.equal(existsSync(pending), false);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  });
}

test("prepare rejects a changed checkout after manifest write while its charged disposal runs in the background", { timeout: 20_000 }, async t => {
  const storage = new RepositoryArtifactStorage(), f = fixture(t, "sha1", storage);
  f.write("file", "before the boundary check");
  const displaced = f.checkout + "-displaced";
  const write = storage.write.bind(storage);
  let pending = "", bytes = 0;
  const hook = t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
    await write(...args);
    if (args[1] === join(args[0], "artifact", "manifest.tmp")) {
      pending = args[0];
      bytes = storage.allocationBytes(pending);
      renameSync(f.checkout, displaced);
    }
  });
  const io = nativePlanFiles(), stalled = deferred(), resume = deferred();
  t.signal.addEventListener("abort", resume.resolve, { once: true });
  const restore = interceptRemovalIO(t, { async unlinkEntryAt(parent, name, expected) {
    if (pending && name.startsWith(basename(pending) + ".file.")) { stalled.resolve(); await resume.promise; }
    return io.unlinkEntryAt(parent, name, expected);
  } });
  try {
    await assert.rejects(f.prepare(), RepositoryCaptureChanged);
    assert.ok(bytes > 0);
    assert.equal(f.service.status().bytes, bytes);
    await stalled.promise;
    assert.equal(storage.allocationBytes(pending), bytes);
    hook.mock.restore();
    renameSync(displaced, f.checkout);
    f.write("file", "another capture");
    const next = await f.service.promote(await f.prepare(), f.submission());
    f.activate(next);
    assert.ok(await f.service.verify(next, signal));
    const published = f.service.activeSnapshot(next.submissionId)!.artifact.byteCount;
    assert.equal(f.service.status().bytes, published + bytes);
    resume.resolve();
    assert.equal(await f.settledBytes(), published);
    assert.equal(existsSync(pending), false);
  } finally { resume.resolve(); restore(); }
});

test("a failed allocation sync after seal marker replacement preserves the prepare error and charge during background removal", { timeout: 20_000 }, async t => {
  const limit = 1024 ** 2;
  const storage = new RepositoryArtifactStorage(limit, limit), f = fixture(t, "sha1", storage);
  f.write("file", "sealed contents");
  let pending: string | undefined;
  const write = storage.write.bind(storage);
  t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
    await write(...args);
    if (args[1] === join(args[0], "artifact", "manifest.tmp")) pending = args[0];
  });
  const failure = Object.assign(new Error("sealed allocation sync failed"), { code: "EIO" });
  let charge = 0;
  const restoreSync = await interceptAllocationSync(t, () => pending, path => {
    const seal = JSON.parse(readFileSync(join(path, "owner.json"), "utf8")).sealed;
    assert.equal(seal.inode, String(lstatSync(join(path, "artifact"), { bigint: true }).ino));
    charge = seal.bytes;
    throw failure;
  });
  const io = nativePlanFiles(), stalled = deferred(), resume = deferred();
  t.signal.addEventListener("abort", resume.resolve, { once: true });
  const restoreUnlink = interceptRemovalIO(t, { async unlinkEntryAt(parent, name, expected) {
    if (pending && name.startsWith(basename(pending) + ".file.")) { stalled.resolve(); await resume.promise; }
    return io.unlinkEntryAt(parent, name, expected);
  } });
  try {
    await assert.rejects(f.prepare(), (error: NodeJS.ErrnoException) => error.code === "artifact_unavailable" && error.cause === failure);
    assert.ok(charge > 0 && pending);
    const ticket = f.db.prepare("SELECT byte_count FROM workflow_repository_digest_removals WHERE id=?");
    assert.equal(ticket.get(basename(pending))?.byte_count, charge);
    await stalled.promise;
    assert.equal(storage.allocationBytes(pending), charge);
    assert.equal(f.service.status().bytes, charge);
    assert.throws(() => storage.checkTemporary(limit), { code: "artifact_storage_limit" });
    restoreSync();
    resume.resolve();
    assert.equal(await f.settledBytes(), 0);
    assert.equal(ticket.get(basename(pending)), undefined);
    assert.equal(existsSync(pending), false);
    // The ticket clears before the final receipt unlink releases the temporary charge.
    await t.waitFor(() => storage.checkTemporary(limit), SETTLED);
  } finally { resume.resolve(); restoreUnlink(); }
});

test("failed seal marker rename preserves the original owner and charges the temporary marker's payload until removal completes", { timeout: 20_000 }, async t => {
  const limit = 1024 ** 2;
  const storage = new RepositoryArtifactStorage(limit, limit), f = fixture(t, "sha1", storage);
  f.write("file", "sealed before replacement");
  const fs = (await import("node:fs")).default, rename = fs.renameSync;
  const failure = Object.assign(new Error("seal marker replacement failed"), { code: "EIO" });
  let pending = "", id = "", bytes = 0;
  const fault = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    const [from, to] = args;
    if (typeof from === "string" && basename(from) === "owner.tmp" && to === join(dirname(from), "owner.json")) {
      const next = JSON.parse(readFileSync(from, "utf8"));
      if (next.sealed) {
        pending = dirname(from);
        id = next.id;
        bytes = next.sealed.bytes;
        const owner = JSON.parse(readFileSync(to, "utf8"));
        assert.equal(owner.sealed, undefined);
        assert.equal(owner.nonce, next.nonce);
        assert.equal(next.sealed.inode, String(lstatSync(join(pending, "artifact"), { bigint: true }).ino));
        throw failure;
      }
    }
    return rename(...args);
  });
  syncBuiltinESMExports();
  const io = nativePlanFiles(), stalled = deferred(), resume = deferred();
  t.signal.addEventListener("abort", resume.resolve, { once: true });
  const restore = interceptRemovalIO(t, { async unlinkEntryAt(parent, name, expected) {
    if (id && name.startsWith(id + ".file.")) { stalled.resolve(); await resume.promise; }
    return io.unlinkEntryAt(parent, name, expected);
  } });
  try {
    await assert.rejects(f.prepare(), (error: NodeJS.ErrnoException) => error.code === "artifact_unavailable" && error.cause === failure);
    await stalled.promise;
    assert.ok(bytes > 0);
    assert.equal(JSON.parse(readFileSync(join(pending, "owner.tmp"), "utf8")).sealed.bytes, bytes);
    assert.equal(JSON.parse(readFileSync(join(pending, "owner.json"), "utf8")).sealed, undefined);
    assert.equal(storage.allocationBytes(pending), bytes);
    assert.equal(f.db.prepare("SELECT byte_count FROM workflow_repository_digest_removals WHERE id=?").get(id)?.byte_count, bytes);
    assert.throws(() => storage.checkTemporary(limit), { code: "artifact_storage_limit" });
    assert.equal(f.service.status().bytes, bytes);
    resume.resolve();
    assert.equal(await f.settledBytes(), 0);
    assert.equal(existsSync(pending), false);
    assert.equal(f.db.prepare("SELECT id FROM workflow_repository_digest_removals WHERE id=?").get(id), undefined);
    await t.waitFor(() => storage.checkTemporary(limit), SETTLED);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  } finally {
    resume.resolve(); restore();
    fault.mock.restore(); syncBuiltinESMExports();
  }
});

test("discard of an unpublished sealed candidate preserves changed object bytes and the full removal charge", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "sealed contents");
  const candidate = await f.prepare();
  const pending = join(realpathSync(f.root), "pending", candidate.id);
  assert.equal(existsSync(join(pending, "promotion")), false);
  const path = join(pending, "artifact", f.git("hash-object", "file"));
  const bytes = storage.allocationBytes(pending);
  const original = readFileSync(path);
  const foreign = Buffer.alloc(original.length, 0x41);
  chmodSync(path, 0o600);
  writeFileSync(path, foreign);
  chmodSync(path, 0o400);
  await f.service.discard(candidate);
  const ticket = f.db.prepare("SELECT byte_count,cleanup_error FROM workflow_repository_digest_removals WHERE id=?");
  assert.equal(ticket.get(candidate.id)?.byte_count, bytes);
  await t.waitFor(() => assert.equal(ticket.get(candidate.id)?.cleanup_error, "deletion_failed"), SETTLED);
  assert.deepEqual(readFileSync(path), foreign);
  assert.equal(storage.allocationBytes(pending), bytes);
  assert.equal(f.service.status().bytes, bytes);
  chmodSync(path, 0o600);
  writeFileSync(path, original);
  chmodSync(path, 0o400);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(f.service.status().bytes, 0);
});

test("discard resolves during stalled unlink and preserves the charge through failed removal and parent sync until retry", { timeout: 20_000 }, async t => {
  const limit = 2 * 1024 ** 2;
  const storage = new RepositoryArtifactStorage(limit, limit);
  const f = fixture(t, "sha1", storage);
  f.write("file", "discarded candidate");
  const discarded = await f.prepare();
  const path = join(realpathSync(f.root), "pending", discarded.id);
  const payload = join(path, "artifact");
  const bytes = readdirSync(payload).reduce((sum, name) => sum + lstatSync(join(payload, name)).size, 0);
  assert.ok(bytes > 0);
  assert.equal(existsSync(join(path, "promotion")), false);
  f.write("file", "other submission");
  const other = await f.prepare();
  const io = nativePlanFiles(), stalled = deferred(), resume = deferred();
  t.signal.addEventListener("abort", resume.resolve, { once: true });
  const restore = interceptRemovalIO(t, { async unlinkEntryAt(parent, name, expected) {
    if (name.startsWith(discarded.id + ".file.")) {
      stalled.resolve();
      await resume.promise;
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return io.unlinkEntryAt(parent, name, expected);
  } });
  const ticket = () => f.db.prepare("SELECT byte_count,cleanup_error FROM workflow_repository_digest_removals WHERE id=?").get(discarded.id);
  const discardedInBackground = f.service.discard(discarded);
  try {
    await stalled.promise;
    assert.equal(await Promise.race([
      discardedInBackground.then(() => true),
      new Promise<boolean>(resolve => setImmediate(resolve, false)),
    ]), true, "discard must resolve before the worker can resume unlink");
    assert.equal(ticket()?.byte_count, bytes);
    const published = await f.service.promote(other, f.submission());
    f.activate(published);
    const lease = await f.service.materialize(f.request(published), signal);
    assert.ok(existsSync(lease.objectDirectory));
    await lease.release();
  } finally { resume.resolve(); restore(); }
  await t.waitFor(() => assert.equal(ticket()?.cleanup_error, "deletion_failed"), SETTLED);
  assert.equal(storage.allocationBytes(path), bytes);
  assert.throws(() => storage.checkTemporary(limit), { code: "artifact_storage_limit" });
  const restoreSync = await interceptDigestSync(t, path, () => {
    if (!existsSync(join(path, "artifact"))) throw Object.assign(new Error("pending directory sync failed"), { code: "EIO" });
  });
  try {
    assert.equal((await f.service.reconcile()).orphans, 1);
    assert.equal(ticket()?.byte_count, bytes);
    assert.equal(storage.allocationBytes(path), bytes);
  } finally { restoreSync(); }
  const namespace = dirname(path);
  const restoreParent = await interceptDigestSync(t, namespace, () => {
    if (!existsSync(path)) throw Object.assign(new Error("pending namespace sync failed"), { code: "EIO" });
  });
  try {
    assert.equal((await f.service.reconcile()).orphans, 1);
    assert.equal(existsSync(path), false);
    assert.equal(ticket()?.byte_count, bytes);
  } finally { restoreParent(); }
  // The allocation is gone. A fresh daemon must restore its budget from the
  // ticket alone while the namespace still cannot be synced.
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    import { RepositoryArtifactStorage } from "./src/server/workflows/repository-artifact/storage.ts";
    const [root, parent, bytes] = process.argv.slice(1);
    const open = fs.open;
    fs.open = async (...args) => {
      const handle = await open(...args);
      if (String(args[0]) === parent) handle.sync = async () => { throw Object.assign(new Error("sync"), { code: "EIO" }); };
      return handle;
    };
    syncBuiltinESMExports();
    const storage = new RepositoryArtifactStorage(2 ** 21, 2 ** 21);
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root, storage);
    assert.equal((await service.reconcile()).orphans, 1);
    storage.checkTemporary(2 ** 21 - Number(bytes));
    assert.throws(() => storage.checkTemporary(2 ** 21 - Number(bytes) + 1), { code: "artifact_storage_limit" });
  `, f.root, namespace, String(bytes)]);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(ticket(), undefined);
  assert.equal(existsSync(path), false);
  storage.checkTemporary(limit);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
});

test("a stalled rollback candidate unlink leaves publication and readers available and both generations charged", { timeout: 20_000 }, async t => {
  const f = fixture(t);
  f.write("file", "retained candidate");
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const bytes = f.service.status().bytes;
  const candidate = interruptedCapture(f);
  const pending = join(realpathSync(f.root), "pending", candidate.id);
  cpSync(join(pending, "artifact"), join(pending, "previous"), { recursive: true });
  writeFileSync(join(pending, "promotion"), holder.digest);
  const other = f.submission();
  const incoming = await f.prepare();
  const io = nativePlanFiles(), stalled = deferred(), resume = deferred();
  t.signal.addEventListener("abort", resume.resolve, { once: true });
  const restore = interceptRemovalIO(t, { async unlinkEntryAt(parent, name, expected) {
    if (name.startsWith(candidate.id + ".file.") && f.db.prepare("SELECT rollback_entry FROM workflow_repository_digest_removals WHERE id=?")
      .get(candidate.id)?.rollback_entry === "artifact") {
      stalled.resolve();
      await resume.promise;
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return io.unlinkEntryAt(parent, name, expected);
  } });
  const recovery = f.service.reconcile();
  try {
    await Promise.race([stalled.promise, recovery.then(() => { throw new Error("candidate bypassed the verified remover"); })]);
    assert.equal(f.service.status().bytes, 2 * bytes);
    const published = await f.service.promote(incoming, other);
    f.activate(published);
    const lease = await f.service.materialize(f.request(published), signal);
    assert.ok(existsSync(lease.objectDirectory));
    await lease.release();
  } finally { resume.resolve(); restore(); }
  assert.equal((await recovery).orphans, 1);
  assert.equal(await f.settledBytes(), 2 * bytes);
  assert.equal(f.db.prepare("SELECT cleanup_error FROM workflow_repository_digest_removals WHERE id=?").get(candidate.id)?.cleanup_error, "deletion_failed");
  const restoreSync = await interceptDigestSync(t, pending, () => {
    if (f.db.prepare("SELECT directory_removed FROM workflow_repository_digest_removals WHERE id=?").get(candidate.id)?.directory_removed) {
      throw Object.assign(new Error("pending parent sync failed"), { code: "EIO" });
    }
  });
  try {
    assert.equal((await f.service.reconcile()).orphans, 1);
    assert.equal(existsSync(join(pending, "artifact")), false);
    assert.equal(f.service.status().bytes, 2 * bytes);
  } finally { restoreSync(); }
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(f.service.status().bytes, bytes);
  assert.equal(existsSync(pending), false);
  assert.ok(await f.service.verify(holder, signal));
  await f.service.release(other);
  await f.service.release(holder.submissionId);
  await f.service.reconcile();
});

test("recovery charges a previous writer's displaced bytes if cleanup still fails", async (t) => {
  const f = fixture(t, "sha1", new RepositoryArtifactStorage(120_000, 160_000));
  f.write("file", Buffer.alloc(80_000));
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const candidate = interruptedCapture(f);
  const pending = join(realpathSync(f.root), "pending", candidate.id);
  const previous = join(pending, "previous"), dest = join(f.root, "digests", holder.digest);
  writeFileSync(join(pending, "promotion"), holder.digest);
  renameSync(dest, previous);
  renameSync(join(pending, "artifact"), dest);

  const restore = interceptRemovalIO(t, {
    async unlinkEntryAt() { throw Object.assign(new Error("busy"), { code: "EBUSY" }); },
  });
  try {
    for (let i = 0; i < 2; i++) assert.equal((await f.service.reconcile()).orphans, 1);
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
    assert.ok(f.service.activeSnapshot(holder.submissionId));
  } finally { restore(); }
  assert.equal((await f.service.reconcile()).orphans, 0);
  await f.discardAndWait(await f.prepare());
  await f.service.release(holder.submissionId);
  await f.service.reconcile();
});

for (const kind of ["pending", "leases"] as const) {
  test(`startup charges an abandoned ${kind} allocation before admitting new writes`, async (t) => {
    const f = fixture(t, "sha1", new RepositoryArtifactStorage(128_000, 160_000));
    f.write("file", randomBytes(96_000));
    const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      const [root, checkout, submission, kind] = process.argv.slice(1);
      const store = new WorkflowStore(), service = WorkflowRepositoryArtifactService.forRoot(store, root);
      const signal = new AbortController().signal;
      const prepare = () => service.prepare({ checkout, sourceBase: null }, signal);
      const snapshot = await service.promote(await prepare(), submission);
      store.commitRepositoryCaptureActivation({ ...snapshot, capture: {
        context: {}, evidence: {}, fingerprint: "fp", repositoryFingerprint: "repo", readiness: null,
      } });
      const request = { ...snapshot, workloadId: "old", attemptId: "old" };
      service.setActiveRequestLookup(() => request);
      if (kind === "pending") await prepare();
      else await service.materialize(request, signal);
      console.log(JSON.stringify(snapshot));
    `, f.root, f.checkout, f.submission(), kind], { encoding: "utf8" });
    const snapshot = JSON.parse(output.trimEnd().split("\n").at(-1)!);
    const parent = join(realpathSync(f.root), kind);
    const [id] = readdirSync(parent);
    const payload = join(parent, id!, kind === "pending" ? "artifact" : "objects");
    const directory = lstatSync(payload, { bigint: true });
    const allocation = lstatSync(dirname(payload), { bigint: true });
    const io = nativePlanFiles();
    const restoreInventory = interceptRemovalIO(t, { async readBoundedRemovalFiles(fd, limit) {
      if (kind === "pending" && fstatSync(fd, { bigint: true }).ino === directory.ino)
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return io.readBoundedRemovalFiles(fd, limit);
    }, async removePlanDirectory(fd, name) {
      if (kind === "leases" && name === "objects" && fstatSync(fd, { bigint: true }).ino === allocation.ino)
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return io.removePlanDirectory(fd, name);
    } });
    const fs = (await import("node:fs")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const remove = fs.rmSync;
    const fault = t.mock.method(fs, "rmSync", (...args: Parameters<typeof remove>) => {
      if (args[0] === payload) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return remove(...args);
    });
    syncBuiltinESMExports();
    try {
      // materialize can be the first caller after restart, before any new capture.
      const request = f.request(snapshot);
      await assert.rejects(kind === "pending" ? f.prepare() : f.service.materialize(request, signal),
        { code: "artifact_unavailable" });
      assert.ok(existsSync(payload));
      assert.equal((await f.service.reconcile()).orphans, 1);
      await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
      await assert.rejects(f.service.materialize(request, signal), { code: "artifact_unavailable" });
      f.write("file", "small");
      await f.discardAndWait(await f.prepare());
    } finally {
      restoreInventory();
      fault.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal((await f.service.reconcile()).orphans, 0);
    assert.equal(existsSync(payload), false);
    const lease = await f.service.materialize(f.request(snapshot), signal);
    await lease.release();
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  });
}

test("an unmeasurable retained lease blocks allocation while independent digests are reclaimed", async t => {
  const { RepositoryOwnership } = await import("../src/server/workflows/repository-artifact/ownership.ts");
  const f = fixture(t, "sha1", new RepositoryArtifactStorage(128_000, 160_000));
  f.write("file", "checkout");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  await f.service.release(snapshot.submissionId);
  const id = randomUUID();
  const dir = join(f.root, "leases");
  const ticket = join(dir, id + ".1.1.cleanup");
  mkdirSync(join(dir, id), { recursive: true });
  writeFileSync(ticket, "");
  t.mock.method(RepositoryOwnership.prototype, "localLease", (key: string) => key === id ? { group_pid: null } : undefined);
  const result = await f.service.reconcile();
  assert.equal(result.orphans, 1);
  assert.equal(f.service.artifacts().some(row => row.digest === snapshot.digest), false);
  assert.ok(existsSync(ticket));
  await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
  rmSync(join(dir, id), { recursive: true });
  assert.equal((await f.service.reconcile()).orphans, 1);
  await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
  rmSync(ticket);
  await assert.rejects(f.service.releaseLocalLease(id, randomUUID()), { code: "artifact_unavailable" });
  await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
});

test("verified reader release returns during stalled object removal and schedules final digest cleanup on settlement", { timeout: 20_000 }, async t => {
  const storage = new RepositoryArtifactStorage(), f = fixture(t, "sha1", storage);
  f.write("file", "reviewed materialization");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  const lease = await f.service.materialize(f.request(snapshot), signal);
  const charge = storage.allocationBytes(lease.objectDirectory);
  const inode = lstatSync(lease.objectDirectory, { bigint: true }).ino;
  await f.service.release(snapshot.submissionId);
  const io = nativePlanFiles(), stalled = deferred(), resume = deferred();
  t.signal.addEventListener("abort", resume.resolve, { once: true });
  const remove = interceptRemovalIO(t, { async removePlanDirectory(parent, name) {
    if (name === "objects" && fstatSync(parent, { bigint: true }).ino === inode) { stalled.resolve(); await resume.promise; }
    return io.removePlanDirectory(parent, name);
  } });
  try {
    const released = lease.release();
    await Promise.race([released, stalled.promise]);
    assert.equal(await Promise.race([released.then(() => true), new Promise<boolean>(resolve => setImmediate(resolve, false))]), true);
    assert.ok(existsSync(join(lease.objectDirectory, "objects")), "release handed off the reader payload");
    await stalled.promise;
    assert.equal(storage.allocationBytes(lease.objectDirectory), charge);
    const published = join(f.root, "digests", snapshot.digest);
    await verifyDirectory(published, snapshot.digest, signal);
    f.write("file", "independent verification");
    const other = await f.service.promote(await f.prepare(), f.submission());
    f.activate(other);
    assert.equal((await f.service.verify(other, signal)).digest, other.digest);
    await lease.release();
    resume.resolve();
    await t.waitFor(() => assert.equal(f.service.artifacts().some(a => a.digest === snapshot.digest), false), SETTLED);
    assert.equal(existsSync(published), false);
    assert.equal(existsSync(lease.objectDirectory), false);
    assert.deepEqual(readdirSync(join(f.root, "leases")), []);
    assert.equal((await f.service.verify(other, signal)).digest, other.digest);
  } finally { resume.resolve(); remove(); }
});

test("reader leases share storage with pending candidates until their directories are removed", async (t) => {
  const storage = new RepositoryArtifactStorage(128_000, 160_000), f = fixture(t, "sha1", storage);
  f.write("file", randomBytes(96_000));
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  const request = f.request(snapshot);
  const first = await f.service.materialize(request, signal);
  await assert.rejects(f.service.materialize(request, signal), { code: "artifact_unavailable" });
  await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
  assert.ok(f.service.activeSnapshot(snapshot.submissionId));
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const parent = dirname(first.objectDirectory), bytes = storage.allocationBytes(first.objectDirectory);
  let failures = 0;
  const restore = await interceptDigestSync(t, parent, () => {
    if (!existsSync(first.objectDirectory)) {
      failures++;
      throw Object.assign(new Error("lease parent sync failed"), { code: "EIO" });
    }
  });
  try {
    await first.release();
    await t.waitFor(() => assert.ok(failures), SETTLED);
    assert.ok(readdirSync(parent).some(name => name.endsWith(".empty")));
    assert.equal(storage.allocationBytes(first.objectDirectory), bytes);
    assert.throws(() => storage.checkTemporary(160_000 - bytes + 1), { code: "artifact_storage_limit" });
    assert.equal((await f.service.reconcile()).orphans, 1);
    await assert.rejects(f.service.materialize(request, signal), { code: "artifact_unavailable" });
  } finally { restore(); }
  assert.equal((await f.service.reconcile()).orphans, 0);
  assert.equal(storage.hasCharge(first.objectDirectory), false);
  assert.ok(!readdirSync(parent).some(name => name.startsWith(basename(first.objectDirectory))));
  storage.checkTemporary(160_000);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  const disk = t.mock.method(fs, "statfsSync", () => ({ bsize: 4096, bavail: 1 }));
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.service.materialize(request, signal), { code: "artifact_unavailable" });
    assert.deepEqual(readdirSync(join(f.root, "leases")), []);
    assert.ok(f.service.activeSnapshot(snapshot.submissionId));
  } finally {
    disk.mock.restore();
    syncBuiltinESMExports();
  }
  const retry = await f.service.materialize(request, signal);
  await retry.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("capture leaves free space on the state volume and releases failed reservations", async (t) => {
  const f = fixture(t);
  f.write("file", "previous");
  const previous = await f.service.promote(await f.prepare(), f.submission());
  f.activate(previous);
  f.write("file", "submitted");
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const observed = fs.statfsSync(f.checkout);
  const disk = t.mock.method(fs, "statfsSync", () => ({ ...observed, bavail: 1 }));
  syncBuiltinESMExports();
  try {
    const before = { ...f.service.status().failuresByCode };
    await assert.rejects(f.prepare(), { code: "artifact_storage_space" });
    assert.deepEqual(f.service.status().failuresByCode, { ...before, artifact_storage_space: before.artifact_storage_space + 1 });
    assert.equal((await f.service.verify(previous, signal)).digest, previous.digest);
    assert.equal(readFileSync(join(f.checkout, "file"), "utf8"), "submitted");
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  } finally {
    disk.mock.restore();
    syncBuiltinESMExports();
  }
  await f.discardAndWait(await f.prepare());
});

test("worktree growth after fstat retries without extending the read buffer", async (t) => {
  const f = fixture(t);
  f.write("growing", "a");
  const path = realpathSync(join(f.checkout, "growing"));
  const fs = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const open = fs.open;
  let grew = false;
  const inspect = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const fd = await open(...args);
    if (String(args[0]) === path && !grew) {
      const stat = fd.stat.bind(fd);
      t.mock.method(fd, "stat", async () => {
        const observed = await stat();
        writeFileSync(path, "grown bytes");
        grew = true;
        return observed;
      });
      const read = fd.read.bind(fd);
      t.mock.method(fd, "read", (buf: Buffer, offset: number, length: number, position: number) => {
        assert.equal(buf.length, 2);
        return read(buf, offset, length, position);
      });
    }
    return fd;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.prepare(), RepositoryCaptureChanged);
  } finally {
    inspect.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(grew);
  await f.discardAndWait(await f.prepare());
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
});

for (const kind of ["pending", "leases"] as const) {
  test(`failed ${kind} cleanup preserves the operation error and reconciliation retries without restart`, async (t) => {
    const f = fixture(t);
    f.write("a", "shared bytes");
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    f.activate(snapshot);
    const promises = (await import("node:fs/promises")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const writeFile = promises.writeFile;
    const code = kind === "pending" ? "ENOSPC" : "ENOENT";
    const warnings = t.mock.method(console, "warn", () => {});
    const write = t.mock.method(promises, "writeFile", (...args: Parameters<typeof writeFile>) => {
      const path = String(args[0]);
      if ((kind === "pending" && path.endsWith("/manifest.tmp")) ||
          (kind === "leases" && path.includes("/leases/") && path.includes("/objects/")))
        throw Object.assign(new Error("private write details"), { code });
      return writeFile(...args);
    });
    const failCleanup = () => { throw Object.assign(new Error("private cleanup details"), { code: "EBUSY" }); };
    // Fail once during payload deletion and once after the owner marker is unlinked.
    const finishLease = cleanup.finalizeCleanupReceipt;
    const cleanupFault = kind === "pending" ? beforePayloadRemoval(t, failCleanup)
      : t.mock.method(cleanup, "finalizeCleanupReceipt", (...args: Parameters<typeof finishLease>) =>
        args[6] === "confirmed" ? failCleanup() : finishLease(...args));
    syncBuiltinESMExports();
    try {
      await assert.rejects(kind === "pending" ? f.prepare() : f.service.materialize(f.request(snapshot), signal),
        { code: kind === "pending" ? "ENOSPC" : "artifact_unavailable" });
    } finally {
      cleanupFault.mock.restore();
      write.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]), [
      `[workflow] event=repository_${kind === "pending" ? "pending" : "lease"}_cleanup error=EBUSY`,
      `[workflow] event=repository_${kind === "pending" ? "seal" : "materialize"} error=${code}`,
    ]);
    const dir = join(f.root, kind);
    const leftovers = readdirSync(dir);
    assert.equal(leftovers.length, kind === "pending" ? 2 : 1);
    const ticket = leftovers.find(name => name.endsWith(kind === "pending" ? ".withdrawn" : ".confirmed"));
    assert.ok(ticket);
    assert.equal(existsSync(join(dir, ticket.replace(/\.cleanup\..+$/, ".cleanup.removing"), "owner.json")), kind === "pending");
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.deepEqual(readdirSync(dir), []);
    const lease = await f.service.materialize(f.request(snapshot), signal);
    await lease.release();
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  });
}

for (const kind of ["pending", "leases"] as const) {
  test(`cleanup ownership survives process exit ${kind === "pending" ? "before" : "after"} removing a ${kind} directory`, async (t) => {
    const storage = new RepositoryArtifactStorage(), f = fixture(t, "sha1", storage);
    f.write("file", "submitted");
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    f.activate(snapshot);
    const request = f.request(snapshot);
    assert.throws(() => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import fs from "node:fs";
      import { join } from "node:path";
      import { syncBuiltinESMExports } from "node:module";
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      const [root, checkout, kind, json] = process.argv.slice(1);
      const request = JSON.parse(json), signal = new AbortController().signal;
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
      service.setActiveRequestLookup(() => request);
      const allocation = kind === "pending" ? await service.prepare({ checkout, sourceBase: null }, signal)
        : await service.materialize(request, signal);
      const path = kind === "pending" ? join(fs.realpathSync(root), kind, allocation.id) : allocation.objectDirectory;
      if (kind === "pending") {
        const { cleanupBinding } = await import("./src/server/workflows/repository-artifact/cleanup-native.ts");
        cleanupBinding().finalizeCleanupReceipt = () => process.exit(71);
      } else {
        const open = fs.promises.open;
        fs.promises.open = async (...args) => {
          const handle = await open(...args);
          if (args[0] === join(fs.realpathSync(root), "leases")) {
            const sync = handle.sync.bind(handle);
            handle.sync = () => fs.existsSync(path) ? sync() : process.exit(71);
          }
          return handle;
        };
      }
      syncBuiltinESMExports();
      if (kind === "pending") await service.discard(allocation);
      else await allocation.release();
    `, f.root, f.checkout, kind, JSON.stringify(request)]), { status: 71 });
    const parent = join(f.root, kind);
    const ticket = readdirSync(parent).find(name => name.endsWith(kind === "pending" ? ".prepared" : ".empty"));
    assert.ok(ticket);
    const path = join(parent, ticket.split(".")[0]!);
    if (kind === "pending") {
      const withdrawn = join(parent, ticket.replace(/\.cleanup\..+$/, ".cleanup.removing"));
      assert.deepEqual(readdirSync(withdrawn), [".receipt"]);
      const original = join(f.checkout, "..", "interrupted-removal");
      renameSync(withdrawn, original);
      mkdirSync(path);
      assert.equal((await f.service.reconcile()).orphans, 1);
      assert.deepEqual(readdirSync(path), []);
      assert.ok(existsSync(join(parent, ticket)));
      rmSync(path, { recursive: true });
      renameSync(original, withdrawn);
    } else {
      assert.equal(existsSync(path), false);
      const { reader } = JSON.parse(readFileSync(join(parent, ticket), "utf8"));
      assert.ok(reader.bytes > 0);
      const restore = await interceptDigestSync(t, realpathSync(parent), () => {
        throw Object.assign(new Error("restart before successful parent sync"), { code: "EIO" });
      });
      try {
        assert.equal((await f.service.reconcile()).orphans, 1);
        assert.equal(storage.allocationBytes(join(realpathSync(parent), ticket.split(".")[0]!)), reader.bytes);
        assert.ok(existsSync(join(parent, ticket)));
      } finally { restore(); }
    }
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.deepEqual(readdirSync(parent), []);
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  });
}

test("failed owner marker writes and renames clean up only their new pending and lease directories", async (t) => {
  const f = fixture(t);
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const other = await f.prepare();
  const lease = await f.service.materialize(f.request(holder), signal);
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const write = fs.writeFileSync, rename = fs.renameSync;
  const warnings = t.mock.method(console, "warn", () => {});
  for (const kind of ["pending", "leases"]) {
    const directory = join(f.root, kind);
    const before = readdirSync(directory);
    for (const operation of ["write", "rename"]) {
      const failure = Object.assign(new Error("marker installation failed"), { code: "EIO" });
      const install = operation === "write"
        ? t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
          if (String(args[0]).endsWith("/owner.tmp")) {
            write(args[0], "{");
            throw failure;
          }
          return write(...args);
        })
        : t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
          if (String(args[0]).endsWith("/owner.tmp")) throw failure;
          return rename(...args);
        });
      syncBuiltinESMExports();
      try {
        await assert.rejects(kind === "pending" ? f.prepare() : f.service.materialize(f.request(holder), signal),
          { code: "artifact_unavailable" });
      } finally {
        install.mock.restore();
        syncBuiltinESMExports();
      }
      assert.deepEqual(readdirSync(directory), before);
      assert.equal((await f.service.reconcile()).orphans, 0);
    }
  }
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]), [
    ...Array(2).fill("[workflow] event=repository_seal error=EIO"),
    ...Array(2).fill("[workflow] event=repository_materialize error=EIO"),
  ]);
  await lease.release();
  await f.discardAndWait(other);
  await f.service.release(holder.submissionId);
  await f.service.reconcile();
});

test("allocation sync failures stop pending and lease writers before their first payload", async (t) => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "submitted");
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const rename = fs.renameSync, fsync = fs.fsyncSync;
  const writes = t.mock.method(storage, "write");
  for (const kind of ["pending", "leases"]) {
    for (let fault = 0; fault < 4; fault++) {
      let allocation = "", observed = 0;
      const install = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
        rename(...args);
        if (String(args[1]).endsWith("/owner.json")) allocation = dirname(String(args[1]));
      });
      const sync = t.mock.method(fs, "fsyncSync", (fd: number) => {
        if (allocation && fs.fstatSync(fd).isDirectory()) {
          const root = dirname(dirname(allocation));
          const expected = [allocation, dirname(allocation), root, dirname(root)][observed]!;
          assert.equal(fs.fstatSync(fd).ino, lstatSync(expected).ino);
          assert.deepEqual(readdirSync(allocation), ["owner.json"]);
          if (observed++ === fault) throw Object.assign(new Error("directory sync failed"), { code: "EIO" });
        }
        fsync(fd);
      });
      syncBuiltinESMExports();
      try {
        await assert.rejects(kind === "pending" ? f.prepare() : f.service.materialize(f.request(holder), signal),
          { code: "artifact_unavailable" });
        assert.equal(observed, fault + 1);
        assert.equal(writes.mock.callCount(), 0);
        assert.deepEqual(readdirSync(join(f.root, kind)), []);
      } finally {
        sync.mock.restore();
        install.mock.restore();
        syncBuiltinESMExports();
      }
    }
  }
  await f.discardAndWait(await f.prepare());
  const retry = await f.service.materialize(f.request(holder), signal);
  await retry.release();
  await f.service.release(holder.submissionId);
  await f.service.reconcile();
});

for (const [operation, replacement] of [
  ["verify", "file"], ["materialize", "symlink"], ["reconcile", "file"], ["verify", "missing"],
] as const) {
  test(`invalid digest namespace fails all ready artifacts during ${operation} (${replacement})`, async (t) => {
    const f = fixture(t);
    f.write("file", "first");
    const first = await f.service.promote(await f.prepare(), f.submission());
    f.activate(first);
    f.write("file", "second");
    const second = await f.service.promote(await f.prepare(), f.submission());
    f.activate(second);
    assert.notEqual(first.digest, second.digest);
    const root = realpathSync(join(f.root, "digests"));
    const run = () => {
      if (operation === "verify") return f.service.verify(first, signal);
      if (operation === "materialize") return f.service.materialize(f.request(first), signal);
      return f.service.reconcile();
    };
    const fs = (await import("node:fs/promises")).default;
    const stat = fs.lstat;
    const fault = t.mock.method(fs, "lstat", async (...args: Parameters<typeof stat>) => {
      if (String(args[0]) === root) throw Object.assign(new Error("read failed"), { code: "EIO" });
      return stat(...args);
    });
    try {
      await assert.rejects(run(), { code: operation === "reconcile" ? "EIO" : "artifact_unavailable" });
    } finally {
      fault.mock.restore();
    }
    for (const s of [first, second]) assert.equal(f.service.activeSnapshot(s.submissionId)?.artifact.state, "ready");

    const saved = root + "-saved";
    renameSync(root, saved);
    if (replacement === "symlink") symlinkSync(saved, root);
    if (replacement === "file") writeFileSync(root, "unrelated bytes");
    await assert.rejects(run(), { code: "artifact_unavailable" });
    for (const s of [first, second]) {
      assert.equal(f.service.activeSnapshot(s.submissionId), null);
      const row = f.service.artifacts().find(a => a.digest === s.digest);
      assert.equal(row?.state, "failed");
      assert.equal(row?.verificationError, "artifact_unavailable");
    }
    if (replacement === "symlink") assert.ok(lstatSync(root).isSymbolicLink());
    if (replacement === "file") assert.equal(readFileSync(root, "utf8"), "unrelated bytes");
    if (replacement !== "missing") rmSync(root);
    else assert.equal(existsSync(root), false);
    renameSync(saved, root);
    const retried = await f.service.promote(await f.prepare(), f.submission());
    assert.equal(retried.digest, second.digest);
    assert.equal(f.service.activeSnapshot(second.submissionId)?.artifact.state, "ready");
    assert.equal(f.service.activeSnapshot(first.submissionId), null);
    for (const s of [first, second, retried]) await f.service.release(s.submissionId);
    await f.service.reconcile();
  });
}

test("materializing a damaged source object fails the shared digest for every holder", async (t) => {
  const f = fixture(t);
  f.write("file", "shared bytes");
  const first = await f.service.promote(await f.prepare(), f.submission());
  const second = await f.service.promote(await f.prepare(), f.submission());
  f.activate(first);
  f.activate(second);
  const path = join(f.root, "digests", first.digest, f.git("hash-object", "file"));
  chmodSync(path, 0o600);
  writeFileSync(path, "blob 12\0broken bytes");
  chmodSync(path, 0o400);
  await assert.rejects(f.service.materialize(f.request(first), signal), { code: "artifact_unavailable" });
  assert.equal(f.service.artifacts().find(row => row.digest === first.digest)?.state, "failed");
  for (const snapshot of [first, second]) {
    assert.equal(f.service.activeSnapshot(snapshot.submissionId), null);
    await f.service.release(snapshot.submissionId);
  }
  assert.deepEqual(readdirSync(join(f.root, "leases")), []);
  await f.service.reconcile();
});

test("artifact readiness guards first activation and a failed artifact permits later running transitions", async (t) => {
  const f = fixture(t);
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const id = snapshot.submissionId;
  assert.throws(() => f.store.setSubmissionState(id, "running"), /repository claim is not active/);
  f.activate(snapshot);
  const warnings = t.mock.method(console, "warn", () => {});
  const cancelled = AbortSignal.abort(new TypeError("private cancellation details"));
  await assert.rejects(f.service.verify(snapshot, cancelled), { code: "artifact_unavailable" });
  rmSync(join(f.root, "digests", snapshot.digest, "manifest.json"));
  await assert.rejects(f.service.materialize(f.request(snapshot), signal), { code: "artifact_unavailable" });
  assert.equal(f.service.artifacts().find(artifact => artifact.digest === snapshot.digest)?.state, "failed");
  await assert.rejects(f.service.verify(snapshot, signal), { code: "artifact_unavailable" });
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]), [
    "[workflow] event=repository_verify error=TypeError",
    "[workflow] event=repository_materialize error=ENOENT",
    "[workflow] event=repository_verify error=artifact_unavailable",
  ]);
  assert.equal(f.store.updateSubmissionCapture(id, { context: {}, evidence: {} }).status, "running");
  f.store.setSubmissionState(id, "waiting_for_session");
  assert.equal(f.store.setSubmissionState(id, "running").status, "running");
  await assert.rejects(f.service.materialize(f.request(snapshot), signal), { code: "artifact_unavailable" });
  await f.service.release(id);
  await f.service.reconcile();
});

test("activation commits captured evidence atomically and corruption and namespace substitution fail closed", async (t) => {
  const f = fixture(t);
  f.write("a", "allowed");
  const c = await f.prepare(),
    s = await f.service.promote(c, f.submission());
  const capture = { context: { head: "captured" }, evidence: { proof: "frozen" }, fingerprint: "captured-fp",
    repositoryFingerprint: "captured-repo", readiness: null };
  const activate = () => f.store.commitRepositoryCaptureActivation({ ...s, capture });
  const initial = f.store.getSubmission(s.submissionId);
  for (const table of ["workflow_submissions", "workflow_repository_snapshot_claims"]) {
    f.db.exec(
      `CREATE TEMP TRIGGER injected BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'injected'); END`,
    );
    assert.throws(activate, /injected/);
    f.db.exec("DROP TRIGGER injected");
    assert.deepEqual(f.store.getSubmission(s.submissionId), initial);
    assert.equal(
      f.db.prepare("SELECT status FROM workflow_submissions WHERE id=?").get(s.submissionId)?.status,
      "capturing",
    );
    assert.equal(
      f.db
        .prepare("SELECT state FROM workflow_repository_snapshot_claims WHERE submission_id=?")
        .get(s.submissionId)?.state,
      "provisional",
    );
  }
  const running = activate();
  assert.deepEqual(f.store.getSubmission(s.submissionId), running);
  assert.deepEqual(running.context, capture.context);
  assert.deepEqual(running.evidence, capture.evidence);
  assert.equal(running.evidenceFingerprint, capture.fingerprint);
  assert.equal(running.repositoryFingerprint, capture.repositoryFingerprint);
  assert.equal(running.status, "running");
  const artifact = join(f.root, "digests", c.digest),
    r = f.request(s);
  const lease = await f.service.materialize(r, signal);
  assert.equal(lease.descriptor.head, null);
  assert.deepEqual(lease.descriptor.retainedRevisions, []);
  await lease.release();
  const obj = join(
    artifact,
    readdirSync(artifact).find((p) => p !== "manifest.json")!,
  );
  chmodSync(obj, 0o600);
  writeFileSync(obj, "corrupt");
  chmodSync(obj, 0o400);
  await assert.rejects(f.service.verify(s, signal));
  assert.equal(f.service.artifacts().find(row => row.digest === s.digest)?.state, "failed");
  rmSync(obj);
  await assert.rejects(f.service.materialize(r, signal));
  await t.waitFor(() => assert.deepEqual(readdirSync(join(f.root, "leases")), []), SETTLED);
  f.db.prepare("DELETE FROM workflow_submissions WHERE id=?").run(s.submissionId);
  renameSync(artifact, artifact + "-saved");
  symlinkSync(f.checkout, artifact);
  await f.service.reconcile();
  assert.equal(f.service.artifacts()[0]?.cleanupError, "deletion_failed");
  assert.ok(lstatSync(artifact).isSymbolicLink() && existsSync(f.checkout));
  rmSync(artifact);
  renameSync(artifact + "-saved", artifact);
  await f.service.reconcile();
  assert.ok(!existsSync(artifact));
});

test("promotion repairs an owned corrupt digest from verified bytes and preserves both claims", async (t) => {
  const f = fixture(t);
  f.write("a", "submitted bytes");
  const first = await f.service.promote(await f.prepare(), f.submission());
  f.activate(first);
  const digestDir = join(f.root, "digests", first.digest);
  const object = f.git("hash-object", "a");
  const path = join(digestDir, object);
  const valid = readFileSync(path);
  rmSync(path);
  writeFileSync(path, "corrupt", { mode: 0o400 });
  await assert.rejects(f.service.verify(first, signal));

  const invalid = await f.prepare();
  rmSync(join(f.root, "pending", invalid.id, "artifact", object));
  const id = f.submission();
  await assert.rejects(f.service.promote(invalid, id));
  assert.equal(readFileSync(path, "utf8"), "corrupt");
  await f.discardAndWait(invalid);

  const candidate = await f.prepare();
  const unknown = join(digestDir, "foreign");
  mkdirSync(unknown);
  await assert.rejects(f.service.promote(candidate, id));
  assert.ok(lstatSync(unknown).isDirectory());
  const pending = join(f.root, "pending", candidate.id);
  assert.equal(existsSync(join(pending, "promotion")), false);
  await f.discardAndWait(candidate);
  assert.equal(existsSync(pending), false);
  // Replay an older intent written before discovering the foreign entry.
  const legacy = interruptedCapture(f);
  writeFileSync(join(f.root, "pending", legacy.id, "promotion"), legacy.digest);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.ok(lstatSync(unknown).isDirectory());
  assert.equal(f.service.activeSnapshot(first.submissionId), null);
  rmSync(unknown, { recursive: true });
  const charge = f.service.status().bytes;
  const second = await f.service.promote(await f.prepare(), id);
  const ticket = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=? AND quarantined=1").get(first.digest)!;
  assert.equal(ticket.byte_count, charge);
  const preserved = join(f.root, "digests", ".removing-" + ticket.id, object);
  assert.equal(readFileSync(preserved, "utf8"), "corrupt");
  assert.equal(f.service.status().bytes, 2 * charge);
  assert.equal(second.digest, first.digest);
  f.activate(second);
  assert.deepEqual(readFileSync(path), valid);
  for (const claim of [first, second]) {
    const lease = await f.service.materialize(f.request(claim), signal);
    assert.equal(lease.descriptor.worktree.find(entry => entry.path === "a")?.blob, object);
    await lease.release();
  }
  await f.service.reconcile();
  assert.equal(readFileSync(preserved, "utf8"), "corrupt");
  assert.equal(f.service.status().bytes, 2 * charge);
  rmSync(preserved);
  writeFileSync(preserved, valid, { mode: 0o400 });
  assert.equal((await f.service.reconcile()).deleted, 1);
  assert.equal(existsSync(dirname(preserved)), false);
  assert.equal(f.service.status().bytes, charge);
  assert.deepEqual(readFileSync(path), valid);
  for (const claim of [first, second]) assert.equal((await f.service.verify(claim, signal)).digest, first.digest);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(f.service.status().bytes, charge);
  for (const claim of [first, second]) await f.service.release(claim.submissionId);
  await f.service.reconcile();
  assert.equal(f.service.status().bytes, 0);
});

test("retained corrupt generations consume temporary capacity through restart and release it only after removal", async t => {
  const capacity = 155_000;
  const f = fixture(t, "sha1", new RepositoryArtifactStorage(100_000, capacity));
  f.write("payload", "x".repeat(60_000));
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const charge = f.service.status().bytes;
  assert.ok(2 * charge < capacity && 3 * charge > capacity);
  const object = f.git("hash-object", "payload");
  const path = join(f.root, "digests", holder.digest, object);
  const valid = readFileSync(path);
  rmSync(path);
  writeFileSync(path, "first suspect", { mode: 0o400 });
  const second = await f.service.promote(await f.prepare(), f.submission());
  f.activate(second);
  const ticket = f.db.prepare("SELECT id FROM workflow_repository_digest_removals WHERE quarantined=1").get()!;
  const retired = join(f.root, "digests", ".removing-" + ticket.id, object);
  rmSync(path);
  writeFileSync(path, "second suspect", { mode: 0o400 });
  const incoming = f.submission();
  // A new daemon reconstructs the retained charge before admitting any repairs.
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    import { RepositoryArtifactStorage } from "./src/server/workflows/repository-artifact/storage.ts";
    const [root, checkout, submission, limit] = process.argv.slice(1);
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root, new RepositoryArtifactStorage(100_000, Number(limit)));
    const candidate = await service.prepare({ checkout, sourceBase: null }, new AbortController().signal);
    await assert.rejects(service.promote(candidate, submission), { code: "artifact_unavailable" });
    await service.discard(candidate);
  `, f.root, f.checkout, incoming, String(capacity)], { stdio: "pipe" });
  assert.equal(readFileSync(retired, "utf8"), "first suspect");
  assert.equal(readFileSync(path, "utf8"), "second suspect");
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM workflow_repository_digest_removals").get()!.n, 1);
  assert.equal(f.db.prepare("SELECT 1 FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(incoming), undefined);
  assert.equal(f.service.status().bytes, 2 * charge);
  rmSync(retired);
  writeFileSync(retired, valid, { mode: 0o400 });
  await f.service.reconcile();
  assert.equal(f.service.status().bytes, charge);
  const repaired = await f.service.promote(await f.prepare(), incoming);
  f.activate(repaired);
  assert.equal((await f.service.verify(repaired, signal)).digest, holder.digest);
  assert.deepEqual(readFileSync(path), valid);
  assert.equal(f.service.status().bytes, 2 * charge);
  await f.service.reconcile();
});

test("status counts the enlarged quarantine once after replacement publication fails, then both generations after retry", async t => {
  const f = fixture(t);
  f.write("a", "submitted");
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const originalCharge = f.service.status().bytes;
  const object = f.git("hash-object", "a");
  const root = join(f.root, "digests");
  const published = join(root, holder.digest, object);
  const authentic = readFileSync(published);
  const extra = Buffer.alloc(8192, 1);
  rmSync(published);
  writeFileSync(published, Buffer.concat([authentic, extra]), { mode: 0o400 });

  const candidate = await f.prepare(), incoming = f.submission();
  const io = nativePlanFiles();
  const restore = interceptRemovalIO(t, { renamePlanEntry(...args) {
    if (args[1] === "artifact" && args[2] === holder.digest) {
      throw Object.assign(new Error("replacement publication failed"), { code: "EIO" });
    }
    return io.renamePlanEntry(...args);
  } });
  await assert.rejects(f.service.promote(candidate, incoming), { code: "artifact_unavailable" });
  restore();

  const reservation = f.db.prepare(`SELECT id, byte_count, superseded FROM workflow_repository_digest_removals
    WHERE digest=? AND quarantined=1`).get(holder.digest)!;
  const quarantineCharge = originalCharge + extra.length;
  assert.equal(reservation.byte_count, quarantineCharge);
  assert.equal(reservation.superseded, 0);
  assert.equal(existsSync(join(root, holder.digest)), false);
  const retired = join(root, ".removing-" + reservation.id, object);
  assert.equal(readFileSync(retired).length, authentic.length + extra.length);
  assert.equal(f.service.status().bytes, quarantineCharge);

  // If installation reaches the published name but its parent sync fails,
  // the new claim still rolls back and the current reservation owns the charge.
  const fs = (await import("node:fs")).default;
  const sync = fs.fsyncSync, parent = lstatSync(root, { bigint: true });
  let parentSyncFailed = false;
  const fault = t.mock.method(fs, "fsyncSync", (fd: number) => {
    const dir = fstatSync(fd, { bigint: true });
    if (dir.ino === parent.ino && dir.dev === parent.dev && existsSync(published)) {
      parentSyncFailed = true;
      throw Object.assign(new Error("published parent sync failed"), { code: "EIO" });
    }
    return sync(fd);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.service.promote(candidate, incoming), { code: "artifact_unavailable" });
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(parentSyncFailed);
  assert.deepEqual(readFileSync(published), authentic);
  assert.equal(f.db.prepare("SELECT 1 FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(incoming), undefined);
  assert.equal(f.service.status().bytes, quarantineCharge);

  const replacement = await f.service.promote(candidate, incoming);
  f.activate(replacement);
  assert.deepEqual(readFileSync(published), authentic);
  assert.equal(f.service.status().bytes, quarantineCharge + originalCharge);
  for (const claim of [holder, replacement]) await f.service.release(claim.submissionId);
  await f.service.reconcile();
  assert.equal(f.service.status().bytes, quarantineCharge);
});

for (const occupant of ["vacant", "verified copy"] as const) {
  test(`restart after first publication retains the displaced durable seal and preserves the published name (${occupant})`, async t => {
    const f = fixture(t);
    f.write("file", "sealed before first claim");
    const submission = f.submission();
    const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { createRequire } from "node:module";
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      const [root, checkout, submission, addon] = process.argv.slice(1);
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
      const candidate = await service.prepare({ checkout, sourceBase: null }, AbortSignal.timeout(10_000));
      console.log(JSON.stringify(candidate));
      const require = createRequire(import.meta.url), io = require(addon);
      require.cache[addon].exports = Object.create(io, { renamePlanEntry: { value(...args) {
        io.renamePlanEntry(...args);
        if (args[1] === "artifact" && args[2] === candidate.digest) process.exit(0);
      } } });
      await service.promote(candidate, submission);
      throw new Error("missed first publication rename");
    `, f.root, f.checkout, submission, nativeAddon], { encoding: "utf8" });
    const { id, digest } = JSON.parse(output.trimEnd().split("\n").at(-1)!);
    const pending = join(f.root, "pending", id), payload = join(pending, "artifact");
    const published = join(f.root, "digests", digest), displaced = join(f.root, "displaced");
    const { sealed } = JSON.parse(readFileSync(join(pending, "owner.json"), "utf8"));
    assert.equal(readFileSync(join(pending, "promotion"), "utf8"), sealed.digest);
    assert.equal(sealed.inode, String(lstatSync(published, { bigint: true }).ino));
    assert.ok(sealed.bytes > 0);
    assert.equal(existsSync(payload), false);
    assert.equal(f.service.status().bytes, 0);
    assert.equal(f.db.prepare("SELECT 1 FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(submission), undefined);
    renameSync(published, displaced);
    if (occupant === "verified copy") cpSync(displaced, published, { recursive: true });
    const copy = lstatSync(published, { bigint: true, throwIfNoEntry: false });
    if (copy) {
      assert.notEqual(String(copy.ino), sealed.inode);
      await verifyDirectory(published, digest, signal);
    }
    const ticket = f.db.prepare("SELECT device,inode,byte_count,cleanup_error FROM workflow_repository_digest_removals WHERE id=?");
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await f.service.reconcile()).deleted, 0);
      assert.deepEqual({ ...ticket.get(id) }, {
        device: sealed.device, inode: sealed.inode, byte_count: sealed.bytes, cleanup_error: "deletion_failed",
      });
      assert.equal(f.service.status().bytes, sealed.bytes);
      assert.equal(existsSync(join(pending, "owner.json")), true);
      assert.equal(lstatSync(published, { bigint: true, throwIfNoEntry: false })?.ino, copy?.ino);
      await verifyDirectory(displaced, digest, signal);
      if (copy) await verifyDirectory(published, digest, signal);
    }
    renameSync(displaced, payload);
    assert.equal((await f.service.reconcile()).deleted, 1);
    assert.equal(ticket.get(id), undefined);
    assert.equal(f.service.status().bytes, 0);
    assert.equal(existsSync(pending), false);
    assert.equal((await f.service.reconcile()).deleted, 0);
    assert.equal(lstatSync(published, { bigint: true, throwIfNoEntry: false })?.ino, copy?.ino);
    if (copy) await verifyDirectory(published, digest, signal);
  });
}

test("restart after the abandoned publication moves into pending retires the reserved inode and charge exactly once", async t => {
  const f = fixture(t);
  f.write("file", "abandoned");
  const candidate = interruptedCapture(f);
  const pending = join(f.root, "pending", candidate.id), payload = join(pending, "artifact");
  const digests = join(f.root, "digests"), published = join(digests, candidate.digest);
  const original = lstatSync(payload, { bigint: true });
  const bytes = readdirSync(payload).reduce((sum, name) => sum + lstatSync(join(payload, name)).size, 0);
  writeFileSync(join(pending, "promotion"), candidate.digest);
  mkdirSync(digests);
  renameSync(payload, published);
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { createRequire } from "node:module";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    const [root, addon, digest] = process.argv.slice(1);
    const require = createRequire(import.meta.url), io = require(addon);
    require.cache[addon].exports = Object.create(io, { moveStagedPublicationAsync: { async value(...args) {
      await io.moveStagedPublicationAsync(...args);
      if (args[3] === "rollback") process.exit(0);
    } } });
    await WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root).reconcile();
    throw new Error("missed recovery move");
  `, f.root, nativeAddon, candidate.digest]);
  const row = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE id=?").get(candidate.id)!;
  assert.equal(row.rollback_phase, "reserved");
  assert.equal(row.rollback_entry, "artifact");
  assert.equal(row.inode, String(original.ino));
  assert.equal(lstatSync(payload, { bigint: true }).ino, original.ino);
  assert.equal(existsSync(published), false);
  assert.equal(row.byte_count, bytes);
  assert.equal(f.service.status().bytes, bytes);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(existsSync(pending), false);
  assert.equal(f.service.status().bytes, 0);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
});

for (const boundary of ["published directory", "published leaf", "pending slot"] as const) {
  test(`abandoned publication recovery preserves a substituted ${boundary} and its charge through retry`, async t => {
    const f = fixture(t);
    f.write("file", "sealed checkout");
    const candidate = interruptedCapture(f);
    const pending = join(realpathSync(f.root), "pending", candidate.id);
    const payload = join(pending, "artifact");
    const root = join(realpathSync(f.root), "digests");
    mkdirSync(root);
    const published = join(root, candidate.digest);
    writeFileSync(join(pending, "promotion"), candidate.digest);
    renameSync(payload, published);
    const originalInode = String(lstatSync(published, { bigint: true }).ino);
    const original = join(f.root, "original");
    const leaf = f.git("hash-object", "file");
    const bytes = readdirSync(published).reduce((sum, name) => sum + lstatSync(join(published, name)).size, 0);
    const move = cleanup.moveStagedPublicationAsync;
    let injected = false;
    const intercept = t.mock.method(cleanup, "moveStagedPublicationAsync", (...args: Parameters<typeof move>) => {
      if (!injected && args[3] === "rollback") {
        injected = true;
        if (boundary === "published leaf") {
          renameSync(join(published, leaf), original);
          writeFileSync(join(published, leaf), "unrelated evidence", { flag: "wx" });
        } else {
          const collision = boundary === "pending slot" ? payload : published;
          if (collision === published) renameSync(published, original);
          mkdirSync(collision);
          writeFileSync(join(collision, "manifest.json"), "unrelated evidence");
        }
      }
      return move(...args);
    });
    assert.ok((await f.service.reconcile()).orphans >= 1);
    assert.ok(injected);
    intercept.mock.restore();
    assert.ok((await f.service.reconcile()).orphans >= 1);
    const ticket = f.db.prepare("SELECT inode, byte_count, cleanup_error FROM workflow_repository_digest_removals WHERE id=?").get(candidate.id);
    assert.equal(ticket?.inode, originalInode);
    assert.equal(ticket?.cleanup_error, "deletion_failed");
    assert.equal(ticket?.byte_count, bytes);
    assert.equal(f.service.status().bytes, bytes);
    const foreign = boundary === "published leaf" ? join(payload, leaf)
      : join(boundary === "pending slot" ? payload : published, "manifest.json");
    assert.equal(readFileSync(foreign, "utf8"), "unrelated evidence");
    const saved = join(f.root, "preserved-foreign-entry");
    if (boundary === "published leaf") {
      renameSync(foreign, saved);
      renameSync(original, foreign);
    } else {
      renameSync(dirname(foreign), saved);
      if (boundary === "published directory") renameSync(original, published);
    }
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.equal(f.service.status().bytes, 0);
    assert.equal(readFileSync(boundary === "published leaf" ? saved : join(saved, "manifest.json"), "utf8"), "unrelated evidence");
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  });
}

for (const [title, replacement, legacyHolder] of [
  ["adopting an abandoned published inode transfers its charge to the new holder", false, false],
  ["adopting a distinct verified copy retains both generation charges", true, false],
  ["adopting a distinct copy of a legacy double-charged publication preserves exactly two charges", true, true],
] as const) {
  test(title, async t => {
    const f = fixture(t);
    f.write("file", "submitted");
    const candidate = interruptedCapture(f);
    const pending = join(realpathSync(f.root), "pending", candidate.id);
    const payload = join(pending, "artifact");
    const digests = join(f.root, "digests");
    mkdirSync(digests);
    const published = join(digests, candidate.digest);
    writeFileSync(join(pending, "promotion"), candidate.digest);
    renameSync(payload, published);
    const move = cleanup.moveStagedPublicationAsync;
    const intercept = t.mock.method(cleanup, "moveStagedPublicationAsync", (...args: Parameters<typeof move>) => {
      if (args[3] === "rollback") {
        mkdirSync(payload);
        writeFileSync(join(payload, "foreign"), "keep");
      }
      return move(...args);
    });
    await f.service.reconcile();
    intercept.mock.restore();
    const charge = f.service.status().bytes;
    assert.ok(charge > 0);
    let previousHolder;
    if (legacyHolder) {
      previousHolder = await f.service.promote(await f.prepare(), f.submission());
      f.activate(previousHolder);
      f.db.prepare("UPDATE workflow_repository_digest_removals SET rollback_phase='reserved', byte_count=? WHERE id=?")
        .run(charge, candidate.id);
    }
    const original = join(f.root, "displaced");
    if (replacement) {
      renameSync(published, original);
      cpSync(original, published, { recursive: true });
    }
    const holder = await f.service.promote(await f.prepare(), f.submission());
    f.activate(holder);
    assert.equal(holder.digest, candidate.digest);
    assert.equal(await f.settledBytes(), replacement ? 2 * charge : charge);
    if (previousHolder) {
      assert.ok(await f.service.verify(previousHolder, signal));
      await f.service.release(previousHolder.submissionId);
    }
    assert.equal(readFileSync(join(payload, "foreign"), "utf8"), "keep");
    assert.ok(await f.service.verify(holder, signal));
    if (!replacement) {
      // Reopen the state left by earlier writers that committed the holder
      // without transferring its abandoned reservation.
      f.db.prepare("UPDATE workflow_repository_digest_removals SET rollback_phase='reserved', byte_count=? WHERE id=?")
        .run(charge, candidate.id);
      assert.equal(f.service.status().bytes, 2 * charge);
      execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import assert from "node:assert/strict";
        import { WorkflowStore } from "./src/server/workflows/store.ts";
        import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
        const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), process.argv[1]);
        await service.reconcile();
        assert.equal(service.status().bytes, Number(process.argv[2]));
      `, f.root, String(charge)]);
    }
    await f.service.reconcile();
    assert.equal(f.service.status().bytes, replacement ? 2 * charge : charge);
    assert.equal(readFileSync(join(payload, "foreign"), "utf8"), "keep");
    const saved = join(f.root, "protected-evidence");
    renameSync(payload, saved);
    if (replacement) renameSync(original, payload);
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.ok(!existsSync(pending));
    assert.ok(await f.service.verify(holder, signal));
    assert.equal(f.service.status().bytes, charge);
    await f.service.release(holder.submissionId);
    assert.equal(await f.settledBytes(), 0);
    assert.ok(!existsSync(published));
    assert.equal(readFileSync(join(saved, "foreign"), "utf8"), "keep");
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  });
}

test("publication intent recovers a rename without a committed row and refuses unowned digest directories", async (t) => {
  const f = fixture(t);
  f.write("a", "partial promotion");
  const c = interruptedCapture(f);
  const parent = join(f.root, "pending", c.id),
    dest = join(f.root, "digests", c.digest);
  writeFileSync(join(parent, "promotion"), c.digest);
  mkdirSync(join(f.root, "digests"));
  renameSync(join(parent, "artifact"), dest);
  const foreign = join(f.root, "digests", "a".repeat(64));
  mkdirSync(foreign);
  writeFileSync(join(foreign, "unowned"), "preserve");
  const restore = await interceptDigestSync(t, realpathSync(dirname(dest)), () => {
    throw Object.assign(new Error("directory sync failed"), { code: "EIO" });
  });
  try {
    for (let i = 0; i < 2; i++) {
      assert.equal((await f.service.reconcile()).orphans, 2);
      assert.ok(existsSync(join(parent, "promotion")));
      assert.equal(existsSync(dest), false);
    }
  } finally { restore(); }
  assert.equal((await f.service.reconcile()).orphans, 1);
  assert.ok(existsSync(foreign));
  assert.ok(!existsSync(parent) && !existsSync(dest));
});

test("publication sync failures before and after rename roll back the claim and permit retry", async (t) => {
  const f = fixture(t);
  f.write("a", "sealed");
  const c = await f.prepare(), id = f.submission();
  const root = realpathSync(f.root), pending = join(root, "pending", c.id);
  const src = join(pending, "artifact"), dest = join(root, "digests", c.digest);
  const files = readdirSync(src).map(name => join(src, name));
  const fs = (await import("node:fs")).default;
  const fsp = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const open = fsp.open, openSync = fs.openSync, sync = fs.fsyncSync, rename = fs.renameSync, write = fs.writeFileSync;
  const dirs = new Map<number, string>(), events: string[] = [];
  let fault: "read" | "file" | "parent" | null = "read";
  const ioError = () => Object.assign(new Error("sync failure"), { code: "EIO" });
  t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
    if (fault === "read" && String(args[0]) === join(src, "manifest.json"))
      throw Object.assign(new Error("private read failure"), { code: "EIO" });
    const fd = await open(...args);
    const path = String(args[0]);
    if (dirname(path) === src || dirname(path) === dest) {
      const flush = fd.sync.bind(fd);
      t.mock.method(fd, "sync", async () => {
        if (fault === "file") throw ioError();
        await flush();
        events.push(path);
      });
    }
    return fd;
  });
  t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
    const fd = openSync(...args);
    if (typeof args[1] === "number" && (args[1] & fs.constants.O_DIRECTORY)) dirs.set(fd, String(args[0]));
    else dirs.delete(fd);
    return fd;
  });
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    const path = dirs.get(fd);
    if (fault === "parent" && path === dirname(dest) && existsSync(dest)) throw ioError();
    sync(fd);
    if (path) events.push(path);
  });
  t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
    write(...args);
    if (String(args[0]) === join(pending, "promotion.tmp") && typeof args[2] === "object" && args[2]?.flush)
      events.push("flushed intent");
  });
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    rename(...args);
    if (String(args[1]) === join(pending, "promotion")) events.push("installed intent");
  });
  const io = nativePlanFiles();
  interceptRemovalIO(t, { renamePlanEntry(...args) {
    io.renamePlanEntry(...args);
    if (args[1] === "artifact" && args[2] === c.digest) events.push("published");
  } });
  syncBuiltinESMExports();
  try {
    for (const failure of ["read", "file", "parent"] as const) {
      fault = failure;
      await assert.rejects(f.service.promote(c, id), {
        code: "artifact_unavailable",
        message: failure === "read" ? "Repository artifact unavailable" : /Repository snapshot write failed/,
      });
      assert.equal(existsSync(dest), failure === "parent");
      assert.equal(existsSync(join(pending, "promotion")), failure === "parent");
      assert.equal(f.db.prepare("SELECT 1 FROM workflow_repository_artifacts WHERE digest=?").get(c.digest), undefined);
      assert.equal(f.db.prepare("SELECT 1 FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(id), undefined);
    }
    const beforePublish = events.slice(0, events.indexOf("published"));
    for (const file of files) assert.ok(beforePublish.includes(file), file);
    assert.ok(beforePublish.includes(src));
    const flushed = beforePublish.indexOf("flushed intent"), installed = beforePublish.indexOf("installed intent");
    assert.ok(flushed >= 0 && installed > flushed);
    for (const directory of [pending, dirname(pending), root, dirname(root)])
      assert.ok(beforePublish.slice(installed + 1).includes(directory), directory);
    fault = null;
    events.length = 0;
    const snapshot = await f.service.promote(c, id);
    assert.ok(events.includes(dirname(dest)));
    f.activate(snapshot);
    await f.service.release(id);
    await f.service.reconcile();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

async function interruptFirstPublication(t: TestContext, f: ReturnType<typeof fixture>) {
  f.write("file", "same bytes for both captures");
  const candidate = await f.prepare();
  const pending = join(realpathSync(f.root), "pending", candidate.id);
  const published = join(f.root, "digests", candidate.digest);
  const restore = await interceptAllocationSync(t, () => pending, () => {
    if (existsSync(published) && !existsSync(join(pending, "artifact"))) throw new Error("interrupted after publication rename");
  });
  try {
    await assert.rejects(f.service.promote(candidate, f.submission()), { code: "artifact_unavailable" });
  } finally { restore(); }
  assert.equal(readFileSync(join(pending, "promotion"), "utf8"), candidate.digest);
  assert.equal(existsSync(join(pending, "artifact")), false);
  const { sealed } = JSON.parse(readFileSync(join(pending, "owner.json"), "utf8"));
  assert.equal(String(lstatSync(published, { bigint: true }).ino), sealed.inode);
  assert.ok(sealed.bytes > 0);
  assert.deepEqual(f.service.artifacts(), []);
  return { candidate, pending, published, sealed };
}

test("same-daemon recapture before maintenance preserves the displaced first publication's seal and charge", async t => {
  const f = fixture(t);
  const { candidate, pending, published, sealed } = await interruptFirstPublication(t, f);
  const ticket = f.db.prepare("SELECT device,inode,byte_count,cleanup_error FROM workflow_repository_digest_removals WHERE id=?");
  f.db.exec(`CREATE TEMP TRIGGER refuse_rollback BEFORE INSERT ON workflow_repository_digest_removals
    BEGIN SELECT RAISE(ABORT, 'rollback reservation failed'); END`);
  try {
    await assert.rejects(f.service.discard(candidate), /rollback reservation failed/);
  } finally { f.db.exec("DROP TRIGGER refuse_rollback"); }
  assert.equal(ticket.get(candidate.id), undefined);
  const displaced = join(f.root, "displaced");
  renameSync(published, displaced);
  const replacement = await f.service.promote(await f.prepare(), f.submission());
  assert.equal(replacement.digest, candidate.digest);
  assert.ok(f.activate(replacement));
  const replacementInode = lstatSync(published, { bigint: true }).ino;
  assert.notEqual(String(replacementInode), sealed.inode);
  for (let i = 0; i < 2; i++) {
    await f.service.reconcile();
    assert.deepEqual({ ...ticket.get(candidate.id) }, {
      device: sealed.device, inode: sealed.inode, byte_count: sealed.bytes, cleanup_error: "deletion_failed",
    });
    assert.equal(f.service.status().bytes, 2 * sealed.bytes);
    assert.equal(readFileSync(join(pending, "promotion"), "utf8"), candidate.digest);
    assert.equal(lstatSync(displaced, { bigint: true }).ino.toString(), sealed.inode);
    assert.equal((await f.service.verify(replacement, signal)).digest, candidate.digest);
  }
  renameSync(displaced, join(pending, "artifact"));
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(ticket.get(candidate.id), undefined);
  assert.equal(f.service.status().bytes, sealed.bytes);
  assert.equal(lstatSync(published, { bigint: true }).ino, replacementInode);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
});

test("discard returns while recovered first-publication unlink is paused and releases the charge exactly once", { timeout: 20_000 }, async t => {
  const limit = 1024 ** 2, storage = new RepositoryArtifactStorage(limit, limit);
  const f = fixture(t, "sha1", storage);
  const { candidate, pending, published, sealed } = await interruptFirstPublication(t, f);
  const ticket = f.db.prepare("SELECT byte_count,rollback_phase FROM workflow_repository_digest_removals WHERE id=?");
  const io = nativePlanFiles(), stalled = deferred(), resume = deferred();
  t.signal.addEventListener("abort", resume.resolve, { once: true });
  const restore = interceptRemovalIO(t, { async unlinkEntryAt(parent, name, expected) {
    if (name.startsWith(candidate.id + ".file.")) { stalled.resolve(); await resume.promise; }
    return io.unlinkEntryAt(parent, name, expected);
  } });
  try {
    const discarded = f.service.discard(candidate);
    await stalled.promise;
    assert.equal(await Promise.race([discarded.then(() => true), new Promise<boolean>(resolve => setImmediate(resolve, false))]), true);
    assert.equal(existsSync(published), false);
    assert.deepEqual({ ...ticket.get(candidate.id) }, { byte_count: sealed.bytes, rollback_phase: "ready" });
    assert.equal(storage.allocationBytes(pending), sealed.bytes);
    assert.throws(() => storage.checkTemporary(limit), { code: "artifact_storage_limit" });
    assert.equal(f.service.status().bytes, sealed.bytes);
  } finally { resume.resolve(); restore(); }
  await t.waitFor(() => assert.equal(ticket.get(candidate.id), undefined), SETTLED);
  assert.equal(existsSync(pending), false);
  await t.waitFor(() => storage.checkTemporary(limit), SETTLED);
  assert.equal(f.service.status().bytes, 0);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
});

test("maintenance retries discard after publication recovery sync fails in the same daemon", async t => {
  const storage = new RepositoryArtifactStorage(), f = fixture(t, "sha1", storage);
  f.write("file", "unclaimed first publication");
  const candidate = await f.prepare();
  const pending = join(realpathSync(f.root), "pending", candidate.id), payload = join(pending, "artifact");
  const published = join(f.root, "digests", candidate.digest);
  const charge = storage.allocationBytes(pending);
  const failure = Object.assign(new Error("rollback rename sync failed"), { code: "EIO" });
  const ticket = f.db.prepare("SELECT byte_count,rollback_phase,cleanup_error FROM workflow_repository_digest_removals WHERE id=?");
  const restore = await interceptAllocationSync(t, () => pending, () => {
    if (existsSync(published) && !existsSync(payload)) throw new Error("interrupted publication");
  });
  const restoreRollback = await interceptDigestSync(t, pending, () => {
    if (existsSync(payload) && ticket.get(candidate.id)?.rollback_phase === "reserved") throw failure;
  });
  try {
    await assert.rejects(f.service.promote(candidate, f.submission()), { code: "artifact_unavailable" });
    assert.ok(existsSync(published));
    await assert.rejects(f.service.discard(candidate), error => error === failure);
    assert.equal(readFileSync(join(pending, "promotion"), "utf8"), candidate.digest);
    assert.ok(existsSync(payload));
    assert.deepEqual({ ...ticket.get(candidate.id) }, { byte_count: charge, rollback_phase: "reserved", cleanup_error: "deletion_failed" });
    assert.equal(storage.allocationBytes(pending), charge);
    assert.equal(f.service.status().bytes, charge);
  } finally { restoreRollback(); restore(); }
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(existsSync(pending), false);
  assert.equal(existsSync(published), false);
  assert.equal(ticket.get(candidate.id), undefined);
  assert.equal(f.service.status().bytes, 0);
  await f.service.discard(candidate);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
});

test("ENOSPC publishing the completed manifest discards the pending allocation and preserves the previous snapshot", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "previous snapshot");
  const previous = await f.service.promote(await f.prepare(), f.submission());
  f.activate(previous);
  f.write("file", "new checkout contents");

  const pending = join(realpathSync(f.root), "pending");
  const fault = Object.assign(new Error("cannot publish manifest"), { code: "ENOSPC" });
  const addon = createRequire(import.meta.url).cache[nativeAddon]!;
  const original = validateNativeSymlinkPublicationBinding(addon.exports);
  let allocation = "";
  addon.exports = Object.create(original, {
    renameNoReplaceAsync: { async value(source: string, destination: string) {
      if (basename(source) !== "manifest.tmp") return original.renameNoReplaceAsync(source, destination);
      allocation = dirname(dirname(source));
      assert.equal(dirname(allocation), pending);
      assert.equal(source, join(allocation, "artifact", "manifest.tmp"));
      assert.equal(destination, join(allocation, "artifact", "manifest.json"));
      assert.equal(existsSync(destination), false);
      assert.ok(storage.hasCharge(allocation));
      const staged = readFileSync(source, "utf8");
      manifestSchema.parse(JSON.parse(staged));
      assert.notEqual(createHash("sha256").update(staged).digest("hex"), previous.digest);
      throw fault;
    } },
  });
  try {
    await assert.rejects(f.prepare(), { code: "ENOSPC", cause: fault, message: /Free space on the Mission Control data volume/ });
  } finally {
    addon.exports = original;
  }
  assert.equal(storage.hasCharge(allocation), false);
  assert.deepEqual(readdirSync(pending), []);
  assert.deepEqual(readdirSync(join(f.root, "digests")), [previous.digest]);
  assert.deepEqual(f.service.artifacts().map(row => row.digest), [previous.digest]);
  const active = f.service.activeSnapshot(previous.submissionId);
  assert.ok(active);
  assert.equal((await f.service.verify(active, signal)).digest, previous.digest);
});

for (const code of ["ENOSPC", "EIO"]) test(`${code} during promotion leaves the previous valid snapshot as the only publication`, async t => {
  const f = fixture(t);
  f.write("file", "previous snapshot");
  const previous = await f.service.promote(await f.prepare(), f.submission());
  f.activate(previous);
  f.write("file", "new checkout contents");
  const candidate = await f.prepare();
  assert.notEqual(candidate.digest, previous.digest);
  const nextSubmission = f.submission();
  const fs = (await import("node:fs")).default;
  const original = fs.writeFileSync;
  const intent = join(realpathSync(f.root), "pending", candidate.id, "promotion.tmp");
  const fault = Object.assign(new Error("private promotion write failed at " + intent), { code });
  const write = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof original>) => {
    if (args[0] === intent) throw fault;
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.service.promote(candidate, nextSubmission), {
      code: code === "ENOSPC" ? code : "artifact_unavailable",
      cause: fault,
      message: code === "ENOSPC" ? /Free space on the Mission Control data volume/
        : "Repository snapshot write failed. Check that Mission Control can write to its data volume before capturing again.",
    });
  } finally {
    write.mock.restore();
    syncBuiltinESMExports();
  }
  await f.discardAndWait(candidate);
  assert.equal(f.service.activeSnapshot(nextSubmission), null);
  assert.equal(f.service.activeSnapshot(previous.submissionId)?.digest, previous.digest);
  assert.deepEqual(readdirSync(join(f.root, "digests")), [previous.digest]);
  assert.equal((await f.service.verify(previous, signal)).digest, previous.digest);
  assert.equal(readFileSync(join(f.checkout, "file"), "utf8"), "new checkout contents");
});

test("disk failure and a deferred SQLite failure after rename leave no claim and recover only the marked bytes", async (t) => {
  // A live candidate already holds its reservation. Charging it twice during
  // rollback would exceed this allowance even with no other writers.
  const f = fixture(t, "sha1", new RepositoryArtifactStorage(80_000, 80_000));
  const warnings = t.mock.method(console, "warn", () => {});
  f.write("a", "s".repeat(55_000));
  let failedWrite = false;
  const fs = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const original = fs.writeFile;
  const write = t.mock.method(fs, "writeFile", (...args: Parameters<typeof original>) => {
    if (String(args[0]).endsWith("/manifest.tmp")) {
      failedWrite = true;
      writeFileSync(String(args[0]), "{", { flag: "wx", mode: 0o400 });
      throw Object.assign(new Error("out of space"), { code: "ENOSPC" });
    }
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    const before = { ...f.service.status().failuresByCode };
    await assert.rejects(f.prepare(), { code: "ENOSPC" });
    assert.deepEqual(f.service.status().failuresByCode, { ...before, ENOSPC: before.ENOSPC + 1 });
  } finally {
    write.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(failedWrite);
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  const c = await f.prepare(),
    submissionId = f.submission();
  // COMMIT fails after both SQL writes and the filesystem rename. Rollback cannot undo
  // the rename. Discard uses the durable promotion intent, just as restart would.
  f.db.exec(`CREATE TEMP TABLE parent(id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE deferred_failure(id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER fail_after_publish AFTER INSERT ON workflow_repository_snapshot_claims
      BEGIN INSERT INTO deferred_failure VALUES(1); END;`);
  try {
    await assert.rejects(f.service.promote(c, submissionId), { code: "artifact_unavailable" });
  } finally {
    f.db.exec("DROP TRIGGER fail_after_publish; DROP TABLE deferred_failure; DROP TABLE parent;");
  }
  assert.deepEqual(f.service.artifacts(), []);
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]), [
    "[workflow] event=repository_seal error=ENOSPC",
    "[workflow] event=repository_promote error=ERR_SQLITE_ERROR",
  ]);
  assert.ok(existsSync(join(f.root, "digests", c.digest)));
  await f.discardAndWait(c);
  assert.deepEqual(readdirSync(join(f.root, "digests")), []);
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
});

test("a failed or cancelled capture releases its provisional claim while another submission can reuse the bytes", async (t) => {
  const f = fixture(t);
  for (const status of ["failed", "cancelled"]) {
    const first = await f.service.promote(await f.prepare(), f.submission());
    const second = await f.service.promote(await f.prepare(), f.submission());
    f.db.prepare("UPDATE workflow_submissions SET status=? WHERE id=?").run(status, first.submissionId);
    await f.service.reconcile();
    assert.throws(() => f.activate(first));
    const refused = await f.prepare();
    await assert.rejects(f.service.promote(refused, first.submissionId), { code: "artifact_unavailable" });
    await f.discardAndWait(refused);
    f.activate(second);
    const snapshot = f.service.activeSnapshot(second.submissionId);
    assert.ok(snapshot);
    assert.equal((await f.service.verify(snapshot, signal)).digest, second.digest);
    await f.service.release(second.submissionId);
    await f.service.reconcile();
    assert.equal(f.service.activeSnapshot(second.submissionId), null);
    assert.deepEqual(f.service.artifacts(), []);
  }
});
