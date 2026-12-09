import { waitForWorkerObservation } from "./helpers/worker-observation.ts";
import { cleanupBinding } from "../src/server/workflows/repository-artifact/cleanup-native.ts";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { linkSync, readlinkSync,
  accessSync,
  appendFileSync,
  chmodSync,
  chownSync,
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
import { deflateSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { REPOSITORY_DEFAULT_BUDGETS, REPOSITORY_OPERATION_IDS, type PersonaWorkloadRequest, REPOSITORY_HISTORY_POLICY_V1 } from "../src/shared/repository-access.ts";
import { openDb } from "../src/server/db.ts";
import { validateNativeSymlinkPublicationBinding } from "../src/server/symlink-publication.ts";
import { nativePlanFiles } from "../src/server/plans/native.ts";
import { clearWorkflowTables, WorkflowStore } from "../src/server/workflows/store.ts";
import { WorkflowRepositoryArtifactService } from "../src/server/workflows/repository-artifact/service.ts";
import { supportsDirectoryIdentityWatch } from "../src/server/workflows/repository-artifact/checkout.ts";
import { sampleCheckoutBoundary, seal } from "../src/server/workflows/repository-artifact/seal.ts";
import { DetachedDigestDirectory } from "../src/server/workflows/repository-artifact/detached-directory.ts";
import { RepositoryArtifactStorage } from "../src/server/workflows/repository-artifact/storage.ts";
import { RepositoryOwnership } from "../src/server/workflows/repository-artifact/ownership.ts";
import { descriptor, manifestSchema, MAX_CAPTURE_OBJECT_BYTES, RepositoryCaptureChanged, verifyDirectory } from "../src/server/workflows/repository-artifact/format.ts";
import type { RepositoryMaterializationRequest } from "../src/server/workflows/persona-workload/contracts.ts";
import { createRepositoryReader } from "../src/server/workflows/persona-workload/reader.ts";
import { captureStableWorkflowContext } from "../src/server/workflows/context.ts";

import { cleanupWithSyscallFaults } from "./helpers/repository-cleanup-syscalls.ts";
import { deferred } from "./helpers/deferred.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { tempDir, testTempRoot } from "./temp-root.mjs";

const nativeAddon = ensureNativeStateLockAddon();
function interceptRemovalIO(t: TestContext, overrides: Partial<Pick<ReturnType<typeof nativePlanFiles>, "renamePlanEntry" | "unlinkEntryAt" | "readBoundedRemovalFiles" | "stageRemovalFile" | "linkMissingEntry" | "removePlanDirectory">>) {
  const addon = createRequire(import.meta.url).cache[nativeAddon]!;
  const original = addon.exports;
  const replacement = Object.create(original, Object.getOwnPropertyDescriptors(overrides));
  addon.exports = replacement;
  const restore = () => { if (addon.exports === replacement) addon.exports = original; };
  t.after(restore);
  return restore;
}
const signal = new AbortController().signal;
/**
 * The budget for every wait on BACKGROUND settlement in this file: a scheduled digest cleanup,
 * a background disposal, a released lease. That work is scheduled with `setImmediate` and runs
 * as an asynchronous pass of file-system work, so nothing in it is time-based - but
 * `t.waitFor`'s default one-second budget is, and with the full suite's test files running
 * concurrently that pass can take longer than a second to finish. The assertion is "this
 * eventually settles", not "this settles within a second", so the budget is a ceiling well
 * inside each test's own timeout.
 */
const SETTLED = { timeout: 10_000 } as const;

async function interceptAllocationSync(t: TestContext, allocation: () => string | undefined, intercept: (path: string) => void) {
  const fs = (await import("node:fs")).default;
  const sync = fs.fsyncSync;
  const mock = t.mock.method(fs, "fsyncSync", (fd: number) => {
    const path = allocation();
    if (path) {
      const dir = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      const entry = fstatSync(fd, { bigint: true });
      if (dir && entry.dev === dir.dev && entry.ino === dir.ino) intercept(path);
    }
    return sync(fd);
  });
  syncBuiltinESMExports();
  const restore = () => { mock.mock.restore(); syncBuiltinESMExports(); };
  t.after(restore);
  return restore;
}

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

function fixture(t: TestContext, format = "sha1", storage?: RepositoryArtifactStorage) {
  const temp = tempDir("artifact-fixture-"),
    checkout = join(temp, "source");
  const root = join(temp, "store");
  mkdirSync(checkout);

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: checkout,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: temp, GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  git("init", "-q", "-b", "main", "--object-format=" + format);
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  // Each fixture owns a separate filesystem. Its accounting must cover that
  // same filesystem, including cleanup failures intentionally left by a test.
  const db = openDb();
  clearWorkflowTables(db);
  const store = new WorkflowStore(db);
  const requests = new Map<string, RepositoryMaterializationRequest>();
  const lookup = (id: string) => requests.get(id) ?? null;
  const service = WorkflowRepositoryArtifactService.forRoot(store, root, storage);
  service.setActiveRequestLookup(lookup);
  t.after(async () => {
    // Background cleanup writes this root and the shared database; let it finish before the next fixture.
    await service.settled();
    rmSync(temp, { recursive: true, force: true });
  });
  const write = (name: string, value: string | Buffer) => writeFileSync(join(checkout, name), value);
  function submission() {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO workflow_submissions (id,run_id,round,mode,trigger_source,trigger_key,
      evidence_fingerprint,context_json,evidence_json,status,created_at,updated_at)
      VALUES(?,?,1,'full_workflow','manual',?,'fp','{}','{}','capturing',1,1)`,
    ).run(id, id, id);
    return id;
  }
  function request(snapshot: { digest: string; locator: string; submissionId: string }) {
    const r = { ...snapshot, workloadId: randomUUID(), attemptId: randomUUID() };
    requests.set(r.workloadId, r);
    return r;
  }
  return {
    checkout,
    root,
    git,
    write,
    store,
    service,
    lookup,
    db,
    submission,
    activate: (snapshot: { submissionId: string; digest: string }) =>
      store.commitRepositoryCaptureActivation({ ...snapshot, capture: {
        context: {}, evidence: {}, fingerprint: "fp", repositoryFingerprint: "repo", readiness: null,
      } }),
    request,
    prepare: (sourceBase: string | null = null) => service.prepare({ checkout, sourceBase }, signal),
    async discardAndWait(candidate: Awaited<ReturnType<typeof service.prepare>>) {
      await service.discard(candidate);
      await service["removals"].get(candidate.id);
      const ticket = db.prepare("SELECT id FROM workflow_repository_digest_removals WHERE id=?");
      assert.equal(ticket.get(candidate.id), undefined);
      assert.ok(!readdirSync(join(root, "pending")).some(name => name === candidate.id || name.startsWith(candidate.id + ".")));
    },
  };
}

// Exit with a marked pending directory and, optionally, a second promoted candidate.
// The parent subsequently runs startup recovery with a genuinely fresh in-memory registry.
function interruptedCapture(f: ReturnType<typeof fixture>, submissionId?: string) {
  const output = execFileSync(process.execPath, [
    "--import", "tsx", "--input-type=module", "-e", `
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      const [root, checkout, submission] = process.argv.slice(1);
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
      const prepare = () => service.prepare({ checkout, sourceBase: null }, new AbortController().signal);
      const pending = await prepare();
      if (submission) await service.promote(await prepare(), submission);
      console.log(JSON.stringify(pending));
    `, f.root, f.checkout, ...(submissionId ? [submissionId] : []),
  ], { encoding: "utf8" });
  return JSON.parse(output.trimEnd().split("\n").at(-1)!) as { id: string; digest: string };
}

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
    await t.waitFor(() => assert.equal(f.service.status().bytes, bytes), SETTLED);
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
    await t.waitFor(() => assert.equal(f.service.status().bytes, published), SETTLED);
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
    await t.waitFor(() => assert.equal(f.service.status().bytes, 0), SETTLED);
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
    await t.waitFor(() => assert.equal(f.service.status().bytes, 0), SETTLED);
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
  await t.waitFor(() => assert.equal(f.service.status().bytes, 2 * bytes), SETTLED);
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

test("native removal inventory rejects the first entry beyond the manifest limit and leaves the digest charged", async t => {
  const f = fixture(t);
  f.write("a", "owned");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  const root = join(f.root, "digests", snapshot.digest);
  const charge = f.service.status().bytes;
  const files = readdirSync(root);
  const io = nativePlanFiles();
  const directory = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    assert.equal((await io.readBoundedRemovalFiles(directory, files.length)).length, files.length);
    const extra = join(root, "extra");
    writeFileSync(extra, "foreign");
    await assert.rejects(io.readBoundedRemovalFiles(directory, files.length), { code: "EOVERFLOW" });
    const limits: number[] = [];
    const restore = interceptRemovalIO(t, { readBoundedRemovalFiles(fd, limit) {
      limits.push(limit);
      return io.readBoundedRemovalFiles(fd, limit);
    } });
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
    assert.ok(limits.length && limits.every(limit => limit === files.length));
    assert.equal(f.service.artifacts()[0]!.cleanupError, "deletion_failed");
    assert.equal(f.service.status().bytes, charge);
    assert.deepEqual(new Set(readdirSync(root)), new Set([...files, "extra"]));
    assert.equal(readFileSync(extra, "utf8"), "foreign");
    restore();
    rmSync(extra);
    await f.service.reconcile();
    assert.equal(f.service.status().bytes, 0);
  } finally { closeSync(directory); }
});

for (const boundary of ["before", "after"] as const) {
  test(`restart ${boundary} the quarantine replacement rename restores readability and counts both generations once`, async t => {
    const f = fixture(t);
    f.write("file", "submitted content");
    const holder = await f.service.promote(await f.prepare(), f.submission());
    f.activate(holder);
    const digestRoot = join(f.root, "digests");
    const name = f.git("hash-object", "file");
    const blob = join(digestRoot, holder.digest, name);
    const actual = readFileSync(blob);
    const charge = f.service.status().bytes;
    const foreign = Buffer.concat([actual, Buffer.alloc(8192, 0x78)]);
    rmSync(blob);
    writeFileSync(blob, foreign, { mode: 0o400 });
    const incoming = f.submission();
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { createRequire } from "node:module";
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      const [root, checkout, id, addon, boundary] = process.argv.slice(1);
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
      const candidate = await service.prepare({ checkout, sourceBase: null }, new AbortController().signal);
      const require = createRequire(import.meta.url), io = require(addon);
      require.cache[addon].exports = Object.create(io, { renamePlanEntry: { value(...args) {
        const install = args[1] === "artifact" && args[2] === candidate.digest;
        if (install && boundary === "before") process.exit(0);
        io.renamePlanEntry(...args);
        if (install && boundary === "after") process.exit(0);
      } } });
      await service.promote(candidate, id);
      throw new Error("missed the replacement boundary");
    `, f.root, f.checkout, incoming, nativeAddon, boundary]);
    assert.equal(existsSync(join(digestRoot, holder.digest)), boundary === "after");
    const retire = f.db.prepare("SELECT id,byte_count FROM workflow_repository_digest_removals WHERE digest=? AND quarantined=1").get(holder.digest)!;
    const original = join(digestRoot, ".removing-" + retire.id, name);
    assert.deepEqual(readFileSync(original), foreign);
    assert.equal(retire.byte_count, charge + 8192);
    assert.equal(f.service.activeSnapshot(incoming), null);
    const interruptedInode = boundary === "after" ? lstatSync(join(digestRoot, holder.digest)).ino : null;
    const claim = f.db.prepare("SELECT state FROM workflow_repository_snapshot_claims WHERE submission_id=?");
    assert.equal(claim.get(incoming), undefined);
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), process.argv[1]);
      await service.reconcile("startup");
    `, f.root]);
    assert.equal(claim.get(incoming), undefined);
    if (interruptedInode !== null) assert.equal(lstatSync(join(digestRoot, holder.digest)).ino, interruptedInode);
    assert.deepEqual(readFileSync(blob), actual);
    const lease = await f.service.materialize(f.request(holder), signal);
    await lease.release();
    assert.equal(f.service.status().bytes, f.service.activeSnapshot(holder.submissionId)!.artifact.byteCount + Number(retire.byte_count));
    assert.equal((await f.service.reconcile()).deleted, 0);
    assert.equal(f.service.status().bytes, 2 * charge + 8192);
    await f.service.release(holder.submissionId);
    await f.service.reconcile();
    assert.equal(f.service.status().bytes, retire.byte_count);
    assert.deepEqual(readFileSync(original), foreign);
  });
}

for (const contents of ["foreign bytes", "identical bytes, new inode"] as const) {
  test(`live same-digest repair preserves a surviving file substituted after authentication (${contents}) and retains the charge`, async t => {
    const f = fixture(t);
    f.write("a", "snapshot data");
    const holder = await f.service.promote(await f.prepare(), f.submission());
    f.activate(holder);
    const published = join(realpathSync(f.root), "digests", holder.digest);
    const leaf = join(published, f.git("hash-object", "a"));
    const valid = readFileSync(leaf);
    const foreign = contents === "foreign bytes" ? Buffer.alloc(valid.length, 0x78) : valid;
    const charge = f.service.status().bytes;
    rmSync(join(published, "manifest.json"));
    const candidate = await f.prepare();
    const incoming = f.submission();
    const service = f.service as unknown as {
      inspectRemovalFiles: (...args: [string, string, { dev: bigint; ino: bigint }]) => Promise<unknown>;
    };
    const inspect = service.inspectRemovalFiles.bind(service);
    let substituted = false;
    const fault = t.mock.method(service, "inspectRemovalFiles", async (...args: Parameters<typeof inspect>) => {
      const inventory = await inspect(...args);
      if (args[0] === published && !substituted) {
        substituted = true;
        renameSync(leaf, join(f.root, "authenticated-leaf"));
        writeFileSync(leaf, foreign, { flag: "wx", mode: 0o400 });
      }
      return inventory;
    });
    await assert.rejects(f.service.promote(candidate, incoming), { code: "artifact_unavailable" });
    fault.mock.restore();
    assert.ok(substituted);
    assert.deepEqual(readFileSync(leaf), foreign);
    assert.equal(f.service.status().bytes, charge);
    assert.equal(f.db.prepare("SELECT state FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(incoming), undefined);
    if (contents === "foreign bytes") {
      await f.service.release(holder.submissionId);
      await f.service.reconcile();
      assert.deepEqual(readFileSync(leaf), foreign);
      assert.equal(f.service.status().bytes, charge);
      assert.equal(f.service.artifacts()[0]?.cleanupError, "deletion_failed");
    }
  });
}

test("a vacant publication refuses a directory installed before the no-replace rename", async t => {
  const f = fixture(t);
  const candidate = await f.prepare();
  const id = f.submission();
  const dest = join(f.root, "digests", candidate.digest);
  let witness: bigint | undefined;
  let collision: string | undefined;
  const io = nativePlanFiles();
  const restore = interceptRemovalIO(t, { renamePlanEntry(...args) {
    if (args[1] === "artifact" && args[2] === candidate.digest) {
      mkdirSync(dest);
      witness = lstatSync(dest, { bigint: true }).ino;
      try { io.renamePlanEntry(...args); }
      catch (e) { collision = (e as NodeJS.ErrnoException).code; throw e; }
    } else io.renamePlanEntry(...args);
  } });
  await assert.rejects(f.service.promote(candidate, id), { code: "artifact_unavailable" });
  restore();
  assert.equal(collision, "EEXIST");
  assert.equal(lstatSync(dest, { bigint: true }).ino, witness);
  assert.deepEqual(readdirSync(dest), []);
  assert.equal(f.db.prepare("SELECT state FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(id), undefined);
  assert.ok(existsSync(join(f.root, "pending", candidate.id, "artifact")));
  renameSync(dest, join(f.root, "preserved-directory"));
  assert.ok(f.activate(await f.service.promote(candidate, id)));
});

test("a second missing file occupied during in-place repair survives EEXIST and retry preserves one charge", async t => {
  const f = fixture(t);
  f.write("file", "submitted content");
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const charge = f.service.status().bytes;
  const candidate = await f.prepare();
  const id = f.submission();
  const published = join(f.root, "digests", holder.digest);
  const object = f.git("hash-object", "file");
  rmSync(join(published, object));
  rmSync(join(published, "manifest.json"));
  const installed: string[] = [];
  let collision: string | undefined;
  const io = nativePlanFiles();
  const restore = interceptRemovalIO(t, { linkMissingEntry(from, to, name) {
    if (installed.length === 1) writeFileSync(join(published, name), "keep this file", { flag: "wx" });
    try { io.linkMissingEntry(from, to, name); installed.push(name); }
    catch (e) { collision = (e as NodeJS.ErrnoException).code; throw e; }
  } });
  await assert.rejects(f.service.promote(candidate, id), { code: "artifact_unavailable" });
  restore();
  assert.deepEqual(installed, [object]);
  assert.equal(collision, "EEXIST");
  assert.equal(readFileSync(join(published, "manifest.json"), "utf8"), "keep this file");
  assert.equal(f.db.prepare("SELECT state FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(id), undefined);
  assert.equal(f.service.status().bytes, charge);
  renameSync(join(published, "manifest.json"), join(f.root, "preserved-file"));
  assert.ok(f.activate(await f.service.promote(candidate, id)));
  assert.ok(await f.service.verify(holder, signal));
  await t.waitFor(() => assert.equal(f.service.status().bytes, charge), SETTLED);
});

test("restart completes an interrupted in-place repair from the sealed candidate", async t => {
  const f = fixture(t);
  f.write("file", "surviving snapshot data");
  f.write("other", "another snapshot object");
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const charge = f.service.status().bytes;
  const published = join(f.root, "digests", holder.digest);
  const original = lstatSync(published, { bigint: true }).ino;
  const objects = ["file", "other"].map(name => f.git("hash-object", name));
  for (const object of objects) rmSync(join(published, object));
  rmSync(join(published, "manifest.json"));
  const incoming = f.submission();
  // Interrupt after a real link and before the restored directory is ready.
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { createRequire } from "node:module";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    const [root, checkout, submission, addonPath] = process.argv.slice(1);
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
    const candidate = await service.prepare({ checkout, sourceBase: null }, new AbortController().signal);
    const require = createRequire(import.meta.url);
    const io = require(addonPath);
    require.cache[addonPath].exports = Object.create(io, { linkMissingEntry: { value(...args) {
      io.linkMissingEntry(...args);
      process.exit(0);
    } } });
    await service.promote(candidate, submission);
    throw Error("repair never installed a missing file");
  `, f.root, f.checkout, incoming, nativeAddon], { encoding: "utf8" });

  assert.equal(objects.filter(object => existsSync(join(published, object))).length, 1);
  assert.equal(existsSync(join(published, "manifest.json")), false);
  assert.equal(f.service.status().bytes, charge);
  assert.equal((await f.service.reconcile()).orphans, 0);
  assert.equal((await f.service.reconcile()).deleted, 0);
  assert.equal(lstatSync(published, { bigint: true }).ino, original);
  assert.ok(objects.every(object => existsSync(join(published, object))));
  assert.ok(f.service.activeSnapshot(holder.submissionId));
  assert.ok(await f.service.verify(holder, signal));
  assert.equal(f.db.prepare("SELECT state FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(incoming), undefined);
  assert.equal(f.service.status().bytes, charge);
  await f.service.release(holder.submissionId);
  await f.service.reconcile();
  assert.equal(f.service.status().bytes, 0);
});

for (const published of [false, true]) {
  test(`interrupted digest replacement recovers ${published ? "after" : "before"} the final rename`, async (t) => {
    const f = fixture(t);
    f.write("file", "intact bytes");
    const holder = await f.service.promote(await f.prepare(), f.submission());
    f.activate(holder);
    const dest = join(f.root, "digests", holder.digest);
    rmSync(join(dest, "manifest.json"));
    await assert.rejects(f.service.verify(holder, signal));
    const candidate = interruptedCapture(f);
    assert.equal(candidate.digest, holder.digest);
    const pending = join(f.root, "pending", candidate.id);
    writeFileSync(join(pending, "promotion"), holder.digest);
    renameSync(dest, join(pending, "previous"));
    if (published) renameSync(join(pending, "artifact"), dest);

    assert.equal((await f.service.reconcile()).orphans, 0);
    assert.equal(existsSync(pending), false);
    assert.deepEqual(f.db.prepare(
      "SELECT submission_id, state FROM workflow_repository_snapshot_claims WHERE digest=?",
    ).all(holder.digest).map(row => [row.submission_id, row.state]), [[holder.submissionId, "active"]]);
    const lease = await f.service.materialize(f.request(holder), signal);
    assert.equal(lease.descriptor.worktree.find(entry => entry.path === "file")?.blob, f.git("hash-object", "file"));
    await lease.release();
    await f.service.release(holder.submissionId);
    await f.service.reconcile();
  });
}

test("replaying a legacy repair preserves foreign bytes in the previous directory until its contents are authenticated", async t => {
  const f = fixture(t);
  f.write("file", "original");
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const charge = f.service.status().bytes;
  const candidate = interruptedCapture(f);
  const pending = join(f.root, "pending", candidate.id);
  const published = join(f.root, "digests", holder.digest);
  const previous = join(pending, "previous");
  writeFileSync(join(pending, "promotion"), holder.digest);
  renameSync(published, previous);
  renameSync(join(pending, "artifact"), published);
  rmSync(join(previous, "manifest.json"));
  const name = f.git("hash-object", "file");
  const oldLeaf = join(previous, name);
  renameSync(oldLeaf, join(f.root, "authentic"));
  writeFileSync(oldLeaf, "keep this evidence", { mode: 0o400, flag: "wx" });
  f.db.prepare("DELETE FROM workflow_repository_manifest_objects WHERE digest=?").run(holder.digest);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.equal(readFileSync(oldLeaf, "utf8"), "keep this evidence");
  assert.equal(f.service.status().bytes, charge);
  renameSync(oldLeaf, join(f.root, "preserved"));
  renameSync(join(f.root, "authentic"), oldLeaf);
  assert.equal((await f.service.reconcile()).orphans, 0);
  assert.equal(existsSync(pending), false);
  assert.equal(readFileSync(join(f.root, "preserved"), "utf8"), "keep this evidence");
  assert.ok(await f.service.verify(holder, signal));
  await f.service.release(holder.submissionId);
  await f.service.reconcile();
});

test("rollback replay transfers the displaced inode charge and releases it once", async t => {
  const f = fixture(t);
  f.write("file", "one authenticated generation");
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const charge = f.service.status().bytes;
  const candidate = interruptedCapture(f);
  const pending = join(realpathSync(f.root), "pending", candidate.id);
  const published = join(f.root, "digests", holder.digest);
  const previous = join(pending, "previous");
  writeFileSync(join(pending, "promotion"), holder.digest);
  renameSync(published, previous);
  renameSync(join(pending, "artifact"), published);
  const old = lstatSync(previous, { bigint: true });
  f.db.prepare(`INSERT INTO workflow_repository_digest_removals
    (id,digest,device,inode,byte_count,superseded,cleanup_error) VALUES(?,?,?,?,?,1,'deletion_failed')`)
    .run(randomUUID(), holder.digest, String(old.dev), String(old.ino), charge);
  let reserved: unknown;
  const ready = RepositoryOwnership.prototype.readyRollback;
  t.mock.method(RepositoryOwnership.prototype, "readyRollback", function (this: RepositoryOwnership, ticket: Parameters<typeof ready>[0]) {
    reserved = { count: f.db.prepare("SELECT count(*) AS n FROM workflow_repository_digest_removals WHERE digest=? AND device=? AND inode=?")
      .get(holder.digest, String(old.dev), String(old.ino))?.n, bytes: f.service.status().bytes };
    return ready.call(this, ticket);
  });
  assert.equal((await f.service.reconcile()).orphans, 0);
  assert.deepEqual(reserved, { count: 1, bytes: charge * 2 });
  assert.equal(existsSync(previous), false);
  assert.equal(f.service.status().bytes, charge);
  assert.ok(await f.service.verify(holder, signal));
  await f.service.release(holder.submissionId);
  await t.waitFor(() => assert.equal(f.service.status().bytes, 0), SETTLED);
});

test("a legacy rollback file substituted after authentication stays intact and charged through restart", async t => {
  const f = fixture(t);
  f.write("file", "original");
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const charge = f.service.status().bytes;
  const candidate = interruptedCapture(f);
  const pending = join(realpathSync(f.root), "pending", candidate.id);
  const published = join(f.root, "digests", holder.digest);
  const previous = join(pending, "previous");
  writeFileSync(join(pending, "promotion"), holder.digest);
  renameSync(published, previous);
  renameSync(join(pending, "artifact"), published);
  const file = join(previous, f.git("hash-object", "file"));
  const authentic = join(f.root, "authenticated-rollback-object");
  const service = f.service as unknown as {
    inspectRemovalFiles: (...args: [string, string, { dev: bigint; ino: bigint }]) => Promise<unknown>;
  };
  const inspect = service.inspectRemovalFiles.bind(service);
  const hook = t.mock.method(service, "inspectRemovalFiles", async (...args: Parameters<typeof inspect>) => {
    const files = await inspect(...args);
    if (args[0] === previous) {
      renameSync(file, authentic);
      writeFileSync(file, "foreign evidence", { flag: "wx", mode: 0o400 });
    }
    return files;
  });
  assert.equal((await f.service.reconcile()).orphans, 1);
  hook.mock.restore();
  const ticket = () => f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE id=?").get(candidate.id);
  assert.equal(ticket()?.cleanup_error, "deletion_failed");
  assert.equal(ticket()?.byte_count, charge);
  assert.equal(f.service.status().bytes, 2 * charge);
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), process.argv[1]);
    assert.equal((await service.reconcile()).orphans, 1);
    assert.equal(service.status().bytes, Number(process.argv[2]));
  `, f.root, String(2 * charge)]);
  assert.equal(readFileSync(file, "utf8"), "foreign evidence");
  renameSync(file, join(f.root, "preserved-evidence"));
  renameSync(authentic, file);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(ticket(), undefined);
  assert.equal(f.service.status().bytes, charge);
  assert.equal(existsSync(pending), false);
  assert.ok(await f.service.verify(holder, signal));
});

for (const when of ["before", "after"]) {
  test(`missing digest repair survives process exit ${when} publishing the candidate`, async (t) => {
    const f = fixture(t);
    f.write("file", "holder bytes");
    const holder = await f.service.promote(await f.prepare(), f.submission());
    f.activate(holder);
    const charge = f.service.activeSnapshot(holder.submissionId)!.artifact.byteCount;
    const dest = join(realpathSync(f.root), "digests", holder.digest);
    const displaced = join(f.root, "displaced");
    renameSync(dest, displaced);
    await assert.rejects(f.service.verify(holder, signal), { code: "artifact_unavailable" });
    const incoming = f.submission();
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { createRequire } from "node:module";
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      const [root, checkout, addonPath, submissionId, when] = process.argv.slice(1);
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
      const candidate = await service.prepare({ checkout, sourceBase: null }, new AbortController().signal);
      const require = createRequire(import.meta.url), io = require(addonPath);
      require.cache[addonPath].exports = Object.create(io, { renamePlanEntry: { value(...args) {
        if (args[1] === "artifact" && when === "before") process.exit(0);
        io.renamePlanEntry(...args);
        if (args[1] === "artifact" && when === "after") process.exit(0);
      } } });
      await service.promote(candidate, submissionId);
      throw new Error("promotion missed simulated crash");
    `, f.root, f.checkout, nativeAddon, incoming, when]);
    const [candidate] = readdirSync(join(f.root, "pending"));
    assert.ok(candidate);
    const pending = join(f.root, "pending", candidate);
    assert.equal(readFileSync(join(pending, "promotion"), "utf8"), holder.digest);
    assert.equal(existsSync(join(pending, "previous")), false);
    assert.equal(existsSync(dest), when === "after");
    // Recovery may have to recreate the entire digest namespace as well as the leaf.
    if (when === "before") rmSync(join(f.root, "digests"), { recursive: true });
    assert.equal(f.service.activeSnapshot(holder.submissionId), null);
    if (when === "after") {
      const blob = join(dest, f.git("hash-object", "file"));
      const valid = readFileSync(blob);
      chmodSync(blob, 0o600);
      writeFileSync(blob, "bad");
      chmodSync(blob, 0o400);
      assert.equal((await f.service.reconcile()).orphans, 1);
      assert.equal(f.service.activeSnapshot(holder.submissionId), null);
      assert.ok(existsSync(pending));
      chmodSync(blob, 0o600);
      writeFileSync(blob, valid);
      chmodSync(blob, 0o400);
    }
    assert.equal((await f.service.reconcile()).orphans, 0);
    assert.equal(existsSync(pending), false);
    assert.equal(f.service.status().bytes, 2 * charge);
    const retired = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=? AND superseded=1").all(holder.digest);
    assert.equal(retired.length, 1);
    assert.equal(retired[0]!.inode, String(lstatSync(displaced, { bigint: true }).ino));
    assert.equal((await f.service.reconcile()).deleted, 0);
    assert.equal(f.service.status().bytes, 2 * charge);
    assert.deepEqual(f.db.prepare("SELECT submission_id, state FROM workflow_repository_snapshot_claims WHERE digest=?")
      .all(holder.digest).map(row => [row.submission_id, row.state]), [[holder.submissionId, "active"]]);
    const lease = await f.service.materialize(f.request(holder), signal);
    assert.equal(lease.descriptor.worktree.find(e => e.path === "file")?.blob, f.git("hash-object", "file"));
    await lease.release();
    await f.service.release(holder.submissionId);
    await f.service.reconcile();
  });
}

test("promotion preserves an unowned corrupt directory at the candidate digest", async (t) => {
  const f = fixture(t);
  const candidate = await f.prepare();
  const dest = join(f.root, "digests", candidate.digest);
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "manifest.json"), "unowned", { mode: 0o400 });
  await assert.rejects(f.service.promote(candidate, f.submission()), { code: "artifact_unavailable" });
  await f.discardAndWait(candidate);
  assert.equal(readFileSync(join(dest, "manifest.json"), "utf8"), "unowned");
  assert.equal((await f.service.reconcile()).orphans, 1);
});

test("same-digest and unrelated captures publish during a stalled unlink and retry only the detached generation after restart", { timeout: 20_000 }, async t => {
  const f = fixture(t);
  f.write("file", "submitted");
  const first = await f.service.promote(await f.prepare(), f.submission());
  f.activate(first);
  const bytes = f.service.activeSnapshot(first.submissionId)!.artifact.byteCount;
  const started = deferred();
  const resume = deferred();
  t.signal.addEventListener("abort", resume.resolve, { once: true });
  const io = nativePlanFiles();
  const restoreUnlink = interceptRemovalIO(t, { async unlinkEntryAt(parent, name, expectedDirectory) {
    if (typeof expectedDirectory === "number") return io.unlinkEntryAt(parent, name, expectedDirectory);
    started.resolve();
    await resume.promise;
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  } });
  try {
    await f.service.release(first.submissionId);
    await started.promise;
    assert.equal(existsSync(join(f.root, "digests", first.digest)), false);
    const second = await f.service.promote(await f.prepare(), f.submission());
    f.activate(second);
    assert.equal(second.digest, first.digest);
    assert.equal(f.service.status().bytes, 2 * bytes);
    const replacement = await f.service.materialize(f.request(second), signal);
    assert.ok(existsSync(replacement.objectDirectory));
    await replacement.release();

    f.write("file", "unrelated snapshot");
    const other = await f.service.promote(await f.prepare(), f.submission());
    f.activate(other);
    assert.notEqual(other.digest, first.digest);
    const lease = await f.service.materialize(f.request(other), signal);
    assert.ok(existsSync(lease.objectDirectory));
    await lease.release();
    const charged = f.service.status().bytes;
    resume.resolve();
    await t.waitFor(() => assert.ok(f.db.prepare(`SELECT 1 FROM workflow_repository_digest_removals
      WHERE digest=? AND superseded=1 AND cleanup_error='deletion_failed'`).get(first.digest)), SETTLED);
    assert.equal(f.service.status().bytes, charged);
    assert.equal(f.service.activeSnapshot(second.submissionId)?.artifact.cleanupError, null);
    restoreUnlink();
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      await WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), process.argv[1]).reconcile();
    `, f.root]);
    assert.equal(f.service.status().bytes, charged - bytes);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.ok(await f.service.verify(second, signal));
    await f.service.release(other.submissionId);
    await f.service.release(second.submissionId);
    await f.service.reconcile();
  } finally {
    resume.resolve();
    restoreUnlink();
  }
});

test("cleanup refreshes its inventory after in-place repair and release of the last claim", { timeout: 15_000 }, async t => {
  const f = fixture(t);
  f.write("file", "repaired object");
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const candidate = await f.prepare();
  const published = realpathSync(join(f.root, "digests", holder.digest));
  rmSync(join(published, f.git("hash-object", "file")));
  const sampled = deferred(), resume = deferred();
  t.signal.addEventListener("abort", resume.resolve, { once: true });
  const service = f.service as unknown as { inspectRemovalFiles: (...args: [string, string, { dev: bigint; ino: bigint }]) => Promise<unknown> };
  const inspect = service.inspectRemovalFiles.bind(service);
  let paused = false;
  t.mock.method(service, "inspectRemovalFiles", async (...args: Parameters<typeof inspect>) => {
    const result = await inspect(...args);
    if (!paused && args[0] === published) {
      paused = true;
      sampled.resolve();
      await resume.promise;
    }
    return result;
  });
  try {
    await f.service.release(holder.submissionId);
    await sampled.promise;
    const repaired = await f.service.promote(candidate, f.submission());
    f.activate(repaired);
    assert.ok(await f.service.verify(repaired, signal));
    // Isolate the worker already inspecting the directory from the release notification.
    const schedule = t.mock.method(f.service, "scheduleDigestCleanup", () => {});
    await f.service.release(repaired.submissionId);
    schedule.mock.restore();
  } finally { resume.resolve(); }
  await t.waitFor(() => assert.equal(f.service.status().bytes, 0), SETTLED);
  assert.equal(existsSync(published), false);
});

test("a same-digest claim activated during cleanup inspection keeps the original directory readable and charged", { timeout: 15_000 }, async t => {
  const f = fixture(t);
  const baseline = f.service.status().bytes;
  f.write("file", "owned during inspection");
  const first = await f.service.promote(await f.prepare(), f.submission());
  f.activate(first);
  const charged = f.service.status().bytes;
  const source = realpathSync(join(f.root, "digests", first.digest));
  const original = lstatSync(source, { bigint: true }).ino;
  const candidate = await f.prepare();
  const inspecting = deferred(), resume = deferred();
  t.signal.addEventListener("abort", resume.resolve, { once: true });
  const io = nativePlanFiles();
  let paused = false;
  const restoreListing = interceptRemovalIO(t, { async readBoundedRemovalFiles(fd, limit) {
    const files = await io.readBoundedRemovalFiles(fd, limit);
    if (!paused && fstatSync(fd, { bigint: true }).ino === original) {
      paused = true;
      inspecting.resolve();
      await resume.promise;
    }
    return files;
  } });
  try {
    await f.service.release(first.submissionId);
    const cleanup = f.service.reconcile();
    await inspecting.promise;
    const next = await f.service.promote(candidate, f.submission());
    f.activate(next);
    assert.equal(next.digest, first.digest);
    assert.equal(f.service.activeSnapshot(next.submissionId)?.digest, first.digest);
    resume.resolve();
    assert.deepEqual(await cleanup, { deleted: 0, orphans: 0 });
    assert.equal(f.db.prepare("SELECT id FROM workflow_repository_digest_removals WHERE digest=? AND rollback_nonce IS NULL").get(first.digest), undefined);
    assert.equal(lstatSync(source, { bigint: true }).ino, original);
    assert.ok(await f.service.verify(next, signal));
    assert.ok(charged > baseline);
    await t.waitFor(() => assert.equal(f.service.status().bytes, charged), SETTLED);
    await f.service.release(next.submissionId);
    await t.waitFor(() => assert.equal(f.service.status().bytes, baseline), SETTLED);
    assert.equal(existsSync(source), false);
  } finally {
    resume.resolve();
    restoreListing();
  }
});

test("an initial detach collision preserves the foreign directory, published snapshot and retry charge", async t => {
  const f = fixture(t);
  const baseline = f.service.status().bytes;
  f.write("file", "reviewed");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const charged = f.service.status().bytes;
  const published = join(f.root, "digests", snapshot.digest);
  const reserved = lstatSync(published, { bigint: true });
  const manifest = readFileSync(join(published, "manifest.json"));
  let foreign: bigint | undefined;
  const io = nativePlanFiles();
  const restore = interceptRemovalIO(t, {
    renamePlanEntry(parent, from, to, exchange, destinationParent) {
      if (to.startsWith(".removing-")) {
        const occupied = join(f.root, "digests", to);
        mkdirSync(occupied);
        foreign = lstatSync(occupied, { bigint: true }).ino;
      }
      io.renamePlanEntry(parent, from, to, exchange, destinationParent);
    },
  });
  await f.service.release(snapshot.submissionId);
  await t.waitFor(() => assert.equal(f.service.artifacts().find(a => a.digest === snapshot.digest)?.cleanupError, "deletion_failed"), SETTLED);
  const ticket = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest)!;
  const retired = join(f.root, "digests", `.removing-${ticket.id}`);
  assert.equal(ticket.inode, String(reserved.ino));
  assert.equal(ticket.detached, 0);
  assert.equal(ticket.cleanup_error, "deletion_failed");
  assert.equal(Number(ticket.byte_count), charged - baseline);
  assert.equal(f.service.status().bytes, charged);
  assert.equal(lstatSync(published, { bigint: true }).ino, reserved.ino);
  assert.deepEqual(readFileSync(join(published, "manifest.json")), manifest);
  assert.equal(lstatSync(retired, { bigint: true }).ino, foreign);
  assert.deepEqual(readdirSync(retired), []);
  restore();
  const parked = join(f.root, "reserved");
  renameSync(published, parked);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(existsSync(published), false, "an unrelated retirement-name collision never becomes the published snapshot");
  assert.equal(lstatSync(retired, { bigint: true }).ino, foreign);
  assert.equal(f.service.status().bytes, charged);
  const next = await f.service.promote(await f.prepare(), f.submission());
  f.activate(next);
  assert.equal(next.digest, snapshot.digest);
  assert.equal(f.service.status().bytes, charged + Number(ticket.byte_count));
  assert.equal(lstatSync(retired, { bigint: true }).ino, foreign);
  renameSync(retired, join(f.root, "foreign"));
  renameSync(parked, retired);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.ok(await f.service.verify(next, signal));
  assert.equal(f.service.status().bytes, charged);
  await f.service.release(next.submissionId);
  await f.service.reconcile();
  assert.equal(f.service.status().bytes, baseline);
  assert.equal(lstatSync(join(f.root, "foreign"), { bigint: true }).ino, foreign);
});

function inspectRemovalSlots<T>(guardPath: string, inspect: (slots: number) => T) {
  const guard = openSync(guardPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const slots = nativePlanFiles().openRemovalSlots(guard);
    try { return inspect(slots); } finally { closeSync(slots); }
  } finally { closeSync(guard); }
}

test("an unreserved private slot cannot displace evidence or authorize restoration to a vacant digest name", async t => {
  const f = fixture(t);
  const baseline = f.service.status().bytes;
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const charged = f.service.status().bytes;
  const { RepositoryOwnership } = await import("../src/server/workflows/repository-artifact/ownership.ts");
  const reserve = RepositoryOwnership.prototype.reserveRemoval;
  const entries = join(f.root, "detaching", "entries");
  t.mock.method(RepositoryOwnership.prototype, "reserveRemoval", function(this: InstanceType<typeof RepositoryOwnership>, ...args: Parameters<typeof reserve>) {
    const ticket = reserve.apply(this, args)!;
    mkdirSync(join(entries, ticket.id), { mode: 0o700, recursive: true });
    writeFileSync(join(entries, ticket.id, "contents"), "unrelated");
    return ticket;
  });
  await f.service.release(snapshot.submissionId);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  const ticket = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest)!;
  assert.equal(ticket.transit_guard, null);
  assert.equal(ticket.cleanup_error, "deletion_failed");
  const source = join(f.root, "digests", snapshot.digest);
  const parked = join(f.root, "original");
  renameSync(source, parked);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(existsSync(source), false);
  const foreign = join(entries, String(ticket.id));
  assert.equal(readFileSync(join(foreign, "contents"), "utf8"), "unrelated");
  assert.equal(f.service.status().bytes, charged);
  renameSync(foreign, join(f.root, "preserved"));
  renameSync(parked, source);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(f.service.status().bytes, baseline);
});

for (const interrupted of [false, true]) {
  for (const collision of [false, true]) {
    const when = interrupted ? "restart after an interrupted mismatched rename" : "initial detach";
    test(`${when} preserves a substituted source and its charge with a ${collision ? "newly occupied" : "vacant"} restore destination`, async t => {
      const f = fixture(t);
      const before = f.service.status().bytes;
      f.write("file", "reserved snapshot");
      const snapshot = await f.service.promote(await f.prepare(), f.submission());
      const charged = f.service.status().bytes;
      const root = join(f.root, "digests"), source = join(root, snapshot.digest);
      const original = join(f.root, "reserved"), foreign = join(f.root, "other-directory");
      mkdirSync(foreign);
      writeFileSync(join(foreign, "contents"), "other evidence");
      const reservedInode = lstatSync(source, { bigint: true }).ino;
      const foreignInode = lstatSync(foreign, { bigint: true }).ino;
      const manifest = readFileSync(join(source, "manifest.json"));
      const { spawnSync } = await import("node:child_process");
      const worker = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import { createRequire } from "node:module";
        import { mkdirSync, renameSync } from "node:fs";
        import { join } from "node:path";
        import { nativePlanFiles } from "./src/server/plans/native.ts";
        import { WorkflowStore } from "./src/server/workflows/store.ts";
        import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
        const [root, digest, submissionId, addonPath, interrupted, occupied] = process.argv.slice(1);
        const source = join(root, "digests", digest);
        const io = nativePlanFiles();
        const addon = createRequire(import.meta.url).cache[addonPath];
        const override = { renamePlanEntry(parent, from, to, exchange, targetParent) {
          if (from === digest) {
            renameSync(source, join(root, "reserved"));
            renameSync(join(root, "other-directory"), source);
          } else if (occupied === "true" && to === digest) mkdirSync(source);
          io.renamePlanEntry(parent, from, to, exchange, targetParent);
          if (from === digest && interrupted === "true") process.exit(75);
        } };
        addon.exports = Object.create(io, Object.getOwnPropertyDescriptors(override));
        const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
        await service.release(submissionId);
        await service.reconcile();
      `, f.root, snapshot.digest, snapshot.submissionId, nativeAddon, String(interrupted), String(collision)]);
      assert.equal(worker.status, interrupted ? 75 : 0, String(worker.stderr));
      const ticketForDigest = () => f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest)!;
      const ticket = ticketForDigest();
      assert.equal(ticket.inode, String(reservedInode));
      assert.equal(ticket.detached, 0);
      assert.equal(ticket.byte_count, charged - before);
      assert.equal(f.service.status().bytes, charged);
      assert.equal(lstatSync(original, { bigint: true }).ino, reservedInode);
      assert.deepEqual(readFileSync(join(original, "manifest.json")), manifest);
      const assertStagedSubstitute = () => {
        const io = nativePlanFiles();
        inspectRemovalSlots(join(f.root, "detaching"), slots => {
          const dir = io.openPlanEntry(slots, String(ticket.id), constants.O_DIRECTORY | constants.O_RDONLY);
          try {
            assert.equal(fstatSync(dir, { bigint: true }).ino, foreignInode);
            const file = io.openPlanEntry(dir, "contents", constants.O_RDONLY);
            try { assert.equal(readFileSync(file, "utf8"), "other evidence"); } finally { closeSync(file); }
          } finally { closeSync(dir); }
        });
      };
      if (interrupted) {
        assert.equal(existsSync(source), false);
        assert.equal(ticket.cleanup_error, null);
        assert.ok(ticket.transit_guard);
        assert.equal(lstatSync(join(f.root, "detaching")).mode & 0o111, 0);
        assertStagedSubstitute();
        if (collision) mkdirSync(source);
      }
      const occupant = collision ? lstatSync(source, { bigint: true }).ino : null;
      // A fresh service must recover using only the ticket and the filesystem.
      execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import { WorkflowStore } from "./src/server/workflows/store.ts";
        import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
        await WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), process.argv[1]).reconcile();
      `, f.root]);
      assert.equal(ticketForDigest().cleanup_error, "deletion_failed");
      assert.equal(f.service.status().bytes, charged);
      if (collision) {
        assertStagedSubstitute();
        assert.equal(lstatSync(source, { bigint: true }).ino, occupant);
        renameSync(source, join(f.root, "occupied"));
        assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
      }
      assert.equal(lstatSync(source, { bigint: true }).ino, foreignInode);
      assert.equal(readFileSync(join(source, "contents"), "utf8"), "other evidence");
      assert.equal(f.service.status().bytes, charged);
      assert.equal(lstatSync(original, { bigint: true }).ino, reservedInode);
      // Once the unrelated directory leaves the published name a new capture can
      // publish, even though the displaced original is still fully charged.
      renameSync(source, foreign);
      const next = await f.service.promote(await f.prepare(), f.submission());
      f.activate(next);
      assert.equal(next.digest, snapshot.digest);
      assert.equal(f.service.status().bytes, charged + Number(ticket.byte_count));
      renameSync(original, join(root, `.removing-${ticket.id}`));
      await f.service.reconcile();
      assert.ok(await f.service.verify(next, signal));
      assert.equal(f.service.status().bytes, charged);
      assert.equal(readFileSync(join(foreign, "contents"), "utf8"), "other evidence");
      await f.service.release(next.submissionId);
      await f.service.reconcile();
      assert.equal(f.service.status().bytes, before);
    });
  }
}

for (const boundary of ["before rename", "with the original in the private detach slot", "after rename"] as const) {
  test(`restart ${boundary} recovers the digest reservation, charges through parent sync and preserves republication`, { timeout: 20_000 }, async t => {
    const f = fixture(t);
    f.write("file", "reviewed");
    const baseline = f.service.status().bytes;
    const submission = f.submission();
    // Only the child has opened the artifact service. Exit with detached=0 on
    // either side of the real rename, then recover from disk in the parent.
    const { spawnSync } = await import("node:child_process");
    const stopped = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { RepositoryOwnership } from "./src/server/workflows/repository-artifact/ownership.ts";
      import { DetachedDigestDirectory } from "./src/server/workflows/repository-artifact/detached-directory.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      import { createRequire } from "node:module";
      import { nativePlanFiles } from "./src/server/plans/native.ts";
      const [root, checkout, id, boundary, addonPath] = process.argv.slice(1);
      const store = new WorkflowStore();
      const service = WorkflowRepositoryArtifactService.forRoot(store, root);
      const snapshot = await service.promote(await service.prepare({ checkout, sourceBase: null }, new AbortController().signal), id);
      store.commitRepositoryCaptureActivation({ ...snapshot, capture: {
        context: {}, evidence: {}, fingerprint: "fp", repositoryFingerprint: "repo", readiness: null,
      } });
      if (boundary === "before rename") {
        const reserve = RepositoryOwnership.prototype.reserveRemoval;
        RepositoryOwnership.prototype.reserveRemoval = function(...args) {
          reserve.apply(this, args);
          process.exit(73);
        };
      } else if (boundary === "with the original in the private detach slot") {
        const io = nativePlanFiles();
        const addon = createRequire(import.meta.url).cache[addonPath];
        const override = { renamePlanEntry(parent, from, ...args) {
          io.renamePlanEntry(parent, from, ...args);
          if (from === snapshot.digest) process.exit(73);
        } };
        addon.exports = Object.create(io, Object.getOwnPropertyDescriptors(override));
      } else {
        const detach = DetachedDigestDirectory.detach;
        DetachedDigestDirectory.detach = function(...args) {
          detach.apply(this, args);
          process.exit(73);
        };
      }
      await service.release(id);
      await service.reconcile();
    `, f.root, f.checkout, submission, boundary, nativeAddon]);
    assert.equal(stopped.status, 73, String(stopped.stderr));
    const ticket = f.db.prepare(`SELECT * FROM workflow_repository_digest_removals WHERE digest=(
      SELECT digest FROM workflow_repository_snapshot_claims WHERE submission_id=?)`).get(submission)!;
    assert.equal(ticket.detached, 0);
    const bytes = Number(ticket.byte_count);
    assert.ok(bytes > 0);
    assert.equal(f.service.status().bytes, baseline + bytes);
    const root = realpathSync(join(f.root, "digests"));
    const source = join(root, String(ticket.digest));
    const retired = join(root, `.removing-${ticket.id}`);
    assert.equal(existsSync(source), boundary === "before rename");
    assert.equal(existsSync(retired), boundary === "after rename");
    if (boundary === "with the original in the private detach slot") {
      assert.ok(ticket.transit_guard);
      inspectRemovalSlots(join(f.root, "detaching"), slots => {
        const fd = nativePlanFiles().openPlanEntry(slots, String(ticket.id), constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          const identity = fstatSync(fd, { bigint: true });
          assert.equal(String(identity.ino), ticket.inode);
          assert.equal(String(identity.dev), ticket.device);
          assert.ok(nativePlanFiles().readPlanDirectory(fd).includes("manifest.json"));
        } finally { closeSync(fd); }
      });
    } else {
      const identity = lstatSync(boundary === "after rename" ? retired : source, { bigint: true });
      assert.equal(String(identity.ino), ticket.inode);
      assert.equal(String(identity.dev), ticket.device);
    }

    const fs = (await import("node:fs/promises")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const open = fs.open;
    const resume = deferred();
    t.signal.addEventListener("abort", resume.resolve, { once: true });
    const finalSync = deferred();
    t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      if (String(args[0]) === root) t.mock.method(handle, "sync", async () => {
        if (f.db.prepare("SELECT directory_removed FROM workflow_repository_digest_removals WHERE id=?").get(ticket.id!)?.directory_removed) {
          finalSync.resolve();
          await resume.promise;
        }
        await sync();
      });
      return handle;
    });
    syncBuiltinESMExports();
    try {
      const recovery = f.service.reconcile();
      await Promise.race([finalSync.promise, recovery.then(() => assert.fail("replay finished before syncing the digest directory"))]);
      assert.equal(existsSync(source), false);
      assert.equal(f.db.prepare("SELECT detached FROM workflow_repository_digest_removals WHERE id=?").get(ticket.id!)?.detached, 1);
      assert.equal(f.service.status().bytes, baseline + bytes);
      const replacement = await f.service.promote(await f.prepare(), f.submission());
      f.activate(replacement);
      assert.equal(replacement.digest, ticket.digest);
      assert.equal(f.service.status().bytes, baseline + 2 * bytes);
      resume.resolve();
      assert.deepEqual(await recovery, { deleted: 1, orphans: 0 });
      assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
      assert.equal(f.db.prepare("SELECT 1 FROM workflow_repository_digest_removals WHERE digest=?").get(replacement.digest), undefined);
      assert.equal(f.service.status().bytes, baseline + bytes);
      assert.deepEqual(readdirSync(root), [replacement.digest]);
      assert.ok(await f.service.verify(replacement, signal));
      await f.service.release(replacement.submissionId);
      await f.service.reconcile();
    } finally {
      resume.resolve();
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}

test("a regular-file substitution at the unlink boundary cannot replace a protected snapshot leaf", async t => {
  const f = fixture(t);
  const baseline = f.service.status().bytes;
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const guard = join(f.root, "removals");
  const source = join(f.root, "replacement");
  writeFileSync(source, "other workflow evidence");
  const replacement = lstatSync(source, { bigint: true });
  let publicLeaf = "";
  const io = nativePlanFiles();
  let protectedListing = false;
  interceptRemovalIO(t, {
    async readBoundedRemovalFiles(fd, limit) {
      const files = await io.readBoundedRemovalFiles(fd, limit);
      const ticket = f.db.prepare("SELECT id, inode FROM workflow_repository_digest_removals WHERE digest=? AND detached=1").get(snapshot.digest);
      if (ticket && files.some(file => file.name === "manifest.json")) {
        assert.equal(String(fstatSync(fd, { bigint: true }).ino), ticket.inode);
        assert.equal(lstatSync(guard).mode & 0o111, 0);
        assert.equal(existsSync(join(f.root, "digests", `.removing-${ticket.id}`)), false);
        protectedListing = true;
      }
      return files;
    },
    async unlinkEntryAt(parent, name, expectedDirectory) {
      if (typeof expectedDirectory === "string" && name.endsWith(".file.manifest.json")) {
        const ticket = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest)!;
        assert.ok(protectedListing);
        const held = fstatSync(parent, { bigint: true });
        assert.equal(String(held.dev), ticket.device);
        assert.notEqual(String(held.ino), ticket.inode);
        assert.ok(ticket.transit_guard);
        assert.equal(lstatSync(guard).mode & 0o111, 0);
        if (process.getuid?.() !== 0) {
          assert.throws(() => renameSync(source, join(guard, "entries", name)), { code: "EACCES" });
        }
        const retired = join(f.root, "digests", `.removing-${ticket.id}`);
        publicLeaf = join(retired, "manifest.json");
        assert.throws(() => renameSync(source, publicLeaf), { code: "ENOENT" });
        // Reuse the public path and replace its leaf just before the real unlink.
        mkdirSync(retired);
        writeFileSync(publicLeaf, "prior contents");
        renameSync(source, publicLeaf);
      }
      return io.unlinkEntryAt(parent, name, expectedDirectory);
    },
  });
  await f.service.release(snapshot.submissionId);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(lstatSync(publicLeaf, { bigint: true }).ino, replacement.ino);
  assert.equal(readFileSync(publicLeaf, "utf8"), "other workflow evidence");
  assert.equal(f.service.status().bytes, baseline);
});

for (const boundary of ["leaf staging", "leaf unlink"] as const) {
  test(`a replacement through a pre-staging directory descriptor survives ${boundary} and retry`, async t => {
    const f = fixture(t);
    const baseline = f.service.status().bytes;
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    const charged = f.service.status().bytes;
    const name = "manifest.json";
    const published = join(f.root, "digests", snapshot.digest);
    const original = readFileSync(join(published, name));
    writeFileSync(join(f.root, "other-evidence"), original);
    const replacement = lstatSync(join(f.root, "other-evidence"), { bigint: true }).ino;
    const originalInode = lstatSync(join(published, name), { bigint: true }).ino;
    assert.notEqual(replacement, originalInode);
    const held = openSync(published, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const fixtureRoot = openSync(f.root, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    t.after(() => { closeSync(held); closeSync(fixtureRoot); });
    const io = nativePlanFiles();
    let swapped = false;
    const restore = interceptRemovalIO(t, {
      async stageRemovalFile(source, file, parent, slot, identity) {
        if (boundary === "leaf staging" && file === name && !swapped) {
          assert.equal(fstatSync(source, { bigint: true }).ino, fstatSync(held, { bigint: true }).ino);
          io.renamePlanEntry(held, name, "original", false, fixtureRoot);
          io.renamePlanEntry(fixtureRoot, "other-evidence", name, false, held);
          swapped = true;
        }
        return io.stageRemovalFile(source, file, parent, slot, identity);
      },
      async unlinkEntryAt(parent, slot, expected) {
        if (boundary === "leaf unlink" && slot.endsWith(".file." + name) && !swapped) {
          // The original leaf is in the private slot. Reuse its old name through
          // the descriptor obtained while the published snapshot still existed.
          assert.notEqual(fstatSync(parent, { bigint: true }).ino, fstatSync(held, { bigint: true }).ino);
          io.renamePlanEntry(fixtureRoot, "other-evidence", name, false, held);
          swapped = true;
        }
        return io.unlinkEntryAt(parent, slot, expected);
      },
    });
    await f.service.release(snapshot.submissionId);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.ok(swapped);
    restore();
    const verifyReplacement = () => {
      const file = io.openPlanEntry(held, name, constants.O_RDONLY);
      try {
        assert.equal(fstatSync(file, { bigint: true }).ino, replacement);
        assert.deepEqual(readFileSync(file), original);
      } finally { closeSync(file); }
      const ticket = f.db.prepare("SELECT cleanup_error,byte_count FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest)!;
      assert.equal(ticket.cleanup_error, "deletion_failed");
      assert.equal(ticket.byte_count, charged - baseline);
      assert.equal(f.service.status().bytes, charged);
    };
    verifyReplacement();
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    verifyReplacement();
    io.renamePlanEntry(held, name, "other-evidence", false, fixtureRoot);
    if (boundary === "leaf staging") io.renamePlanEntry(fixtureRoot, "original", name, false, held);
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.equal(f.service.status().bytes, baseline);
    assert.equal(lstatSync(join(f.root, "other-evidence"), { bigint: true }).ino, replacement);
  });
}

for (const checkpoint of ["stageRemovalFile", "unlinkEntryAt"] as const) {
  test(`restart after the first private leaf ${checkpoint === "stageRemovalFile" ? "move" : "unlink"} resumes the recorded inventory once`, async t => {
    const f = fixture(t);
    const baseline = f.service.status().bytes;
    f.write("file", "multiple snapshot entries");
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    const charged = f.service.status().bytes;
    const { spawnSync } = await import("node:child_process");
    const stopped = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { createRequire } from "node:module";
      import { nativePlanFiles } from "./src/server/plans/native.ts";
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      const [root, submission, addon, operation] = process.argv.slice(1);
      const io = nativePlanFiles();
      const override = { async [operation](...args) {
        await io[operation](...args);
        process.exit(79);
      } };
      createRequire(import.meta.url).cache[addon].exports = Object.create(io, Object.getOwnPropertyDescriptors(override));
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
      await service.release(submission);
      await service.reconcile();
    `, f.root, snapshot.submissionId, nativeAddon, checkpoint]);
    assert.equal(stopped.status, 79, String(stopped.stderr));
    const inventory = () => f.db.prepare(`SELECT r.id,r.byte_count,f.phase,json_array_length(f.inventory_json) AS count
      FROM workflow_repository_digest_removals r JOIN workflow_repository_removal_files f ON f.removal_id=r.id WHERE r.digest=?`).get(snapshot.digest);
    const record = inventory()!;
    assert.equal(record.phase, checkpoint === "stageRemovalFile" ? "moving" : "staged");
    assert.equal(record.byte_count, charged - baseline);
    assert.equal(f.service.status().bytes, charged);
    assert.ok(Number(record.count) > 1);
    inspectRemovalSlots(join(f.root, "removals"), entries => {
      const privateFiles = nativePlanFiles().readPlanDirectory(entries).filter(name => name.startsWith(record.id + ".file."));
      assert.equal(privateFiles.length, checkpoint === "stageRemovalFile" ? 1 : Number(record.count) - 1);
    });
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.equal(inventory(), undefined);
    assert.deepEqual(readdirSync(join(f.root, "removals", "entries")), []);
    assert.equal(f.service.status().bytes, baseline);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.equal(f.service.status().bytes, baseline);
  });
}

test("displacement before first inspection preserves the published charge through retry, restart and same-digest recapture", async t => {
  const f = fixture(t);
  f.write("tracked", "displaced before inspection");
  const baseline = f.service.status().bytes;
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const charge = f.service.status().bytes - baseline;
  assert.ok(charge > 0);
  const namespace = join(f.root, "digests");
  const source = join(namespace, snapshot.digest);
  const original = lstatSync(source, { bigint: true });
  const displaced = join(f.root, "displaced");
  const manifest = readFileSync(join(source, "manifest.json"));
  renameSync(source, displaced);
  await f.service.release(snapshot.submissionId);
  const ticket = () => f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await f.service.reconcile()).deleted, 0);
    const row = ticket()!;
    assert.equal(row.cleanup_error, "deletion_failed");
    assert.equal(row.directory_removed, 0);
    assert.equal(row.device, String(original.dev));
    assert.equal(row.inode, String(original.ino));
    assert.equal(row.byte_count, charge);
    assert.equal(f.service.status().bytes, baseline + charge);
  }
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), process.argv[1]);
    assert.equal((await service.reconcile()).deleted, 0);
    assert.equal(service.status().bytes, Number(process.argv[2]));
  `, f.root, String(baseline + charge)]);
  assert.deepEqual(readFileSync(join(displaced, "manifest.json")), manifest);
  const replacement = await f.service.promote(await f.prepare(), f.submission());
  assert.equal(replacement.digest, snapshot.digest);
  assert.ok(f.activate(replacement));
  assert.equal(ticket()!.superseded, 1);
  assert.equal(f.service.status().bytes, baseline + 2 * charge);
  const replacementInode = lstatSync(source, { bigint: true }).ino;
  assert.notEqual(replacementInode, original.ino);
  // Restore the original to its own retirement name while the new generation is active.
  renameSync(displaced, join(namespace, ".removing-" + ticket()!.id));
  assert.equal((await f.service.reconcile()).deleted, 1);
  assert.equal(ticket(), undefined);
  assert.equal(f.service.status().bytes, baseline + charge);
  assert.equal((await f.service.reconcile()).deleted, 0);
  assert.equal(lstatSync(source, { bigint: true }).ino, replacementInode);
  assert.ok(await f.service.verify(replacement, signal));
  await f.service.release(replacement.submissionId);
  await f.service.reconcile();
  assert.equal(f.service.status().bytes, baseline);
});

for (const occupant of ["vacant", "verified copy"] as const) {
  test(`a stale removal ticket permits fresh capture (${occupant}) and remains charged across restart`, async t => {
    const f = fixture(t);
    f.write("tracked", "fresh readable snapshot");
    const first = await f.service.promote(await f.prepare(), f.submission());
    const charge = f.service.status().bytes;
    const source = join(f.root, "digests", first.digest);
    const displaced = join(f.root, "displaced-snapshot");
    renameSync(source, displaced);
    await f.service.release(first.submissionId);
    await f.service.reconcile();
    const reservation = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?");
    const prior = reservation.get(first.digest)!;
    assert.equal(prior.cleanup_error, "deletion_failed");
    assert.equal(prior.superseded, 0);
    assert.equal(prior.inode, String(lstatSync(displaced, { bigint: true }).ino));
    assert.equal(prior.byte_count, charge);
    if (occupant === "verified copy") {
      cpSync(displaced, source, { recursive: true });
      const unexpected = join(source, "unowned");
      writeFileSync(unexpected, "unrelated evidence");
      const refused = await f.prepare();
      const incoming = f.submission();
      await assert.rejects(f.service.promote(refused, incoming), { code: "artifact_unavailable" });
      await f.discardAndWait(refused);
      assert.equal(f.service.activeSnapshot(incoming), null);
      assert.equal(readFileSync(unexpected, "utf8"), "unrelated evidence");
      assert.equal(reservation.get(first.digest)!.superseded, 0);
      rmSync(unexpected);
    }
    const candidate = await f.prepare();
    // A vacancy stays publishable even when the private detach store cannot sync.
    // The verified-copy case exercises the real inode mismatch with ordinary I/O.
    const fault = occupant === "vacant" ? t.mock.method(DetachedDigestDirectory, "withDurableInitialSlots", async () => {
      throw Object.assign(new Error("detach storage unavailable"), { code: "EIO" });
    }) : null;
    const replacement = await f.service.promote(candidate, f.submission());
    fault?.mock.restore();
    assert.equal(replacement.digest, first.digest);
    assert.ok(f.activate(replacement));
    const request = f.request(replacement);
    const lease = await f.service.materialize(request, signal);
    const reader = createRepositoryReader({
      view: lease.descriptor, objectDirectory: lease.objectDirectory, gitBinary: "git",
      workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {},
    });
    assert.equal((await reader.query("read", { path: "tracked" })).items[0]?.text, "fresh readable snapshot");
    await lease.release();
    await t.waitFor(() => assert.deepEqual(readdirSync(join(f.root, "leases")), []), SETTLED);
    // A verified incumbent leaves the incoming seal with its own disposal
    // ticket. Finish that worker before handing the store to a fresh daemon.
    await t.waitFor(() => assert.equal(f.db.prepare("SELECT id FROM workflow_repository_digest_removals WHERE id=?").get(candidate.id), undefined), SETTLED);
    assert.equal(f.service.status().bytes, 2 * charge);
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      const [root, submission, bytes] = process.argv.slice(1);
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
      await service.reconcile();
      const snapshot = service.activeSnapshot(submission);
      assert.ok(snapshot);
      await service.verify(snapshot, AbortSignal.timeout(10_000));
      assert.equal(service.status().bytes, Number(bytes) * 2);
    `, f.root, replacement.submissionId, String(charge)]);
    const retained = reservation.get(first.digest)!;
    assert.equal(retained.id, prior.id);
    assert.equal(retained.inode, prior.inode);
    assert.equal(retained.byte_count, charge);
    assert.equal(retained.superseded, 1);
    await f.service.release(replacement.submissionId);
    await f.service.reconcile();
    assert.equal(existsSync(source), false);
    assert.equal(f.service.status().bytes, charge);
    assert.equal(lstatSync(displaced, { bigint: true }).ino.toString(), prior.inode);
  });
}

for (const occupant of ["vacant", "verified copy"] as const) {
  test(`same-digest republication with a surviving shared claim keeps the displaced generation charged (${occupant})`, async t => {
    const f = fixture(t);
    const base = f.service.status().bytes;
    const first = await f.service.promote(await f.prepare(), f.submission());
    const shared = await f.service.promote(await f.prepare(), f.submission());
    assert.ok(f.activate(first));
    assert.ok(f.activate(shared));
    const bytes = f.service.activeSnapshot(shared.submissionId)!.artifact.byteCount;
    assert.ok(bytes > 0);
    const published = join(f.root, "digests", first.digest);
    const displaced = join(f.root, "displaced-with-reader");
    const original = lstatSync(published, { bigint: true });
    renameSync(published, displaced);
    if (occupant === "verified copy") {
      cpSync(displaced, published, { recursive: true });
      assert.notEqual(lstatSync(published, { bigint: true }).ino, original.ino);
      assert.ok(await f.service.verify(shared, signal));
    }
    await f.service.release(first.submissionId);
    const replacement = await f.service.promote(await f.prepare(), f.submission());
    assert.ok(f.activate(replacement));
    assert.equal(f.service.activeSnapshot(shared.submissionId)?.digest, replacement.digest);
    assert.ok(await f.service.verify(shared, signal));
    await t.waitFor(() => assert.equal(f.service.status().bytes, base + 2 * bytes), SETTLED);
    const old = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=? AND superseded=1").get(first.digest)!;
    assert.equal(old.device, String(original.dev));
    assert.equal(old.inode, String(original.ino));
    assert.equal(old.byte_count, bytes);
    const duplicate = await f.service.promote(await f.prepare(), f.submission());
    await t.waitFor(() => assert.equal(f.service.status().bytes, base + 2 * bytes), SETTLED);
    await f.service.release(duplicate.submissionId);
    await f.service.release(replacement.submissionId);
    assert.equal((await f.service.reconcile()).deleted, 0);
    assert.ok(await f.service.verify(shared, signal));
    await f.service.release(shared.submissionId);
    await f.service.reconcile();
    assert.equal(existsSync(published), false);
    assert.equal(f.service.status().bytes, base + bytes);
    assert.equal(lstatSync(displaced, { bigint: true }).ino, original.ino);
    renameSync(displaced, join(dirname(published), ".removing-" + old.id));
    assert.equal((await f.service.reconcile()).deleted, 1);
    assert.equal((await f.service.reconcile()).deleted, 0);
    assert.equal(f.service.status().bytes, base);
  });
}

test("recapture before inspection keeps a missing legacy publication charged without an inode or removal receipt", async t => {
  const f = fixture(t);
  const baseline = f.service.status().bytes;
  const first = await f.service.promote(await f.prepare(), f.submission());
  const charge = f.service.status().bytes - baseline;
  const candidate = await f.prepare();
  // Earlier publications have manifest hashes but no published directory identity.
  f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=NULL,published_inode=NULL WHERE digest=?").run(first.digest);
  const source = join(f.root, "digests", first.digest);
  const manifest = readFileSync(join(source, "manifest.json"));
  const displaced = join(f.root, "displaced");
  renameSync(source, displaced);
  const schedule = t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  await f.service.release(first.submissionId);
  assert.equal(f.db.prepare("SELECT id FROM workflow_repository_digest_removals WHERE digest=?").get(first.digest), undefined);
  const replacement = await f.service.promote(candidate, f.submission());
  schedule.mock.restore();
  assert.equal(replacement.digest, first.digest);
  assert.ok(f.activate(replacement));
  assert.ok(await f.service.verify(replacement, signal));
  assert.equal(f.service.status().bytes, baseline + 2 * charge);
  assert.equal((await f.service.reconcile()).deleted, 0);
  await f.service.release(replacement.submissionId);
  assert.equal((await f.service.reconcile()).deleted, 1);
  assert.equal((await f.service.reconcile()).deleted, 0);
  const retained = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(first.digest)!;
  assert.equal(retained.inode, null);
  assert.equal(retained.directory_removed, 0);
  assert.equal(retained.cleanup_error, "deletion_failed");
  assert.equal(retained.byte_count, charge);
  assert.equal(f.service.status().bytes, baseline + charge);
  assert.deepEqual(readFileSync(join(displaced, "manifest.json")), manifest);
});

// Each sweep is a fresh daemon over the same state: startup mode with nothing remembered in memory.
// Generic cleanup failures are attributed to their digests through the ownership record they write.
async function startupSweep(t: TestContext, f: ReturnType<typeof fixture>, prepare?: (service: WorkflowRepositoryArtifactService) => void) {
  WorkflowRepositoryArtifactService["services"].delete(join(realpathSync(dirname(f.root)), basename(f.root)));
  const service = WorkflowRepositoryArtifactService.forRoot(f.store, f.root);
  assert.notEqual(service, f.service);
  prepare?.(service);
  const internals = service as unknown as {
    beginDigestRemoval: (digest: string) => Promise<boolean>;
    ownership: { recordDeletionFailure: (digest: string, ...rest: unknown[]) => void };
  };
  const begin = internals.beginDigestRemoval.bind(service);
  const sweeps = new Map<string, Promise<boolean>>();
  t.mock.method(internals, "beginDigestRemoval", (digest: string) => {
    const sweep = begin(digest);
    sweeps.set(digest, sweep);
    return sweep;
  });
  const failures: string[] = [];
  const record = internals.ownership.recordDeletionFailure.bind(internals.ownership);
  const recording = t.mock.method(internals.ownership, "recordDeletionFailure", (digest: string, ...rest: unknown[]) => {
    failures.push(digest);
    return record(digest, ...rest);
  });
  const warnings = t.mock.method(console, "warn", () => {});
  try {
    await service.reconcile("startup");
    // Wait for background cleanup only. Assertions read persisted state, charges, files and warnings.
    await Promise.all(sweeps.values());
    const swept = new Set(sweeps.keys());
    const count = (event: string) => warnings.mock.calls.filter(call => String(call.arguments[0]).includes(`event=${event} `)
      || String(call.arguments[0]).endsWith(`event=${event}`)).length;
    return { service, swept, failures, missing: count("repository_digest_missing"), cleanup: count("repository_digest_cleanup") };
  } finally { warnings.mock.restore(); recording.mock.restore(); }
}

test("startup records an identity-less missing publication once, keeps its charge, and protects every control", async t => {
  const f = fixture(t);
  const baseline = f.service.status().bytes;
  t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  const digestPath = (digest: string) => join(f.root, "digests", digest);
  const clearIdentity = (digest: string, columns = "published_device=NULL,published_inode=NULL") =>
    f.db.prepare(`UPDATE workflow_repository_manifest_objects SET ${columns} WHERE digest=?`).run(digest);
  const capture = async (content: string, { release = true, identity = true, present = false } = {}) => {
    f.write("tracked", content);
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    assert.ok(f.activate(snapshot));
    if (release) await f.service.release(snapshot.submissionId);
    // Publications from before #1941 recorded no directory identity.
    if (!identity) clearIdentity(snapshot.digest);
    if (!present) rmSync(digestPath(snapshot.digest), { recursive: true });
    return snapshot;
  };
  // The live shape: cleanup_pending, no unreleased claim, no published identity, no removal journal.
  const deleted = await capture("deleted", { identity: false });
  // The state the original failure persisted: an earlier generic cleanup error and attempt time.
  f.db.prepare("UPDATE workflow_repository_artifacts SET state='cleanup_pending',cleanup_error='deletion_failed',cleanup_attempted_at=1 WHERE digest=?").run(deleted.digest);
  // The same shape with its files moved outside the digest namespace instead of deleted.
  const displaced = await capture("displaced", { identity: false, present: true });
  const moved = join(f.root, "displaced");
  renameSync(digestPath(displaced.digest), moved);
  const movedManifest = readFileSync(join(moved, "manifest.json"));
  const present = await capture("present", { identity: false, present: true });
  const claimed = await capture("claimed", { release: false, identity: false });
  const reading = await capture("live reader", { identity: false });
  const recorded = await capture("recorded identity");
  const deviceOnly = await capture("device only");
  clearIdentity(deviceOnly.digest, "published_inode=NULL");
  const inodeOnly = await capture("inode only");
  clearIdentity(inodeOnly.digest, "published_device=NULL");
  const journaled = await capture("detached receipt", { identity: false });
  const receipt = { id: randomUUID(), inode: "4242" };
  f.db.prepare(`INSERT INTO workflow_repository_digest_removals(id,digest,device,inode,byte_count,detached,receipt_inode)
    VALUES(?,?,'1','4242',7,1,?)`).run(receipt.id, journaled.digest, receipt.inode);
  const charge = (digest: string) => f.service.artifacts().find(a => a.digest === digest)!.byteCount;
  const kept = [deleted, displaced, claimed, reading, recorded, deviceOnly, inodeOnly, journaled];
  const retained = kept.reduce((sum, s) => sum + charge(s.digest), 0);
  assert.equal(f.service.status().bytes, baseline + retained + charge(present.digest));
  const artifact = (digest: string) => f.service.artifacts().find(a => a.digest === digest);
  const journal = (digest: string) => f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").all(digest);
  const reader = randomUUID();

  const startup = () => startupSweep(t, f, service => service["readerDigests"].set(reader, reading.digest));

  const first = await startup();
  assert.equal(artifact(present.digest), undefined);
  assert.equal(existsSync(digestPath(present.digest)), false);
  // Deletion and displacement look identical at the published name. Both are recorded once and stay charged.
  for (const snapshot of [deleted, displaced]) {
    assert.ok(first.swept.has(snapshot.digest));
    assert.equal(artifact(snapshot.digest)?.state, "cleanup_pending");
    assert.equal(artifact(snapshot.digest)?.cleanupError, "publication_missing");
    assert.deepEqual(journal(snapshot.digest), []);
  }
  assert.equal(first.missing, 2);
  const deletedAttempt = artifact(deleted.digest)?.cleanupAttemptedAt;
  assert.ok(deletedAttempt && deletedAttempt > 1);
  // Generic cleanup warnings come only from the controls that keep a journal or a recorded identity.
  const failing = [recorded, deviceOnly, inodeOnly, journaled].map(s => s.digest).sort();
  assert.deepEqual([...new Set(first.failures)].sort(), failing);
  assert.equal(first.cleanup, first.failures.length);

  const second = await startup();
  assert.equal(second.missing, 0);
  // Only the controls that keep their journal or recorded identity retry. Missing publications stay quiet.
  assert.deepEqual([...new Set(second.failures)].sort(), failing);
  assert.equal(second.cleanup, second.failures.length);
  assert.equal(artifact(deleted.digest)?.cleanupAttemptedAt, deletedAttempt);
  for (const snapshot of [deleted, displaced]) {
    assert.ok(second.swept.has(snapshot.digest));
    assert.equal(artifact(snapshot.digest)?.cleanupError, "publication_missing");
  }
  assert.equal(second.service.status().bytes, baseline + retained);
  assert.deepEqual(readFileSync(join(moved, "manifest.json")), movedManifest);

  // Active claims and live readers keep their rows without a removal attempt.
  assert.equal(second.swept.has(claimed.digest), false);
  assert.equal(artifact(claimed.digest)?.state, "failed");
  assert.equal(f.db.prepare("SELECT state FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(claimed.submissionId)?.state, "active");
  assert.ok(second.swept.has(reading.digest));
  assert.equal(artifact(reading.digest)?.state, "cleanup_pending");
  assert.equal(artifact(reading.digest)?.cleanupError, null);
  assert.deepEqual(journal(reading.digest), []);
  // Any recorded identity field keeps the existing removal path and its full charge.
  for (const snapshot of [recorded, deviceOnly, inodeOnly]) {
    assert.ok(second.swept.has(snapshot.digest));
    assert.equal(artifact(snapshot.digest)?.state, "cleanup_pending");
    assert.equal(artifact(snapshot.digest)?.cleanupError, "deletion_failed");
  }
  const [recordedTicket] = journal(recorded.digest);
  assert.equal(recordedTicket?.directory_removed, 0);
  assert.equal(recordedTicket?.byte_count, charge(recorded.digest));
  // A detached receipt is never discharged by absence at the published name.
  assert.equal(artifact(journaled.digest)?.state, "cleanup_pending");
  assert.deepEqual(journal(journaled.digest).map(row => [row.id, row.receipt_inode, row.directory_removed]), [[receipt.id, receipt.inode, 0]]);

  // When the displaced directory returns to its published name, the next sweep removes it and releases its charge.
  const displacedCharge = charge(displaced.digest);
  renameSync(moved, digestPath(displaced.digest));
  const third = await startup();
  assert.equal(third.missing, 0);
  assert.equal(artifact(displaced.digest), undefined);
  assert.equal(existsSync(digestPath(displaced.digest)), false);
  assert.equal(third.service.status().bytes, baseline + retained - displacedCharge);
});

test("startup records missing publications once when the digest namespace itself is absent", async t => {
  const f = fixture(t);
  const baseline = f.service.status().bytes;
  t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  const capture = async (content: string, release: boolean) => {
    f.write("tracked", content);
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    assert.ok(f.activate(snapshot));
    if (release) await f.service.release(snapshot.submissionId);
    f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=NULL,published_inode=NULL WHERE digest=?").run(snapshot.digest);
    return snapshot;
  };
  const missing = await capture("released", true);
  const claimed = await capture("claimed", false);
  const charged = f.service.status().bytes;
  assert.ok(charged > baseline);
  rmSync(join(f.root, "digests"), { recursive: true });
  const artifact = (digest: string) => f.service.artifacts().find(a => a.digest === digest);

  const first = await startupSweep(t, f);
  assert.ok(first.swept.has(missing.digest));
  assert.deepEqual([first.missing, first.cleanup, first.failures], [1, 0, []]);
  assert.equal(artifact(missing.digest)?.cleanupError, "publication_missing");
  const attempted = artifact(missing.digest)?.cleanupAttemptedAt;
  const second = await startupSweep(t, f);
  assert.ok(second.swept.has(missing.digest));
  assert.deepEqual([second.missing, second.cleanup, second.failures], [0, 0, []]);
  assert.equal(artifact(missing.digest)?.state, "cleanup_pending");
  assert.equal(artifact(missing.digest)?.cleanupAttemptedAt, attempted);
  assert.equal(existsSync(join(f.root, "digests")), false);
  // The claimed snapshot is marked unavailable for its holder, never queued for cleanup.
  assert.equal(second.swept.has(claimed.digest), false);
  assert.equal(artifact(claimed.digest)?.state, "failed");
  assert.equal(f.db.prepare("SELECT state FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(claimed.submissionId)?.state, "active");
  assert.equal(second.service.status().bytes, charged);
});

test("an invalid digest namespace is never treated as absent and keeps the row on the failure path", async t => {
  const f = fixture(t);
  t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  f.write("tracked", "invalid namespace");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(snapshot));
  f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=NULL,published_inode=NULL WHERE digest=?").run(snapshot.digest);
  const charged = f.service.status().bytes;
  const artifact = () => f.service.artifacts().find(a => a.digest === snapshot.digest);
  // Start a fresh daemon while the claim still holds the snapshot, then replace the namespace with a symlink.
  const { service } = await startupSweep(t, f);
  const namespace = join(f.root, "digests"), real = join(f.root, "digests-real");
  renameSync(namespace, real);
  symlinkSync(real, namespace);
  const warnings = t.mock.method(console, "warn", () => {});
  const failures: string[] = [];
  const ownership = (service as unknown as { ownership: { recordDeletionFailure: (digest: string, ...rest: unknown[]) => void } }).ownership;
  const record = ownership.recordDeletionFailure.bind(ownership);
  t.mock.method(ownership, "recordDeletionFailure", (digest: string, ...rest: unknown[]) => {
    failures.push(digest);
    return record(digest, ...rest);
  });
  // The last release schedules cleanup on the running daemon. Identity-less, unclaimed and journal-free,
  // the row would be marked missing if the rejected lookup counted as absence.
  await service.release(snapshot.submissionId);
  await t.waitFor(() => assert.equal(artifact()?.cleanupError, "deletion_failed"), SETTLED);
  assert.deepEqual(failures, [snapshot.digest]);
  const events = warnings.mock.calls.map(call => String(call.arguments[0]));
  assert.deepEqual(events.filter(e => e.includes("event=repository_digest_cleanup")), ["[workflow] event=repository_digest_cleanup error=artifact_unavailable"]);
  assert.equal(events.filter(e => e.includes("event=repository_digest_missing")).length, 0);
  warnings.mock.restore();
  // A fresh startup refuses the namespace before any cleanup and still does not mark the row missing.
  await assert.rejects(startupSweep(t, f), { code: "artifact_unavailable" });
  assert.equal(artifact()?.state, "cleanup_pending");
  assert.equal(artifact()?.cleanupError, "deletion_failed");
  assert.deepEqual(f.db.prepare("SELECT id FROM workflow_repository_digest_removals WHERE digest=?").all(snapshot.digest), []);
  assert.equal(f.service.status().bytes, charged);
  assert.ok(existsSync(join(real, snapshot.digest, "manifest.json")));
});

test("a missing publication stays queued and charged so an interrupted writer can still recover it", async t => {
  const f = fixture(t);
  const baseline = f.service.status().bytes;
  t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  f.write("tracked", "intent");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const charge = f.service.status().bytes - baseline;
  assert.ok(f.activate(snapshot));
  // A writer that exited after recording its intent may still hold this generation.
  // Its own startup sweep runs while the claim still protects the publication.
  const interrupted = interruptedCapture(f);
  assert.equal(interrupted.digest, snapshot.digest);
  const pending = join(f.root, "pending", interrupted.id);
  writeFileSync(join(pending, "promotion"), interrupted.digest);
  await f.service.release(snapshot.submissionId);
  f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=NULL,published_inode=NULL WHERE digest=?").run(snapshot.digest);
  rmSync(join(f.root, "digests", snapshot.digest), { recursive: true });
  WorkflowRepositoryArtifactService["services"].delete(join(realpathSync(dirname(f.root)), basename(f.root)));
  const service = WorkflowRepositoryArtifactService.forRoot(f.store, f.root);
  const recover = t.mock.method(service as unknown as { recoverPromotion: () => Promise<boolean> }, "recoverPromotion", async () => {
    throw Object.assign(new Error("recovery interrupted"), { code: "EIO" });
  });
  const warnings = t.mock.method(console, "warn", () => {});
  for (let sweep = 0; sweep < 2; sweep++) {
    assert.deepEqual(await service.reconcile(), { deleted: 0, orphans: 1 });
    assert.equal(f.service.artifacts().find(a => a.digest === snapshot.digest)?.state, "cleanup_pending");
    assert.equal(f.db.prepare("SELECT id FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest), undefined);
    assert.equal(service.status().bytes, baseline + charge);
    assert.ok(existsSync(pending));
  }
  warnings.mock.restore();
  recover.mock.restore();
  await service.reconcile();
  assert.equal(f.service.artifacts().find(a => a.digest === snapshot.digest), undefined);
  assert.equal(existsSync(pending), false);
  assert.equal(existsSync(join(f.root, "digests", snapshot.digest)), false);
  assert.deepEqual(await service.reconcile(), { deleted: 0, orphans: 0 });
  // Recovery republished the digest without a record of the missing generation's identity,
  // so that generation keeps its charge in its own journal, as any legacy recapture does.
  const [legacy] = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").all(snapshot.digest);
  assert.deepEqual([legacy?.superseded, legacy?.inode, legacy?.byte_count], [1, null, charge]);
  assert.equal(service.status().bytes, baseline + charge);
});

test("unrelated bytes under a manifest object name stay intact and charged", async t => {
  const f = fixture(t);
  f.write("file", "owned bytes");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const root = join(f.root, "digests", snapshot.digest);
  const name = f.git("hash-object", "file");
  const charged = f.service.status().bytes;
  renameSync(join(root, name), join(f.root, "original"));
  writeFileSync(join(root, name), "other evidence", { flag: "wx", mode: 0o400 });
  await f.service.release(snapshot.submissionId);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(f.db.prepare("SELECT id FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest), undefined);
  assert.equal(f.service.artifacts().find(a => a.digest === snapshot.digest)?.cleanupError, "deletion_failed");
  assert.equal(f.service.status().bytes, charged);
  assert.equal(readFileSync(join(root, name), "utf8"), "other evidence");
  const incoming = f.submission();
  const candidate = await f.prepare();
  const replacement = await f.service.promote(candidate, incoming);
  f.activate(replacement);
  const retired = f.db.prepare("SELECT id,byte_count FROM workflow_repository_digest_removals WHERE digest=? AND quarantined=1").get(snapshot.digest)!;
  const savedName = join(f.root, "digests", ".removing-" + retired.id, name);
  await f.service.reconcile();
  assert.equal(readFileSync(savedName, "utf8"), "other evidence");
  assert.ok(await f.service.verify(replacement, signal));
  assert.equal(f.service.status().bytes, charged + Number(retired.byte_count));
  renameSync(savedName, join(f.root, "preserved"));
  renameSync(join(f.root, "original"), savedName);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(f.service.status().bytes, charged);
  assert.equal(readFileSync(join(f.root, "preserved"), "utf8"), "other evidence");
  await f.service.release(incoming);
  await f.service.reconcile();
});

for (const legacy of [false, true]) {
  test(`a foreign regular file with a valid object ID survives cleanup of a ${legacy ? "legacy" : "current"} snapshot`, async t => {
    const f = fixture(t);
    const baseline = f.service.status().bytes;
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    const charged = f.service.status().bytes;
    const root = join(f.root, "digests", snapshot.digest);
    const manifest = readFileSync(join(root, "manifest.json"));
    const bytes = Buffer.from("blob 5\0other");
    const name = createHash("sha1").update(bytes).digest("hex");
    assert.ok(!manifestSchema.parse(JSON.parse(manifest.toString())).objects.some(o => o.id === name));
    writeFileSync(join(root, name), bytes, { flag: "wx", mode: 0o400 });
    const list = () => f.db.prepare("SELECT 1 FROM workflow_repository_manifest_objects WHERE digest=?").get(snapshot.digest);
    assert.ok(list());
    if (legacy) f.db.prepare("DELETE FROM workflow_repository_manifest_objects WHERE digest=?").run(snapshot.digest);
    await f.service.release(snapshot.submissionId);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.equal(f.db.prepare("SELECT id FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest), undefined);
    assert.equal(f.service.artifacts().find(a => a.digest === snapshot.digest)?.cleanupError, "deletion_failed");
    assert.deepEqual(readFileSync(join(root, name)), bytes);
    assert.deepEqual(readFileSync(join(root, "manifest.json")), manifest);
    assert.equal(f.service.status().bytes, charged);
    renameSync(join(root, name), join(f.root, "preserved"));
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.equal(list(), undefined);
    assert.equal(f.service.status().bytes, baseline);
    assert.deepEqual(readFileSync(join(f.root, "preserved")), bytes);
  });
}

for (const timing of ["before detach", "after detach"] as const) {
  test(`asynchronous digest cleanup preserves foreign and valid entries and accounting ${timing}`, async t => {
    const f = fixture(t);
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    const bytes = f.service.status().bytes;
    const path = join(f.root, "digests", snapshot.digest);
    const manifest = readFileSync(join(path, "manifest.json"));
    const name = timing === "before detach" ? "unexpected.txt" : "f".repeat(40);
    if (timing === "before detach") writeFileSync(join(path, name), "unowned");
    else {
      const finalize = DetachedDigestDirectory.finalize;
      t.mock.method(DetachedDigestDirectory, "finalize", (...args: Parameters<typeof finalize>) => {
        const retired = join(f.root, "digests", `.removing-${args[2].id}`);
        symlinkSync("manifest.json", join(retired, name));
        return finalize.call(DetachedDigestDirectory, ...args);
      });
    }
    await f.service.release(snapshot.submissionId);
    await t.waitFor(() => assert.equal(f.service.artifacts().find(a => a.digest === snapshot.digest)?.cleanupError, "deletion_failed"), SETTLED);
    assert.equal(f.service.artifacts().find(a => a.digest === snapshot.digest)?.state, "cleanup_pending");
    assert.equal(f.service.status().bytes, bytes);
    if (timing === "before detach") {
      assert.deepEqual(readFileSync(join(path, "manifest.json")), manifest);
      assert.equal(readFileSync(join(path, name), "utf8"), "unowned");
      rmSync(join(path, name));
    } else {
      t.mock.restoreAll();
      const ticket = f.db.prepare("SELECT id, transit_guard FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest)!;
      assert.ok(ticket.transit_guard);
      const guard = join(f.root, "removals");
      assert.equal(lstatSync(guard).mode & 0o111, 0);
      inspectRemovalSlots(guard, slots => {
        const io = nativePlanFiles();
        const staged = io.openPlanEntry(slots, String(ticket.id), constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          const file = io.openPlanEntry(staged, "manifest.json", constants.O_RDONLY | constants.O_NOFOLLOW);
          try { assert.deepEqual(readFileSync(file), manifest); } finally { closeSync(file); }
          assert.throws(() => io.openPlanEntry(staged, name, constants.O_RDONLY | constants.O_NOFOLLOW), { code: "ELOOP" });
          io.unlinkPlanEntry(staged, name, false);
        } finally { closeSync(staged); }
      });
    }
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  });
}

test("a displaced detached directory stays charged across retry and restart until its inode returns", async t => {
  const f = fixture(t);
  const before = f.service.status().bytes;
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const charged = f.service.status().bytes;
  assert.ok(charged > before);
  const moved = join(f.root, "displaced");
  let retired = "";
  const staging = t.mock.method(DetachedDigestDirectory, "finalize", async (...args: Parameters<typeof DetachedDigestDirectory.finalize>) => {
    retired = join(f.root, "digests", `.removing-${args[2].id}`);
    renameSync(retired, moved);
    throw Object.assign(new Error("staging interrupted"), { code: "EIO" });
  });
  await f.service.release(snapshot.submissionId);
  assert.equal((await f.service.reconcile()).deleted, 0);
  staging.mock.restore();
  const manifest = readFileSync(join(moved, "manifest.json"));
  assert.equal(existsSync(retired), false);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    await WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), process.argv[1]).reconcile();
  `, f.root]);
  const ticket = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest)!;
  assert.equal(ticket.directory_removed, 0);
  assert.equal(ticket.cleanup_error, "deletion_failed");
  assert.equal(ticket.byte_count, charged - before);
  assert.equal(f.service.status().bytes, charged);
  assert.deepEqual(readFileSync(join(moved, "manifest.json")), manifest);
  renameSync(moved, retired);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(f.service.status().bytes, before);
});

test("restart with the original in the final removal slot before either rename parent sync releases its charge once", async t => {
  const f = fixture(t);
  const baseline = f.service.status().bytes;
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const charged = f.service.status().bytes;
  const original = lstatSync(join(f.root, "digests", snapshot.digest), { bigint: true });
  const { spawnSync } = await import("node:child_process");
  const stopped = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { createRequire } from "node:module";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    import { nativePlanFiles } from "./src/server/plans/native.ts";
    const [root, submission, addonPath] = process.argv.slice(1);
    const io = nativePlanFiles();
    const override = { renamePlanEntry(parent, from, ...args) {
      io.renamePlanEntry(parent, from, ...args);
      if (from.startsWith(".removing-")) process.exit(78);
    } };
    createRequire(import.meta.url).cache[addonPath].exports = Object.create(io, Object.getOwnPropertyDescriptors(override));
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
    await service.release(submission);
    await service.reconcile();
  `, f.root, snapshot.submissionId, nativeAddon]);
  assert.equal(stopped.status, 78, String(stopped.stderr));
  const readTicket = () => f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest);
  const ticket = readTicket()!;
  assert.equal(ticket.detached, 1);
  assert.ok(ticket.transit_guard);
  assert.equal(ticket.directory_removed, 0);
  assert.equal(ticket.receipt_inode, null);
  assert.ok(charged > baseline);
  assert.equal(ticket.byte_count, charged - baseline);
  assert.equal(f.service.status().bytes, charged);
  assert.equal(existsSync(join(f.root, "digests", `.removing-${ticket.id}`)), false);
  const guard = join(f.root, "removals");
  inspectRemovalSlots(guard, entries => {
    const io = nativePlanFiles();
    assert.deepEqual(io.readPlanDirectory(entries), [ticket.id]);
    const fd = io.openPlanEntry(entries, String(ticket.id), constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const staged = fstatSync(fd, { bigint: true });
      assert.equal(staged.dev, original.dev);
      assert.equal(staged.ino, original.ino);
      assert.equal(String(staged.dev), ticket.device);
      assert.equal(String(staged.ino), ticket.inode);
    } finally { closeSync(fd); }
  });
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), process.argv[1]);
    const baseline = Number(process.argv[2]);
    assert.deepEqual(await service.reconcile(), { deleted: 1, orphans: 0 });
    assert.equal(service.status().bytes, baseline);
    assert.deepEqual(await service.reconcile(), { deleted: 0, orphans: 0 });
    assert.equal(service.status().bytes, baseline);
  `, f.root, String(baseline)]);
  assert.equal(readTicket(), undefined);
  assert.deepEqual(readdirSync(join(guard, "entries")), []);
  assert.equal(f.service.status().bytes, baseline);
});

for (const boundary of ["after receipt creation before recording its inode",
  "after recording the receipt inode before replacing the staged directory", "after replacement before SQLite confirmation"] as const) {
  test(`restart ${boundary} recognizes the removal receipt and releases the charge once`, async t => {
    const f = fixture(t);
    const baseline = f.service.status().bytes;
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    const charged = f.service.status().bytes;
    const replaced = boundary.startsWith("after replacement");
    const recordedBeforeReplace = boundary.startsWith("after recording");
    const { spawnSync } = await import("node:child_process");
    const stopped = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { RepositoryOwnership } from "./src/server/workflows/repository-artifact/ownership.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      const stopAt = process.argv[3];
      if (stopAt === "recorded") {
        const record = RepositoryOwnership.prototype.recordRemovalReceipt;
        RepositoryOwnership.prototype.recordRemovalReceipt = function(...args) {
          record.apply(this, args);
          process.exit(74);
        };
      } else RepositoryOwnership.prototype[stopAt] = () => process.exit(74);
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), process.argv[1]);
      await service.release(process.argv[2]);
      await service.reconcile();
    `, f.root, snapshot.submissionId, recordedBeforeReplace ? "recorded" : replaced ? "confirmDirectoryRemoved" : "recordRemovalReceipt"]);
    assert.equal(stopped.status, 74, String(stopped.stderr));
    const ticket = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest)!;
    assert.equal(ticket.directory_removed, 0);
    assert.equal(ticket.detached, 1);
    assert.ok(charged > baseline);
    assert.equal(Number(ticket.byte_count), charged - baseline);
    assert.equal(f.service.status().bytes, charged);
    const guardPath = join(f.root, "removals");
    assert.equal(lstatSync(guardPath).mode & 0o111, 0);
    if (!replaced) {
      const io = nativePlanFiles();
      const flags = constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW;
      inspectRemovalSlots(guardPath, slots => {
        const names = [String(ticket.id), ticket.id + ".receipt"];
        assert.deepEqual(io.readPlanDirectory(slots).sort(), names);
        const inodes = names.map(name => {
          const fd = io.openPlanEntry(slots, name, flags);
          try { return String(fstatSync(fd, { bigint: true }).ino); }
          finally { closeSync(fd); }
        });
        assert.equal(inodes[0], ticket.inode);
        assert.notEqual(inodes[1], ticket.inode);
        assert.equal(ticket.receipt_inode, recordedBeforeReplace ? inodes[1] : null);
      });
    } else {
      assert.ok(ticket.receipt_inode);
      assert.notEqual(ticket.receipt_inode, ticket.inode);
    }
    // The exposed name can be reused even while the protected receipt awaits replay.
    const replacement = join(f.root, "digests", `.removing-${ticket.id}`);
    mkdirSync(replacement);
    const stat = lstatSync(replacement, { bigint: true });
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { RepositoryOwnership } from "./src/server/workflows/repository-artifact/ownership.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      const expected = process.argv[3];
      let reused;
      if (expected) {
        const record = RepositoryOwnership.prototype.recordRemovalReceipt;
        RepositoryOwnership.prototype.recordRemovalReceipt = function(id, inode) {
          reused = inode;
          return record.call(this, id, inode);
        };
      }
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), process.argv[1]);
      assert.equal((await service.reconcile()).deleted, 1);
      if (expected) assert.equal(reused, expected);
      assert.equal(service.status().bytes, Number(process.argv[2]));
      assert.equal((await service.reconcile()).deleted, 0);
      assert.equal(service.status().bytes, Number(process.argv[2]));
    `, f.root, String(baseline), recordedBeforeReplace ? String(ticket.receipt_inode) : ""]);
    assert.equal(f.service.status().bytes, baseline);
    assert.equal(f.db.prepare("SELECT 1 FROM workflow_repository_digest_removals WHERE id=?").get(ticket.id!), undefined);
    assert.deepEqual(readdirSync(join(guardPath, "entries")), []);
    assert.equal(lstatSync(replacement, { bigint: true }).ino, stat.ino);
  });
}

test("legacy staged inventory preserves a matching-inode object with the wrong hash and keeps the full charge", async t => {
  const f = fixture(t);
  const baseline = f.service.status().bytes;
  f.write("tracked", "authentic object");
  const objectName = f.git("hash-object", "tracked");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const charged = f.service.status().bytes;
  const io = nativePlanFiles();
  // Stop before the first private unlink with the complete inventory durably staged.
  const restore = interceptRemovalIO(t, { async unlinkEntryAt() { throw new Error("pause before unlink"); } });
  await f.service.release(snapshot.submissionId);
  assert.equal((await f.service.reconcile()).deleted, 0);
  restore();
  const record = () => f.db.prepare(`SELECT r.*,f.phase,f.inventory_json,f.verified FROM workflow_repository_digest_removals r
    JOIN workflow_repository_removal_files f ON r.id=f.removal_id WHERE r.digest=?`).get(snapshot.digest);
  const staged = record()!;
  assert.equal(staged.phase, "staged");
  const files = JSON.parse(String(staged.inventory_json)) as { name: string; identity: string }[];
  const object = files.find(file => file.name === objectName)!;
  const guard = join(f.root, "removals");
  const slot = staged.id + ".file." + objectName;
  const foreign = Buffer.from("unrelated staged evidence");
  writeFileSync(join(f.root, "foreign"), foreign, { flag: "wx" });
  const root = openSync(f.root, constants.O_DIRECTORY);
  t.after(() => closeSync(root));
  inspectRemovalSlots(guard, slots => {
    io.renamePlanEntry(slots, slot, "authentic", false, root);
    io.renamePlanEntry(root, "foreign", slot, false, slots);
    const fd = io.openPlanEntry(slots, slot, constants.O_RDONLY);
    try { object.identity = io.heldRemovalFileIdentity(fd); } finally { closeSync(fd); }
  });
  // Earlier inventories authorized by filesystem identity alone.
  f.db.prepare("UPDATE workflow_repository_removal_files SET verified=0,inventory_json=? WHERE removal_id=?")
    .run(JSON.stringify(files), staged.id!);
  f.db.prepare("DELETE FROM workflow_repository_manifest_objects WHERE digest=?").run(snapshot.digest);
  f.db.prepare("UPDATE workflow_repository_digest_removals SET cleanup_error=NULL,cleanup_attempted_at=NULL WHERE id=?").run(staged.id!);
  assert.equal((await f.service.reconcile()).deleted, 0);
  const retained = record()!;
  assert.equal(retained.id, staged.id);
  assert.equal(retained.cleanup_error, "deletion_failed");
  assert.ok(retained.cleanup_attempted_at);
  assert.equal(retained.byte_count, charged - baseline);
  assert.equal(retained.directory_removed, 0);
  assert.equal(retained.receipt_inode, null);
  assert.equal(retained.phase, "staged");
  assert.equal(retained.verified, 0);
  assert.equal(f.service.status().bytes, charged);
  inspectRemovalSlots(guard, slots => {
    assert.equal(io.readPlanDirectory(slots).length, files.length + 1);
    const fd = io.openPlanEntry(slots, slot, constants.O_RDONLY);
    try {
      assert.equal(io.heldRemovalFileIdentity(fd), object.identity);
      assert.deepEqual(readFileSync(fd), foreign);
    } finally { closeSync(fd); }
    io.renamePlanEntry(slots, slot, "foreign", false, root);
    io.renamePlanEntry(root, "authentic", slot, false, slots);
  });
  f.db.prepare("UPDATE workflow_repository_removal_files SET inventory_json=? WHERE removal_id=?")
    .run(staged.inventory_json!, staged.id!);
  assert.equal((await f.service.reconcile()).deleted, 1);
  assert.equal(record(), undefined);
  assert.equal(f.service.status().bytes, baseline);
  assert.deepEqual(readFileSync(join(f.root, "foreign")), foreign);
});

for (const boundary of ["snapshot sync after moves", "private sync after moves", "private sync after unlinks"] as const) {
  test(`a failed ${boundary} retains the inventory and full charge until one successful retry`, async t => {
    const f = fixture(t);
    const baseline = f.service.status().bytes;
    f.write("tracked", "snapshot contents");
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    const charged = f.service.status().bytes;
    const published = join(f.root, "digests", snapshot.digest);
    const files = readdirSync(published).map(name => ({ name, bytes: readFileSync(join(published, name)) }));
    assert.ok(files.length > 1);
    const afterUnlinks = boundary.endsWith("unlinks");
    const { spawnSync } = await import("node:child_process");
    const worker = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import fs from "node:fs";
      import { createRequire, syncBuiltinESMExports } from "node:module";
      import { nativePlanFiles } from "./src/server/plans/native.ts";
      const [root, submission, addon, boundary, count] = process.argv.slice(1);
      const io = nativePlanFiles();
      let target, moves = 0, unlinks = 0, failures = 0;
      const override = {
        async stageRemovalFile(source, name, parent, ...args) {
          await io.stageRemovalFile(source, name, parent, ...args);
          if (++moves === Number(count) && boundary.endsWith("moves"))
            target = fs.fstatSync(boundary.startsWith("snapshot") ? source : parent, { bigint: true });
        },
        async unlinkEntryAt(parent, name, expected) {
          await io.unlinkEntryAt(parent, name, expected);
          if (typeof expected === "string" && ++unlinks === Number(count) && boundary.endsWith("unlinks"))
            target = fs.fstatSync(parent, { bigint: true });
        },
      };
      createRequire(import.meta.url).cache[addon].exports = Object.create(io, Object.getOwnPropertyDescriptors(override));
      const sync = fs.fsync;
      fs.fsync = (fd, callback) => {
        const stat = fs.fstatSync(fd, { bigint: true });
        if (!target || target.dev !== stat.dev || target.ino !== stat.ino) return sync(fd, callback);
        failures++;
        callback(Object.assign(new Error("file inventory sync failed"), { code: "EIO" }));
      };
      syncBuiltinESMExports();
      const { WorkflowStore } = await import("./src/server/workflows/store.ts");
      const { WorkflowRepositoryArtifactService } = await import("./src/server/workflows/repository-artifact/service.ts");
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
      await service.release(submission);
      const result = await service.reconcile();
      process.exit(failures === 1 && result.deleted === 0 ? 0 : 1);
    `, f.root, snapshot.submissionId, nativeAddon, boundary, String(files.length)]);
    assert.equal(worker.status, 0, String(worker.stderr));
    const readTicket = () => f.db.prepare(`SELECT r.*,f.phase FROM workflow_repository_digest_removals r
      JOIN workflow_repository_removal_files f ON r.id=f.removal_id WHERE digest=?`).get(snapshot.digest);
    const ticket = readTicket()!;
    assert.equal(ticket.phase, afterUnlinks ? "staged" : "moving");
    assert.equal(ticket.directory_removed, 0);
    assert.equal(ticket.receipt_inode, null);
    assert.equal(ticket.cleanup_error, "deletion_failed");
    assert.equal(ticket.byte_count, charged - baseline);
    assert.equal(f.service.status().bytes, charged);
    const guard = join(f.root, "removals");
    inspectRemovalSlots(guard, slots => {
      const io = nativePlanFiles();
      const names = afterUnlinks ? [] : files.map(f => ticket.id + ".file." + f.name);
      assert.deepEqual(io.readPlanDirectory(slots).sort(), [String(ticket.id), ...names].sort());
      const dir = io.openPlanEntry(slots, String(ticket.id), constants.O_DIRECTORY);
      try { assert.deepEqual(io.readPlanDirectory(dir), []); } finally { closeSync(dir); }
      if (!afterUnlinks) for (const file of files) {
        const fd = io.openPlanEntry(slots, ticket.id + ".file." + file.name, constants.O_RDONLY);
        try { assert.deepEqual(readFileSync(fd), file.bytes); } finally { closeSync(fd); }
      }
    });
    if (boundary === "private sync after moves") {
      // Older tickets have neither a verified inventory nor cached manifest hashes.
      // At this boundary the authentic manifest survives only in its private file slot.
      f.db.prepare("UPDATE workflow_repository_removal_files SET verified=0 WHERE removal_id=?").run(ticket.id!);
      f.db.prepare("DELETE FROM workflow_repository_manifest_objects WHERE digest=?").run(snapshot.digest);
    }
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.equal(readTicket(), undefined);
    assert.deepEqual(readdirSync(join(guard, "entries")), []);
    assert.equal(f.service.status().bytes, baseline);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.equal(f.service.status().bytes, baseline);
  });
}

for (const boundary of ["replacement", "unlink"] as const) {
  test(`a failed private sync after receipt ${boundary} preserves the ticket and charge until one successful retry`, async t => {
    const f = fixture(t);
    const baseline = f.service.status().bytes;
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    const charged = f.service.status().bytes;
    const { spawnSync } = await import("node:child_process");
    const worker = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import fs from "node:fs";
      import { createRequire, syncBuiltinESMExports } from "node:module";
      import { nativePlanFiles } from "./src/server/plans/native.ts";
      const [root, submission, addonPath, boundary] = process.argv.slice(1);
      const io = nativePlanFiles();
      let receiptParent, failures = 0;
      const override = { async replaceEmptyDirectoryAt(parent, ...args) {
        await io.replaceEmptyDirectoryAt(parent, ...args);
        if (boundary === "replacement") receiptParent = fs.fstatSync(parent, { bigint: true });
      }, async unlinkEntryAt(parent, name, expected) {
        await io.unlinkEntryAt(parent, name, expected);
        if (boundary === "unlink" && typeof expected === "number") receiptParent = fs.fstatSync(parent, { bigint: true });
      } };
      createRequire(import.meta.url).cache[addonPath].exports = Object.create(io, Object.getOwnPropertyDescriptors(override));
      const sync = fs.fsync;
      fs.fsync = (fd, callback) => {
        const current = fs.fstatSync(fd, { bigint: true });
        if (!receiptParent || current.dev !== receiptParent.dev || current.ino !== receiptParent.ino) return sync(fd, callback);
        failures++;
        callback(Object.assign(new Error("receipt sync failed"), { code: "EIO" }));
      };
      syncBuiltinESMExports();
      const { WorkflowStore } = await import("./src/server/workflows/store.ts");
      const { WorkflowRepositoryArtifactService } = await import("./src/server/workflows/repository-artifact/service.ts");
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
      await service.release(submission);
      const result = await service.reconcile();
      process.exit(failures === 1 && result.deleted === 0 ? 0 : 1);
    `, f.root, snapshot.submissionId, nativeAddon, boundary]);
    assert.equal(worker.status, 0, String(worker.stderr));
    const readTicket = () => f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest);
    const ticket = readTicket()!;
    assert.equal(ticket.directory_removed, boundary === "unlink" ? 1 : 0);
    assert.equal(typeof ticket.receipt_inode, "string");
    assert.equal(ticket.cleanup_error, "deletion_failed");
    assert.ok(charged > baseline);
    assert.equal(ticket.byte_count, charged - baseline);
    assert.equal(f.service.status().bytes, charged);
    const guard = join(f.root, "removals");
    inspectRemovalSlots(guard, slots => {
      const io = nativePlanFiles();
      if (boundary === "unlink") {
        assert.deepEqual(io.readPlanDirectory(slots), []);
        return;
      }
      assert.deepEqual(io.readPlanDirectory(slots), [ticket.id]);
      const fd = io.openPlanEntry(slots, String(ticket.id), constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const receipt = fstatSync(fd, { bigint: true });
        assert.equal(String(receipt.dev), ticket.device);
        assert.equal(String(receipt.ino), ticket.receipt_inode);
        assert.notEqual(String(receipt.ino), ticket.inode);
      } finally { closeSync(fd); }
    });
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.deepEqual(readdirSync(join(guard, "entries")), []);
    assert.equal(readTicket(), undefined);
    assert.equal(f.service.status().bytes, baseline);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.equal(f.service.status().bytes, baseline);
  });
}

test("a failed receipt unlink after confirmed removal keeps the receipt and charge until one successful retry", async t => {
  const f = fixture(t);
  const baseline = f.service.status().bytes;
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const charged = f.service.status().bytes;
  assert.ok(charged > baseline);
  const io = nativePlanFiles();
  let failedInode: string | undefined;
  let confirmedAtUnlink = false;
  const restore = interceptRemovalIO(t, {
    async unlinkEntryAt(parent, name, expectedDirectory) {
      if (typeof expectedDirectory === "string") return io.unlinkEntryAt(parent, name, expectedDirectory);
      const confirmed = f.db.prepare("SELECT directory_removed, receipt_inode FROM workflow_repository_digest_removals WHERE id=?").get(name)!;
      failedInode = String(fstatSync(expectedDirectory, { bigint: true }).ino);
      confirmedAtUnlink = confirmed.directory_removed === 1 && confirmed.receipt_inode === failedInode;
      throw Object.assign(new Error("receipt busy"), { code: "EBUSY" });
    },
  });
  await f.service.release(snapshot.submissionId);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  const ticket = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest)!;
  const receipt = join(f.root, "removals", "entries", String(ticket.id));
  assert.ok(confirmedAtUnlink);
  assert.equal(ticket.directory_removed, 1);
  assert.equal(ticket.cleanup_error, "deletion_failed");
  assert.equal(ticket.byte_count, charged - baseline);
  assert.equal(String(lstatSync(receipt, { bigint: true }).ino), failedInode);
  assert.equal(ticket.receipt_inode, failedInode);
  assert.notEqual(ticket.inode, failedInode);
  assert.equal(f.service.status().bytes, charged);
  restore();
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(existsSync(receipt), false);
  assert.equal(f.db.prepare("SELECT 1 FROM workflow_repository_digest_removals WHERE id=?").get(ticket.id!), undefined);
  assert.equal(f.service.status().bytes, baseline);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(f.service.status().bytes, baseline);
});

for (const destination of ["vacant", "occupied", "unreserved slot"] as const) {
  test(`restart after final staging preserves displaced evidence with ${destination === "vacant" ? "a vacant retirement name" : destination === "occupied" ? "an occupied retirement name" : "an unreserved slot"}`, async t => {
    const f = fixture(t);
    const baseline = f.service.status().bytes;
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    const charged = f.service.status().bytes;
    const namespace = join(f.root, "digests");
    const originalInode = lstatSync(join(namespace, snapshot.digest), { bigint: true }).ino;
    const original = join(f.root, "original");
    const foreign = join(f.root, "other-evidence");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "marker"), "keep");
    const foreignInode = lstatSync(foreign, { bigint: true }).ino;

    const { spawnSync } = await import("node:child_process");
    const stopped = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { createRequire } from "node:module";
      import { mkdirSync, renameSync } from "node:fs";
      import { join } from "node:path";
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      import { DetachedDigestDirectory } from "./src/server/workflows/repository-artifact/detached-directory.ts";
      import { nativePlanFiles } from "./src/server/plans/native.ts";
      const [root, submission, addonPath, destination] = process.argv.slice(1);
      if (destination === "unreserved slot") {
        DetachedDigestDirectory.finalize = (guard, source, ticket) => {
          mkdirSync(join(guard, "entries"), { mode: 0o700 });
          renameSync(join(root, "digests", ".removing-" + ticket.id), join(root, "original"));
          renameSync(join(root, "other-evidence"), join(guard, "entries", ticket.id));
          process.exit(76);
        };
      } else {
        const io = nativePlanFiles();
        const addon = createRequire(import.meta.url).cache[addonPath];
        const override = { renamePlanEntry(parent, from, ...args) {
          if (from.startsWith(".removing-")) {
            const retired = join(root, "digests", from);
            renameSync(retired, join(root, "original"));
            renameSync(join(root, "other-evidence"), retired);
            io.renamePlanEntry(parent, from, ...args);
            process.exit(76);
          }
          io.renamePlanEntry(parent, from, ...args);
        } };
        addon.exports = Object.create(io, Object.getOwnPropertyDescriptors(override));
      }
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
      await service.release(submission);
      await service.reconcile();
    `, f.root, snapshot.submissionId, nativeAddon, destination]);
    assert.equal(stopped.status, 76, String(stopped.stderr));
    const readTicket = () => f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest);
    const ticket = readTicket()!;
    const retired = join(namespace, `.removing-${ticket.id}`);
    const guard = join(f.root, "removals");
    const assertStaged = () => inspectRemovalSlots(guard, slots => {
      const fd = nativePlanFiles().openPlanEntry(slots, String(ticket.id), constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { assert.equal(fstatSync(fd, { bigint: true }).ino, foreignInode); }
      finally { closeSync(fd); }
    });
    assert.equal(ticket.detached, 1);
    assert.equal(ticket.directory_removed, 0);
    assert.equal(!!ticket.transit_guard, destination !== "unreserved slot");
    assert.equal(ticket.byte_count, charged - baseline);
    assert.equal(lstatSync(original, { bigint: true }).ino, originalInode);
    assert.equal(existsSync(retired), false);
    assertStaged();
    const occupant = join(f.root, "occupant");
    if (destination === "occupied") mkdirSync(retired);
    const occupantInode = lstatSync(retired, { bigint: true, throwIfNoEntry: false })?.ino;
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.equal(f.service.status().bytes, charged);
    assert.equal(readTicket()!.cleanup_error, "deletion_failed");
    if (destination === "unreserved slot") {
      assertStaged();
      assert.equal(existsSync(retired), false);
      // Clear the unrelated collision using its held parent, outside the worker.
      inspectRemovalSlots(guard, slots => {
        const root = openSync(f.root, constants.O_DIRECTORY);
        try { nativePlanFiles().renamePlanEntry(slots, String(ticket.id), "other-evidence", false, root); }
        finally { closeSync(root); }
      });
    } else {
      if (destination === "occupied") {
        assertStaged();
        assert.equal(lstatSync(retired, { bigint: true }).ino, occupantInode);
        renameSync(retired, occupant);
        assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
      }
      assert.equal(lstatSync(retired, { bigint: true }).ino, foreignInode);
      renameSync(retired, foreign);
    }
    assert.equal(readFileSync(join(foreign, "marker"), "utf8"), "keep");
    assert.equal(readTicket()!.transit_guard, null);
    assert.equal(f.service.status().bytes, charged);
    renameSync(original, retired);
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.equal(readTicket(), undefined);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.equal(f.service.status().bytes, baseline);
    assert.equal(lstatSync(foreign, { bigint: true }).ino, foreignInode);
    if (occupantInode) assert.equal(lstatSync(occupant, { bigint: true }).ino, occupantInode);
  });
}

test("an empty substitution before the final move survives with its inode and retry charge", async t => {
  const f = fixture(t);
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const manifest = readFileSync(join(f.root, "digests", snapshot.digest, "manifest.json"));
  const charged = f.service.status().bytes;
  const moved = join(f.root, "original");
  let retired = "", replacement: bigint | undefined;
  const finalize = DetachedDigestDirectory.finalize;
  const substitute = t.mock.method(DetachedDigestDirectory, "finalize", async (...args: Parameters<typeof finalize>) => {
    retired = join(f.root, "digests", `.removing-${args[2].id}`);
    renameSync(retired, moved);
    mkdirSync(retired);
    replacement = lstatSync(retired, { bigint: true }).ino;
    return finalize.call(DetachedDigestDirectory, ...args);
  });
  await f.service.release(snapshot.submissionId);
  assert.equal((await f.service.reconcile()).deleted, 0);
  substitute.mock.restore();
  assert.equal(lstatSync(retired, { bigint: true }).ino, replacement);
  assert.deepEqual(readdirSync(retired), []);
  assert.deepEqual(readFileSync(join(moved, "manifest.json")), manifest);
  assert.equal(f.service.status().bytes, charged);
  assert.equal(f.service.artifacts().find(a => a.digest === snapshot.digest)?.cleanupError, "deletion_failed");
  renameSync(retired, join(f.root, "replacement"));
  renameSync(moved, retired);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
});

// Intercept only sync on the held digest namespace descriptor.
async function interceptDigestSync(t: TestContext, parent: string, intercept: () => void) {
  const fs = (await import("node:fs/promises")).default;
  const open = fs.open;
  const mock = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (String(args[0]) === parent) {
      const sync = handle.sync.bind(handle);
      t.mock.method(handle, "sync", async () => { intercept(); await sync(); });
    }
    return handle;
  });
  syncBuiltinESMExports();
  const restore = () => { mock.mock.restore(); syncBuiltinESMExports(); };
  t.after(restore);
  return restore;
}

test("a replacement at the detached name during protected rmdir survives successful cleanup", async t => {
  const f = fixture(t);
  const before = f.service.status().bytes;
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const parent = realpathSync(join(f.root, "digests"));
  let retired = "", replacement: bigint | undefined;
  await interceptDigestSync(t, parent, () => {
    const ticket = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest)!;
    retired = join(parent, `.removing-${ticket.id}`);
    if (ticket.detached && !ticket.directory_removed && !existsSync(retired)) {
      assert.equal(lstatSync(join(f.root, "removals")).mode & 0o111, 0);
      if (process.getuid?.() !== 0) {
        assert.throws(() => lstatSync(join(f.root, "removals", "entries", String(ticket.id))), { code: "EACCES" });
      }
      mkdirSync(retired);
      replacement = lstatSync(retired, { bigint: true }).ino;
    }
  });
  await f.service.release(snapshot.submissionId);
  assert.equal((await f.service.reconcile()).deleted, 1);
  assert.ok(replacement);
  assert.equal(lstatSync(retired, { bigint: true }).ino, replacement);
  assert.deepEqual(readdirSync(retired), []);
  assert.equal(f.service.status().bytes, before);
});

test("first-use detach syncs the entries link and guard link before moving the published snapshot", async t => {
  const f = fixture(t);
  const baseline = f.service.status().bytes;
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const charged = f.service.status().bytes;
  const source = join(f.root, "digests", snapshot.digest);
  const original = lstatSync(source, { bigint: true }).ino;
  const manifest = readFileSync(join(source, "manifest.json"));
  const root = realpathSync(f.root), guard = join(root, "detaching");
  assert.equal(existsSync(guard), false);
  const fs = (await import("node:fs/promises")).default;
  const open = fs.open;
  let failAt: string | undefined;
  const completed: string[] = [];
  const opened = t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const path = String(args[0]);
    if (path === guard || path === root) {
      const sync = handle.sync.bind(handle);
      t.mock.method(handle, "sync", async () => {
        assert.equal(fstatSync(handle.fd, { bigint: true }).ino, lstatSync(path, { bigint: true }).ino);
        assert.ok(lstatSync(join(guard, "entries")).isDirectory());
        if (failAt === path) throw Object.assign(new Error("staging directory sync failed"), { code: "EIO" });
        await sync();
        completed.push(path);
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  const io = nativePlanFiles();
  let moved = 0;
  interceptRemovalIO(t, { renamePlanEntry(parent, from, ...args) {
    if (from === snapshot.digest) {
      assert.deepEqual(completed, [guard, root]);
      moved++;
    }
    io.renamePlanEntry(parent, from, ...args);
  } });
  try {
    failAt = guard;
    await f.service.release(snapshot.submissionId);
    for (const path of [guard, root]) {
      completed.length = 0;
      failAt = path;
      assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
      assert.deepEqual(completed, path === guard ? [] : [guard]);
      assert.equal(moved, 0);
      assert.equal(lstatSync(source, { bigint: true }).ino, original);
      assert.deepEqual(readFileSync(join(source, "manifest.json")), manifest);
      const ticket = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest)!;
      assert.equal(ticket.detached, 0);
      assert.equal(ticket.transit_guard, null);
      assert.equal(ticket.cleanup_error, "deletion_failed");
      assert.equal(f.service.status().bytes, charged);
    }
    completed.length = 0;
    failAt = undefined;
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.equal(moved, 1);
    assert.equal(f.service.status().bytes, baseline);
  } finally { opened.mock.restore(); syncBuiltinESMExports(); }
});

test("a failed private parent sync keeps the restored entry journaled for restart", async t => {
  const f = fixture(t);
  const baseline = f.service.status().bytes;
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const charged = f.service.status().bytes;
  const root = join(f.root, "digests");
  const source = join(root, snapshot.digest);
  const original = join(f.root, "original");
  const manifest = readFileSync(join(source, "manifest.json"));
  const foreign = join(f.root, "other-evidence");
  mkdirSync(foreign);
  writeFileSync(join(foreign, "marker"), "keep");
  const foreignInode = lstatSync(foreign, { bigint: true }).ino;
  const { spawnSync } = await import("node:child_process");
  const stopped = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import fs from "node:fs";
    import { createRequire, syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    import { nativePlanFiles } from "./src/server/plans/native.ts";
    const [root, digest, id, addonPath] = process.argv.slice(1);
    const io = nativePlanFiles();
    let privateParent, failed = false;
    const override = { renamePlanEntry(parent, from, to, exchange, target) {
      if (from === digest) {
        privateParent = fs.fstatSync(target, { bigint: true }).ino;
        const source = join(root, "digests", from);
        fs.renameSync(source, join(root, "original"));
        fs.renameSync(join(root, "other-evidence"), source);
      }
      io.renamePlanEntry(parent, from, to, exchange, target);
    } };
    createRequire(import.meta.url).cache[addonPath].exports = Object.create(io, Object.getOwnPropertyDescriptors(override));
    const sync = fs.fsync;
    fs.fsync = (fd, callback) => {
      if (fs.fstatSync(fd, { bigint: true }).ino !== privateParent) return sync(fd, callback);
      failed = true;
      callback(Object.assign(new Error("private directory sync failed"), { code: "EIO" }));
    };
    syncBuiltinESMExports();
    const { WorkflowStore } = await import("./src/server/workflows/store.ts");
    const { WorkflowRepositoryArtifactService } = await import("./src/server/workflows/repository-artifact/service.ts");
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
    await service.release(id);
    await service.reconcile();
    process.exit(failed ? 77 : 1);
  `, f.root, snapshot.digest, snapshot.submissionId, nativeAddon]);
  assert.equal(stopped.status, 77, String(stopped.stderr));
  const readTicket = () => f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest);
  const ticket = readTicket()!;
  assert.ok(ticket.transit_guard);
  assert.equal(ticket.detached, 0);
  assert.equal(ticket.cleanup_error, "deletion_failed");
  assert.equal(ticket.byte_count, charged - baseline);
  assert.equal(f.service.status().bytes, charged);
  assert.equal(lstatSync(source, { bigint: true }).ino, foreignInode);
  assert.equal(readFileSync(join(source, "marker"), "utf8"), "keep");
  // Model the prior rename surviving a storage crash while its rollback did not.
  inspectRemovalSlots(join(f.root, "detaching"), slots => {
    const parent = openSync(root, constants.O_DIRECTORY);
    try { nativePlanFiles().renamePlanEntry(parent, snapshot.digest, String(ticket.id), false, slots); }
    finally { closeSync(parent); }
  });
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(readTicket()!.transit_guard, null);
  assert.equal(lstatSync(source, { bigint: true }).ino, foreignInode);
  assert.equal(f.service.status().bytes, charged);
  assert.deepEqual(readFileSync(join(original, "manifest.json")), manifest);
  renameSync(source, foreign);
  renameSync(original, source);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(readTicket(), undefined);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(f.service.status().bytes, baseline);
  assert.equal(readFileSync(join(foreign, "marker"), "utf8"), "keep");
});

test("a failed first parent sync leaves detach unconfirmed, files intact and bytes charged until retry", async t => {
  const f = fixture(t);
  const before = f.service.status().bytes;
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const charged = f.service.status().bytes;
  const parent = realpathSync(join(f.root, "digests"));
  const source = join(parent, snapshot.digest);
  const files = readdirSync(source).map(name => [name, readFileSync(join(source, name))] as const);
  let failures = 0;
  const restore = await interceptDigestSync(t, parent, () => {
    failures++;
    throw Object.assign(new Error("detach sync failed"), { code: "EIO" });
  });
  await f.service.release(snapshot.submissionId);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(failures, 1);
  assert.equal(existsSync(source), false);
  const ticket = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest)!;
  assert.ok(ticket.transit_guard, "the public parent has not synced yet");
  assert.equal(ticket.detached, 0);
  assert.equal(ticket.directory_removed, 0);
  assert.equal(ticket.cleanup_error, "deletion_failed");
  assert.equal(ticket.byte_count, charged - before);
  assert.equal(f.service.status().bytes, charged);
  const retired = join(parent, `.removing-${ticket.id}`);
  assert.deepEqual(readdirSync(retired).sort(), files.map(([name]) => name).sort());
  for (const [name, bytes] of files) assert.deepEqual(readFileSync(join(retired, name)), bytes);
  restore();
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(existsSync(retired), false);
  assert.equal(f.db.prepare("SELECT 1 FROM workflow_repository_digest_removals WHERE id=?").get(ticket.id!), undefined);
  assert.equal(f.service.status().bytes, before);
});

test("cleanup records a retry and logs the filesystem code when unlink fails", async (t) => {
  const f = fixture(t);
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  const accountedBytes = () => f.service.artifacts().find(row => row.digest === snapshot.digest)?.byteCount ?? 0;
  const bytes = accountedBytes();
  assert.ok(bytes > 0);
  await f.service.release(snapshot.submissionId);
  const warnings = t.mock.method(console, "warn", () => {});
  const io = nativePlanFiles();
  const restoreUnlink = interceptRemovalIO(t, { async unlinkEntryAt(parent, name, expectedDirectory) {
    if (typeof expectedDirectory === "number") return io.unlinkEntryAt(parent, name, expectedDirectory);
    throw Object.assign(new Error("private path"), { code: "EBUSY" });
  } });
  try {
    await f.service.reconcile();
  } finally {
    restoreUnlink();
  }
  assert.equal(f.service.artifacts()[0]?.cleanupError, "deletion_failed");
  assert.equal(accountedBytes(), bytes);
  assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]), [
    "[workflow] event=repository_digest_cleanup error=EBUSY",
  ]);
  await f.service.reconcile();
  assert.deepEqual(f.service.artifacts(), []);
  assert.equal(accountedBytes(), 0);
});

test("digest deletion keeps cleanup ownership until the parent sync succeeds on retry", async (t) => {
  const f = fixture(t);
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  await f.service.release(snapshot.submissionId);
  const parent = join(f.root, "digests"), path = join(parent, snapshot.digest);
  let attempts = 0;
  const restore = await interceptDigestSync(t, realpathSync(parent), () => {
    assert.equal(existsSync(path), false);
    const row = f.db.prepare("SELECT directory_removed FROM workflow_repository_digest_removals WHERE digest=?").get(snapshot.digest);
    if (row?.directory_removed) {
      attempts++;
      throw Object.assign(new Error("directory sync failed"), { code: "EIO" });
    }
  });
  try {
    for (let n = 1; n <= 2; n++) {
      assert.equal((await f.service.reconcile()).deleted, 0);
      assert.equal(attempts, n);
      assert.equal(f.service.artifacts().find(row => row.digest === snapshot.digest)?.state, "cleanup_pending");
      assert.ok(f.db.prepare("SELECT 1 FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(snapshot.submissionId));
    }
  } finally {
    restore();
  }
  // A failed republish can leave its renamed candidate at the published path
  // while the prior deletion is still charged. Roll back only that candidate.
  const candidate = await f.prepare();
  const io = nativePlanFiles();
  const resume = interceptRemovalIO(t, { renamePlanEntry(...args) {
    io.renamePlanEntry(...args);
    if (args[1] === "artifact" && args[2] === snapshot.digest) throw new Error("Interrupted after publication");
  } });
  try {
    await assert.rejects(f.service.promote(candidate, f.submission()), { code: "artifact_unavailable" });
  } finally { resume(); }
  assert.ok(existsSync(path));
  await f.discardAndWait(candidate);
  assert.equal(existsSync(path), false);
  assert.equal(f.service.artifacts()[0]?.cleanupError, "deletion_failed");
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(f.service.artifacts(), []);
  assert.equal(f.db.prepare("SELECT 1 FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(snapshot.submissionId), undefined);
});

test("a republished candidate that reuses a removed reservation's inode number still rolls back", async (t) => {
  const f = fixture(t);
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  await f.service.release(snapshot.submissionId);
  const parent = join(f.root, "digests"), path = join(parent, snapshot.digest);
  const ticket = f.db.prepare("SELECT id, directory_removed FROM workflow_repository_digest_removals WHERE digest=?");
  const restore = await interceptDigestSync(t, realpathSync(parent), () => {
    if ((ticket.get(snapshot.digest) as { directory_removed?: number } | undefined)?.directory_removed) {
      throw Object.assign(new Error("directory sync failed"), { code: "EIO" });
    }
  });
  try {
    assert.equal((await f.service.reconcile()).deleted, 0);
    await f.service.settled();
  } finally { restore(); }
  const removed = ticket.get(snapshot.digest) as { id: string; directory_removed: number };
  assert.equal(removed.directory_removed, 1);
  const candidate = await f.prepare();
  const io = nativePlanFiles();
  const resume = interceptRemovalIO(t, { renamePlanEntry(...args) {
    io.renamePlanEntry(...args);
    if (args[1] === "artifact" && args[2] === snapshot.digest) throw new Error("Interrupted after publication");
  } });
  try {
    await assert.rejects(f.service.promote(candidate, f.submission()), { code: "artifact_unavailable" });
  } finally { resume(); }
  // Stand in for the filesystem recycling the removed directory's inode number for the candidate.
  const recycled = lstatSync(path, { bigint: true });
  f.db.prepare("UPDATE workflow_repository_digest_removals SET device=?, inode=? WHERE id=?")
    .run(String(recycled.dev), String(recycled.ino), removed.id);
  await f.discardAndWait(candidate);
  assert.equal(existsSync(path), false);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(f.service.artifacts(), []);
});

test("capture discards stale candidates on retry and on boundary exceptions", async () => {
  const discarded: number[] = [];
  let n = 0;
  const read = async () => ++n;
  const seam = {
    sampleBoundary: async () => "same",
    stillCurrent: async () => true,
    prepare: async (value: number) => ({ value, boundary: "same" }),
    discard: async (candidate: { value: number; boundary: string }) => {
      discarded.push(candidate.value);
    },
  };
  const result = await captureStableWorkflowContext(read, async (value) => value === 1, seam);
  assert.deepEqual(result, { captured: 2, candidate: { value: 2, boundary: "same" } });
  await assert.rejects(
    captureStableWorkflowContext(
      read,
      async () => {
        throw Error("guard");
      },
      seam,
    ),
  );
  assert.deepEqual(discarded, [1, 3]);
});

test("a discard filesystem failure preserves retry, exhaustion and the original guard error", async (t) => {
  const f = fixture(t);
  f.write("submitted", "stable bytes");
  const warnings = t.mock.method(console, "warn", () => {});
  const original = cleanup.finalizeCleanupReceipt;
  for (const outcome of ["retry", "exhausted", "guard-error"]) {
    const stale = new Set<string>();
    let reads = 0;
    const guardError = new Error("guard rejected the submission");
    const blocked = t.mock.method(cleanup, "finalizeCleanupReceipt", async (...args: Parameters<typeof original>) => {
      if (stale.has(join(args[0], args[1].split(".")[0]!))) throw Object.assign(new Error("private path"), { code: "EBUSY" });
      return original(...args);
    });
    syncBuiltinESMExports();
    let accepted: Awaited<ReturnType<typeof f.prepare>> | undefined;
    try {
      const capture = captureStableWorkflowContext(async () => ++reads, async () => {
        if (outcome === "guard-error") throw guardError;
        return outcome === "exhausted" || reads === 1;
      }, {
        sampleBoundary: () => f.service.sampleBoundary(f.checkout, signal),
        prepare: () => f.prepare(),
        stillCurrent: c => f.service.stillCurrent(c, signal),
        discard: async c => {
          stale.add(realpathSync(join(f.root, "pending", c.id)));
          await f.service.discard(c);
        },
      });
      if (outcome === "guard-error") await assert.rejects(capture, error => error === guardError);
      else {
        const result = await capture;
        if (outcome === "retry") {
          assert.equal(result?.captured, 2);
          accepted = result!.candidate;
        } else assert.equal(result, null);
      }
      assert.equal(reads, outcome === "guard-error" ? 1 : 2);
      const ticket = f.db.prepare("SELECT cleanup_error FROM workflow_repository_digest_removals WHERE id=?");
      await t.waitFor(() => {
        for (const path of stale) assert.equal(ticket.get(basename(path))?.cleanup_error, "deletion_failed");
      }, SETTLED);
    } finally {
      blocked.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(await f.service.reconcile(), { deleted: stale.size, orphans: 0 });
    assert.deepEqual(readdirSync(join(f.root, "pending")), accepted ? [accepted.id] : []);
    if (accepted) await f.discardAndWait(accepted);
  }
  assert.deepEqual(warnings.mock.calls.map(c => c.arguments[0]), Array(4).fill("[workflow] event=repository_digest_cleanup error=EBUSY"));
});

test("a sensitive alias found only in omitted history refuses capture before publication", async t => {
  const f = fixture(t);
  f.git("commit", "--allow-empty", "-qm", "base");
  const base = f.git("rev-parse", "HEAD");
  f.write(".env", "private fixture bytes");
  f.git("add", ".env");
  f.git("commit", "-qm", "sensitive parent");
  f.git("mv", ".env", "public.txt");
  f.git("commit", "-qm", "rename");
  for (const anchor of [base, f.git("rev-parse", "HEAD")]) {
    await assert.rejects(f.prepare(anchor), { code: "artifact_unavailable" });
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
    assert.deepEqual(f.service.artifacts(), []);
  }
  // The prior sensitive path alone cannot veto an unrelated submission.
  f.write("public.txt", "unrelated contents");
  f.git("commit", "-qam", "replace alias");
  const clean = await f.prepare(base);
  const directory = join(f.root, "pending", clean.id, "artifact");
  assert.equal(existsSync(join(directory, f.git("rev-parse", "HEAD~2:.env"))), false);
  await f.discardAndWait(clean);
});

test("unborn HEAD reopens the submitted index and worktree with an empty history boundary", async t => {
  const f = fixture(t);
  f.write("file", "staged");
  f.git("add", "file");
  f.write("file", "working");
  f.write("extra", "untracked");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  rmSync(f.checkout, { recursive: true });
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  const view = lease.descriptor;
  assert.equal(view.head, null);
  assert.equal(view.retainedCommitCount, 0);
  assert.deepEqual(view.retainedRevisions, []);
  assert.deepEqual(view.frontier, []);
  const reader = createRepositoryReader({ view, objectDirectory: lease.objectDirectory, gitBinary: "git",
    workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {} });
  for (const [path, layer, expected] of [["file", "index", "staged"], ["file", "worktree", "working"],
    ["extra", "worktree", "untracked"]]) {
    assert.deepEqual((await reader.query("read", { path, layer })).items.map(item => item.text), [expected]);
  }
  assert.equal((await reader.query("git_log", {})).code, "revision_out_of_range");
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("ambiguous allowed and sensitive object aliases, missing selected objects, and cancellation produce no claim", async (t) => {
  const f = fixture(t);
  f.write(".env", "same");
  f.write("elsewhere", "same");
  await assert.rejects(f.prepare());
  rmSync(join(f.checkout, ".env"));
  f.git("add", "elsewhere");
  f.git("commit", "-qm", "base");
  const historical = f.git("rev-parse", "HEAD:elsewhere");
  f.write("elsewhere", "new");
  f.git("commit", "-qam", "next");
  rmSync(join(f.checkout, ".git/objects", historical.slice(0, 2), historical.slice(2)));
  await f.discardAndWait(await f.prepare());
  await assert.rejects(f.prepare(f.git("rev-parse", "HEAD^")));
  await assert.rejects(f.service.prepare({ checkout: f.checkout, sourceBase: null }, AbortSignal.abort()));
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  assert.deepEqual(f.service.artifacts(), []);
});

for (const format of ["sha1", "sha256"]) {
  test(`empty blob aliases in ${format} preserve allowed bytes and deny the sensitive path`, async (t) => {
    const f = fixture(t, format);
    f.write(".env", "");
    f.git("add", ".env");
    f.git("commit", "-qm", "empty placeholder");
    const empty = f.git("rev-parse", "HEAD:.env");
    f.write(".env", "private");
    f.write("__init__.py", "");
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    f.activate(snapshot);
    const artifact = join(f.root, "digests", snapshot.digest);
    assert.deepEqual(readFileSync(join(artifact, empty)), Buffer.from("blob 0\0"));
    assert.equal(existsSync(join(artifact, f.git("hash-object", ".env"))), false);
    const request = f.request(snapshot);
    const lease = await f.service.materialize(request, signal);
    const reader = createRepositoryReader({
      view: lease.descriptor,
      objectDirectory: lease.objectDirectory,
      workloadId: request.workloadId,
      attemptId: request.attemptId,
      gitBinary: "git",
      signal,
      budgets: {},
      audit: async () => {},
    });
    assert.equal((await reader.query("read", { path: "__init__.py" })).status, "ok");
    assert.equal((await reader.query("read", { path: ".env" })).code, "denied_path");
    await lease.release();
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  });
}

for (const parent of ["sha1", "sha256"]) {
  test(`embedded repositories must have a gitlink representable in a ${parent} parent tree`, async (t) => {
    const f = fixture(t, parent);
    const initNested = (format: string) => {
      f.git("init", "-q", "--object-format=" + format, "nested");
      f.git("-C", "nested", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
        "commit", "-qm", "nested tip", "--allow-empty");
      return f.git("-C", "nested", "rev-parse", "HEAD");
    };
    const incompatibleChild = initNested(parent === "sha1" ? "sha256" : "sha1");
    assert.equal(f.git("ls-files", "--others", "--exclude-standard"), "nested/");
    await assert.rejects(f.service.sampleBoundary(f.checkout, signal), { code: "artifact_unavailable" });
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
    assert.deepEqual(f.service.artifacts(), []);
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
    rmSync(join(f.checkout, "nested"), { recursive: true });
    const child = initNested(parent);
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    f.activate(snapshot);
    const lease = await f.service.materialize(f.request(snapshot), signal);
    const entry = lease.descriptor.worktree.find(e => e.path === "nested");
    assert.equal(entry?.kind, "submodule");
    assert.equal(entry.blob, child);
    const tree = Buffer.concat([Buffer.from("160000 nested\0"), Buffer.from(child, "hex")]);
    assert.deepEqual(readFileSync(join(f.root, "digests", snapshot.digest, lease.descriptor.worktreeTree)),
      Buffer.concat([Buffer.from(`tree ${tree.length}\0`), tree]));
    assert.equal(existsSync(join(f.root, "digests", snapshot.digest, child)), false);
    const legacy = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "digests", snapshot.digest, "manifest.json"), "utf8")));
    const legacyLink = legacy.view.worktree.find(e => e.path === "nested");
    assert.ok(legacyLink);
    legacyLink.blob = incompatibleChild;
    assert.throws(() => descriptor(legacy, snapshot.digest, "legacy"), { code: "artifact_unavailable" });
    await lease.release();
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  });
}

test("raw path identity and gitlinks survive a round trip without following the submodule", async (t) => {
  const f = fixture(t);
  f.write("text", "version one");
  f.git("add", ".");
  f.git("commit", "-qm", "first");
  const linkId = f.git("rev-parse", "HEAD");
  f.git("update-index", "--add", "--cacheinfo", "160000," + linkId + ",vendor");
  mkdirSync(join(f.checkout, "vendor"));
  writeFileSync(join(f.checkout, "vendor", "hidden"), "SECRET-submodule");
  const raw = Buffer.concat([Buffer.from(f.checkout + "/"), Buffer.from([255])]);
  let bytePath = true;
  try {
    writeFileSync(raw, "SECRET-unaddressable");
  } catch (e) {
    if (!["EILSEQ", "EINVAL", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    bytePath = false;
  }
  f.write("Case", "ONE");
  f.write("case", "two");
  const caseSensitive = readFileSync(join(f.checkout, "Case"), "utf8") === "ONE";
  const candidate = await f.prepare();
  const s = await f.service.promote(candidate, f.submission());
  f.activate(s);
  const lease = await f.service.materialize(f.request(s), signal);
  assert.equal(lease.descriptor.worktree.find((e) => e.path === "vendor")?.blob, linkId);
  assert.equal(lease.descriptor.worktree.find((e) => e.path === "vendor")?.kind, "submodule");
  assert.equal(
    lease.descriptor.worktree.some((e) => e.path.startsWith("vendor/")),
    false,
  );
  if (caseSensitive)
    assert.ok(["Case", "case"].every((path) => lease.descriptor.worktree.some((e) => e.path === path)));
  const path = join(f.root, "digests", s.digest);
  const manifest = JSON.parse(readFileSync(join(path, "manifest.json"), "utf8"));
  if (bytePath)
    assert.deepEqual(
      manifest.paths.find((p: { bytes: string }) => p.bytes === "ff"),
      { bytes: "ff", allowed: false, classifications: ["untracked", "sensitive_denied"] },
    );
  for (const file of readdirSync(path)) assert.ok(!readFileSync(join(path, file)).includes("SECRET-"));
  await lease.release();
  await f.service.release(s.submissionId);
  await f.service.reconcile();
});

// Build specific commit graphs and trees, including entries a checkout cannot represent.
function objects(checkout: string) {
  function write(type: string, body: Buffer) {
    const bytes = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);
    const id = createHash("sha1").update(bytes).digest("hex");
    const dir = join(checkout, ".git/objects", id.slice(0, 2));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, id.slice(2)), deflateSync(bytes));
    return id;
  }
  return {
    write,
    commit(tree: string, parents: string[], message: string) {
      return write(
        "commit",
        Buffer.from(
          [
            `tree ${tree}`,
            ...parents.map((p) => "parent " + p),
            "author Fixture <a@test> 123 +0000",
            "committer Fixture <a@test> 123 +0000",
            "",
            message,
            "",
          ].join("\n"),
        ),
      );
    },
  };
}

// The submitted tree exposes the same blob that the omitted tree names .env.
function aliasBoundaryFixture(t: TestContext) {
  const f = fixture(t);
  f.write(".env", "matching fixture payload");
  f.git("add", ".env");
  f.git("commit", "-qm", "denied path");
  const deniedCommit = f.git("rev-parse", "HEAD");
  const deniedTree = f.git("write-tree");
  f.git("mv", ".env", "p");
  const submittedTree = f.git("write-tree");
  return { f, deniedCommit, deniedTree, submittedTree };
}

async function expectAliasCaptureRefused(f: ReturnType<typeof fixture>, sourceBase: string | null = null) {
  const submission = f.submission();
  await assert.rejects(async () => f.service.promote(await f.prepare(sourceBase), submission), { code: "artifact_unavailable" });
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  const published = join(f.root, "digests");
  assert.deepEqual(existsSync(published) ? readdirSync(published) : [], []);
  assert.equal(f.db.prepare("SELECT 1 FROM workflow_repository_snapshot_claims WHERE submission_id=?").get(submission), undefined);
}

test("a historical denied blob present only in the pinned base refuses capture without publication or claim", async t => {
  const f = fixture(t);
  f.write("public.txt", "matching fixture payload");
  f.git("add", "public.txt");
  f.git("commit", "-qm", "allowed base path");
  const base = f.git("rev-parse", "HEAD");
  const blob = f.git("rev-parse", base + ":public.txt");
  f.git("mv", "public.txt", ".env");
  f.git("commit", "-qm", "historical denied path");
  assert.equal(f.git("rev-parse", "HEAD:.env"), blob);
  f.git("rm", ".env");
  f.write("public.txt", "submitted contents");
  f.git("add", "public.txt");
  f.git("commit", "-qm", "replace payload");

  const head = f.git("rev-parse", "HEAD");
  assert.notEqual(head, base);
  assert.ok(!f.git("ls-tree", "-r", head).includes(blob));
  assert.ok(!f.git("ls-files", "--stage").includes(blob));
  assert.deepEqual(readdirSync(f.checkout).filter(name => name !== ".git"), ["public.txt"]);
  assert.notEqual(f.git("hash-object", "--no-filters", "public.txt"), blob);
  await f.discardAndWait(await f.prepare(head));
  await expectAliasCaptureRefused(f, base);
});

for (const layer of ["index", "worktree"] as const) {
  test(`a historical denied blob present only in the ${layer} refuses capture without publication or claim`, async t => {
    const f = fixture(t);
    f.write("public.txt", "base contents");
    f.git("add", "public.txt");
    f.git("commit", "-qm", "base");
    const base = f.git("rev-parse", "HEAD");
    const payload = "private fixture contents";
    f.write(".env", payload);
    f.git("add", ".env");
    f.git("commit", "-qm", "historical denied path");
    const deniedBlob = f.git("rev-parse", "HEAD:.env");
    f.git("rm", ".env");
    f.write("public.txt", "head contents");
    f.git("commit", "-qam", "submitted head");
    for (const anchor of [base, "HEAD"])
      assert.ok(!f.git("ls-tree", "-r", anchor).includes(deniedBlob));
    await f.discardAndWait(await f.prepare(base));

    f.write("public.txt", payload);
    if (layer === "index") {
      f.git("add", "public.txt");
      f.write("public.txt", "working contents");
    }
    assert.equal(f.git("rev-parse", ":public.txt") === deniedBlob, layer === "index");
    assert.equal(f.git("hash-object", "--no-filters", "public.txt") === deniedBlob, layer === "worktree");
    await expectAliasCaptureRefused(f, base);
  });
}

test("a missing parent refuses a sole nonempty blob but permits sealing and reading a sole empty blob", async t => {
  const f = fixture(t);
  const { commit } = objects(f.checkout);
  const missingParent = "1".repeat(40);
  assert.throws(() => f.git("cat-file", "-e", missingParent));

  function submitFile(contents: string) {
    f.write("file", contents);
    f.git("add", "file");
    const tree = f.git("write-tree");
    f.git("update-ref", "HEAD", commit(tree, [missingParent], "submitted"));
    assert.equal(f.git("rev-parse", "--is-shallow-repository"), "false");
  }

  submitFile("nonempty");
  await expectAliasCaptureRefused(f);
  submitFile("");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
    workloadId: request.workloadId, attemptId: request.attemptId, gitBinary: "git", signal, budgets: {}, audit: async () => {} });
  const read = await reader.query("read", { path: "file", unit: "byte" });
  assert.equal(read.status, "ok");
  assert.deepEqual(read.items, []);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("shallow HEAD seals despite a readable parent alias and records that parent at its frontier", async t => {
  const { f, deniedCommit } = aliasBoundaryFixture(t);
  f.git("commit", "-qm", "submitted rename");
  const head = f.git("rev-parse", "HEAD");
  await expectAliasCaptureRefused(f);

  writeFileSync(join(f.checkout, ".git", "shallow"), head + "\n");
  assert.equal(f.git("show", deniedCommit + ":.env"), "matching fixture payload");
  assert.equal(f.git("rev-parse", deniedCommit + ":.env"), f.git("rev-parse", "HEAD:p"));
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  const lease = await f.service.materialize(f.request(snapshot), signal);
  assert.deepEqual(lease.descriptor.frontier, [{ revision: head, omittedParents: [deniedCommit] }]);
  assert.deepEqual(lease.descriptor.retainedRevisions.map(r => r.id), [head]);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("ancestor alias scan at a shallow merge refuses a queued match before the omitted parent and seals past it", async t => {
  const { f, deniedCommit, submittedTree } = aliasBoundaryFixture(t);
  const { commit } = objects(f.checkout);
  const omitted = commit(submittedTree, [], "omitted parent");
  const shallow = commit(submittedTree, [omitted], "shallow branch");
  writeFileSync(join(f.checkout, ".git", "shallow"), shallow + "\n");

  // After the merge, breadth-first order is shallow, deniedCommit, omitted.
  f.git("update-ref", "HEAD", commit(submittedTree, [shallow, deniedCommit], "merge"));
  await expectAliasCaptureRefused(f);

  // One clean commit on the other branch puts the same match just past omitted.
  const clean = commit(submittedTree, [deniedCommit], "other branch");
  f.git("update-ref", "HEAD", commit(submittedTree, [shallow, clean], "merge"));
  const candidate = await f.prepare();
  await f.discardAndWait(candidate);
});

test("ancestor alias scan reaches a denied alias through a 100-parent merge and stops at 101 parents", async t => {
  const { f, submittedTree, deniedCommit } = aliasBoundaryFixture(t);
  const { commit } = objects(f.checkout);
  const parents = Array.from({ length: 99 }, (_, i) => commit(submittedTree, [], `clean parent ${i}`));
  parents.push(deniedCommit);
  function setMergeAncestor(mergeParents: string[]) {
    const merge = commit(submittedTree, mergeParents, "intervening merge");
    f.git("update-ref", "HEAD", commit(submittedTree, [merge], "submitted head"));
  }

  setMergeAncestor(parents);
  await expectAliasCaptureRefused(f);
  setMergeAncestor([...parents, commit(submittedTree, [], "one additional clean parent")]);
  await f.discardAndWait(await f.prepare());
});

test("ancestor alias scan refuses a match at commit 2048 and seals with the same match at commit 2049", async t => {
  const { f, deniedCommit, submittedTree } = aliasBoundaryFixture(t);
  const { commit } = objects(f.checkout);
  let head = deniedCommit;
  for (let count = 2; count <= 2048; count++) head = commit(submittedTree, [head], "public");
  f.git("update-ref", "HEAD", head);
  await expectAliasCaptureRefused(f);
  f.git("update-ref", "HEAD", commit(submittedTree, [head], "one more"));
  await f.discardAndWait(await f.prepare());
});

function writePaddedCommit(input: string, tree: string, parents: string[], size: number) {
  const header = [`tree ${tree}`, ...parents.map(id => "parent " + id),
    "author Fixture <a@test> 123 +0000", "committer Fixture <a@test> 123 +0000", "", ""].join("\n");
  writeFileSync(input, header);
  const chunk = Buffer.alloc(1024 ** 2, "x");
  for (let left = size - Buffer.byteLength(header); left > 0; left -= chunk.length)
    appendFileSync(input, chunk.subarray(0, left));
}

test("ancestor alias scan inspects an exact-fit commit and seals when it is one byte over budget", async t => {
  const f = fixture(t);
  f.write("-private", "matching fixture payload");
  f.git("add", "--", "-private");
  f.git("commit", "-qm", "denied leading dash at repository root");
  const deniedCommit = f.git("rev-parse", "HEAD");
  mkdirSync(join(f.checkout, "docs"));
  f.git("mv", "--", "-private", "docs/-private");
  const submittedTree = f.git("write-tree");
  // HEAD packages the ancestor's root tree at docs/, where docs/-private is allowed.
  // At the historical root, that same tree costs zero bytes but -private is denied.
  assert.equal(f.git("rev-parse", submittedTree + ":docs"), f.git("rev-parse", deniedCommit + "^{tree}"));
  const { commit } = objects(f.checkout);
  const deniedCommitBytes = Number(f.git("cat-file", "-s", deniedCommit));
  const budget = 64 * 1024 ** 2;
  const input = join(dirname(f.checkout), "padded-commit");
  writePaddedCommit(input, submittedTree, [deniedCommit], budget - deniedCommitBytes);
  for (const extraByte of [false, true]) {
    if (extraByte) appendFileSync(input, "\n");
    const padded = f.git("hash-object", "-w", "-t", "commit", input);
    assert.equal(Number(f.git("cat-file", "-s", padded)) + deniedCommitBytes, budget + Number(extraByte));
    f.git("update-ref", "HEAD", commit(submittedTree, [padded], "submitted"));
    if (extraByte) await f.discardAndWait(await f.prepare());
    else await expectAliasCaptureRefused(f);
  }
});

test("ancestor alias scan refuses a tree ending at 64 MiB of metadata and seals one byte beyond", async t => {
  const { f, deniedTree, submittedTree } = aliasBoundaryFixture(t);
  const { commit } = objects(f.checkout);
  const treeBytes = Number(f.git("cat-file", "-s", deniedTree));
  const input = join(dirname(f.checkout), "padded-commit");
  writePaddedCommit(input, deniedTree, [], 64 * 1024 ** 2 - treeBytes);

  for (const extraByte of [false, true]) {
    if (extraByte) appendFileSync(input, "\n");
    const ancestor = f.git("hash-object", "-w", "-t", "commit", input);
    assert.equal(Number(f.git("cat-file", "-s", ancestor)) + treeBytes, 64 * 1024 ** 2 + Number(extraByte));
    f.git("update-ref", "HEAD", commit(submittedTree, [ancestor], "public"));
    if (extraByte) await f.discardAndWait(await f.prepare());
    else await expectAliasCaptureRefused(f);
  }
});

for (const dimension of ["entries", "pathBytes"] as const) {
  test(`ancestor alias scan refuses the last cumulative ${dimension} match and seals one unit beyond`, async t => {
    const { f, deniedCommit, submittedTree } = aliasBoundaryFixture(t);
    const { write, commit } = objects(f.checkout);
    const id = f.git("rev-parse", ":p");
    const intermediateTree = write("tree", Buffer.concat([Buffer.from("100644 old\0"), Buffer.from(id, "hex")]));
    const parent = commit(intermediateTree, [deniedCommit], "old path");
    f.git("update-ref", "HEAD", commit(submittedTree, [parent], "public"));
    // Each individual tree fits both budgets. Across the two historical roots,
    // "old" costs three bytes and ".env" costs four, at one entry apiece.
    for (const beyond of [false, true]) {
      const limits = { entries: 2, pathBytes: 7 };
      if (beyond) limits[dimension]--;
      const pending = join(f.root, beyond ? "beyond" : "at-limit");
      mkdirSync(pending, { recursive: true });
      const capture = () => seal({ checkout: f.checkout, sourceBase: null }, pending, signal, limits);
      const manifest = join(pending, "artifact", "manifest.json");
      if (beyond) {
        await capture();
        assert.ok(existsSync(manifest));
      } else {
        await assert.rejects(capture(), { code: "artifact_unavailable" });
        assert.equal(existsSync(manifest), false);
        assert.equal(existsSync(join(f.root, "digests")), false);
      }
    }
  });
}

for (const dimension of ["entries", "pathBytes"] as const) {
  test(`ancestor alias scan charges a same-path cached subtree to each revision's ${dimension} limit`, async t => {
    const f = fixture(t);
    f.write(".env", "alias");
    f.git("add", ".env");
    f.git("commit", "-qm", "historical denied path");
    mkdirSync(join(f.checkout, "d"));
    f.git("mv", ".env", "d/a");
    f.write("d/b", "other");
    f.write("x", "extra");
    f.git("add", ".");
    f.git("commit", "-qm", "four entries across eight path bytes");
    f.git("rm", "x");
    f.git("commit", "-qm", "submitted subtree");
    assert.equal(f.git("rev-parse", "HEAD:d"), f.git("rev-parse", "HEAD^:d"));

    // HEAD prechecks d/a and d/b. Its parent contains d, d/a, d/b and x.
    // Only x and .env consume the cumulative budget (two entries, five bytes).
    for (const overLimit of [false, true]) {
      const limits = { entries: 4, pathBytes: 8 };
      if (overLimit) limits[dimension]--;
      const pending = join(f.root, overLimit ? "over-limit" : "at-limit");
      mkdirSync(pending, { recursive: true });
      const capture = () => seal({ checkout: f.checkout, sourceBase: null }, pending, signal, limits);
      const manifest = join(pending, "artifact", "manifest.json");
      if (overLimit) {
        await capture();
        assert.ok(existsSync(manifest));
      } else {
        await assert.rejects(capture(), { code: "artifact_unavailable" });
        assert.equal(existsSync(manifest), false);
        assert.equal(existsSync(join(f.root, "digests")), false);
      }
    }
  });
}

test("ancestor alias scan checks a cached submitted subtree again under a denied prefix", async t => {
  const f = fixture(t);
  mkdirSync(join(f.checkout, ".ssh"));
  f.write(".ssh/config", "matching fixture payload");
  f.git("add", ".ssh");
  f.git("commit", "-qm", "denied prefix");
  f.git("mv", ".ssh", "public");
  f.git("commit", "-qm", "allowed prefix");
  assert.equal(f.git("rev-parse", "HEAD:public"), f.git("rev-parse", "HEAD^:.ssh"));
  await expectAliasCaptureRefused(f);
});

test("object reads refuse linked loose files, fanout directories, pack files, indexes and alternates", async (t) => {
  const f = fixture(t);
  f.write("a", "fixture bytes");
  f.git("add", "a");
  f.git("commit", "-qm", "contained object");
  const head = f.git("rev-parse", "HEAD");
  const objects = join(f.checkout, ".git", "objects");
  async function requiresOrdinary(path: string) {
    const held = join(f.checkout, "..", "held");
    renameSync(path, held);
    symlinkSync(held, path);
    try {
      await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
      assert.deepEqual(readdirSync(join(f.root, "pending")), []);
    } finally {
      rmSync(path);
      renameSync(held, path);
    }
  }
  const fanout = join(objects, head.slice(0, 2));
  await requiresOrdinary(join(fanout, head.slice(2)));
  await requiresOrdinary(fanout);
  await f.discardAndWait(await f.prepare(head.slice(0, 9)));
  f.git("repack", "-ad");
  const pack = join(objects, "pack");
  for (const ext of [".idx", ".pack"]) await requiresOrdinary(join(pack, readdirSync(pack).find(s => s.endsWith(ext))!));
  for (const name of ["alternates", "http-alternates"]) {
    const path = join(objects, "info", name);
    writeFileSync(path, "");
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
    rmSync(path);
  }
  const packed = await f.prepare(head.slice(0, 9));
  const snapshot = await f.service.promote(packed, f.submission());
  f.activate(snapshot);
  rmSync(f.checkout, { recursive: true });
  const lease = await f.service.materialize(f.request(snapshot), signal);
  assert.deepEqual(lease.descriptor.retainedRevisions.map(e => e.id), [head]);
  assert.equal(lease.descriptor.base, head);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("abbreviated bases require one distinct object across loose and packed storage", async (t) => {
  const f = fixture(t);
  const tree = f.git("write-tree");
  const header = "tree " + tree + "\nauthor Fixture <a@example.test> 1 +0000\ncommitter Fixture <a@example.test> 1 +0000\n\n";
  // These three messages give different commit IDs beginning with 18c7.
  const bodies = [1177, 2196, 3265].map(n => header + n + "\n");
  const input = f.checkout + "-commit";
  const writeCommit = (body: string) => {
    writeFileSync(input, body);
    return f.git("hash-object", "-w", "-t", "commit", input);
  };
  const packed = bodies.slice(0, 2).map(writeCommit);
  packed.forEach((id, i) => f.git("update-ref", "refs/heads/packed-" + i, id));
  const first = packed[0]!;
  const loosePath = join(f.checkout, ".git", "objects", first.slice(0, 2), first.slice(2));
  const copy = readFileSync(loosePath);
  f.git("repack", "-ad");
  assert.equal(existsSync(loosePath), false);
  const loose = writeCommit(bodies[2]!);
  const prefix = loose.slice(0, 4);
  assert.deepEqual(f.git("rev-parse", "--disambiguate=" + prefix).split("\n").sort(), [...packed, loose].sort());
  await assert.rejects(f.prepare(prefix), { code: "artifact_unavailable" });
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  // Two storage locations for one ID still give one unambiguous base.
  mkdirSync(dirname(loosePath), { recursive: true });
  writeFileSync(loosePath, copy);
  for (const id of [first, packed[1]!, loose]) {
    const candidate = await f.prepare(id.slice(0, 12));
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", candidate.id, "artifact", "manifest.json"), "utf8")));
    assert.equal(manifest.view.base, id);
    await f.discardAndWait(candidate);
  }
});

test("a depth-two clone checks shallow metadata stability and reads HEAD after deletion", async (t) => {
  const f = fixture(t);
  const revisions: string[] = [];
  for (const content of ["old", "boundary", "tip"]) {
    f.write("a", content + "\n");
    f.git("add", "a");
    f.git("commit", "-qm", content);
    revisions.push(f.git("rev-parse", "HEAD"));
  }
  const [old, boundary, tip] = revisions as [string, string, string];
  const checkout = join(f.checkout, "..", "shallow-clone");
  f.git("clone", "-q", "--depth=2", pathToFileURL(f.checkout).href, checkout);
  const marker = join(checkout, ".git", "shallow");
  assert.equal(readFileSync(marker, "utf8"), boundary + "\n");
  const prepare = () => f.service.prepare({ checkout, sourceBase: null }, signal);
  const candidate = await prepare();
  rmSync(marker);
  assert.equal(await f.service.stillCurrent(candidate, signal), false);
  await assert.rejects(prepare(), { code: "artifact_unavailable" });
  writeFileSync(marker, boundary + "\n");
  assert.equal(await f.service.stillCurrent(candidate, signal), true);
  const snapshot = await f.service.promote(candidate, f.submission());
  f.activate(snapshot);
  rmSync(checkout, { recursive: true });
  rmSync(f.checkout, { recursive: true });
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  assert.deepEqual(lease.descriptor.retainedRevisions.map(rev => rev.id), [tip]);
  assert.deepEqual(lease.descriptor.frontier, [{ revision: tip, omittedParents: [boundary] }]);
  assert.equal(readFileSync(join(lease.objectDirectory, "shallow"), "utf8"), tip + "\n");
  const reader = createRepositoryReader({
    view: lease.descriptor, objectDirectory: lease.objectDirectory, gitBinary: "git",
    workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {},
  });
  assert.equal((await reader.query("git_log", {})).itemCount, 1);
  assert.equal((await reader.query("git_show", { revision: old })).code, "revision_out_of_range");
  assert.equal((await reader.query("git_show", { revision: tip, patch: true })).code, "history_boundary");
  const blame = await reader.query("git_blame", { revision: tip, path: "a", startLine: 1, endLineExclusive: 2 });
  assert.equal(blame.status, "ok");
  assert.equal(blame.historyTruncated, true);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("wide merges retain HEAD parent IDs and a diff-only base", async (t) => {
  const f = fixture(t);
  const { write, commit } = objects(f.checkout);
  const tree = write("tree", Buffer.alloc(0));
  const roots = Array.from({ length: 101 }, (_, i) => commit(tree, [], String(i)));
  const wide = commit(tree, roots, "101 parents");
  const parents = [wide, ...roots.slice(1, 100)];
  const head = commit(tree, parents, "100 parents");
  f.git("update-ref", "HEAD", head);
  const candidate = await f.prepare(wide);
  const artifact = join(f.root, "pending", candidate.id, "artifact");
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(artifact, "manifest.json"), "utf8")));
  assert.deepEqual(manifest.view.retainedRevisions, [{ id: head, tree, parents }]);
  assert.deepEqual(manifest.view.frontier, [{ revision: head, omittedParents: parents }]);
  assert.equal(manifest.view.base, wide);
  assert.equal(existsSync(join(artifact, wide)), true);
  assert.equal(existsSync(join(artifact, roots[0]!)), false);
  await f.discardAndWait(candidate);
  f.git("update-ref", "HEAD", wide);
  await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
});

test("a sealed v1 artifact reopens with its retained parent and historical file after source deletion", async t => {
  const f = fixture(t);
  f.write("file", "original\n");
  f.git("add", ".");
  f.git("commit", "-qm", "parent");
  const parent = f.git("rev-parse", "HEAD");
  const tree = f.git("rev-parse", "HEAD^{tree}");
  f.write("file", "submitted\n");
  f.git("commit", "-qam", "head");

  // Selecting the parent as base packages every object needed for this two-revision
  // fixture. Compose the historical writer's manifest with HEAD as comparison base.
  const pending = await f.prepare(parent);
  const root = join(f.root, "legacy");
  cpSync(join(f.root, "pending", pending.id, "artifact"), root, { recursive: true });
  await f.discardAndWait(pending);
  const path = join(root, "manifest.json");
  const legacy = manifestSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  legacy.view.base = legacy.view.head;
  legacy.view.historyPolicy = REPOSITORY_HISTORY_POLICY_V1;
  legacy.view.retainedRevisions.push({ id: parent, parents: [], tree });
  legacy.view.retainedCommitCount = 2;
  legacy.view.retainedBlobBytes = Buffer.byteLength("original\n");
  legacy.view.frontier = [];
  const json = JSON.stringify(legacy);
  rmSync(path);
  writeFileSync(path, json, { mode: 0o400 });
  const digest = createHash("sha256").update(json).digest("hex");
  rmSync(f.checkout, { recursive: true });
  const objectDirectory = join(f.root, "legacy-lease");
  mkdirSync(objectDirectory);
  const manifest = await verifyDirectory(root, digest, signal, {
    lease: { root: objectDirectory, storage: new RepositoryArtifactStorage() },
  });
  const view = descriptor(manifest, digest, "legacy");
  const reader = createRepositoryReader({ view, objectDirectory, gitBinary: "git", workloadId: "legacy",
    attemptId: "retry", signal, budgets: {}, audit: async () => {} });
  assert.equal((await reader.query("git_log", {})).itemCount, 2);
  const patch = await reader.query("git_show", { revision: parent, patch: true });
  assert.equal(patch.status, "ok");
  assert.ok(patch.items.some(item => item.text?.includes("original")));
});

test("compact capture omits historical commits, trees, paths and payloads between its anchors", async t => {
  const f = fixture(t);
  f.write("unchanged", "still readable");
  f.git("add", ".");
  f.git("commit", "-qm", "base");
  const base = f.git("rev-parse", "HEAD");
  f.write("historical", Buffer.alloc(1024 * 1024, 65));
  f.git("add", ".");
  f.git("commit", "-qm", "intermediate");
  const omitted = ["HEAD", "HEAD^{tree}", "HEAD:historical"].map(rev => f.git("rev-parse", rev));
  f.git("rm", "historical");
  f.git("commit", "-qm", "tip");
  const snapshot = await f.service.promote(await f.prepare(base), f.submission());
  const artifact = join(f.root, "digests", snapshot.digest);
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(artifact, "manifest.json"), "utf8")));
  assert.deepEqual(manifest.view.historyPolicy, { version: 2, traversal: "head_only" });
  assert.equal(manifest.view.retainedBlobBytes, 0);
  assert.deepEqual(manifest.view.frontier, [{ revision: f.git("rev-parse", "HEAD"), omittedParents: [omitted[0]] }]);
  assert.deepEqual(manifest.objects.filter(obj => obj.type === "commit").map(obj => obj.id).sort(),
    [base, f.git("rev-parse", "HEAD")].sort());
  assert.deepEqual(manifest.paths.map(p => Buffer.from(p.bytes, "hex").toString()), ["unchanged"]);
  for (const id of omitted) assert.equal(existsSync(join(artifact, id)), false);
  const bytes = readdirSync(artifact).reduce((sum, name) => sum + lstatSync(join(artifact, name)).size, 0);
  assert.ok(bytes < 8192);
  t.diagnostic(`Published ${bytes} logical bytes with a 1 MiB intermediate file and zero historical blob bytes`);
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

for (const layer of ["staged", "untracked", "mixed"]) {
  test(`checkout path budgets reject ${layer} names before reading working bytes`, async (t) => {
    const f = fixture(t);
    mkdirSync(join(f.checkout, "dir"));
    const files = ["dir/a", "dir/.env", "dir/a:b"];
    for (const file of files) f.write(file, "contents");
    if (layer === "staged") f.git("add", ".");
    if (layer === "mixed") f.git("add", "dir/a");
    const pathBytes = "dir".length + files.reduce((n, path) => n + Buffer.byteLength(path), 0);
    const fs = (await import("node:fs/promises")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const open = fs.open;
    let reads = 0;
    const watch = t.mock.method(fs, "open", (...args: Parameters<typeof open>) => {
      if (String(args[0]).startsWith(realpathSync(f.checkout) + "/dir/")) reads++;
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      for (const limits of [{ entries: 3, pathBytes }, { entries: 4, pathBytes: pathBytes - 1 }]) {
        await assert.rejects(sampleCheckoutBoundary(f.checkout, signal, limits), { code: "tree_expansion_limit" });
        await assert.rejects(seal({ checkout: f.checkout, sourceBase: null }, f.root, signal, limits),
          { code: "tree_expansion_limit" });
      }
      assert.equal(reads, 0);
      assert.equal(existsSync(join(f.root, "artifact")), false);
      await sampleCheckoutBoundary(f.checkout, signal, { entries: 4, pathBytes });
      assert.equal(reads, 3);
    } finally {
      watch.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

for (const limit of [{ entries: 4, pathBytes: 100 }, { entries: 100, pathBytes: 12 }]) {
  test(`tree expansion bounds ${limit.entries === 4 ? "entry count" : "path bytes"} across shared subtrees`, async (t) => {
    const f = fixture(t);
    const { write, commit } = objects(f.checkout);
    const empty = write("tree", Buffer.alloc(0));
    const blob = write("blob", Buffer.from("old"));
    const leaf = write("tree", Buffer.concat([Buffer.from("100644 f\0"), Buffer.from(blob, "hex")]));
    const subtree = (names: string[]) => write("tree", Buffer.concat(names.map(name =>
      Buffer.concat([Buffer.from("40000 " + name + "\0"), Buffer.from(leaf, "hex")]))));
    const excluded = commit(subtree(["aa", "bb", "cc"]), [], "three subtrees");
    const accepted = commit(subtree(["aa", "bb"]), [excluded], "two subtrees");
    const head = commit(empty, [accepted], "empty head");
    f.git("update-ref", "HEAD", head);
    const pending = join(f.root, "walk");
    mkdirSync(pending, { recursive: true });
    await seal({ checkout: f.checkout, sourceBase: accepted }, pending, signal, limit);
    const artifact = join(pending, "artifact");
    const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(artifact, "manifest.json"), "utf8")));
    assert.deepEqual(manifest.view.retainedRevisions.map(r => r.id), [head]);
    assert.deepEqual(manifest.view.frontier, [{ revision: head, omittedParents: [accepted] }]);
    assert.deepEqual(manifest.paths.map(p => Buffer.from(p.bytes, "hex").toString()), ["aa/f", "bb/f"]);
    assert.equal(existsSync(join(artifact, excluded)), false);
    const required = join(f.root, "required");
    mkdirSync(required);
    await assert.rejects(seal({ checkout: f.checkout, sourceBase: excluded }, required, signal, limit),
      { code: "tree_expansion_limit" });
    assert.equal(existsSync(join(required, "artifact", "manifest.json")), false);
  });
}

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
    await t.waitFor(() => assert.equal(f.service.status().bytes, replacement ? 2 * charge : charge), SETTLED);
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
    await t.waitFor(() => assert.equal(f.service.status().bytes, 0), SETTLED);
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

test("CRLF worktree reads preserve literal bytes while status and diffs use Git's clean text", async (t) => {
  const f = fixture(t);
  f.git("config", "core.autocrlf", "false");
  f.write("legacy", "existing CRLF\r\n");
  f.git("add", "legacy");
  f.git("config", "core.autocrlf", "input");
  f.write(".gitattributes", "raw -text\nforced text eol=crlf\nedit filter=fixture\n");
  f.write("auto", "automatic\r\n");
  f.write("forced", "explicit\r\n");
  f.write("raw", "literal\r\n");
  f.write("binary", Buffer.from("binary\0\r\n"));
  f.write("edit", "initial\r\n");
  f.git("add", ".");
  f.git("commit", "-qm", "line endings");
  assert.equal(f.git("status", "--porcelain"), "");
  const candidate = await f.prepare();
  const cleanView = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", candidate.id, "artifact", "manifest.json"), "utf8"))).view;
  assert.equal(cleanView.worktreeDiffTree, f.git("write-tree"));
  assert.notEqual(cleanView.worktreeTree, cleanView.worktreeDiffTree);
  assert.ok(cleanView.worktree.every(entry => !entry.classifications.includes("unstaged")));
  f.git("config", "core.autocrlf", "false");
  assert.equal(await f.service.stillCurrent(candidate, signal), false);
  await f.discardAndWait(candidate);
  f.git("config", "core.autocrlf", "true");
  f.write("edit", "staged\r\n");
  f.git("add", "edit");
  f.write("edit", "working\r\n");
  assert.equal(f.git("diff", "--name-only"), "edit");
  f.git("config", "filter.fixture.clean", "touch EXECUTED");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  assert.equal(existsSync(join(f.checkout, "EXECUTED")), false);
  f.activate(snapshot);
  rmSync(f.checkout, { recursive: true });
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  const reader = createRepositoryReader({
    view: lease.descriptor, objectDirectory: lease.objectDirectory, gitBinary: "git",
    workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {},
  });
  assert.deepEqual(lease.descriptor.worktree.find(entry => entry.path === "edit")?.classifications,
    ["committed", "staged", "unstaged"]);
  const bytes = await reader.query("read", { path: "edit", unit: "byte" });
  assert.equal(bytes.items[0]?.text, Buffer.from("working\r\n").toString("base64"));
  for (const pair of ["index_worktree", "base_worktree"]) {
    const clean = await reader.query("git_diff", { pair, paths: ["auto", "forced", "raw", "binary", "legacy"] });
    assert.equal(clean.status, "ok");
    assert.ok(clean.items.every(item => !item.text?.trim()));
    const edit = await reader.query("git_diff", { pair, paths: ["edit"] });
    const patch = edit.items.map(item => item.text).join("\n");
    assert.match(patch, /\+working/);
    assert.ok(!patch.includes("\r"));
  }
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("legacy crlf and text attributes match Git for CRLF-only edits, including a stat-only status change", async (t) => {
  const f = fixture(t);
  f.git("config", "core.autocrlf", "false");
  f.write(".gitattributes", "legacy crlf=auto\nmodern text=input\nraw -text crlf=auto\n");
  for (const path of ["legacy", "modern", "raw"]) f.write(path, "line\n");
  f.git("add", ".");
  f.git("commit", "-qm", "LF index and cached file sizes");
  for (const path of ["legacy", "modern", "raw"]) f.write(path, "line\r\n");
  const status = f.git("status", "--porcelain=v1").split("\n").map(row => row.trim().slice(2));
  assert.deepEqual(status, ["legacy", "modern", "raw"]);
  assert.equal(f.git("diff", "--name-only"), "raw");
  const candidate = await f.prepare();
  const view = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", candidate.id, "artifact", "manifest.json"), "utf8"))).view;
  assert.deepEqual(view.worktree.filter(e => e.classifications.includes("unstaged")).map(e => e.path), status);
  // git add updates the cached worktree sizes, but only the raw path changes blobs.
  f.git("add", "-u");
  assert.equal(view.worktreeDiffTree, f.git("write-tree"));
  assert.notEqual(view.worktreeTree, view.worktreeDiffTree);
  assert.equal(f.git("status", "--porcelain=v1"), "M  raw");
  await f.discardAndWait(candidate);
});

test("CRLF normalization preserves the sensitive nonempty blob alias check", async (t) => {
  const f = fixture(t);
  f.git("config", "core.autocrlf", "true");
  f.write("public", "same bytes\n");
  f.write(".env", "same bytes\r\n");
  await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
  assert.deepEqual(readdirSync(join(f.root, "pending")), []);
});

test("assume-unchanged follows Git status and comparisons while retaining the literal working paths", async (t) => {
  const f = fixture(t);
  for (const path of ["changed", "removed", "swapped", "staged", "sparse"]) f.write(path, "first");
  f.git("add", ".");
  f.git("commit", "-qm", "tracked files");
  f.write("staged", "staged");
  f.git("add", "staged");
  f.git("update-index", "--assume-unchanged", "changed", "removed", "swapped", "staged", "sparse");
  f.git("update-index", "--skip-worktree", "sparse");
  f.write("changed", "working");
  for (const path of ["removed", "swapped", "staged", "sparse"]) rmSync(join(f.checkout, path));
  mkdirSync(join(f.checkout, "swapped"));
  f.write("swapped/inside", "child");
  assert.deepEqual(f.git("status", "--porcelain=v1", "-uall").split("\n"), ["M  staged", "?? swapped/inside"]);
  assert.equal(f.git("diff", "--name-status"), "");
  const candidate = await f.prepare();
  f.git("update-index", "--no-assume-unchanged", "changed");
  assert.equal(await f.service.stillCurrent(candidate, signal), false);
  await f.discardAndWait(candidate);
  f.git("update-index", "--assume-unchanged", "changed");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  assert.equal(lease.descriptor.worktreeDiffTree, f.git("write-tree"));
  rmSync(f.checkout, { recursive: true });
  const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
    workloadId: request.workloadId, attemptId: request.attemptId, gitBinary: "git", signal, budgets: {}, audit: async () => {} });
  const status = await reader.query("git_status", {});
  const changed = status.items.filter(item => {
    const classes = item.metadata?.classifications;
    assert.ok(Array.isArray(classes));
    return classes.some(c => c !== "committed");
  });
  assert.deepEqual(changed.map(item => [item.path, item.metadata?.classifications]).sort(),
    [["staged", ["committed", "staged"]], ["swapped/inside", ["untracked"]]]);
  for (const [path, bytes] of [["changed", "working"], ["swapped/inside", "child"], ["sparse", "first"]]) {
    assert.equal((await reader.query("read", { path })).items[0]?.text, bytes);
  }
  assert.equal((await reader.query("read", { path: "staged" })).code, "unavailable");
  assert.equal((await reader.query("read", { path: "staged", layer: "index" })).items[0]?.text, "staged");
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("core.fileMode follows the indexed executable bit for tracked files and preserves working bytes", async (t) => {
  const f = fixture(t);
  f.git("config", "core.fileMode", "true");
  f.write("plain", "plain\n");
  f.write("exec", "exec\n");
  chmodSync(join(f.checkout, "exec"), 0o755);
  f.git("add", ".");
  f.git("commit", "-qm", "modes");
  chmodSync(join(f.checkout, "plain"), 0o755);
  chmodSync(join(f.checkout, "exec"), 0o644);
  f.git("config", "core.fileMode", "false");
  assert.equal(f.git("status", "--porcelain"), "");
  const candidate = await f.prepare();
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", candidate.id, "artifact", "manifest.json"), "utf8")));
  assert.equal(manifest.view.worktreeTree, f.git("write-tree"));
  assert.deepEqual(manifest.view.worktree.map(e => e.classifications), [["committed"], ["committed"]]);
  f.git("config", "core.fileMode", "true");
  assert.deepEqual(f.git("diff", "--name-only").split("\n"), ["exec", "plain"]);
  assert.equal(await f.service.stillCurrent(candidate, signal), false);
  await f.discardAndWait(candidate);
  const modes = await f.prepare();
  const changed = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", modes.id, "artifact", "manifest.json"), "utf8")));
  assert.deepEqual(changed.view.worktree.map(e => e.classifications), [["committed", "unstaged"], ["committed", "unstaged"]]);
  await f.discardAndWait(modes);
  f.git("config", "core.fileMode", "false");
  f.write("exec", "edited\n");
  assert.equal(f.git("diff", "--name-only"), "exec");
  const edited = await f.prepare();
  const last = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", edited.id, "artifact", "manifest.json"), "utf8")));
  assert.deepEqual(last.view.worktree.map(e => e.classifications), [["committed", "unstaged"], ["committed"]]);
  f.git("add", "exec");
  assert.equal(last.view.worktreeTree, f.git("write-tree"));
  await f.discardAndWait(edited);
  for (const name of ["intent", "untracked"]) {
    f.write(name, "new executable");
    chmodSync(join(f.checkout, name), 0o755);
  }
  f.git("add", "-N", "intent");
  const fresh = await f.prepare();
  const freshView = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", fresh.id, "artifact", "manifest.json"), "utf8"))).view;
  f.git("add", "intent");
  f.git("-c", "core.fileMode=true", "add", "untracked");
  assert.equal(freshView.worktreeTree, f.git("write-tree"));
  await f.discardAndWait(fresh);
});

test("core.symlinks preserves the indexed link type and literal bytes of a regular placeholder", async (t) => {
  const f = fixture(t);
  symlinkSync("original-target", join(f.checkout, "link"));
  f.git("add", "link");
  f.git("commit", "-qm", "tracked link");
  f.git("config", "core.symlinks", "false");
  rmSync(join(f.checkout, "link"));
  f.git("checkout-index", "--", "link");
  assert.ok(lstatSync(join(f.checkout, "link")).isFile());
  assert.equal(f.git("status", "--porcelain"), "");
  const clean = await f.prepare();
  const view = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "pending", clean.id, "artifact", "manifest.json"), "utf8"))).view;
  assert.equal(view.worktreeTree, f.git("write-tree"));
  assert.deepEqual(view.worktree[0]?.classifications, ["committed"]);
  f.git("config", "core.symlinks", "true");
  assert.match(f.git("diff", "--summary"), /mode change 120000 => 100644 link/);
  assert.equal(await f.service.stillCurrent(clean, signal), false);
  await f.discardAndWait(clean);
  f.git("config", "core.symlinks", "false");
  f.git("config", "core.fileMode", "false");
  f.write("link", "new-target");
  f.write("new-target", "target contents");
  assert.match(f.git("diff", "--raw"), /:120000 120000 .* M\s+link/);
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
    gitBinary: "git", workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {} });
  const link = lease.descriptor.worktree.find(e => e.path === "link");
  assert.equal(link?.kind, "symlink");
  assert.deepEqual(link.classifications, ["committed", "unstaged"]);
  assert.equal((await reader.query("read", { path: "link" })).items[0]?.text, "new-target");
  assert.equal(lease.descriptor.worktree.find(e => e.path === "new-target")?.kind, "file");
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("intent-to-add, executable mode and index-only changes agree with Git's own staged tree", async (t) => {
  const f = fixture(t);
  f.write("intent", "intended");
  f.write("staged", "");
  f.write("exec", "run");
  chmodSync(join(f.checkout, "exec"), 0o755);
  f.git("add", "staged", "exec");
  f.git("add", "-N", "intent");
  const tree = f.git("write-tree");
  const original = readFileSync(join(f.checkout, ".git/index"));
  const s = await f.service.promote(await f.prepare(), f.submission());
  f.activate(s);
  const lease = await f.service.materialize(f.request(s), signal);
  assert.equal(lease.descriptor.indexTree, tree);
  assert.deepEqual(lease.descriptor.worktree.find((e) => e.path === "intent")?.classifications, ["unstaged"]);
  assert.deepEqual(readFileSync(join(f.checkout, ".git/index")), original);
  await lease.release();
  await f.service.release(s.submissionId);
  await f.service.reconcile();
});

test("removed intent-to-add files appear only as unstaged status deletions after materialization", async (t) => {
  const f = fixture(t);
  for (const path of ["intent", ".env"]) f.write(path, "temporary");
  f.git("add", "-N", "--", "intent", ".env");
  for (const path of ["intent", ".env"]) rmSync(join(f.checkout, path));
  assert.deepEqual(f.git("diff", "--name-status").split("\n"), ["D\t.env", "D\tintent"]);
  assert.equal(f.git("diff", "--cached", "--name-status"), "");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  rmSync(f.checkout, { recursive: true });
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  assert.deepEqual(lease.descriptor.index, []);
  assert.deepEqual(lease.descriptor.worktree, []);
  assert.deepEqual(lease.descriptor.statusDeletions, [{ path: "intent", classifications: ["unstaged", "deleted"] }]);
  const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
    gitBinary: "git", workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {} });
  const status = await reader.query("git_status", {});
  assert.deepEqual(status.items.map(e => [e.path, e.metadata?.classifications]), [["intent", ["unstaged", "deleted"]]]);
  assert.equal(status.items[0]?.evidenceHandleId, undefined);
  assert.equal((await reader.query("read", { path: "intent" })).code, "unavailable");
  assert.equal((await reader.query("glob", { glob: "intent" })).items.length, 0);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("stable submission retries an index-only edit across the outer evidence boundary", async (t) => {
  const f = fixture(t);
  f.write("a", "one");
  f.git("add", ".");
  f.git("commit", "-qm", "base");
  f.write("a", "staged A");
  f.git("add", "a");
  f.write("a", "working");
  let n = 0;
  const stable = await captureStableWorkflowContext(
    async () => ++n,
    async () => {
      if (n === 1) {
        f.write("a", "staged B");
        f.git("add", "a");
        f.write("a", "working");
      }
      return false; // HEAD, worktree, porcelain status and transcript all stayed the same.
    },
    {
      sampleBoundary: () => f.service.sampleBoundary(f.checkout, signal),
      prepare: () => f.prepare(),
      stillCurrent: (c) => f.service.stillCurrent(c, signal),
      discard: (c) => f.service.discard(c),
    },
  );
  assert.equal(stable?.captured, 2);
  // The abandoned first capture is removed in the background, after the retry has begun.
  await t.waitFor(() => assert.deepEqual(readdirSync(join(f.root, "pending")), [stable!.candidate.id]), SETTLED);
  const s = await f.service.promote(stable!.candidate, f.submission());
  f.activate(s);
  const lease = await f.service.materialize(f.request(s), signal);
  assert.equal(lease.descriptor.index.find((e) => e.path === "a")?.blob, f.git("rev-parse", ":a"));
  await lease.release();
  await f.service.release(s.submissionId);
  await f.service.reconcile();
});

for (const [initial, replacement] of [
  ["symlink", "removed"], ["symlink", "file"],
  ["file", "removed"], ["file", "file"], ["file", "symlink"],
] as const) {
  test(`stable capture retries a ${initial} changed to ${replacement} after lstat`, async (t) => {
    const f = fixture(t);
    const path = join(f.checkout, "racing-entry");
    if (initial === "symlink") symlinkSync("old-target", path);
    else f.write("racing-entry", "original");
    f.git("add", "racing-entry");
    f.git("commit", "-qm", "original");
    let reads = 0;
    let swapped = false;
    let retries = 0;
    const fs = (await import("node:fs/promises")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const original = fs.lstat;
    const inspect = t.mock.method(fs, "lstat", async (...args: Parameters<typeof original>) => {
      const stat = await original(...args);
      if (reads === 1 && !swapped && String(args[0]).endsWith("/racing-entry")) {
        swapped = true;
        if (replacement === "removed") rmSync(path);
        else {
          const next = join(f.checkout, ".git", "replacement");
          if (replacement === "symlink") symlinkSync("new-target", next);
          else writeFileSync(next, "new regular file");
          renameSync(next, path);
        }
      }
      return stat;
    });
    syncBuiltinESMExports();
    try {
      const stable = await captureStableWorkflowContext(async () => ++reads, async () => false, {
        sampleBoundary: () => f.service.sampleBoundary(f.checkout, signal),
        prepare: () => f.prepare().catch(error => {
          assert.ok(error instanceof RepositoryCaptureChanged);
          retries++;
          throw error;
        }),
        stillCurrent: candidate => f.service.stillCurrent(candidate, signal),
        discard: candidate => f.service.discard(candidate),
      });
      assert.ok(swapped && stable);
      assert.equal(retries, 1);
      assert.equal(stable.captured, 2);
      // The abandoned first capture is removed in the background, after the retry has begun.
      await t.waitFor(() => assert.deepEqual(readdirSync(join(f.root, "pending")), [stable.candidate.id]), SETTLED);
      const snapshot = await f.service.promote(stable.candidate, f.submission());
      f.activate(snapshot);
      const lease = await f.service.materialize(f.request(snapshot), signal);
      const entry = lease.descriptor.worktree.find(e => e.path === "racing-entry");
      assert.ok(entry);
      if (replacement === "removed") {
        assert.equal(entry.blob, null);
        assert.ok(entry.classifications.includes("deleted"));
      } else {
        assert.equal(entry.kind, replacement);
        assert.ok(entry.classifications.includes("unstaged") && entry.blob);
        assert.equal(readFileSync(join(f.root, "digests", snapshot.digest, entry.blob), "utf8"),
          replacement === "symlink" ? "blob 10\0new-target" : "blob 16\0new regular file");
      }
      await lease.release();
      await f.service.release(snapshot.submissionId);
      await f.service.reconcile();
    } finally {
      inspect.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

for (const indexFlag of ["--sparse-index", "--no-sparse-index"]) {
  test(`sparse checkout ${indexFlag} preserves skipped index entries and reports real edits`, async (t) => {
    const f = fixture(t);
    mkdirSync(join(f.checkout, "outside"));
    mkdirSync(join(f.checkout, "inside"));
    mkdirSync(join(f.checkout, "edited"));
    f.write("outside/file", "out-of-cone bytes");
    f.write("outside/.env", "private value");
    f.write("edited/file", "indexed bytes");
    f.write("inside/removed", "deleted by the author");
    f.git("add", ".");
    f.git("commit", "-qm", "base");
    f.git("sparse-checkout", "set", "--cone", indexFlag, "inside");
    assert.equal(existsSync(join(f.checkout, "outside/file")), false);
    assert.equal(f.git("ls-files", "-t", "outside/file"), "S outside/file");
    mkdirSync(join(f.checkout, "edited"));
    f.write("edited/file", "local out-of-cone edit");
    rmSync(join(f.checkout, "inside/removed"));
    const secret = f.git("rev-parse", ":outside/.env");
    const index = readFileSync(join(f.checkout, ".git/index"));
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    assert.deepEqual(readFileSync(join(f.checkout, ".git/index")), index);
    f.activate(snapshot);
    rmSync(f.checkout, { recursive: true });
    assert.equal(existsSync(join(f.root, "digests", snapshot.digest, secret)), false);
    const request = f.request(snapshot);
    const lease = await f.service.materialize(request, signal);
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
    assert.equal((await reader.query("read", { path: "outside/file" })).items[0]?.text, "out-of-cone bytes");
    assert.equal((await reader.query("read", { path: "edited/file" })).items[0]?.text, "local out-of-cone edit");
    assert.equal((await reader.query("read", { path: "edited/file", layer: "index" })).items[0]?.text, "indexed bytes");
    assert.equal((await reader.query("read", { path: "outside/.env" })).code, "denied_path");
    const status = await reader.query("git_status", {});
    assert.deepEqual(status.items.find(e => e.path === "outside/file")?.metadata?.classifications, ["committed"]);
    const diff = await reader.query("git_diff", { pair: "index_worktree" });
    assert.equal(diff.status, "ok");
    assert.deepEqual(diff.items.map(e => e.path), ["edited/file", "inside/removed"]);
    await lease.release();
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  });
}

test("an index-only change between the context read and artifact preparation retries both captures", async (t) => {
  const f = fixture(t);
  f.write("a", "committed");
  f.git("add", "a");
  f.git("commit", "-qm", "base");
  function stage(version: string) {
    f.write("a", version);
    f.git("add", "a");
    f.write("a", "working");
  }
  stage("staged A");
  const status = f.git("status", "--porcelain");
  const reads: string[] = [];
  const discarded: string[] = [];
  const stable = await captureStableWorkflowContext(
    async () => {
      const staged = f.git("rev-parse", ":a");
      reads.push(staged);
      return staged;
    },
    async () => false,
    {
      sampleBoundary: () => f.service.sampleBoundary(f.checkout, signal),
      prepare: async () => {
        if (reads.length === 1) {
          stage("staged B");
          assert.equal(f.git("status", "--porcelain"), status);
        }
        return f.prepare();
      },
      stillCurrent: candidate => f.service.stillCurrent(candidate, signal),
      discard: async candidate => {
        discarded.push(candidate.id);
        await f.service.discard(candidate);
      },
    },
  );
  assert.ok(stable);
  assert.equal(reads.length, 2);
  assert.notEqual(reads[0], reads[1]);
  assert.equal(discarded.length, 1);
  // The abandoned first capture is removed in the background, after the retry has begun.
  await t.waitFor(() => assert.deepEqual(readdirSync(join(f.root, "pending")), [stable.candidate.id]), SETTLED);
  const snapshot = await f.service.promote(stable.candidate, f.submission());
  f.activate(snapshot);
  const lease = await f.service.materialize(f.request(snapshot), signal);
  assert.equal(stable.captured, reads[1]);
  assert.equal(lease.descriptor.index.find(entry => entry.path === "a")?.blob, stable.captured);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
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
  let fault: "file" | "parent" | null = "file";
  const ioError = () => Object.assign(new Error("sync failure"), { code: "EIO" });
  t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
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
    for (const failure of ["file", "parent"] as const) {
      fault = failure;
      await assert.rejects(f.service.promote(c, id), { code: "artifact_unavailable" });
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

test("ENOSPC during promotion leaves the previous valid snapshot as the only publication", async t => {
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
  const fault = Object.assign(new Error("fixture promotion write failed"), { code: "ENOSPC" });
  const write = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof original>) => {
    if (args[0] === intent) throw fault;
    return original(...args);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.service.promote(candidate, nextSubmission), {
      code: "ENOSPC", cause: fault, message: /Free space on the Mission Control data volume/,
    });
  } finally {
    write.mock.restore();
    syncBuiltinESMExports();
  }
  await f.discardAndWait(candidate);
  assert.equal(f.service.activeSnapshot(nextSubmission), null);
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

test("unaddressable historical filename bytes retain their exact tree identity and no blob body", async (t) => {
  const f = fixture(t);
  const { write, commit } = objects(f.checkout);
  const secret = write("blob", Buffer.from("denied historical bytes"));
  const tree = write(
    "tree",
    Buffer.concat([Buffer.from("100644 "), Buffer.from([255, 0]), Buffer.from(secret, "hex")]),
  );
  const head = commit(tree, [], "byte path");
  f.git("update-ref", "HEAD", head);
  const s = await f.service.promote(await f.prepare(), f.submission());
  const artifact = join(f.root, "digests", s.digest);
  assert.ok(existsSync(join(artifact, tree)));
  assert.ok(!existsSync(join(artifact, secret)));
  const m = JSON.parse(readFileSync(join(artifact, "manifest.json"), "utf8"));
  assert.deepEqual(m.paths, [
    { bytes: "ff", allowed: false, classifications: ["committed", "staged", "deleted", "sensitive_denied"] },
  ]);
  assert.deepEqual(m.view.worktree, []);
  await f.service.release(s.submissionId);
  await f.service.reconcile();
});

test("a staged deletion and a recreated working file retain both statuses and their separate contents", async (t) => {
  const f = fixture(t);
  f.write("file", "original\n");
  f.git("add", "file");
  f.git("commit", "-qm", "original");
  f.git("rm", "-q", "file");
  f.write("file", "recreated\n");
  assert.equal(f.git("status", "--porcelain"), "D  file\n?? file");
  const s = await f.service.promote(await f.prepare(), f.submission());
  f.activate(s);
  const request = f.request(s);
  const lease = await f.service.materialize(request, signal);
  const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
    gitBinary: "git", workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {} });
  const status = await reader.query("git_status", {});
  assert.deepEqual(status.items.map(e => [e.path, e.metadata?.classifications]),
    [["file", ["committed", "staged", "untracked", "deleted"]]]);
  assert.equal((await reader.query("read", { path: "file" })).items[0]?.text, "recreated");
  assert.deepEqual(lease.descriptor.index, []);
  assert.match((await reader.query("git_diff", { pair: "head_index" })).items[0]?.text ?? "", /-original/);
  assert.match((await reader.query("git_diff", { pair: "index_worktree" })).items[0]?.text ?? "", /\+recreated/);
  const legacy = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "digests", s.digest, "manifest.json"), "utf8")));
  for (const entry of [...legacy.view.worktree, ...legacy.paths])
    entry.classifications = entry.classifications.filter(c => c !== "deleted");
  const oldView = descriptor(legacy, s.digest, "legacy");
  assert.deepEqual(oldView.worktree, lease.descriptor.worktree);
  await lease.release();
  await f.service.release(s.submissionId);
  await f.service.reconcile();
});

test("deletions beyond the live worktree limit remain visible through status-only records", async (t) => {
  const f = fixture(t);
  for (const path of ["old-a", "old-b", "old-c"]) f.write(path, path);
  f.git("add", ".");
  f.git("commit", "-qm", "old files");
  f.git("rm", "-q", "old-a", "old-b", "old-c");
  f.write("new-a", "live a");
  f.write("new-b", "live b");
  mkdirSync(f.root);
  const snapshot = await seal({ checkout: f.checkout, sourceBase: null }, f.root, signal, { entries: 3 });
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "artifact", "manifest.json"), "utf8")));
  const view = descriptor(manifest, snapshot.digest, "lease");
  assert.deepEqual(view.worktree.map(e => e.path), ["new-a", "new-b", "old-a"]);
  assert.deepEqual(view.statusDeletions?.map(e => e.path), ["old-b", "old-c"]);
  const reader = createRepositoryReader({ view, objectDirectory: f.root, gitBinary: "git", workloadId: "work",
    attemptId: "attempt", signal, budgets: {}, audit: async () => {} });
  const status = await reader.query("git_status", {});
  assert.equal(status.status, "ok");
  assert.deepEqual(status.items.map(e => [e.path, e.metadata?.classifications]), [
    ["new-a", ["untracked"]], ["new-b", ["untracked"]],
    ...["old-a", "old-b", "old-c"].map(path => [path, ["committed", "staged", "deleted"]]),
  ]);
});

test("a directory replacement reports disjoint HEAD and index deletions above one layer's limit", async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.checkout, "dir"));
  const old = ["dir/a", "dir/b", "dir/c"], added = ["dir/d", "dir/e", "dir/f"];
  for (const path of old) f.write(path, path);
  f.git("add", "dir");
  f.git("commit", "-qm", "original directory");
  f.git("rm", "-qr", "dir");
  mkdirSync(join(f.checkout, "dir"));
  for (const path of added) f.write(path, path);
  f.git("add", "dir");
  rmSync(join(f.checkout, "dir"), { recursive: true });
  f.write("dir", "replacement file");
  mkdirSync(f.root);
  const snapshot = await seal({ checkout: f.checkout, sourceBase: null }, f.root, signal, { entries: 5 });
  const manifest = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "artifact", "manifest.json"), "utf8")));
  const view = descriptor(manifest, snapshot.digest, "verified");
  assert.deepEqual(view.worktree.map(e => e.path), ["dir"]);
  assert.deepEqual(view.statusDeletions?.map(e => [e.path, e.classifications]), [
    ...old.map(path => [path, ["committed", "staged", "deleted"]]),
    ...added.map(path => [path, ["staged", "unstaged", "deleted"]]),
  ]);
  const reader = createRepositoryReader({ view, objectDirectory: f.root, gitBinary: "git", workloadId: "work",
    attemptId: "attempt", signal, budgets: {}, audit: async () => {} });
  assert.deepEqual((await reader.query("git_status", {})).items.map(e => e.path), ["dir", ...old, ...added]);
});

test("base-only deletions stay in the base-to-HEAD diff and never appear as checkout status", async (t) => {
  const f = fixture(t);
  for (const path of ["removed", "recreated", "restaged"]) f.write(path, path);
  f.git("add", ".");
  f.git("commit", "-qm", "base");
  const base = f.git("rev-parse", "HEAD");
  f.git("rm", "-q", "removed", "recreated", "restaged");
  f.git("commit", "-qm", "committed deletions");
  assert.equal(f.git("status", "--porcelain"), "");
  for (const clean of [true, false]) {
    if (!clean) {
      f.write("recreated", "new untracked file");
      f.write("restaged", "new staged file");
      f.git("add", "restaged");
    }
    const snapshot = await f.service.promote(await f.prepare(base), f.submission());
    f.activate(snapshot);
    const request = f.request(snapshot);
    const lease = await f.service.materialize(request, signal);
    const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
      gitBinary: "git", workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {} });
    const status = await reader.query("git_status", {});
    assert.equal(status.status, "ok");
    assert.deepEqual(status.items.map(e => [e.path, e.metadata?.classifications]),
      clean ? [] : [["recreated", ["untracked"]], ["restaged", ["staged"]]]);
    const diff = await reader.query("git_diff", { pair: "base_head", paths: ["removed"] });
    assert.equal(diff.status, "ok");
    assert.match(diff.items[0]?.text ?? "", /-removed/);
    if (clean) {
      const legacy = manifestSchema.parse(JSON.parse(readFileSync(join(f.root, "digests", snapshot.digest, "manifest.json"), "utf8")));
      // Earlier manifests could contain a tombstone in the view, or just in the raw path table.
      for (const entry of legacy.paths) entry.classifications.push("deleted");
      legacy.view.worktree.push({ path: "removed", classifications: ["committed", "deleted"], kind: "file", binary: false, blob: null });
      const view = descriptor(legacy, snapshot.digest, "legacy");
      assert.deepEqual(view.worktree, []);
      assert.deepEqual(view.statusDeletions ?? [], []);
    }
    await lease.release();
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  }
});

test("a looping symlink replacing a directory preserves the target and child deletions", async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.checkout, "dir", "nested"), { recursive: true });
  f.write("dir/nested/child", "original child");
  f.git("add", ".");
  f.git("commit", "-qm", "tracked directory");
  rmSync(join(f.checkout, "dir"), { recursive: true });
  symlinkSync("dir", join(f.checkout, "dir"));
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  rmSync(f.checkout, { recursive: true });
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
    gitBinary: "git", workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: {}, audit: async () => {} });
  assert.equal(lease.descriptor.worktree.find(entry => entry.path === "dir")?.kind, "symlink");
  assert.equal((await reader.query("read", { path: "dir" })).items[0]?.text, "dir");
  assert.equal((await reader.query("read", { path: "dir/nested/child" })).code, "unavailable");
  assert.equal((await reader.query("read", { path: "dir/nested/child", layer: "index" })).items[0]?.text, "original child");
  const status = await reader.query("git_status", { glob: "dir/nested/child" });
  assert.deepEqual(status.items[0]?.metadata?.classifications, ["committed", "unstaged", "deleted"]);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("status reports both sides of file and directory replacements without treating deletions as live files", async (t) => {
  const f = fixture(t);
  f.write("former-file", "old file");
  f.write("staged-away", "old staged file");
  mkdirSync(join(f.checkout, "former-directory"));
  f.write("former-directory/child", "old child");
  f.write("former-directory/.env", "private");
  f.git("add", ".");
  f.git("commit", "-qm", "before replacements");
  f.git("rm", "-q", "staged-away");
  rmSync(join(f.checkout, "former-file"));
  for (const path of ["former-file", "staged-away"]) {
    mkdirSync(join(f.checkout, path));
    f.write(path + "/child", "new child");
  }
  rmSync(join(f.checkout, "former-directory"), { recursive: true });
  f.write("former-directory", "new file");

  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  rmSync(f.checkout, { recursive: true });
  const request = f.request(snapshot);
  const lease = await f.service.materialize(request, signal);
  const reader = createRepositoryReader({
    view: lease.descriptor, objectDirectory: lease.objectDirectory, gitBinary: "git",
    workloadId: request.workloadId, attemptId: request.attemptId, signal, budgets: { callItems: 2 }, audit: async () => {},
  });
  let page = await reader.query("git_status", {});
  const entries = [...page.items];
  while (page.nextCursor) {
    page = await reader.query("git_status", { cursor: page.nextCursor });
    entries.push(...page.items);
  }
  assert.equal(page.status, "ok");
  assert.deepEqual(entries.map(e => e.path).sort(), [
    "former-directory", "former-directory/child", "former-file", "former-file/child", "staged-away", "staged-away/child",
  ]);
  for (const path of ["former-directory/child", "former-file", "staged-away"]) {
    const item = entries.find(e => e.path === path)!;
    const classifications = item.metadata?.classifications;
    assert.ok(Array.isArray(classifications) && classifications.includes("deleted"));
    const filtered = await reader.query("git_status", { glob: path });
    assert.deepEqual(filtered.items.map(e => e.path), [path]);
    assert.equal(filtered.items[0]?.evidenceHandleId, undefined);
    assert.equal((await reader.query("read", { path })).code, "unavailable");
    assert.equal((await reader.query("glob", { glob: path })).items.length, 0);
  }
  assert.equal((await reader.query("read", { path: "former-file/child" })).items[0]?.text, "new child");
  assert.equal((await reader.query("read", { path: "former-directory" })).items[0]?.text, "new file");
  assert.equal((await reader.query("read", { path: "former-file", layer: "index" })).items[0]?.text, "old file");
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

for (const [which, restored] of [["worktree", false], ["admin", false], ["common", false],
  ["admin", true], ["common", true]] as const) {
  test(`capture rejects a byte-identical replacement of the ${restored ? "temporarily displaced " : ""}${which} directory`, async (t) => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    f.write("file", "submitted\n");
    f.git("add", "file");
    f.git("commit", "-qm", "initial");
    const checkout = f.checkout + "-session";
    f.git("worktree", "add", "-q", "--detach", checkout);
    const prepare = () => f.service.prepare({ checkout, sourceBase: null }, signal);
    const before = await prepare();
    const path = { worktree: checkout, admin: f.git("-C", checkout, "rev-parse", "--absolute-git-dir"),
      common: join(f.checkout, ".git") }[which];
    const saved = f.checkout + "-saved";
    const write = storage.write.bind(storage);
    let replaced = false;
    const hook = t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
      if (!replaced) {
        renameSync(path, saved);
        cpSync(saved, path, { recursive: true });
        if (restored) {
          renameSync(path, saved + "-copy");
          renameSync(saved, path);
        }
        replaced = true;
      }
      return write(...args);
    });
    await assert.rejects(prepare(), RepositoryCaptureChanged);
    hook.mock.restore();
    assert.ok(replaced);
    await Promise.all(f.service["removals"].values());
    assert.deepEqual(readdirSync(join(f.root, "pending")), [before.id]);
    const published = join(f.root, "digests");
    assert.deepEqual(existsSync(published) ? readdirSync(published) : [], []);
    assert.equal(await f.service.stillCurrent(before, signal), restored);
    const retry = await prepare();
    assert.equal(retry.digest, before.digest);
    assert.equal(retry.boundary === before.boundary, restored);
    await f.discardAndWait(retry);
    await f.discardAndWait(before);
  });
}

test("checkout ownership requires the Git directory to identify the submitted worktree", async (t) => {
  const f = fixture(t);
  f.git("commit", "--allow-empty", "-qm", "initial");
  const linked = f.checkout + "-linked";
  f.git("worktree", "add", "-q", "--detach", linked);
  const other = f.checkout + "-other";
  mkdirSync(other);
  const prepare = () => f.service.prepare({ checkout: other, sourceBase: null }, signal);
  for (const path of [f.checkout, linked]) {
    const admin = f.git("-C", path, "rev-parse", "--absolute-git-dir");
    writeFileSync(join(other, ".git"), "gitdir: " + admin + "\n");
    await assert.rejects(prepare(), { code: "artifact_unavailable" });
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  }
});

test("checkout ownership accepts separate Git metadata with an explicit reciprocal worktree", async (t) => {
  const f = fixture(t);
  const checkout = f.checkout + "-separate", admin = f.checkout + "-metadata";
  f.git("init", "-q", "--separate-git-dir", admin, checkout);
  f.git("--git-dir", admin, "config", "--local", "core.worktree", relative(admin, checkout));
  writeFileSync(join(checkout, "owned"), "submitted bytes");
  const candidate = await f.service.prepare({ checkout, sourceBase: null }, signal);
  const snapshot = await f.service.promote(candidate, f.submission());
  f.activate(snapshot);
  const lease = await f.service.materialize(f.request(snapshot), signal);
  assert.equal(lease.descriptor.worktree.find(entry => entry.path === "owned")?.blob,
    f.git("-C", checkout, "hash-object", "owned"));
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("Linux directory watch reports a change for an IN_Q_OVERFLOW record", { skip: process.platform !== "linux" }, () => {
  const reader = createRequire(import.meta.url)(nativeAddon);
  const queue = join(tempDir("directory-watch-"), "events");
  // Linux struct inotify_event in native byte order: wd, mask, cookie, len.
  // Overflow has wd -1 and no name. A file supplies the exact bytes to FIONREAD/read.
  const IN_Q_OVERFLOW = 0x00004000;
  writeFileSync(queue, new Int32Array([-1, IN_Q_OVERFLOW, 0, 0]));
  const fd = openSync(queue, "r");
  try {
    assert.equal(reader.directoryWatchChanged(fd), true);
    assert.equal(reader.directoryWatchChanged(fd), false);
  } finally { closeSync(fd); }
});

// Keep fixtures under the test preload even when the user's TMPDIR is on a
// fallback filesystem. Only these watch-specific tests need a different worker.
function testWithDirectoryWatch(name: string, run: (t: TestContext) => Promise<void>) {
  test(name, async t => {
    if (await supportsDirectoryIdentityWatch(testTempRoot())) return run(t);
    for (const local of ["/tmp", "/var/tmp"]) {
      try {
        accessSync(local, constants.W_OK | constants.X_OK);
        if (!await supportsDirectoryIdentityWatch(local)) continue;
      } catch { continue; }
      const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: local };
      delete env.NODE_TEST_CONTEXT;
      execFileSync(process.execPath, [
        "--test", "--import", "./test/setup-state.mjs", "--import", "tsx",
        "--test-name-pattern", name, import.meta.filename,
      ], { env, stdio: "pipe" });
      return;
    }
    t.skip("No writable local watch-capable fixture filesystem. Set TMPDIR to a supported local mount.");
  });
}

for (const point of ["setup", "event check after manifest write"] as const) {
  testWithDirectoryWatch(`shared directory watch ${point} failure surfaces the error and clears the unpublished candidate`, async t => {
    const f = fixture(t);
    f.git("commit", "--allow-empty", "-qm", "initial");
    const checkout = f.checkout + "-linked";
    f.git("worktree", "add", "-q", "--detach", checkout);

    const pending = join(f.root, "pending");
    const failure = Object.assign(new Error("Injected watch " + point + " failure"), { code: "EDIRECTORYWATCH" });
    const addon = createRequire(import.meta.url).cache[nativeAddon]!;
    const original = addon.exports;
    const overrides = point === "setup" ? {
      watchDirectoryIdentity() { throw failure; },
    } : {
      directoryWatchChanged(fd: number) {
        // Earlier checks still use the kernel watch. Fail only once sealing has
        // written a manifest and the candidate needs the post-seal cleanup path.
        if (readdirSync(pending).some(id => existsSync(join(pending, id, "artifact", "manifest.json")))) throw failure;
        return original.directoryWatchChanged(fd);
      },
    };
    addon.exports = Object.create(original, Object.getOwnPropertyDescriptors(overrides));
    try {
      await assert.rejects(f.service.prepare({ checkout, sourceBase: null }, signal),
        (error: NodeJS.ErrnoException) => error.code === "artifact_unavailable" && error.cause === failure);
    } finally {
      addon.exports = original;
    }
    await Promise.all(f.service["removals"].values());
    assert.deepEqual(readdirSync(pending), []);
    const published = join(f.root, "digests");
    assert.deepEqual(existsSync(published) ? readdirSync(published) : [], []);
  });
}

for (const attribute of ["group", "permissions", "permissions on NFS"] as const) {
  test(`capture rejects a restored shared directory ${attribute} change`, async t => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    const common = join(f.checkout, ".git");
    const { gid, mode } = lstatSync(common);
    if (attribute === "permissions on NFS") {
      if (process.platform !== "linux") return t.skip("Linux inotify fallback");
      // Model a second NFS client: stat sees the updated ctime while the local
      // watch receives no events. All chmods and candidate writes are real.
      const fs = (await import("node:fs/promises")).default;
      const disk = await fs.statfs(common);
      const statfs = t.mock.method(fs, "statfs", async () => ({ ...disk, type: 0x6969 }));
      syncBuiltinESMExports();
      const addon = createRequire(import.meta.url).cache[nativeAddon]!;
      const original = addon.exports;
      const setup = t.mock.fn((fd: number) => original.watchDirectoryIdentity(fd));
      addon.exports = Object.create(original, {
        watchDirectoryIdentity: { value: setup },
        directoryWatchChanged: { value: () => false },
      });
      t.after(() => {
        addon.exports = original;
        statfs.mock.restore();
        syncBuiltinESMExports();
        assert.equal(setup.mock.callCount(), 0, "NFS capture must skip native watch setup");
      });
    }
    const otherGroup = process.getgroups!().find(group => group !== gid) ?? (process.getuid!() === 0 ? gid + 1 : undefined);
    if (attribute === "group" && otherGroup === undefined) return t.skip("No alternate group available to the fixture owner");
    f.git("commit", "--allow-empty", "-qm", "initial");
    const checkout = f.checkout + "-linked";
    f.git("worktree", "add", "-q", "--detach", checkout);

    const write = storage.write.bind(storage);
    let restored = false;
    t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
      await write(...args);
      if (args[1] !== join(args[0], "artifact", "manifest.tmp")) return;
      if (attribute === "group") {
        chownSync(common, -1, otherGroup!);
        assert.equal(lstatSync(common).gid, otherGroup);
        chownSync(common, -1, gid);
        assert.equal(lstatSync(common).gid, gid);
      } else {
        chmodSync(common, mode ^ 0o020);
        chmodSync(common, mode);
        assert.equal(lstatSync(common).mode, mode);
      }
      restored = true;
    });

    await assert.rejects(f.service.prepare({ checkout, sourceBase: null }, signal), RepositoryCaptureChanged);
    assert.ok(restored);
    await Promise.all(f.service["removals"].values());
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
    const published = join(f.root, "digests");
    assert.deepEqual(existsSync(published) ? readdirSync(published) : [], []);
  });
}

testWithDirectoryWatch("shared ref packing during capture publishes the linked checkout on the first attempt", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "committed");
  f.git("add", "file");
  f.git("commit", "-qm", "initial");
  const checkout = f.checkout + "-linked";
  f.git("worktree", "add", "-qb", "review", checkout);
  const head = f.git("-C", checkout, "rev-parse", "HEAD");
  f.git("commit", "--allow-empty", "-qm", "main only");
  writeFileSync(join(checkout, "file"), "submitted index");
  f.git("-C", checkout, "add", "file");
  writeFileSync(join(checkout, "file"), "submitted worktree");
  const index = f.git("-C", checkout, "rev-parse", ":file");
  const worktree = f.git("-C", checkout, "hash-object", "file");
  const refs = f.git("show-ref");
  const looseRef = join(f.checkout, ".git", "refs", "heads", "review");
  assert.ok(existsSync(looseRef));

  const write = storage.write.bind(storage);
  let packs = 0;
  t.mock.method(storage, "write", async (...args: Parameters<typeof write>) => {
    await write(...args);
    if (args[1] === join(args[0], "artifact", "manifest.tmp")) {
      f.git("pack-refs", "--all");
      // A named child can also generate IN_ATTRIB on a Linux directory watch.
      const packed = join(f.checkout, ".git", "packed-refs");
      const mode = lstatSync(packed).mode;
      chmodSync(packed, mode ^ 0o020);
      chmodSync(packed, mode);
      packs++;
    }
  });
  let attempts = 0;
  const stable = await captureStableWorkflowContext(async () => ++attempts, async () => false, {
    sampleBoundary: () => f.service.sampleBoundary(checkout, signal),
    prepare: () => f.service.prepare({ checkout, sourceBase: null }, signal),
    stillCurrent: c => f.service.stillCurrent(c, signal),
    discard: c => f.service.discard(c),
  });
  assert.ok(stable);
  assert.equal(stable.captured, 1);
  assert.equal(packs, 1);
  assert.equal(existsSync(looseRef), false);
  assert.equal(f.git("show-ref"), refs);
  const snapshot = await f.service.promote(stable.candidate, f.submission());
  f.activate(snapshot);
  const lease = await f.service.materialize(f.request(snapshot), signal);
  assert.equal(lease.descriptor.head, head);
  assert.equal(lease.descriptor.index.find(e => e.path === "file")?.blob, index);
  assert.equal(lease.descriptor.worktree.find(e => e.path === "file")?.blob, worktree);
  await lease.release();
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("a linked session checkout keeps its own staged and working bytes after the common repository disappears", async (t) => {
  const f = fixture(t);
  f.write("file", "shared commit\n");
  f.git("add", ".");
  f.git("commit", "-qm", "initial");
  const session = f.checkout + "-session";
  f.git("worktree", "add", "-q", "-b", "session", session);
  writeFileSync(join(session, "file"), "session index\n");
  f.git("-C", session, "add", "file");
  writeFileSync(join(session, "file"), "session worktree\n");
  f.write("file", "unsubmitted primary checkout");
  const includes = join(session, ".git-config-for-test");
  writeFileSync(includes, "[core]\nexcludesFile = " + join(session, "excludes") + "\n");
  f.git("config", "include.path", includes);
  writeFileSync(join(session, "excludes"), "private-output\n");
  writeFileSync(join(session, "private-output"), "SECRET-ignored");
  const base = f.git("rev-parse", "HEAD");
  f.git("commit", "--allow-empty", "-qm", "new primary head");
  f.git("branch", base.slice(0, 12), "HEAD");
  const c = await f.service.prepare({ checkout: session, sourceBase: base.slice(0, 12) }, signal);
  const s = await f.service.promote(c, f.submission());
  f.activate(s);
  const expected = f.git("-C", session, "rev-parse", ":file");
  rmSync(f.checkout, { recursive: true });
  rmSync(session, { recursive: true });
  const lease = await f.service.materialize(f.request(s), signal);
  assert.equal(lease.descriptor.base, base);
  assert.equal(lease.descriptor.index.find((e) => e.path === "file")?.blob, expected);
  assert.equal(
    lease.descriptor.worktree.some((e) => e.path === "private-output"),
    false,
  );
  const reader = createRepositoryReader({
    view: lease.descriptor,
    objectDirectory: lease.objectDirectory,
    gitBinary: "git",
    workloadId: "linked",
    attemptId: "linked",
    signal,
    budgets: {},
    audit: async () => {},
  });
  assert.equal((await reader.query("read", { path: "file" })).items[0]?.text, "session worktree");
  await lease.release();
  await f.service.release(s.submissionId);
  await f.service.reconcile();
});

const cleanup = cleanupBinding();

function withdrawnDirectory(path: string) {
  const dir = lstatSync(path, { bigint: true });
  const { nonce } = JSON.parse(readFileSync(join(path, "owner.json"), "utf8"));
  return path + "." + dir.dev + "." + dir.ino + "." + nonce + ".cleanup.removing";
}

function boundWithdrawalTicket(captured: string) {
  const journal = join(dirname(dirname(captured)), ".repository-cleanup", "entries", basename(captured) + ".payload");
  const stat = lstatSync(journal, { bigint: true });
  const inventory = lstatSync(join(journal, "observed"), { bigint: true });
  return captured.replace(/\.removing$/, "." + [stat.dev, stat.ino, inventory.dev, inventory.ino, "withdrawn"].join("."));
}

// Recreate a durable payload-cleanup ticket left by an interrupted writer.
function issueInterruptedCleanup(f: ReturnType<typeof fixture>) {
  const candidate = interruptedCapture(f);
  const parent = realpathSync(join(f.root, "pending"));
  const path = join(parent, candidate.id);
  const marker = JSON.parse(readFileSync(join(path, "owner.json"), "utf8"));
  const ticket = [marker.id, marker.directory.dev, marker.directory.ino, marker.nonce, "cleanup"].join(".");
  linkSync(join(path, "owner.json"), join(parent, ticket));
  return path;
}

function beforePayloadRemoval(t: TestContext, before: (path: string) => void) {
  const remove = cleanup.removeCleanupPayload;
  return t.mock.method(cleanup, "removeCleanupPayload", (...args: Parameters<typeof remove>) => {
    before(join(args[0], args[5].toString()));
    return remove(...args);
  });
}

test("promotion and cleanup ticket replay service heartbeats during slow staging removal", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "captured bytes");
  const candidate = await f.prepare();
  const pending = join(realpathSync(f.root), "pending", candidate.id);
  const removing = withdrawnDirectory(pending);
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const releases = t.mock.method(storage, "release");
  const heartbeatCounts: number[] = [];
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  const busy = Object.assign(new Error("interrupted removal"), { code: "EBUSY" });
  const finish = cleanup.finalizeCleanupReceipt;
  const slow = t.mock.method(cleanup, "finalizeCleanupReceipt", async (...args: Parameters<typeof finish>) => {
    if (join(args[0], args[1] + ".removing") === removing && args[6] === "prepared") {
      const before = ticks;
      await new Promise(resolve => setTimeout(resolve, 100));
      heartbeatCounts.push(ticks - before);
      if (heartbeatCounts.length === 1) throw busy;
    }
    return finish(...args);
  });
  // Exercise the watchdog symptom as well if removal regresses to synchronous I/O.
  const rmdirSync = fs.rmdirSync;
  const sync = t.mock.method(fs, "rmdirSync", (...args: Parameters<typeof rmdirSync>) => {
    if (args[0] !== removing && args[0] !== pending) return rmdirSync(...args);
    const before = ticks;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    heartbeatCounts.push(ticks - before);
    if (heartbeatCounts.length === 1) throw busy;
    return rmdirSync(...args);
  });
  syncBuiltinESMExports();
  try {
    const snapshot = await f.service.promote(candidate, f.submission());
    f.activate(snapshot);
    assert.equal(releases.mock.callCount(), 0);
    assert.ok(readdirSync(dirname(pending)).some(name => name.endsWith(".prepared")));
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.deepEqual(readdirSync(dirname(pending)), []);
    assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[pending]]);
    assert.equal(heartbeatCounts.length, 2);
    t.diagnostic(`Heartbeats during 100 ms removal delays: promotion=${heartbeatCounts[0]}, replay=${heartbeatCounts[1]}`);
    assert.ok(heartbeatCounts.every(count => count > 0));
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  } finally {
    clearInterval(timer);
    sync.mock.restore();
    slow.mock.restore();
    syncBuiltinESMExports();
  }
});

// The native completion callback can only run after control returns to the
// loop. A synchronous binding that already finished loses this check even on
// a host fast enough for a real worker to finish between two timer samples.
async function expectNativeWorkPending(work: Promise<void>) {
  const pending = Symbol("pending");
  assert.equal(await Promise.race([work, Promise.resolve(pending)]), pending);
  await work;
}

for (const operation of ["prepare", "promote"] as const) {
  test(`${operation} waits for background cleanup to release the admission gate`, { timeout: 10_000 }, async t => {
    const f = fixture(t);
    const background = await f.prepare();
    const incoming = operation === "promote" ? await f.prepare() : undefined;
    const entered = deferred(), resume = deferred();
    const finish = cleanup.finalizeCleanupReceipt, check = cleanup.checkCleanupAccess;
    let held = false;
    t.mock.method(cleanup, "finalizeCleanupReceipt", async (...args: Parameters<typeof finish>) => {
      if (args[1].startsWith(background.id + ".") && args[6] === "prepared") {
        held = true;
        entered.resolve();
        try { await resume.promise; } finally { held = false; }
      }
      return finish(...args);
    });
    t.mock.method(cleanup, "checkCleanupAccess", async (parent: string) => {
      if (held) throw Object.assign(new Error("cleanup gate already locked"), { code: "EAGAIN" });
      return check(parent);
    });
    await f.service.discard(background);
    await entered.promise;
    const timer = setTimeout(resume.resolve, 100);
    try {
      if (incoming) {
        const snapshot = await f.service.promote(incoming, f.submission());
        await f.service.release(snapshot.submissionId);
      } else await f.discardAndWait(await f.prepare());
    } finally {
      resume.resolve();
      clearTimeout(timer);
      await f.service.reconcile();
    }
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
  });
}

test("reconciliation cannot recharge a discarded candidate from a stale retired ticket listing", { timeout: 15_000 }, async t => {
  const limit = 160_000, storage = new RepositoryArtifactStorage(limit, limit);
  const f = fixture(t, "sha1", storage), candidate = await f.prepare();
  const parent = realpathSync(join(f.root, "pending")), path = join(parent, candidate.id);
  const ticket = deferred(), resume = deferred(), released = deferred();
  const fs = (await import("node:fs/promises")).default, unlink = fs.unlink, list = fs.readdir;
  t.mock.method(fs, "unlink", async (name: Parameters<typeof unlink>[0]) => {
    if (String(name).startsWith(path + ".") && String(name).endsWith(".retired")) {
      ticket.resolve();
      await resume.promise;
    }
    return unlink(name);
  });
  const release = storage.release.bind(storage);
  const releases = t.mock.method(storage, "release", (allocation: string) => {
    release(allocation);
    if (allocation === path) released.resolve();
  });
  await f.service.discard(candidate);
  await ticket.promise;
  let listed = false;
  const stale = t.mock.method(fs, "readdir", async (...args: Parameters<typeof list>) => {
    const entries = await list(...args);
    if (args[0] === parent && entries.some(name => String(name).endsWith(".retired"))) {
      listed = true;
      resume.resolve();
      await released.promise;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(storage.hasCharge(path), false);
    }
    return entries;
  });
  try {
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.ok(listed);
  } finally { resume.resolve(); stale.mock.restore(); }
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
  assert.deepEqual(readdirSync(parent), []);
  assert.equal(storage.hasCharge(path), false);
  storage.checkTemporary(limit);
});

test("cleanup withdraws an empty read-only payload directory before releasing its charge", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const pending = issueInterruptedCleanup(f);
  const child = join(pending, "empty");
  mkdirSync(child);
  chmodSync(child, 0o555);
  const release = t.mock.method(storage, "release");
  await f.service.reconcile();
  assert.deepEqual(readdirSync(dirname(pending)), []);
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [[pending]]);
});

test("recursive payload removal services heartbeats during the native walk", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const candidate = await f.prepare();
  const pending = realpathSync(join(f.root, "pending", candidate.id));
  const tree = join(pending, "auxiliary");
  for (let i = 0; i < 128; i++) {
    const nested = join(tree, String(i), "nested");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "payload"), "bytes");
  }
  const gate = join(f.root, ".repository-cleanup");
  const remove = cleanup.removeCleanupPayload;
  let ticks = 0;
  t.mock.method(cleanup, "removeCleanupPayload", async (...args: Parameters<typeof remove>) => {
    if (Buffer.from(args[5]).toString() !== "auxiliary") return remove(...args);
    const start = performance.now();
    const timer = setInterval(() => {
      if ((lstatSync(gate).mode & 0o777) === 0o600) ticks++;
    }, 1);
    try { await expectNativeWorkPending(remove(...args)); } finally { clearInterval(timer); }
    t.diagnostic(`${ticks} heartbeats inside native recursive payload removal (${(performance.now() - start).toFixed(1)} ms)`);
  });
  const release = t.mock.method(storage, "release");
  const snapshot = await f.service.promote(candidate, f.submission());
  assert.deepEqual(readdirSync(dirname(pending)), []);
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [[pending]]);
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

for (const operation of ["promotion", "fresh restart"] as const) {
  test(`${operation} services heartbeats inside the native receipt finalizer`, async t => {
    const f = fixture(t);
    f.write("file", "snapshot");
    const bulk = join(dirname(f.root), "auxiliary");
    mkdirSync(bulk);
    // Deletion verifies each journaled child. The confirmed worker retires those entries.
    for (let i = 0; i < 1024; i++) mkdirSync(join(bulk, String(i)));
    const gate = join(f.root, ".repository-cleanup");
    const finish = cleanup.finalizeCleanupReceipt;
    const measurements: { confirmed: boolean; ticks: number; duration: number }[] = [];
    t.mock.method(cleanup, "finalizeCleanupReceipt", async (...args: Parameters<typeof finish>) => {
      let ticks = 0;
      const start = performance.now();
      const timer = setInterval(() => {
        // Only the running native worker closes the directory's search permissions.
        if ((lstatSync(gate).mode & 0o777) === 0o600) ticks++;
      }, 1);
      try { await expectNativeWorkPending(finish(...args)); }
      finally {
        clearInterval(timer);
        measurements.push({ confirmed: args[6] === "confirmed", ticks, duration: performance.now() - start });
      }
    });
    if (operation === "promotion") {
      const candidate = await f.prepare();
      renameSync(bulk, join(f.root, "pending", candidate.id, "auxiliary"));
      const snapshot = await f.service.promote(candidate, f.submission());
      await f.service.release(snapshot.submissionId);
    } else {
      // The writer exits with a genuine prepared ticket and the native journal
      // intact. This process has never started its service or charged the allocation.
      renameSync(bulk, join(issueInterruptedCleanup(f), "auxiliary"));
      assert.throws(() => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import { WorkflowStore } from "./src/server/workflows/store.ts";
        import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
        import { cleanupBinding } from "./src/server/workflows/repository-artifact/cleanup-native.ts";
        const [root] = process.argv.slice(1);
        const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
        cleanupBinding().finalizeCleanupReceipt = () => process.exit(71);
        await service.reconcile();
      `, f.root]), { status: 71 });
      assert.ok(readdirSync(join(f.root, "pending")).some(name => name.endsWith(".prepared")));
      assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    }
    assert.deepEqual(readdirSync(join(f.root, "pending")), []);
    assert.deepEqual(measurements.map(m => m.confirmed), [false, true]);
    for (const { confirmed, ticks, duration } of measurements) {
      const phase = confirmed ? "receipt retirement" : "original deletion";
      t.diagnostic(`${operation}: ${ticks} heartbeats inside native ${phase} (${duration.toFixed(1)} ms)`);
    }
    if (operation === "promotion") await f.service.reconcile();
  });
}

test("replacing the staging directory during the parent sync preserves its new marker and storage charge", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "snapshot");
  const candidate = await f.prepare();
  const parent = realpathSync(join(f.root, "pending"));
  const pending = join(parent, candidate.id);
  const original = join(dirname(parent), "interrupted-original");
  const owner = join(pending, "owner.json");
  const fs = (await import("node:fs/promises")).default;
  const open = fs.open;
  const releases = t.mock.method(storage, "release");
  let replacementInode: bigint | undefined;
  t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const fd = await open(...args);
    if (args[0] === parent && replacementInode === undefined && readdirSync(parent).some(name => name.endsWith(".cleanup"))) {
      const sync = fd.sync.bind(fd);
      t.mock.method(fd, "sync", async () => {
        renameSync(pending, original);
        mkdirSync(pending);
        writeFileSync(owner, "replacement marker");
        replacementInode = lstatSync(pending, { bigint: true }).ino;
        await sync();
      });
    }
    return fd;
  });
  const snapshot = await f.service.promote(candidate, f.submission());
  f.activate(snapshot);
  assert.equal(lstatSync(pending, { bigint: true }).ino, replacementInode);
  assert.equal(readFileSync(owner, "utf8"), "replacement marker");
  assert.equal(releases.mock.callCount(), 0);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.equal(readFileSync(owner, "utf8"), "replacement marker");
  assert.equal(releases.mock.callCount(), 0);
  const [ticket] = readdirSync(parent).filter(name => name.endsWith(".cleanup"));
  assert.ok(ticket);
  renameSync(pending, join(parent, ticket + ".removing"));
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.equal(lstatSync(pending, { bigint: true }).ino, replacementInode);
  assert.equal(readFileSync(owner, "utf8"), "replacement marker");
  assert.equal(releases.mock.callCount(), 0);
  rmSync(pending, { recursive: true });
  assert.ok(existsSync(join(original, "owner.json")));
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.ok(existsSync(join(parent, ticket)));
  assert.equal(releases.mock.callCount(), 0);
  renameSync(original, pending);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[pending]]);
  assert.deepEqual(readdirSync(parent), []);
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

test("a replacement arriving between payload enumeration and removal keeps its same-named payload", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "captured");
  const candidate = await f.prepare();
  const pending = realpathSync(join(f.root, "pending", candidate.id));
  const payload = "payload";
  writeFileSync(join(pending, payload), "original");
  const releases = t.mock.method(storage, "release");
  let replaced = false;
  beforePayloadRemoval(t, path => {
    if (!replaced && path.endsWith("/" + payload)) {
      if (existsSync(pending)) renameSync(pending, join(f.root, "moved-original"));
      mkdirSync(pending);
      writeFileSync(join(pending, "owner.json"), "replacement marker");
      writeFileSync(join(pending, payload), "replacement payload");
      replaced = true;
    }
  });
  const snapshot = await f.service.promote(candidate, f.submission());
  f.activate(snapshot);
  assert.ok(replaced);
  assert.equal(readFileSync(join(pending, payload), "utf8"), "replacement payload");
  assert.equal(readFileSync(join(pending, "owner.json"), "utf8"), "replacement marker");
  assert.equal(releases.mock.callCount(), 0);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.equal(readFileSync(join(pending, payload), "utf8"), "replacement payload");
  rmSync(pending, { recursive: true });
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[pending]]);
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

for (const operation of ["promotion", "replay"] as const) {
  test(`${operation} preserves the withdrawn directory replacement after payload enumeration`, async t => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    f.write("file", "snapshot");
    const candidate = await f.prepare();
    const pending = realpathSync(join(f.root, "pending", candidate.id));
    const captured = withdrawnDirectory(pending);
    const moved = join(f.root, "original");
    const marker = operation === "replay" ? readFileSync(join(pending, "owner.json"), "utf8") : "replacement owner";
    mkdirSync(join(pending, "payload"));
    writeFileSync(join(pending, "payload", "keep"), "original");
    const fs = (await import("node:fs/promises")).default;
    const read = fs.readdir;
    let interrupted = false, replaced = false;
    let replacementInode: bigint | undefined;
    t.mock.method(fs, "readdir", async (...args: Parameters<typeof read>) => {
      const names = await read(...args);
      if (args[0] === captured && !replaced) {
        if (operation === "replay" && !interrupted) {
          interrupted = true;
          throw Object.assign(new Error("interrupted enumeration"), { code: "EIO" });
        }
        renameSync(captured, moved);
        mkdirSync(join(captured, "payload"), { recursive: true });
        writeFileSync(join(captured, "payload", "keep"), "replacement");
        if (operation === "replay") await fs.link(join(moved, "owner.json"), join(captured, "owner.json"));
        else writeFileSync(join(captured, "owner.json"), marker);
        replacementInode = lstatSync(captured, { bigint: true }).ino;
        replaced = true;
      }
      return names;
    });
    const snapshot = await f.service.promote(candidate, f.submission());
    f.activate(snapshot);
    if (operation === "replay") assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    assert.ok(replaced);
    const ticket = boundWithdrawalTicket(captured);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal(lstatSync(captured, { bigint: true }).ino, replacementInode);
      assert.equal(readFileSync(join(captured, "payload", "keep"), "utf8"), "replacement");
      assert.equal(readFileSync(join(captured, "owner.json"), "utf8"), marker);
      assert.ok(existsSync(ticket));
      assert.ok(storage.hasCharge(pending));
      assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    }
    rmSync(captured, { recursive: true });
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    assert.ok(storage.hasCharge(pending));
    renameSync(moved, captured);
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.equal(storage.hasCharge(pending), false);
    assert.equal(existsSync(ticket), false);
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  });
}

test("promotion preserves a nested replacement installed after observation and before traversal", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "captured");
  const candidate = await f.prepare();
  const pending = realpathSync(join(f.root, "pending", candidate.id));
  const relative = join("auxiliary", "parent", "child");
  const captured = withdrawnDirectory(pending), child = join(captured, relative);
  mkdirSync(join(pending, relative), { recursive: true });
  writeFileSync(join(pending, relative, "keep"), "original");
  const saved = join(f.root, "saved-child"), replacement = join(f.root, "saved-replacement");
  const observe = cleanup.sealCleanupInventory;
  let inode: bigint | undefined;
  t.mock.method(cleanup, "sealCleanupInventory", async (...args: Parameters<typeof observe>) => {
    const inventory = await observe(...args);
    if (args[0] !== captured || inode !== undefined) return inventory;
    renameSync(child, saved);
    mkdirSync(child);
    writeFileSync(join(child, "keep"), "replacement");
    inode = lstatSync(child, { bigint: true }).ino;
    return inventory;
  });
  const release = t.mock.method(storage, "release");
  const snapshot = await f.service.promote(candidate, f.submission());
  f.activate(snapshot);
  assert.ok(inode);
  assert.equal(existsSync(child), true, "the unobserved replacement must survive promotion");
  assert.equal(readFileSync(join(child, "keep"), "utf8"), "replacement");
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { RepositoryArtifactStorage } from "./src/server/workflows/repository-artifact/storage.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    const [root, pending] = process.argv.slice(1);
    const storage = new RepositoryArtifactStorage();
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root, storage);
    assert.deepEqual(await service.reconcile(), { deleted: 0, orphans: 1 });
    assert.ok(storage.hasCharge(pending));
  `, f.root, pending]);
  assert.equal(lstatSync(child, { bigint: true }).ino, inode);
  assert.equal(readFileSync(join(child, "keep"), "utf8"), "replacement");
  renameSync(child, replacement);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.ok(existsSync(boundWithdrawalTicket(captured)));
  assert.equal(readFileSync(join(saved, "keep"), "utf8"), "original");
  assert.ok(storage.hasCharge(pending));
  assert.equal(release.mock.callCount(), 0);
  renameSync(saved, child);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [[pending]]);
  assert.equal(lstatSync(replacement, { bigint: true }).ino, inode);
  await f.service.release(snapshot.submissionId);
  await f.service.reconcile();
});

for (const operation of ["promotion", "replay"] as const) {
  test(`${operation} preserves an empty nested replacement while the native worker walks its original`, async t => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    f.write("file", "snapshot");
    const candidate = await f.prepare();
    const pending = realpathSync(join(f.root, "pending", candidate.id));
    const withdrawn = withdrawnDirectory(pending);
    const subtree = "auxiliary";
    const relativeChild = join(subtree, "parent", "child");
    const child = join(withdrawn, relativeChild);
    const moved = join(f.root, "moved-child");
    const saved = join(f.root, "saved-replacement");
    const setup = join(pending, relativeChild);
    mkdirSync(setup, { recursive: true });
    // The fixture renames the child and installs an empty replacement from
    // inside the leaf unlink, while the real walker still holds the child fd.
    writeFileSync(join(setup, "swap-while-open"), "");
    const instrumented = cleanupWithSyscallFaults();
    const original = lstatSync(setup, { bigint: true }).ino;
    let replacement: bigint | undefined;
    let interrupt = operation === "replay";
    const remove = cleanup.removeCleanupPayload;
    t.mock.method(cleanup, "removeCleanupPayload", async (...args: Parameters<typeof remove>) => {
      if (args[5].toString() !== subtree || replacement !== undefined) return remove(...args);
      if (interrupt) {
        interrupt = false;
        throw Object.assign(new Error("interrupt before nested traversal"), { code: "EIO" });
      }
      try { await instrumented.removeCleanupPayload(...args); }
      finally {
        renameSync(join(dirname(child), "held-original"), moved);
        replacement = lstatSync(child, { bigint: true }).ino;
      }
    });
    const snapshot = await f.service.promote(candidate, f.submission());
    f.activate(snapshot);
    if (operation === "replay") await f.service.reconcile();
    assert.ok(replacement, "the child was replaced during native payload traversal");
    assert.equal(lstatSync(child, { bigint: true }).ino, replacement, "cleanup must preserve the empty replacement");
    assert.equal(lstatSync(moved, { bigint: true }).ino, original);
    const ticket = boundWithdrawalTicket(withdrawn);
    assert.ok(existsSync(ticket));
    assert.ok(storage.hasCharge(pending));
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    assert.equal(lstatSync(child, { bigint: true }).ino, replacement);
    if (operation === "replay") {
      // Simulate a crash after the rename but before the worker checks which
      // inode it took. The new process must return the unexpected occupant and
      // recover its charge using only the ticket and journal on disk.
      const vault = join(f.root, ".repository-cleanup", "entries", basename(withdrawn) + ".payload");
      const held = "d" + lstatSync(moved, { bigint: true }).dev + "." + original;
      renameSync(child, join(vault, held));
      execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import assert from "node:assert/strict";
        import { WorkflowStore } from "./src/server/workflows/store.ts";
        import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
        import { RepositoryArtifactStorage } from "./src/server/workflows/repository-artifact/storage.ts";
        const [root, checkout] = process.argv.slice(1);
        const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root, new RepositoryArtifactStorage());
        assert.deepEqual(await service.reconcile(), { deleted: 0, orphans: 1 });
        await assert.rejects(service.prepare({ checkout, sourceBase: null }, new AbortController().signal),
          { code: "artifact_unavailable" });
      `, f.root, f.checkout]);
      assert.equal(lstatSync(child, { bigint: true }).ino, replacement);
      assert.equal(existsSync(join(vault, held)), false);
    }
    renameSync(child, saved);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    assert.ok(existsSync(ticket));
    assert.ok(storage.hasCharge(pending));
    renameSync(moved, child);
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.equal(storage.hasCharge(pending), false);
    assert.equal(lstatSync(saved, { bigint: true }).ino, replacement);
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  });
}

for (const priorCharge of ["no previous charge", "a previous size estimate"] as const) {
  test(`fresh replay keeps moved payload charged across gate and identity failures with ${priorCharge}`, async t => {
    const storage = new RepositoryArtifactStorage(128_000, 160_000);
    const f = fixture(t, "sha1", storage);
    f.write("file", randomBytes(96_000));
    issueInterruptedCleanup(f);
  assert.throws(() => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      import { cleanupBinding } from "./src/server/workflows/repository-artifact/cleanup-native.ts";
      const [root, checkout] = process.argv.slice(1);
      const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);

      cleanupBinding().removeCleanupPayload = async () => process.exit(71);
      await service.reconcile();
    `, f.root, f.checkout]), { status: 71 });

    const parent = realpathSync(join(f.root, "pending"));
    const ticket = readdirSync(parent).find(name => name.endsWith(".withdrawn"));
    assert.ok(ticket);
    const allocation = join(parent, ticket.split(".")[0]!);
    const payload = join(parent, ticket.replace(/\.cleanup\..+$/, ".cleanup.removing"), "artifact");
    const moved = join(f.root, "moved-artifact");
    renameSync(payload, moved);
    const blob = join(moved, f.git("hash-object", "file"));
    assert.ok(lstatSync(blob).size >= 96_000);
    assert.equal(storage.hasCharge(allocation), false);
    if (priorCharge === "a previous size estimate") {
      // A recovered estimate for this path has no link to the writer's ticket.
      await storage.restoreAbandoned(allocation, "pending");
      assert.ok(storage.hasCharge(allocation));
    }

    // The first replay cannot open the gate to inspect the writer's journal.
    const gate = join(f.root, ".repository-cleanup");
    const savedGate = join(f.root, "saved-gate");
    const warnings = t.mock.method(console, "warn");
    renameSync(gate, savedGate);
    writeFileSync(gate, "gate unavailable");
    try {
      assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    } finally {
      rmSync(gate);
      renameSync(savedGate, gate);
    }
    async function admitsCapture() {
      const candidate = await f.prepare().catch(error => {
        assert.equal(error.code, "artifact_unavailable");
        return null;
      });
      if (!candidate) return false;
      await f.service.discard(candidate);
      return true;
    }
    const afterGateFailure = await admitsCapture();
    // The next replay can read the journal and detects the missing original.
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    const afterIdentityFailure = await admitsCapture();
    assert.deepEqual(warnings.mock.calls.map(call => call.arguments[0]).filter(message =>
      String(message).startsWith("[workflow] event=repository_orphan_cleanup")), [
      "[workflow] event=repository_orphan_cleanup error=ENOTDIR",
      "[workflow] event=repository_orphan_cleanup error=ESTALE",
    ]);
    assert.deepEqual({ afterGateFailure, afterIdentityFailure }, { afterGateFailure: false, afterIdentityFailure: false });
    assert.ok(existsSync(join(parent, ticket)));
    assert.ok(existsSync(blob));
    assert.ok(storage.hasCharge(allocation));

    renameSync(moved, payload);
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.deepEqual(readdirSync(parent), []);
    assert.equal(storage.hasCharge(allocation), false);
    if (priorCharge === "a previous size estimate") {
      // A recovered estimate for this path has no link to the writer's ticket.
      await storage.restoreAbandoned(allocation, "pending");
      assert.ok(storage.hasCharge(allocation));
    }
    assert.equal(await admitsCapture(), true);
    t.diagnostic("Capture admission was blocked after ENOTDIR and ESTALE, then succeeded after the restored original was deleted.");
  });
}

test("restart after partial payload removal replays the private tree and retains its charge", async t => {
  const storage = new RepositoryArtifactStorage(128_000, 160_000);
  const f = fixture(t, "sha1", storage);
  f.write("file", randomBytes(96_000));
  issueInterruptedCleanup(f);
  assert.throws(() => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import fs from "node:fs/promises";
    import { cleanupBinding } from "./src/server/workflows/repository-artifact/cleanup-native.ts";
    import { join } from "node:path";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    const [root, checkout] = process.argv.slice(1);
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);

    const binding = cleanupBinding(), remove = binding.removeCleanupPayload;
    binding.removeCleanupPayload = async (...args) => {
      const path = join(args[0], args[5].toString());
      if (path.endsWith(".cleanup.removing/artifact")) {
        await fs.unlink(join(path, "manifest.json"));
        process.exit(71);
      }
      return remove(...args);
    };
    await service.reconcile();
  `, f.root, f.checkout]), { status: 71 });

  const parent = realpathSync(join(f.root, "pending"));
  const ticket = readdirSync(parent).find(name => name.endsWith(".withdrawn"));
  assert.ok(ticket);
  const pending = join(parent, ticket.split(".")[0]!);
  const captured = join(parent, ticket.replace(/\.cleanup\..+$/, ".cleanup.removing"));
  const payload = join(captured, "artifact");
  assert.ok(existsSync(join(captured, "owner.json")));
  assert.ok(readdirSync(payload).length > 0);
  assert.equal(existsSync(join(payload, "manifest.json")), false);
  let busy = true;
  beforePayloadRemoval(t, path => {
    if (path === payload) {
      if (busy) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      mkdirSync(join(pending, "artifact"), { recursive: true });
      writeFileSync(join(pending, "artifact", "keep"), "replacement payload");
    }
  });
  const releases = t.mock.method(storage, "release");
  await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
  assert.ok(existsSync(payload));
  busy = false;
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.equal(readFileSync(join(pending, "artifact", "keep"), "utf8"), "replacement payload");
  assert.equal(releases.mock.calls.filter(call => call.arguments[0] === pending).length, 0);
  rmSync(pending, { recursive: true });
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(releases.mock.calls.filter(call => call.arguments[0] === pending).length, 1);
  await f.service.discard(await f.prepare());
});

function interruptLegacyStagingRemoval(pending: string, id: string, nonce: string) {
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { mkdirSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
    import { join } from "node:path";
    const [path, id, nonce] = process.argv.slice(1);
    writeFileSync(join(path, "owner.tmp"), JSON.stringify({ id, nonce, kind: "pending", createdAt: Date.now() }),
      { flag: "wx", mode: 0o600, flush: true });
    renameSync(join(path, "owner.tmp"), join(path, "owner.json"));
    mkdirSync(join(path, "artifact"));
    writeFileSync(join(path, "artifact", "a".repeat(40)), "removed");
    writeFileSync(join(path, "artifact", "manifest.json"), "surviving original");
    unlinkSync(join(path, "artifact", "a".repeat(40)));
    process.exit(71);
  `, pending, id, nonce]), { status: 71 });
}

test("restart retains unticketed legacy staging and its full charge when no directory identity was recorded", async t => {
  const storage = new RepositoryArtifactStorage(128_000, 160_000);
  const f = fixture(t, "sha1", storage);
  const id = randomUUID();
  mkdirSync(join(f.root, "pending", id), { recursive: true });
  const parent = realpathSync(join(f.root, "pending")), pending = join(parent, id);
  interruptLegacyStagingRemoval(pending, id, randomUUID());
  const owner = readFileSync(join(pending, "owner.json"));
  for (let pass = 0; pass < 2; pass++) {
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    assert.deepEqual(readdirSync(parent), [id]);
    assert.deepEqual(readFileSync(join(pending, "owner.json")), owner);
    assert.equal(readFileSync(join(pending, "artifact", "manifest.json"), "utf8"), "surviving original");
    assert.ok(storage.hasCharge(pending));
    await assert.rejects(storage.write(f.root, join(f.root, "one-byte-probe"), "x", "additional", signal),
      { code: "artifact_storage_limit" });
  }
});

test("legacy staging cleanup interrupted before its first ticket recovers only the independently identified original", async t => {
  const storage = new RepositoryArtifactStorage(128_000, 160_000);
  const f = fixture(t, "sha1", storage);
  f.write("file", randomBytes(48_000));
  const id = randomUUID(), nonce = randomUUID();
  mkdirSync(join(f.root, "pending", id), { recursive: true });
  const parent = realpathSync(join(f.root, "pending")), pending = join(parent, id);
  const owner = join(pending, "owner.json");
  // This record is from before the interruption, independently of the later occupant.
  const original = lstatSync(pending, { bigint: true });
  const base = id + "." + original.dev + "." + original.ino + "." + nonce + ".cleanup";
  const proof = join(parent, base + ".recover");
  interruptLegacyStagingRemoval(pending, id, nonce);
  const manifest = join("artifact", "manifest.json");
  const releases = t.mock.method(storage, "release");
  async function retained() {
    const { deleted, orphans } = await f.service.reconcile();
    assert.equal(deleted, 0);
    assert.ok(orphans > 0);
    assert.ok(storage.hasCharge(pending));
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
    assert.equal(releases.mock.calls.filter(call => call.arguments[0] === pending).length, 0);
  }
  assert.deepEqual(readdirSync(parent), [id]);
  await retained();
  // A byte-for-byte copy of the owner's record is insufficient.
  writeFileSync(proof, readFileSync(owner));
  await retained();
  assert.equal(readFileSync(join(pending, manifest), "utf8"), "surviving original");
  rmSync(proof);
  linkSync(owner, proof);

  const moved = join(f.root, "moved-original");
  renameSync(pending, moved);
  await retained();
  mkdirSync(pending);
  linkSync(join(moved, "owner.json"), owner);
  mkdirSync(join(pending, "artifact"));
  writeFileSync(join(pending, manifest), "replacement");
  await retained();
  assert.equal(readFileSync(join(pending, manifest), "utf8"), "replacement");
  assert.equal(lstatSync(owner).ino, lstatSync(proof).ino);
  assert.equal(readFileSync(join(moved, manifest), "utf8"), "surviving original");
  renameSync(pending, join(f.root, "saved-replacement"));
  renameSync(moved, pending);

  // A second process exits after accepting the proof but before deleting payload.
  assert.throws(() => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { cleanupBinding } from "./src/server/workflows/repository-artifact/cleanup-native.ts";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    cleanupBinding().removeCleanupPayload = async () => process.exit(72);
    await WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), process.argv[1]).reconcile();
  `, f.root]), { status: 72 });
  assert.ok(existsSync(boundWithdrawalTicket(join(parent, base + ".removing"))));
  assert.equal(readFileSync(join(parent, base + ".removing", manifest), "utf8"), "surviving original");
  assert.ok(storage.hasCharge(pending));
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(readdirSync(parent), []);
  assert.equal(readFileSync(join(f.root, "saved-replacement", manifest), "utf8"), "replacement");
  assert.equal(storage.hasCharge(pending), false);
  assert.equal(releases.mock.calls.filter(call => call.arguments[0] === pending).length, 1);
  await f.service.discard(await f.prepare());
});

test("current promotion replay refuses a staging replacement after enumeration", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const { id, digest } = interruptedCapture(f);
  const pending = realpathSync(join(f.root, "pending", id)), saved = join(f.root, "saved-pending");
  const published = join(f.root, "digests", digest);
  mkdirSync(dirname(published));
  renameSync(join(pending, "artifact"), published);
  const original = lstatSync(published, { bigint: true }).ino;
  writeFileSync(join(pending, "promotion"), digest);
  const measure = storage.restoreAbandoned.bind(storage);
  const swap = t.mock.method(storage, "restoreAbandoned", async (...args: Parameters<typeof measure>) => {
    await measure(...args);
    renameSync(pending, saved);
    mkdirSync(pending);
    linkSync(join(saved, "owner.json"), join(pending, "owner.json"));
    writeFileSync(join(pending, "promotion"), digest);
  });
  const release = t.mock.method(storage, "release");
  assert.equal((await f.service.reconcile()).deleted, 0);
  assert.deepEqual(readdirSync(pending).sort(), ["owner.json", "promotion"]);
  assert.equal(lstatSync(published, { bigint: true }).ino, original);
  assert.ok(storage.hasCharge(pending));
  assert.equal(release.mock.callCount(), 0);
  swap.mock.restore();
  renameSync(pending, join(f.root, "saved-replacement"));
  renameSync(saved, pending);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [[pending]]);
});

for (const writer of ["current", "legacy"] as const) {
  test(`${writer} publication rollback refuses a staging swap at the digest rename`, async t => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    const { id, digest } = interruptedCapture(f);
    const pending = realpathSync(join(f.root, "pending", id));
    const saved = join(f.root, "original-staging"), replacement = join(f.root, "replacement");
    const owner = join(pending, "owner.json");
    if (writer === "legacy") {
      const { nonce, createdAt } = JSON.parse(readFileSync(owner, "utf8"));
      writeFileSync(owner, JSON.stringify({ kind: "pending", id, nonce, createdAt }));
      linkSync(owner, withdrawnDirectory(pending).replace(/\.removing$/, ".recover"));
    }
    const published = join(f.root, "digests", digest);
    mkdirSync(dirname(published));
    renameSync(join(pending, "artifact"), published);
    const original = lstatSync(published, { bigint: true }).ino;
    const manifest = readFileSync(join(published, "manifest.json"));
    writeFileSync(join(pending, "promotion"), digest);
    const reclaim = storage.reclaimPublished.bind(storage);
    const swap = t.mock.method(storage, "reclaimPublished", (path: string, bytes: number, move: () => Promise<void>) =>
      reclaim(path, bytes, () => {
        renameSync(pending, saved);
        mkdirSync(pending);
        linkSync(join(saved, "owner.json"), owner);
        writeFileSync(join(pending, "keep"), "replacement");
        return move();
      }));
    const release = t.mock.method(storage, "release");
    assert.equal((await f.service.reconcile()).deleted, 0);
    assert.equal(swap.mock.callCount(), 1);
    assert.deepEqual(readdirSync(pending).sort(), ["keep", "owner.json"]);
    assert.equal(lstatSync(published, { bigint: true }).ino, original);
    assert.deepEqual(readFileSync(join(published, "manifest.json")), manifest);
    assert.ok(existsSync(join(saved, "promotion")));
    assert.ok(storage.hasCharge(pending));
    assert.equal(release.mock.callCount(), 0);

    swap.mock.restore();
    renameSync(pending, replacement);
    renameSync(saved, pending);
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.equal(existsSync(published), false);
    assert.equal(storage.hasCharge(pending), false);
    assert.deepEqual(release.mock.calls.map(call => call.arguments), [[pending]]);
    assert.equal(readFileSync(join(replacement, "keep"), "utf8"), "replacement");
  });
}

for (const interference of ["quarantine source swap", "staging swap before install", "occupied digest"] as const) {
  test(`active publication replay preserves a replacement during ${interference}`, async t => {
    const storage = new RepositoryArtifactStorage(), f = fixture(t, "sha1", storage);
    const submission = f.submission();
    const { id, digest } = interruptedCapture(f, submission);
    f.activate({ submissionId: submission, digest });
    const pending = realpathSync(join(f.root, "pending", id)), published = join(f.root, "digests", digest);
    const candidate = lstatSync(join(pending, "artifact")).ino, damaged = lstatSync(published).ino;
    writeFileSync(join(pending, "promotion"), digest);
    chmodSync(join(published, "manifest.json"), 0o600);
    writeFileSync(join(published, "manifest.json"), "damaged");
    const saved = join(f.root, "saved-original"), kept = join(f.root, "saved-replacement");
    const target = interference === "staging swap before install" ? pending : published;
    let replacement: number | undefined;
    const interfere = () => {
      if (interference !== "occupied digest") renameSync(target, saved);
      mkdirSync(target);
      replacement = lstatSync(target).ino;
      writeFileSync(join(target, "keep"), "foreign");
      if (target === pending) linkSync(join(saved, "owner.json"), join(target, "owner.json"));
    };
    const io = nativePlanFiles(), move = cleanup.moveStagedPublicationAsync;
    const undo = interceptRemovalIO(t, {
      renamePlanEntry(...args) {
        if (interference === "quarantine source swap" && args[1] === digest && !replacement) interfere();
        return io.renamePlanEntry(...args);
      },
    });
    const installing = t.mock.method(cleanup, "moveStagedPublicationAsync", (...args: Parameters<typeof move>) => {
      if (args[3] === "install" && interference !== "quarantine source swap") interfere();
      return move(...args);
    });
    const release = t.mock.method(storage, "release");
    assert.equal((await f.service.reconcile()).deleted, 0);
    assert.equal(lstatSync(target).ino, replacement);
    assert.equal(readFileSync(join(target, "keep"), "utf8"), "foreign");
    assert.equal(existsSync(join(pending, "previous")), false);
    assert.ok(storage.hasCharge(pending));
    assert.equal(release.mock.callCount(), 0);
    const reservation = f.db.prepare("SELECT id,inode,byte_count FROM workflow_repository_digest_removals WHERE digest=? AND quarantined=1").get(digest)!;
    assert.equal(reservation.inode, String(damaged));
    assert.ok(Number(reservation.byte_count) > 0);
    const quarantine = join(dirname(published), ".removing-" + reservation.id);
    assert.equal(lstatSync(interference === "quarantine source swap" ? saved : quarantine).ino, damaged);
    undo();
    installing.mock.restore();
    renameSync(target, kept);
    if (interference !== "occupied digest") renameSync(saved, target);
    assert.equal((await f.service.reconcile()).deleted, 1);
    assert.equal(lstatSync(published).ino, candidate);
    assert.equal(lstatSync(quarantine).ino, damaged);
    assert.equal(readFileSync(join(kept, "keep"), "utf8"), "foreign");
    assert.deepEqual(release.mock.calls.map(call => call.arguments), [[pending]]);
    await f.service.verify(f.service.activeSnapshot(submission)!, signal);
  });
}

test("replay retains staging for an invalid or changed publication intent", async t => {
  const storage = new RepositoryArtifactStorage(), f = fixture(t, "sha1", storage);
  const { id, digest } = interruptedCapture(f);
  const pending = realpathSync(join(f.root, "pending", id));
  const intent = join(pending, "promotion"), published = join(f.root, "digests", digest);
  mkdirSync(dirname(published));
  renameSync(join(pending, "artifact"), published);
  const original = lstatSync(published).ino;
  const releases = t.mock.method(storage, "release");
  async function retained() {
    assert.equal((await f.service.reconcile()).deleted, 0);
    assert.equal(lstatSync(published).ino, original);
    assert.ok(existsSync(join(pending, "owner.json")));
    assert.ok(storage.hasCharge(pending));
    assert.equal(releases.mock.callCount(), 0);
  }
  const elsewhere = join(f.root, "other-intent");
  symlinkSync(elsewhere, intent);
  await retained();
  writeFileSync(elsewhere, digest);
  await retained();
  assert.ok(lstatSync(intent).isSymbolicLink());
  assert.equal(readFileSync(elsewhere, "utf8"), digest);
  rmSync(intent);
  for (const invalid of ["", digest + "x", "z".repeat(64)]) {
    writeFileSync(intent, invalid);
    await retained();
    assert.equal(readFileSync(intent, "utf8"), invalid);
  }

  writeFileSync(intent, digest);
  const readIntent = cleanup.readPublicationIntent;
  const changed = t.mock.method(cleanup, "readPublicationIntent", async (...args: Parameters<typeof readIntent>) => {
    const observed = await readIntent(...args);
    if (observed === digest) writeFileSync(intent, "0".repeat(64));
    return observed;
  });
  await retained();
  assert.deepEqual(await Promise.all(changed.mock.calls.map(call => call.result)), [digest, "0".repeat(64)]);
  changed.mock.restore();
  writeFileSync(intent, digest);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[pending]]);
  assert.equal(existsSync(published), false);
});

for (const mode of ["rollback", "repair"] as const) {
  test(`fresh publication replay services heartbeats during delayed lookups, intent reads and renames (${mode})`, async t => {
    const f = fixture(t);
    const submission = mode === "repair" ? f.submission() : undefined;
    const { id, digest } = interruptedCapture(f, submission);
    const pending = realpathSync(join(f.root, "pending", id));
    const published = join(f.root, "digests", digest);
    const candidate = lstatSync(join(pending, "artifact")).ino;
    writeFileSync(join(pending, "promotion"), digest);
    if (submission) {
      f.activate({ submissionId: submission, digest });
      chmodSync(join(published, "manifest.json"), 0o600);
      writeFileSync(join(published, "manifest.json"), "damaged");
    } else {
      mkdirSync(dirname(published));
      renameSync(join(pending, "artifact"), published);
    }

    // A blocked FIFO read holds the child's only libuv worker. A queued filesystem operation
    // cannot finish until the main-loop timer writes a byte to release that worker.
    const fifo = join(dirname(f.root), "worker-gate");
    execFileSync("mkfifo", [fifo]);
    const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import fs, { closeSync, constants, existsSync, openSync, read, writeSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { join } from "node:path";
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      import { cleanupBinding } from "./src/server/workflows/repository-artifact/cleanup-native.ts";
      const [root, fifo, intent, published] = process.argv.slice(1);
      const fd = openSync(fifo, constants.O_RDWR);
      const binding = cleanupBinding(), move = binding.moveStagedPublicationAsync;
      const observations = [], gates = [];
      const sampleExists = existsSync;
      const syncLookups = new Set();
      for (const name of ["existsSync", "lstatSync", "readFileSync", "readdirSync", "realpathSync"]) {
        const original = fs[name];
        fs[name] = (...args) => {
          if (args[0] === root || String(args[0]).startsWith(root + "/")) syncLookups.add(name);
          return original(...args);
        };
      }
      syncBuiltinESMExports();
      const queued = (op, source, run) => {
        const sample = { op, ticks: 0, sourceAtRelease: false };
        observations.push(sample);
        gates.push(new Promise((resolve, reject) => {
          read(fd, Buffer.alloc(1), 0, 1, null, error => error ? reject(error) : resolve());
          setTimeout(() => {
            sample.sourceAtRelease = sampleExists(source);
            writeSync(fd, "x");
          }, 100);
        }));
        const timer = setInterval(() => sample.ticks++, 5);
        return Promise.resolve(run()).finally(() => clearInterval(timer));
      };
      binding.moveStagedPublicationAsync = (...args) => {
        const [digest, pending, , op] = args;
        return queued(op, op === "install" ? join(pending, "artifact") : digest, () => move(...args));
      };
      const readIntent = binding.readPublicationIntent;
      binding.readPublicationIntent = (...args) => queued("intent", intent, () => readIntent(...args));
      const openFile = binding.openPublicationFile;
      binding.openPublicationFile = (...args) => args[1] === "manifest.json"
        ? queued("openat", published, () => openFile(...args)) : openFile(...args);
      for (const name of ["lstat", "opendir"]) {
        const original = fs.promises[name];
        let sampled = false;
        fs.promises[name] = (...args) => {
          if (sampled || args[0] !== published) return original(...args);
          sampled = true;
          return queued(name, published, () => original(...args));
        };
      }
      const result = await WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root).reconcile();
      await Promise.all(gates);
      closeSync(fd);
      console.log(JSON.stringify({ result, observations, syncLookups: [...syncLookups] }));
    `, realpathSync(f.root), fifo, join(pending, "promotion"), realpathSync(published)], { env: { ...process.env, UV_THREADPOOL_SIZE: "1" }, encoding: "utf8", timeout: 30_000 });
    const { result, observations, syncLookups } = JSON.parse(output.trimEnd().split("\n").at(-1)!) as {
      result: { deleted: number; orphans: number }; syncLookups: string[]; observations: { op: string; ticks: number; sourceAtRelease: boolean }[];
    };
    assert.deepEqual(result, { deleted: 1, orphans: 0 });
    assert.deepEqual(syncLookups, []);
    const operations = observations.map(sample => sample.op);
    for (const op of ["intent", "lstat", submission ? "opendir" : "openat"]) assert.ok(operations.includes(op), op);
    assert.deepEqual(operations.filter(op => ["displace", "install", "rollback", "restore"].includes(op)),
      submission ? ["install"] : ["rollback"]);
    for (const sample of observations) {
      t.diagnostic(`${sample.op}: ${sample.ticks} heartbeats with the filesystem worker delayed for 100 ms`);
      assert.ok(sample.ticks >= 2);
      assert.ok(sample.sourceAtRelease);
    }
    assert.equal(existsSync(pending), false);
    if (submission) {
      assert.equal(lstatSync(published).ino, candidate);
      await f.service.verify(f.service.activeSnapshot(submission)!, signal);
      await f.service.release(submission);
      await f.service.reconcile();
    } else assert.equal(existsSync(published), false);
  });
}

test("rollback verifies the manifest through the held digest directory", async t => {
  const storage = new RepositoryArtifactStorage(), f = fixture(t, "sha1", storage);
  const { id, digest } = interruptedCapture(f);
  const pending = realpathSync(join(f.root, "pending", id)), artifact = join(pending, "artifact");
  const published = join(f.root, "digests", digest), good = join(f.root, "good"), damaged = join(f.root, "damaged");
  mkdirSync(dirname(published));
  cpSync(artifact, good, { recursive: true });
  renameSync(artifact, published);
  const original = lstatSync(published).ino;
  const manifest = join(published, "manifest.json");
  chmodSync(manifest, 0o600);
  writeFileSync(manifest, "invalid");
  chmodSync(manifest, 0o400);
  writeFileSync(join(pending, "promotion"), digest);
  const release = t.mock.method(storage, "release");
  const move = t.mock.method(cleanup, "moveStagedPublicationAsync");
  const openFile = cleanup.openPublicationFile;
  const swap = t.mock.method(cleanup, "openPublicationFile", async (fd: number, name: string) => {
    assert.equal(name, "manifest.json");
    renameSync(published, damaged);
    renameSync(good, published);
    try { return await openFile(fd, name); }
    finally { renameSync(published, good); renameSync(damaged, published); }
  });
  assert.equal((await f.service.reconcile()).deleted, 0);
  assert.equal(swap.mock.callCount(), 1);
  assert.equal(move.mock.callCount(), 0);
  assert.equal(lstatSync(published).ino, original);
  assert.equal(readFileSync(manifest, "utf8"), "invalid");
  assert.ok(storage.hasCharge(pending));
  assert.equal(release.mock.callCount(), 0);
  swap.mock.restore();
  chmodSync(manifest, 0o600);
  writeFileSync(manifest, readFileSync(join(good, "manifest.json")));
  chmodSync(manifest, 0o400);

  const fs = (await import("node:fs/promises")).default;
  const open = fs.open, handles: import("node:fs/promises").FileHandle[] = [];
  const digestPath = realpathSync(published);
  t.mock.method(fs, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (args[0] === digestPath) handles.push(handle);
    return handle;
  });
  let verified: import("node:fs/promises").FileHandle | undefined;
  t.mock.method(cleanup, "openPublicationFile", (fd: number, name: string) => {
    if (name === "manifest.json") verified ??= handles.find(handle => handle.fd === fd);
    return openFile(fd, name);
  });
  let inspectedThroughVerifiedHandle = false;
  const io = nativePlanFiles();
  interceptRemovalIO(t, { readBoundedRemovalFiles(fd, limit) {
    if (verified?.fd === fd) inspectedThroughVerifiedHandle = true;
    return io.readBoundedRemovalFiles(fd, limit);
  } });
  move.mock.restore();
  const rollback = cleanup.moveStagedPublicationAsync;
  const moved = t.mock.method(cleanup, "moveStagedPublicationAsync", async (...args: Parameters<typeof rollback>) => {
    assert.ok(inspectedThroughVerifiedHandle);
    assert.ok(verified);
    assert.equal((await verified.stat()).ino, original);
    await rollback(...args);
    assert.equal((await verified.stat()).ino, lstatSync(artifact).ino);
  });
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(moved.mock.callCount(), 1);
  assert.equal(verified?.fd, -1);
  assert.equal(existsSync(published), false);
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [[pending]]);
});

test("rollback retains staging when the verified digest source is replaced before its rename", async t => {
  const storage = new RepositoryArtifactStorage(), f = fixture(t, "sha1", storage);
  const { id, digest } = interruptedCapture(f);
  const pending = join(f.root, "pending", id), artifact = join(pending, "artifact");
  const published = join(f.root, "digests", digest), original = join(f.root, "original");
  mkdirSync(dirname(published));
  renameSync(artifact, published);
  writeFileSync(join(pending, "promotion"), digest);
  const releases = t.mock.method(storage, "release");
  const move = cleanup.moveStagedPublicationAsync;
  const queued = t.mock.method(cleanup, "moveStagedPublicationAsync", (...args: Parameters<typeof move>) => {
    renameSync(published, original);
    mkdirSync(published);
    writeFileSync(join(published, "keep"), "replacement");
    return move(...args);
  });
  assert.equal((await f.service.reconcile()).deleted, 0);
  assert.equal(queued.mock.callCount(), 1);
  queued.mock.restore();
  const replacement = lstatSync(published).ino;
  assert.equal(existsSync(artifact), false);
  assert.equal(readFileSync(join(published, "keep"), "utf8"), "replacement");
  assert.ok(storage.hasCharge(realpathSync(pending)));
  assert.equal(releases.mock.callCount(), 0);

  // An ambiguous move retained the full allowance. Even a transient error
  // before reading its durable record must not lower that charge on retry.
  const fsp = (await import("node:fs/promises")).default;
  const readlink = fsp.readlink;
  const probeWrite = () => storage.write(f.root, join(f.root, "probe"), "x", "additional", signal);
  const fault = t.mock.method(fsp, "readlink", async (...args: Parameters<typeof readlink>) => {
    if (args[0] === join(pending, "rollback-source")) {
      await assert.rejects(probeWrite(), { code: "artifact_storage_limit" });
      throw Object.assign(new Error("could not read rollback record"), { code: "EIO" });
    }
    return readlink(...args);
  });
  assert.equal((await f.service.reconcile()).deleted, 0);
  assert.ok(fault.mock.callCount() > 0);
  fault.mock.restore();
  await assert.rejects(probeWrite(), { code: "artifact_storage_limit" });
  assert.equal(releases.mock.callCount(), 0);

  // Recover the durable state of an exit between the rename and its identity check.
  renameSync(published, artifact);
  const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import fs from "node:fs/promises";
    import { join } from "node:path";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    import { RepositoryArtifactStorage } from "./src/server/workflows/repository-artifact/storage.ts";
    const root = process.argv[1], storage = new RepositoryArtifactStorage();
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root, storage);
    const readlink = fs.readlink;
    let chargedWhileReading = false;
    fs.readlink = async (...args) => {
      if (String(args[0]).endsWith("/rollback-source")) {
        await assert.rejects(storage.write(root, join(root, "probe"), "x", "additional", new AbortController().signal),
          { code: "artifact_storage_limit" });
        chargedWhileReading = true;
        throw Object.assign(new Error("interrupted rollback record read"), { code: "EIO" });
      }
      return readlink(...args);
    };
    assert.deepEqual(await service.reconcile(), { deleted: 0, orphans: 1 });
    assert.ok(chargedWhileReading);
    fs.readlink = readlink;
    console.log(JSON.stringify(await service.reconcile()));
  `, f.root], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(output.trimEnd().split("\n").at(-1)!), { deleted: 0, orphans: 1 });
  assert.equal(lstatSync(artifact).ino, replacement);
  assert.equal(readFileSync(join(artifact, "keep"), "utf8"), "replacement");
  assert.equal(readFileSync(join(pending, "promotion"), "utf8"), digest);

  renameSync(artifact, join(f.root, "preserved-replacement"));
  renameSync(original, published);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(existsSync(pending), false);
  assert.equal(lstatSync(join(f.root, "preserved-replacement")).ino, replacement);
  assert.equal(releases.mock.callCount(), 1);
});

test("cleanup inventories the digest directory that rollback verified", async t => {
  const storage = new RepositoryArtifactStorage(), f = fixture(t, "sha1", storage);
  const { id, digest } = interruptedCapture(f);
  const pending = realpathSync(join(f.root, "pending", id));
  const published = join(f.root, "digests", digest), saved = join(f.root, "rolled-back-original");
  mkdirSync(dirname(published));
  renameSync(join(pending, "artifact"), published);
  const original = lstatSync(published).ino;
  writeFileSync(join(pending, "promotion"), digest);
  const releases = t.mock.method(storage, "release");
  const artifact = join(pending, "artifact"), ready = RepositoryOwnership.prototype.readyRollback;
  const swap = t.mock.method(RepositoryOwnership.prototype, "readyRollback", function (this: RepositoryOwnership, ...args: Parameters<typeof ready>) {
    const ticket = ready.apply(this, args);
    assert.equal(lstatSync(artifact).ino, original);
    renameSync(artifact, saved);
    mkdirSync(artifact);
    writeFileSync(join(artifact, "keep"), "replacement");
    return ticket;
  });
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.equal(swap.mock.callCount(), 1);
  swap.mock.restore();
  assert.equal(readFileSync(join(artifact, "keep"), "utf8"), "replacement");
  assert.equal(lstatSync(saved).ino, original);
  assert.ok(storage.hasCharge(pending));
  assert.equal(releases.mock.callCount(), 0);

  renameSync(artifact, join(f.root, "preserved-replacement"));
  renameSync(saved, artifact);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[pending]]);
  assert.deepEqual(readdirSync(dirname(pending)), []);
});

test("rollback reserves capacity across the queued rename and refunds a refused move", async t => {
  const limit = 160_000;
  const storage = new RepositoryArtifactStorage(limit, limit), f = fixture(t, "sha1", storage);
  const { id, digest } = interruptedCapture(f);
  const pending = realpathSync(join(f.root, "pending", id)), artifact = join(pending, "artifact");
  const published = join(f.root, "digests", digest);
  mkdirSync(dirname(published));
  renameSync(artifact, published);
  writeFileSync(join(pending, "promotion"), digest);
  const bytes = readdirSync(published).reduce((size, name) => size + lstatSync(join(published, name)).size, 0);
  const other = join(f.root, "other-writer");
  mkdirSync(other);
  await storage.write(other, join(other, "allocated"), Buffer.alloc(limit - bytes), "additional", signal);
  const move = cleanup.moveStagedPublicationAsync;
  const occupied = t.mock.method(cleanup, "moveStagedPublicationAsync", async (...args: Parameters<typeof move>) => {
    assert.equal(args[3], "rollback");
    await assert.rejects(storage.write(other, join(other, "probe"), "x", "additional", signal),
      { code: "artifact_storage_limit" });
    mkdirSync(artifact);
    return move(...args);
  });
  const releases = t.mock.method(storage, "release");
  assert.equal((await f.service.reconcile()).deleted, 0);
  assert.equal(occupied.mock.callCount(), 1);
  assert.ok(storage.hasCharge(pending));
  assert.equal(releases.mock.callCount(), 0);
  assert.ok(existsSync(join(published, "manifest.json")));
  assert.deepEqual(readdirSync(artifact), []);
  // Only the failed transfer's extra bytes become available to the other writer.
  await storage.write(other, join(other, "probe"), Buffer.alloc(bytes), "additional", signal);
  await assert.rejects(storage.write(other, join(other, "excess"), "x", "additional", signal),
    { code: "artifact_storage_limit" });
  rmSync(other, { recursive: true });
  storage.release(other);
  renameSync(artifact, join(f.root, "preserved-occupant"));
  occupied.mock.restore();
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(releases.mock.calls.filter(call => call.arguments[0] === pending).length, 1);
  assert.equal(storage.hasCharge(pending), false);
});

for (const [phase, flushDirectory] of [
  ["displacement", "digest-directory"],
  ["installation", "staging"], ["installation", "digest-directory"],
] as const) {
  test(`active publication replay retains the displaced digest after a failed ${flushDirectory} flush following ${phase}`, async t => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage), submissionId = f.submission();
    const { id, digest } = interruptedCapture(f, submissionId);
    f.activate({ submissionId, digest });
    const pending = realpathSync(join(f.root, "pending", id));
    const artifact = join(pending, "artifact");
    const published = join(f.root, "digests", digest);
    const installed = phase === "installation";
    const old = lstatSync(published).ino, candidate = lstatSync(artifact).ino;
    writeFileSync(join(pending, "promotion"), digest);
    chmodSync(join(published, "manifest.json"), 0o600);
    writeFileSync(join(published, "manifest.json"), "damaged");
    const fsp = (await import("node:fs/promises")).default, open = fsp.open;
    const moves = t.mock.method(cleanup, "moveStagedPublicationAsync");
    const release = t.mock.method(storage, "release");
    let flushes = 0, stagingFlushed = false;
    const digests = realpathSync(dirname(published));
    const fault = t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
      const dir = await open(...args);
      const path = String(args[0]);
      if (path === pending || path === digests) {
        const sync = dir.sync.bind(dir);
        t.mock.method(dir, "sync", async () => {
          const row = f.db.prepare("SELECT id FROM workflow_repository_digest_removals WHERE digest=? AND quarantined=1").get(digest);
          const reachedPhase = row && existsSync(join(digests, ".removing-" + row.id)) && existsSync(published) === installed;
          if (reachedPhase && path === (flushDirectory === "staging" ? pending : digests)) {
            if (installed && path === digests) assert.ok(stagingFlushed);
            flushes++;
            throw Object.assign(new Error("publication flush failed"), { code: "EIO" });
          }
          await sync();
          if (reachedPhase && path === pending) stagingFlushed = true;
        });
      }
      return dir;
    });
    assert.equal((await f.service.reconcile()).deleted, 0);
    assert.equal(flushes, 1);
    assert.deepEqual(moves.mock.calls.map(call => call.arguments[3]), installed ? ["install"] : []);
    assert.equal(f.service.activeSnapshot(submissionId), null);
    assert.equal(existsSync(published), installed);
    assert.equal(existsSync(artifact), !installed);
    assert.equal(lstatSync(installed ? published : artifact).ino, candidate);
    const reservation = f.db.prepare("SELECT id FROM workflow_repository_digest_removals WHERE digest=? AND quarantined=1").get(digest)!;
    assert.equal(lstatSync(join(digests, ".removing-" + reservation.id)).ino, old);
    assert.equal(readFileSync(join(pending, "promotion"), "utf8"), digest);
    assert.ok(storage.hasCharge(pending));
    assert.equal(release.mock.callCount(), 0);
    fault.mock.restore();
    assert.equal((await f.service.reconcile()).deleted, 1);
    assert.equal(lstatSync(published).ino, candidate);
    await f.service.verify(f.service.activeSnapshot(submissionId)!, signal);
    assert.equal((await f.service.reconcile()).deleted, 0);
    assert.deepEqual(release.mock.calls.map(call => call.arguments), [[pending]]);
    assert.equal(storage.hasCharge(pending), false);
    await f.service.release(submissionId);
    await f.service.reconcile();
  });
}

test("uncommitted publication replay services heartbeats during the staging flush and retries a failed flush", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const { id, digest } = interruptedCapture(f);
  const pending = realpathSync(join(f.root, "pending", id)), artifact = join(pending, "artifact");
  const published = join(f.root, "digests", digest);
  mkdirSync(dirname(published));
  renameSync(artifact, published);
  writeFileSync(join(pending, "promotion"), digest);
  const fsp = (await import("node:fs/promises")).default;
  const open = fsp.open;
  let flushes = 0;
  const release = t.mock.method(storage, "release");
  t.mock.method(fsp, "open", async (...args: Parameters<typeof open>) => {
    const dir = await open(...args);
    if (String(args[0]) === pending) {
      const sync = dir.sync.bind(dir);
      t.mock.method(dir, "sync", async () => {
        if (existsSync(artifact) && existsSync(join(pending, "promotion"))) {
          assert.ok(storage.hasCharge(pending));
          assert.equal(release.mock.callCount(), 0);
          if (++flushes === 1) {
            let ticks = 0;
            const timer = setInterval(() => ticks++, 5);
            try { await new Promise(resolve => setTimeout(resolve, 100)); }
            finally { clearInterval(timer); }
            t.diagnostic(`${ticks} heartbeats during the 100 ms rollback staging flush`);
            assert.ok(ticks > 1);
            throw Object.assign(new Error("staging sync failed"), { code: "EIO" });
          }
        }
        await sync();
      });
    }
    return dir;
  });
  assert.equal((await f.service.reconcile()).deleted, 0);
  assert.equal(flushes, 1);
  assert.ok(existsSync(artifact));
  assert.ok(storage.hasCharge(pending));
  assert.equal(release.mock.callCount(), 0);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.ok(flushes >= 2);
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [[pending]]);
});

for (const boundary of ["before committing a new digest", "before displacing an active digest", "after displacing an active digest"] as const) {
  test(`verified legacy promotion recovers a writer interrupted ${boundary}`, async t => {
    const activeHolder = boundary !== "before committing a new digest";
    const storage = new RepositoryArtifactStorage(128_000, 160_000);
    const f = fixture(t, "sha1", storage);
    f.write("file", "original publication");
    const submissionId = activeHolder ? f.submission() : undefined;
    const candidate = interruptedCapture(f, submissionId);
    const { digest, id } = candidate;
    if (submissionId) f.activate({ digest, submissionId });
    const pending = realpathSync(join(f.root, "pending", id));
    const owner = join(pending, "owner.json");
    const { nonce, createdAt } = JSON.parse(readFileSync(owner, "utf8"));
    writeFileSync(owner, JSON.stringify({ id, nonce, kind: "pending", createdAt }));
    const captured = withdrawnDirectory(pending);
    const proof = captured.replace(/\.removing$/, ".recover");
    const artifact = join(pending, "artifact");
    const original = lstatSync(artifact, { bigint: true }).ino;
    const published = join(f.root, "digests", digest);
    writeFileSync(join(pending, "promotion"), digest);
    const publishedManifest = join(published, "manifest.json");
    if (boundary === "before displacing an active digest") {
      chmodSync(publishedManifest, 0o600);
      truncateSync(publishedManifest, 160_000);
    } else if (activeHolder) {
      renameSync(published, join(pending, "previous")); // stopped before installing the replacement
    } else {
      mkdirSync(dirname(published));
      renameSync(artifact, published); // stopped before committing the publication
    }
    linkSync(owner, proof);
    const extra = join(f.root, "one-byte-allocation");
    if (!activeHolder) {
      const bytes = readdirSync(published).reduce((sum, name) => sum + lstatSync(join(published, name)).size, 0);
      // Leave room for the returning digest, then charge one extra byte.
      await storage.write(f.root, join(f.root, "other-accounted-bytes"), Buffer.alloc(160_000 - bytes), "additional", signal);
      mkdirSync(extra);
      await storage.write(extra, join(extra, "file"), "x", "additional", signal);
    }
    const manifest = join(activeHolder ? artifact : published, "manifest.json");
    const saved = join(f.root, "saved-manifest");
    renameSync(manifest, saved);
    assert.equal((await f.service.reconcile()).deleted, 0);
    assert.ok(existsSync(proof), "a failed publication recovery must keep its identity proof");
    assert.ok(existsSync(join(pending, "promotion")));
    if (boundary === "after displacing an active digest") assert.ok(existsSync(join(pending, "previous")));
    assert.ok(storage.hasCharge(pending));
    renameSync(saved, manifest);
    if (!activeHolder) {
      assert.equal((await f.service.reconcile()).deleted, 0, "one byte over quota must retain the publication");
      assert.equal(lstatSync(published, { bigint: true }).ino, original);
      assert.equal(existsSync(artifact), false);
      assert.ok(existsSync(proof));
      assert.ok(storage.hasCharge(pending));
      rmSync(extra, { recursive: true });
      storage.release(extra); // the verified digest now fits at the exact limit
    }
    if (boundary === "before displacing an active digest") {
      // The candidate and the damaged publication together exceed the reservation.
      assert.equal((await f.service.reconcile()).deleted, 0);
      assert.ok(existsSync(proof));
      assert.equal(lstatSync(publishedManifest).size, 160_000);
      assert.equal(existsSync(join(pending, "previous")), false);
      truncateSync(publishedManifest, 1);
    }

    const release = storage.release.bind(storage);
    const retirement = t.mock.method(storage, "release", (path: string) => {
      if (path === pending) {
        assert.equal(existsSync(pending), false);
        if (activeHolder) assert.equal(lstatSync(published, { bigint: true }).ino, original);
        else assert.equal(existsSync(published), false);
      }
      release(path);
    });
    assert.equal((await f.service.reconcile()).deleted, 1);
    assert.deepEqual(retirement.mock.calls.map(call => call.arguments), [[pending]]);
    assert.deepEqual(readdirSync(dirname(pending)), []);
    assert.equal(storage.hasCharge(pending), false);
    assert.equal(existsSync(published), activeHolder);
    if (submissionId) {
      const snapshot = f.service.activeSnapshot(submissionId);
      assert.ok(snapshot);
      assert.equal(snapshot.digest, digest);
      await f.service.verify(snapshot, signal);
      await f.service.release(submissionId);
      await f.service.reconcile();
    }
  });
}

test("verified publication recovery preserves an unresolved peer's reservation and resumes after digest restoration", async t => {
  const storage = new RepositoryArtifactStorage(128_000, 160_000);
  const f = fixture(t, "sha1", storage);
  const holders = [f.submission(), f.submission()];
  const allocations = holders.map(submissionId => {
    f.write("file", submissionId);
    const { id, digest } = interruptedCapture(f, submissionId);
    f.activate({ submissionId, digest });
    const path = realpathSync(join(f.root, "pending", id)), owner = join(path, "owner.json");
    const proof = withdrawnDirectory(path).replace(/\.removing$/, ".recover");
    const { nonce, createdAt } = JSON.parse(readFileSync(owner, "utf8"));
    writeFileSync(owner, JSON.stringify({ kind: "pending", id, nonce, createdAt }));
    writeFileSync(join(path, "promotion"), digest);
    // Set both tickets up before this daemon's first scan. The second writer
    // must not collect the first fixture or take its reservation during setup.
    const parked = join(f.root, id);
    renameSync(path, parked);
    const manifest = join(f.root, "digests", digest, "manifest.json");
    const saved = readFileSync(manifest);
    chmodSync(manifest, 0o600);
    writeFileSync(manifest, "damaged");
    return { path, proof, manifest, saved, parked };
  });
  for (const { parked, path, proof } of allocations) {
    renameSync(parked, path);
    linkSync(join(path, "owner.json"), proof);
  }
  const [first, peer] = allocations;
  assert.ok(first && peer);
  const peerManifest = join(peer.path, "artifact", "manifest.json"), missing = join(f.root, "missing");
  renameSync(peerManifest, missing);
  const releases = t.mock.method(storage, "release");
  await f.service.reconcile();
  for (const { path, proof } of allocations) {
    assert.ok(existsSync(proof));
    assert.ok(storage.hasCharge(path));
  }
  assert.equal(releases.mock.callCount(), 0);
  await assert.rejects(storage.write(f.root, join(f.root, "probe"), "x", "additional", signal),
    { code: "artifact_storage_limit" });

  renameSync(missing, peerManifest);
  writeFileSync(peer.manifest, peer.saved);
  chmodSync(peer.manifest, 0o400);
  // The peer no longer needs a displacement. Either scan order can now finish.
  await f.service.reconcile();
  await f.service.reconcile();
  assert.deepEqual(releases.mock.calls.map(call => call.arguments[0]).sort(), allocations.map(a => a.path).sort());
  for (const { path, proof } of allocations) {
    assert.equal(existsSync(proof), false);
    assert.equal(storage.hasCharge(path), false);
  }
  for (const holder of holders) {
    await f.service.verify(f.service.activeSnapshot(holder)!, signal);
    await f.service.release(holder);
  }
  await f.service.reconcile();
});

test("a legacy ticket surviving the old writer's rmdir needs explicit deletion confirmation", async t => {
  const storage = new RepositoryArtifactStorage(128_000, 160_000);
  const f = fixture(t, "sha1", storage);
  const id = randomUUID(), nonce = randomUUID();
  mkdirSync(join(f.root, "pending", id), { recursive: true });
  const parent = realpathSync(join(f.root, "pending")), path = join(parent, id);
  assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { linkSync, lstatSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const [parent, id, nonce] = process.argv.slice(1);
    const path = join(parent, id), owner = join(path, "owner.json");
    writeFileSync(owner, JSON.stringify({ id, nonce, kind: "pending", createdAt: Date.now() }), { mode: 0o600 });
    const dir = lstatSync(path, { bigint: true });
    linkSync(owner, join(parent, [id, dir.dev, dir.ino, "cleanup"].join(".")));
    unlinkSync(owner);
    rmdirSync(path);
    process.exit(71); // before the old writer synced the parent or unlinked its ticket
  `, parent, id, nonce]), { status: 71 });
  const [name] = readdirSync(parent);
  assert.ok(name && name.endsWith(".cleanup"));
  const ticket = join(parent, name);
  const confirmed = ticket + ".deletion-confirmed";
  for (let pass = 0; pass < 2; pass++) {
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    assert.deepEqual(readdirSync(parent), [name]);
    assert.ok(storage.hasCharge(path));
    await assert.rejects(storage.write(f.root, join(f.root, "probe"), "x", "additional", signal),
      { code: "artifact_storage_limit" });
  }
  const newerTicket = join(parent, name.replace(/\.cleanup$/, "." + nonce + ".cleanup.deletion-confirmed"));
  renameSync(ticket, newerTicket);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.ok(storage.hasCharge(path));
  renameSync(newerTicket, ticket);
  renameSync(ticket, confirmed); // explicit disposition of this exact legacy ticket
  const otherLink = join(f.root, "other-owner");
  linkSync(confirmed, otherLink);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.ok(existsSync(confirmed));
  assert.ok(storage.hasCharge(path));
  rmSync(otherLink);
  mkdirSync(path);
  writeFileSync(join(path, "keep"), "replacement");
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.ok(existsSync(confirmed));
  assert.ok(storage.hasCharge(path));
  assert.equal(readFileSync(join(path, "keep"), "utf8"), "replacement");
  renameSync(path, join(f.root, "saved-replacement"));
  const competing = ticket + ".removing";
  mkdirSync(competing);
  assert.equal(lstatSync(confirmed).nlink, 1);
  const { deleted } = await f.service.reconcile();
  assert.equal(deleted, 0);
  assert.ok(existsSync(confirmed));
  assert.ok(existsSync(competing));
  assert.ok(storage.hasCharge(path));
  rmSync(competing, { recursive: true });
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.deepEqual(readdirSync(parent), []);
  assert.equal(storage.hasCharge(path), false);
  await f.service.discard(await f.prepare());
});

test("replay retains an ownerless withdrawn directory with surviving payload", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "original bytes");
  const candidate = interruptedCapture(f);
  const path = realpathSync(join(f.root, "pending", candidate.id));
  const captured = withdrawnDirectory(path);
  const ticket = captured.replace(/\.removing$/, ".binding");
  linkSync(join(path, "owner.json"), ticket);
  renameSync(path, captured);
  rmSync(join(captured, "owner.json"));
  const payload = join(captured, "artifact", "manifest.json");
  const before = readFileSync(payload);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.deepEqual(readFileSync(payload), before);
  assert.ok(storage.hasCharge(path));
  assert.deepEqual(readdirSync(dirname(path)).sort(), [basename(captured), basename(ticket)].sort());
  linkSync(ticket, join(captured, "owner.json"));
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(storage.hasCharge(path), false);
});

test("fresh replay deletes a verified empty ownerless withdrawn directory and releases its charge once", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const candidate = interruptedCapture(f);
  const path = realpathSync(join(f.root, "pending", candidate.id));
  const captured = withdrawnDirectory(path);
  const ticket = captured.replace(/\.removing$/, ".binding");
  linkSync(join(path, "owner.json"), ticket);
  renameSync(path, captured);
  for (const name of readdirSync(captured)) rmSync(join(captured, name), { recursive: true });
  assert.deepEqual(readdirSync(captured), []);
  const release = storage.release.bind(storage);
  const releases = t.mock.method(storage, "release", (allocation: string) => {
    assert.equal(allocation, path);
    assert.ok(storage.hasCharge(path));
    assert.equal(existsSync(captured), false);
    assert.equal(existsSync(ticket), false);
    release(allocation);
  });
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(readdirSync(dirname(path)), []);
  assert.equal(storage.hasCharge(path), false);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(releases.mock.callCount(), 1);
});

test("fresh replay preserves an unissued nested receipt at the owner-unlink boundary", async t => {
  const storage = new RepositoryArtifactStorage(128_000, 160_000);
  const f = fixture(t, "sha1", storage);
  const { id } = interruptedCapture(f);
  const path = realpathSync(join(f.root, "pending", id));
  const captured = withdrawnDirectory(path), ticket = captured.replace(/\.removing$/, ".binding");
  linkSync(join(path, "owner.json"), ticket);
  renameSync(path, captured);
  for (const name of readdirSync(captured)) rmSync(join(captured, name), { recursive: true });
  // The kernel has unlinked the owner, but cleanup has never issued a receipt.
  const receipt = join(captured, ".receipt");
  mkdirSync(receipt);
  const ino = lstatSync(receipt, { bigint: true }).ino;
  const releases = t.mock.method(storage, "release");
  for (let pass = 0; pass < 2; pass++) {
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    assert.ok(existsSync(boundWithdrawalTicket(captured)));
    assert.equal(lstatSync(receipt, { bigint: true }).ino, ino);
    assert.deepEqual(readdirSync(receipt), []);
    assert.ok(storage.hasCharge(path));
    assert.equal(releases.mock.callCount(), 0);
  }
  const saved = join(f.root, "unrelated-receipt");
  renameSync(receipt, saved);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(lstatSync(saved, { bigint: true }).ino, ino);
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
});

test("legacy cleanup tickets and tickets with a different nonce cannot remove payloads", async t => {
  const f = fixture(t);
  for (const legacy of [true, false]) {
    const candidate = interruptedCapture(f);
    const parent = realpathSync(join(f.root, "pending"));
    const pending = join(parent, candidate.id);
    const stat = lstatSync(pending, { bigint: true });
    const suffix = legacy ? ".cleanup" : "." + randomUUID() + ".cleanup";
    const ticket = join(parent, candidate.id + "." + stat.dev + "." + stat.ino + suffix);
    const fs = (await import("node:fs/promises")).default;
    if (legacy) {
      const owner = join(pending, "owner.json");
      const { id, nonce, kind, createdAt } = JSON.parse(readFileSync(owner, "utf8"));
      writeFileSync(owner, JSON.stringify({ id, nonce, kind, createdAt }));
      assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
      assert.ok(existsSync(join(pending, "artifact", "manifest.json")));
    }
    await fs.link(join(pending, "owner.json"), ticket);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    const surviving = legacy ? ticket + ".removing" : pending;
    assert.ok(existsSync(join(surviving, "artifact", "manifest.json")));
    assert.ok(existsSync(join(surviving, "owner.json")));
    assert.ok(existsSync(legacy ? ticket + ".binding" : ticket));
    if (legacy) {
      // A legacy ticket still finishes its original, payload-free removal.
      rmSync(join(surviving, "artifact"), { recursive: true });
      rmSync(join(surviving, "wrapper"), { recursive: true });
    } else {
      rmSync(ticket);
    }
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  }
});

for (const moved of ["lease directory", "leases namespace"] as const) {
  test(`local release retains the charge when the ${moved} moves before ticket creation`, async t => {
    const storage = new RepositoryArtifactStorage(128_000, 160_000);
    const f = fixture(t, "sha1", storage);
    f.write("file", randomBytes(96_000));
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    f.activate(snapshot);
    const lease = await f.service.materialize(f.request(snapshot), signal);
    const path = lease.objectDirectory;
    const { id, nonce } = JSON.parse(readFileSync(join(path, "owner.json"), "utf8"));
    const release = () => f.service.releaseLocalLease(id, nonce);
    const namespace = dirname(path);
    const source = moved === "lease directory" ? path : namespace;
    const aside = join(f.root, "moved-lease");
    assert.deepEqual(readdirSync(namespace), [id]);
    assert.ok(storage.hasCharge(path));
    renameSync(source, aside);

    const error = await release().then(() => null, reason => reason);
    assert.ok(storage.hasCharge(path), "the missing lease must remain charged while its objects survive");
    assert.equal(error?.code, "artifact_unavailable");
    assert.ok(readdirSync(join(aside, relative(source, path), "objects")).length > 0);
    await assert.rejects(release(), { code: "artifact_unavailable" });
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });

    renameSync(aside, source);
    await release();
    assert.equal(existsSync(path), false);
    assert.equal(storage.hasCharge(path), false);
    await release(); // an already completed release is idempotent
    await f.service.discard(await f.prepare());
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  });
}

for (const writer of ["current process", "previous process"] as const) {
  test(`local release preserves an unticketed lease replacement with the authentic marker from the ${writer}`, async t => {
    const storage = new RepositoryArtifactStorage(128_000, 160_000);
    const f = fixture(t, "sha1", storage);
    f.write("file", randomBytes(96_000));
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    f.activate(snapshot);
    const request = f.request(snapshot);
    const path = writer === "current process" ? (await f.service.materialize(request, signal)).objectDirectory :
      execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
        import { WorkflowStore } from "./src/server/workflows/store.ts";
        import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
        const [root, json] = process.argv.slice(1), request = JSON.parse(json);
        const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
        service.setActiveRequestLookup(() => request);
        console.log((await service.materialize(request, new AbortController().signal)).objectDirectory);
      `, f.root, JSON.stringify(request)], { encoding: "utf8" }).trimEnd().split("\n").at(-1)!;
    const owner = join(path, "owner.json");
    const { id, nonce } = JSON.parse(readFileSync(owner, "utf8"));
    const release = () => f.service.releaseLocalLease(id, nonce);
    const original = join(f.root, "moved-lease");
    renameSync(path, original);
    mkdirSync(path);
    linkSync(join(original, "owner.json"), owner);
    writeFileSync(join(path, "keep"), "replacement bytes");
    const replacement = lstatSync(path, { bigint: true });
    assert.deepEqual(readdirSync(dirname(path)), [id]);
    assert.equal(lstatSync(owner, { bigint: true }).ino, lstatSync(join(original, "owner.json"), { bigint: true }).ino);

    await assert.rejects(release(), { code: "artifact_unavailable" });
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    await assert.rejects(release(), { code: "artifact_unavailable" });
    assert.deepEqual(readdirSync(dirname(path)), [id]);
    // A stale ticket must not let supervisor reconciliation measure the empty
    // replacement as the cost of the original lease.
    const wrongTicket = join(dirname(path), [id, replacement.dev, replacement.ino, nonce, "cleanup"].join("."));
    linkSync(owner, wrongTicket);
    await assert.rejects(release(), { code: "artifact_unavailable" });
    const workloadId = persistSupervisorLease(f, id, nonce);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
    assert.ok(existsSync(wrongTicket));
    rmSync(wrongTicket);
    assert.equal(lstatSync(path, { bigint: true }).ino, replacement.ino);
    assert.equal(readFileSync(join(path, "keep"), "utf8"), "replacement bytes");
    assert.ok(readdirSync(join(original, "objects")).length > 0);
    assert.ok(storage.hasCharge(path));
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });

    renameSync(path, join(f.root, "preserved-replacement"));
    renameSync(original, path);
    await release();
    f.store.confirmLocalRepositoryCleanup(workloadId);
    assert.equal(existsSync(path), false);
    assert.equal(storage.hasCharge(path), false);
    assert.equal(readFileSync(join(f.root, "preserved-replacement", "keep"), "utf8"), "replacement bytes");
    await f.service.discard(await f.prepare());
    await f.service.release(snapshot.submissionId);
    await f.service.reconcile();
  });
}

function persistSupervisorWorkload(f: ReturnType<typeof fixture>) {
  const workloadId = randomUUID(), attemptId = randomUUID();
  const submissionId = f.submission();
  f.store.insertAttempt({ id: attemptId, submissionId, nodeId: "review", attempt: 1, state: "running",
    persona: null, inputFingerprint: "fixture", now: 1 });
  f.store.insertLlmCall({ id: workloadId, runId: submissionId, submissionId, nodeAttemptId: attemptId,
    purpose: "persona_review", runner: "codex", model: "fixture", attempt: 1, state: "running", startedAt: 1,
    finishedAt: null, durationMs: null, inputBytes: 0, outputBytes: 0, costUsd: null, errorCode: null });
  f.db.prepare("INSERT INTO workflow_repository_workloads(id, attempt_id, digest, state, deadline) VALUES(?,?,?,'cancellation_pending',?)")
    .run(workloadId, attemptId, "0".repeat(64), Date.now() + 30_000);
  return workloadId;
}

function persistSupervisorLease(f: ReturnType<typeof fixture>, id: string, nonce: string) {
  const workloadId = persistSupervisorWorkload(f);
  f.db.prepare("INSERT INTO workflow_repository_local_owners(workload_id, lease_id, lease_nonce) VALUES(?,?,?)")
    .run(workloadId, id, nonce);
  return workloadId;
}

function supervisorLease(f: ReturnType<typeof fixture>) {
  const id = randomUUID(), nonce = randomUUID();
  const workloadId = persistSupervisorLease(f, id, nonce);
  const path = join(realpathSync(dirname(f.root)), basename(f.root), "leases", id);
  mkdirSync(join(path, "objects"), { recursive: true });
  const original = lstatSync(path, { bigint: true });
  writeFileSync(join(path, "owner.json"), JSON.stringify({ id, nonce, kind: "leases", createdAt: Date.now(),
    directory: { dev: String(original.dev), ino: String(original.ino) } }));
  writeFileSync(join(path, "objects", "blob"), "original payload");
  return { id, nonce, workloadId, path };
}

test("supervisor closure waits for deletion while unrelated publication can finish", { timeout: 15_000 }, async t => {
  const storage = new RepositoryArtifactStorage(), f = fixture(t, "sha1", storage);
  const candidate = await f.prepare();
  const { id, nonce, path, workloadId } = supervisorLease(f);
  const captured = withdrawnDirectory(path);
  const entered = deferred(), resume = deferred();
  const fs = (await import("node:fs/promises")).default, read = fs.readdir;
  t.mock.method(fs, "readdir", async (...args: Parameters<typeof read>) => {
    if (args[0] === captured) { entered.resolve(); await resume.promise; }
    return read(...args);
  });
  const release = f.service.releaseLocalLease(id, nonce);
  try {
    await Promise.race([entered.promise, release.then(() => assert.fail("lease closed before removing its payload"))]);
    const row = f.store.repositoryLocalOwner(workloadId)!;
    assert.equal(row.lease_cleanup_claimed, 1);
    assert.equal(row.lease_deleted, 0);
    assert.ok(storage.hasCharge(path));
    assert.ok(existsSync(join(captured, "objects", "blob")));
    assert.ok(readdirSync(dirname(path)).some(name => name.startsWith(id + ".") && name.endsWith(".withdrawn")));
    const other = await f.service.promote(candidate, f.submission());
    f.activate(other);
    assert.equal((await f.service.verify(other, signal)).digest, other.digest);
    assert.equal(f.store.repositoryLocalOwner(workloadId)!.lease_deleted, 0);
  } finally { resume.resolve(); await release; }
  assert.equal(f.store.repositoryLocalOwner(workloadId)!.lease_deleted, 1);
  assert.equal(storage.hasCharge(path), false);
  assert.deepEqual(readdirSync(dirname(path)), []);
  f.store.confirmLocalRepositoryCleanup(workloadId);
});

test("fresh supervisor release retains a missing unticketed lease and recognizes confirmed deletion", async t => {
  const { LocalRepositoryWorkloadOwnership } = await import("../src/server/workflows/persona-workload/local-ownership.ts");
  const storage = new RepositoryArtifactStorage(128_000, 160_000);
  const f = fixture(t, "sha1", storage);
  const { workloadId, path } = supervisorLease(f);
  const saved = join(f.root, "saved-lease");
  renameSync(path, saved);
  const release = t.mock.method(storage, "release");
  const supervisor = new LocalRepositoryWorkloadOwnership(f.store, () => false);
  const close = () => supervisor.confirmClosed(workloadId, f.service);
  // Startup must see the supervisor row even when no filesystem name remains.
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { RepositoryArtifactStorage } from "./src/server/workflows/repository-artifact/storage.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    const [root, path] = process.argv.slice(1);
    const storage = new RepositoryArtifactStorage();
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root, storage);
    assert.deepEqual(await service.reconcile(), { deleted: 0, orphans: 1 });
    assert.ok(storage.hasCharge(path));
  `, f.root, path]);
  assert.equal(storage.hasCharge(path), false);
  await assert.rejects(close(), { code: "artifact_unavailable" });
  assert.ok(storage.hasCharge(path));
  assert.ok(f.store.repositoryLocalOwner(workloadId));
  assert.equal(readFileSync(join(saved, "objects", "blob"), "utf8"), "original payload");
  await assert.rejects(storage.write(f.root, join(f.root, "probe"), "x", "additional", signal),
    { code: "artifact_storage_limit" });
  assert.equal(release.mock.callCount(), 0);
  renameSync(saved, path);
  const fs = (await import("node:fs/promises")).default;
  const unlink = fs.unlink.bind(fs);
  let witnessed = false;
  t.mock.method(fs, "unlink", async (file: Parameters<typeof unlink>[0]) => {
    if (typeof file === "string" && file.startsWith(path + ".") && file.endsWith(".retired")) {
      assert.equal(f.store.repositoryLocalOwner(workloadId)?.lease_deleted, 1);
      assert.ok(storage.hasCharge(path));
      witnessed = true;
    }
    return unlink(file);
  });
  await close();
  assert.ok(witnessed, "supervisor confirmation precedes retirement of the last filesystem proof");
  await close();
  assert.equal(existsSync(path), false);
  assert.equal(storage.hasCharge(path), false);
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [[path]]);
  // The supervisor owner still exists when another daemon retries the same closure.
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { RepositoryArtifactStorage } from "./src/server/workflows/repository-artifact/storage.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    import { LocalRepositoryWorkloadOwnership } from "./src/server/workflows/persona-workload/local-ownership.ts";
    const [root, workload, path] = process.argv.slice(1);
    const store = new WorkflowStore(), storage = new RepositoryArtifactStorage();
    const service = WorkflowRepositoryArtifactService.forRoot(store, root, storage);
    storage.release = () => assert.fail("confirmed deletion was charged again");
    await new LocalRepositoryWorkloadOwnership(store, () => false).confirmClosed(workload, service);
    assert.deepEqual(await service.reconcile(), { deleted: 0, orphans: 0 });
    assert.equal(storage.hasCharge(path), false);
  `, f.root, workloadId, path]);
  f.store.confirmLocalRepositoryCleanup(workloadId);
});

for (const ticketState of ["a new lease", "an inherited ticket"] as const) {
  test(`provider launch and supervisor cleanup exclude each other with ${ticketState}`, async t => {
    const { LocalRepositoryWorkloadOwnership } = await import("../src/server/workflows/persona-workload/local-ownership.ts");
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    const { workloadId, path, id, nonce } = supervisorLease(f);
    t.after(() => f.store.confirmLocalRepositoryCleanup(workloadId));
    const launched = join(f.root, "launched"), finished = join(f.root, "finish-provider");
    const worker = join(f.root, "fixture-provider.mjs");
    writeFileSync(worker, `
      import { existsSync, writeFileSync } from "node:fs";
      import { setTimeout } from "node:timers/promises";
      writeFileSync("launched", "started");
      while (!existsSync("finish-provider")) await setTimeout(10);
      console.log(JSON.stringify({ status: "failed", code: "invalid_verdict" }));
    `);
    let authorizations = 0;
    const supervisor = new LocalRepositoryWorkloadOwnership(f.store, () => { authorizations++; return true; });
    const request: PersonaWorkloadRequest = {
      version: 1, workloadId, attemptId: randomUUID(), submissionId: randomUUID(), idempotencyKey: randomUUID(),
      accounting: { callId: workloadId, runId: randomUUID(), purpose: "inspector_review", attempt: 1 },
      execution: { provider: "codex", model: "fixture" }, prompt: "", images: [],
      artifact: { locator: "fixture", digest: "0".repeat(64) }, policy: { version: 1, operations: [...REPOSITORY_OPERATION_IDS] },
      budgets: REPOSITORY_DEFAULT_BUDGETS, deadline: Date.now() + 30_000, cancellationGeneration: 0,
      requiredCapability: "repository_evidence_v1",
    };
    const launch = () => supervisor.runProvider({ request, binary: process.execPath, cwd: f.root,
      env: {}, signal, mcp: { command: process.execPath, args: [], env: {} } }, { command: process.execPath, env: {} }, worker);

    const provider = launch();
    try {
      await Promise.race([provider.then(() => assert.fail("provider exited before cleanup ran")),
        waitForWorkerObservation(() => existsSync(launched), 5_000).then(observed => assert.ok(observed))]);
      assert.ok(f.store.repositoryLocalOwner(workloadId)?.group_pid);
      await assert.rejects(f.service.releaseLocalLease(id, nonce), { code: "artifact_unavailable" });
      assert.deepEqual(readdirSync(dirname(path)), [id]);
      assert.equal(readFileSync(join(path, "objects", "blob"), "utf8"), "original payload");
    } finally {
      writeFileSync(finished, "");
      await provider;
    }
    rmSync(launched);
    const fs = (await import("node:fs/promises")).default;
    const ticket = withdrawnDirectory(path).replace(/\.removing$/, "");
    async function tryLaunchDuringCleanup() {
      await assert.rejects(launch(), /Repository provider worker did not finish/);
      assert.equal(authorizations, 2, "both launches reached the supervisor gate");
      assert.equal(existsSync(launched), false);
      throw Object.assign(new Error("interrupted before withdrawal"), { code: "EIO" });
    }
    if (ticketState === "an inherited ticket") {
      linkSync(join(path, "owner.json"), ticket);
      const open = fs.open.bind(fs);
      t.mock.method(fs, "open", (...args: Parameters<typeof open>) =>
        args[0] === path ? tryLaunchDuringCleanup() : open(...args));
    } else {
      const link = fs.link.bind(fs);
      t.mock.method(fs, "link", (...args: Parameters<typeof link>) =>
        args[0] === join(path, "owner.json") ? tryLaunchDuringCleanup() : link(...args));
    }
    await assert.rejects(f.service.releaseLocalLease(id, nonce), { code: "EIO" });
    assert.equal(f.store.repositoryLocalOwner(workloadId)?.group_pid, null);
    assert.ok(existsSync(path));
    assert.equal(existsSync(ticket), ticketState === "an inherited ticket");

    // A new daemon resumes the durable claim and completes deletion once.
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { WorkflowStore } from "./src/server/workflows/store.ts";
      import { RepositoryArtifactStorage } from "./src/server/workflows/repository-artifact/storage.ts";
      import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
      const [root, workload, path] = process.argv.slice(1);
      const store = new WorkflowStore(), storage = new RepositoryArtifactStorage();
      const service = WorkflowRepositoryArtifactService.forRoot(store, root, storage);
      assert.equal(store.repositoryLocalOwner(workload).lease_cleanup_claimed, 1);
      assert.deepEqual(await service.reconcile(), { deleted: 1, orphans: 0 });
      assert.deepEqual(await service.reconcile(), { deleted: 0, orphans: 0 });
      assert.equal(store.repositoryLocalOwner(workload).lease_deleted, 1);
      assert.equal(storage.hasCharge(path), false);
    `, f.root, workloadId, path]);
    assert.deepEqual(readdirSync(dirname(path)), []);
  });
}

async function runFixtureProvider(t: TestContext, body: string, env: Record<string, string> = {},
  runtimeEnv: Record<string, string> = {}) {
  const { LocalRepositoryWorkloadOwnership } = await import("../src/server/workflows/persona-workload/local-ownership.ts");
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const { workloadId } = supervisorLease(f);
  t.after(() => f.store.confirmLocalRepositoryCleanup(workloadId));
  const worker = join(f.root, "fixture-provider.mjs");
  writeFileSync(worker, body);
  const request: PersonaWorkloadRequest = {
    version: 1, workloadId, attemptId: randomUUID(), submissionId: randomUUID(), idempotencyKey: randomUUID(),
    accounting: { callId: workloadId, runId: randomUUID(), purpose: "inspector_review", attempt: 1 },
    execution: { provider: "claude", model: "fixture" }, prompt: "", images: [],
    artifact: { locator: "fixture", digest: "0".repeat(64) }, policy: { version: 1, operations: [...REPOSITORY_OPERATION_IDS] },
    budgets: REPOSITORY_DEFAULT_BUDGETS, deadline: Date.now() + 30_000, cancellationGeneration: 0,
    requiredCapability: "repository_evidence_v1",
  };
  const supervisor = new LocalRepositoryWorkloadOwnership(f.store, () => true);
  const error = await supervisor.runProvider({ request, binary: process.execPath, cwd: f.root,
    env: { PATH: "/usr/bin:/bin", HOME: f.root, ...env },
    signal: new AbortController().signal, mcp: { command: process.execPath, args: [], env: {} } }, { command: process.execPath, env: runtimeEnv }, worker)
    .then(() => assert.fail("a failing worker must not return a verdict"), (e: Error) => e);
  assert.equal(f.store.repositoryLocalOwner(workloadId)?.group_pid, null, "the exited worker's group was confirmed empty");
  return error;
}

test("a provider worker that fails before replying reports its own error line with credentials redacted", async t => {
  const secret = "sk-fixture-" + randomUUID();
  // The shape a version-manager shim prints when it starts without the operator's HOME.
  const error = await runFixtureProvider(t, `
    process.stderr.write("mise ERROR node is not a valid shim (token " + process.env.ANTHROPIC_API_KEY + ")\\n");
    process.stderr.write("mise ERROR Run with --verbose for more information\\n");
    process.exit(1);
  `, { ANTHROPIC_API_KEY: secret });
  assert.equal(error.message,
    "Repository provider worker exited with code 1 before returning a result: mise ERROR node is not a valid shim (token [redacted])");
  assert.equal(error.message.includes(secret), false);
});

test("a stderr tail cut inside a credential never reports the credential's surviving suffix", async t => {
  const secret = "sk-" + "s".repeat(97) + "TAILOFSECRET" + "t".repeat(88);
  // 100 bytes, then the secret, then one line long enough that the 8 KiB ring cuts mid-secret.
  const error = await runFixtureProvider(t, `
    const secret = process.env.ANTHROPIC_API_KEY;
    process.stderr.write("x".repeat(100) + secret + "\\n" + "y".repeat(${8 * 1024 - 101}));
    process.exit(1);
  `, { ANTHROPIC_API_KEY: secret });
  assert.match(error.message, /^Repository provider worker exited with code 1 before returning a result: y+…$/);
  assert.equal(error.message.includes("TAILOFSECRET"), false);
});

test("the runtime's run-as-Node variable reaches the provider worker through the check supervisor", async t => {
  // The supervisor strips ELECTRON_RUN_AS_NODE from what it starts. Without it the bundled
  // Electron helper starts as an application, so the worker reports only when the variable arrived.
  const error = await runFixtureProvider(t, `
    if (process.env.ELECTRON_RUN_AS_NODE !== "1") { process.stderr.write("ERROR started without ELECTRON_RUN_AS_NODE\\n"); process.exit(1); }
    process.stdout.write(JSON.stringify({ status: "failed", code: "provider_unavailable", diagnostic: "worker ran as Node.js" }));
  `, { ELECTRON_RUN_AS_NODE: "1" }, { ELECTRON_RUN_AS_NODE: "1" });
  assert.equal(error.message, "worker ran as Node.js");
});

for (const [label, reply, cause] of [
  ["malformed JSON", '{"status":"completed",', "the reply is not JSON"],
  ["JSON outside the result schema", '{"status":"finished","verdict":"pass"}',
    "the reply does not match the worker result contract at status (invalid_union)"],
] as const) {
  test(`a provider worker that exits 0 with ${label} reports an unreadable result and why`, async t => {
    const error = await runFixtureProvider(t, `process.stdout.write(${JSON.stringify(reply)});`);
    assert.equal(error.message, `Repository provider worker returned an unreadable result: ${cause}`);
  });
}

test("fresh supervisor replay retires a surviving ticket for a lease already recorded deleted", async t => {
  const { LocalRepositoryWorkloadOwnership } = await import("../src/server/workflows/persona-workload/local-ownership.ts");
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const { workloadId, id, nonce, path } = supervisorLease(f);
  t.after(() => f.store.confirmLocalRepositoryCleanup(workloadId));
  assert.throws(() => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import fs from "node:fs/promises";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    const [root, id, nonce, path] = process.argv.slice(1);
    const unlink = fs.unlink;
    fs.unlink = file => {
      if (file.startsWith(path + ".") && file.endsWith(".retired")) process.exit(71);
      return unlink(file);
    };
    await WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root).releaseLocalLease(id, nonce);
  `, f.root, id, nonce, path]), { status: 71 });
  assert.equal(f.store.repositoryLocalOwner(workloadId)?.lease_deleted, 1);
  assert.equal(existsSync(path), false);
  const tickets = readdirSync(dirname(path));
  assert.equal(tickets.length, 1);
  assert.ok(tickets[0]!.endsWith(".retired"));
  const marker = JSON.parse(readFileSync(join(dirname(path), tickets[0]!), "utf8"));
  assert.equal(marker.id, id);
  assert.equal(marker.nonce, nonce);
  const reserve = t.mock.method(storage, "reserveForReplay");
  const unmeasured = t.mock.method(storage, "reserveUnmeasured");
  const release = t.mock.method(storage, "release");
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(readdirSync(dirname(path)), []);
  const supervisor = new LocalRepositoryWorkloadOwnership(f.store, () => false);
  await supervisor.confirmClosed(workloadId, f.service);
  await supervisor.confirmClosed(workloadId, f.service);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(storage.hasCharge(path), false);
  for (const call of [reserve, unmeasured, release]) assert.equal(call.mock.callCount(), 0);
});

test("opening a pre-upgrade supervisor database preserves its outstanding reader lease", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const f = fixture(t);
  const id = randomUUID(), nonce = randomUUID(), workload = persistSupervisorWorkload(f);
  const home = join(dirname(f.root), "pre-upgrade");
  mkdirSync(home);
  const database = join(home, "harness.db");
  f.db.prepare("VACUUM INTO ?").run(database);
  const old = new DatabaseSync(database);
  try {
    old.exec(`PRAGMA user_version=96;
      ALTER TABLE workflow_repository_local_owners DROP COLUMN lease_cleanup_claimed;
      ALTER TABLE workflow_repository_local_owners DROP COLUMN lease_deleted;`);
    old.prepare("INSERT INTO workflow_repository_local_owners(workload_id, lease_id, lease_nonce) VALUES(?,?,?)")
      .run(workload, id, nonce);
  } finally { old.close(); }
  const output = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { openDb } from "./src/server/db.ts";
    import { RepositoryOwnership } from "./src/server/workflows/repository-artifact/ownership.ts";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    openDb();
    const store = new WorkflowStore();
    const row = store.repositoryLocalOwner(process.argv[1]);
    console.log(JSON.stringify([row.lease_id, row.lease_nonce, row.lease_cleanup_claimed, row.lease_deleted,
      new RepositoryOwnership(store).outstandingLocalLeases().includes(row.lease_id)]));
  `, workload], { encoding: "utf8", env: { ...process.env, MISSION_HOME: home } });
  assert.deepEqual(JSON.parse(output.trim()), [id, nonce, 0, 0, true]);
});

test("supervisor release after upgrade verifies an unticketed legacy lease before freeing its charge", async t => {
  const { LocalRepositoryWorkloadOwnership } = await import("../src/server/workflows/persona-workload/local-ownership.ts");
  const storage = new RepositoryArtifactStorage(128_000, 160_000);
  const f = fixture(t, "sha1", storage);
  const id = randomUUID(), nonce = randomUUID();
  const workloadId = persistSupervisorLease(f, id, nonce);
  mkdirSync(join(f.root, "leases", id, "objects"), { recursive: true });
  const path = realpathSync(join(f.root, "leases", id));
  const owner = join(path, "owner.json");
  writeFileSync(owner, JSON.stringify({ id, nonce, kind: "leases", createdAt: Date.now() }), { mode: 0o600 });
  writeFileSync(join(path, "objects", "blob"), "original");
  const original = lstatSync(path, { bigint: true });
  const proof = [path, original.dev, original.ino, nonce, "cleanup.recover"].join(".");
  const supervisor = new LocalRepositoryWorkloadOwnership(f.store, () => false);
  const release = () => supervisor.confirmClosed(workloadId, f.service);

  await assert.rejects(release(), { code: "artifact_unavailable" });
  assert.ok(storage.hasCharge(path));
  assert.equal(readFileSync(join(path, "objects", "blob"), "utf8"), "original");
  assert.ok(f.store.repositoryLocalOwner(workloadId));
  await assert.rejects(storage.write(f.root, join(f.root, "probe"), "x", "additional", signal),
    { code: "artifact_storage_limit" });
  linkSync(owner, proof);
  // An owned lease waits for the supervisor even when maintenance can verify its proof.
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.ok(existsSync(proof));
  await assert.rejects(f.service.releaseLocalLease(id, randomUUID()), { code: "artifact_unavailable" });
  const moved = join(f.root, "original-lease");
  renameSync(path, moved);
  mkdirSync(path);
  linkSync(proof, owner);
  await assert.rejects(release(), { code: "artifact_unavailable" });
  assert.deepEqual(readdirSync(path), ["owner.json"]);
  assert.equal(readFileSync(join(moved, "objects", "blob"), "utf8"), "original");
  assert.ok(storage.hasCharge(path));
  await assert.rejects(storage.write(f.root, join(f.root, "probe"), "x", "additional", signal),
    { code: "artifact_storage_limit" });
  renameSync(path, join(f.root, "saved-replacement"));
  renameSync(moved, path);
  await release();
  f.store.confirmLocalRepositoryCleanup(workloadId);
  assert.equal(f.store.repositoryLocalOwner(workloadId), undefined);
  assert.deepEqual(readdirSync(dirname(path)), []);
  assert.equal(storage.hasCharge(path), false);
  assert.ok(existsSync(join(f.root, "saved-replacement", "owner.json")));
  await f.service.discard(await f.prepare());
});

function interruptedReceipt(f: ReturnType<typeof fixture>, phase: "journal-bound" | "inventory-sealed" | "payload-collected" | "issued" | "prepared" | "confirmed" | "before-deletion" | "after-deletion" | "after-journal-deletion" | "before-issued-unlink" | "after-issued-unlink") {
  issueInterruptedCleanup(f);
  assert.throws(() => execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { mkdirSync, rmdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    import { cleanupBinding } from "./src/server/workflows/repository-artifact/cleanup-native.ts";
    const [root, checkout, phase] = process.argv.slice(1);
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);

    const binding = cleanupBinding(), finish = binding.finalizeCleanupReceipt;
    if (phase === "journal-bound") {
      const bind = binding.bindCleanupJournal;
      binding.bindCleanupJournal = async (...args) => { await bind(...args); process.exit(71); };
    }
    if (phase === "inventory-sealed") {
      const seal = binding.sealCleanupInventory;
      binding.sealCleanupInventory = async (...args) => { await seal(...args); process.exit(71); };
    }
    if (phase === "payload-collected") binding.prepareCleanupReceipt = async () => process.exit(71);
    if (phase === "issued") {
      const prepare = binding.prepareCleanupReceipt;
      binding.prepareCleanupReceipt = async (...args) => { await prepare(...args); process.exit(71); };
    }
    binding.finalizeCleanupReceipt = async (...args) => {
      if (args[6] === phase) process.exit(71);
      if ((phase === "before-issued-unlink" || phase === "after-issued-unlink") && args[6] === "confirmed") {
        const vault = join(root, ".repository-cleanup", "entries", args[1] + ".removing.payload");
        const before = phase === "before-issued-unlink";
        const obstruction = vault + (before ? ".retiring" : ".stamp");
        mkdirSync(obstruction);
        try { await finish(...args); }
        catch (error) {
          if (error.code !== (before ? "ESTALE" : "EINVAL")) throw error;
          rmdirSync(obstruction);
          process.exit(71);
        }
        throw new Error("expected the journal retirement obstruction to stop the worker");
      }
      if (phase === "before-deletion" && args[6] === "prepared") {
        writeFileSync(join(args[0], args[1] + ".removing", "keep"), "original");
        try { await finish(...args); }
        catch (error) {
          if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
          process.exit(71);
        }
        throw new Error("expected the overwrite to refuse a nonempty original");
      }
      if ((phase === "after-deletion" && args[6] === "prepared") ||
          (phase === "after-journal-deletion" && args[6] === "confirmed")) {
        const next = phase === "after-deletion" ? "confirmed" : "retired";
        const destination = join(args[0], [args[1], args[4], args[5], next].join("."));
        mkdirSync(destination); // stop the ticket rename after the worker has completed deletion
        try { await finish(...args); }
        catch (error) { if (error.code !== "EEXIST") throw error; }
        rmdirSync(destination);
        process.exit(71);
      }
      return finish(...args);
    };
    await service.reconcile();
  `, f.root, f.checkout, phase]), { status: 71 });
  const parent = realpathSync(join(f.root, "pending"));
  const suffix = phase === "journal-bound" || phase === "inventory-sealed" ? ".binding" : phase === "issued" || phase === "payload-collected" ? ".withdrawn" : ["confirmed", "after-journal-deletion", "before-issued-unlink", "after-issued-unlink"].includes(phase) ? ".confirmed" : ".prepared";
  const ticket = readdirSync(parent).find(name => name.endsWith(suffix));
  assert.ok(ticket);
  const path = join(parent, ticket.split(".")[0]!);
  const target = ticket.replace(/\.cleanup\..+$/, ".cleanup.removing");
  const captured = join(parent, target);
  const work = join(f.root, ".repository-cleanup", "entries");
  return { parent, ticket, path, captured, installed: join(work, target), journal: join(work, target + ".payload") };
}

for (const state of ["before publication", "after publication"] as const) {
  test(`fresh replay preserves a replacement for an issued nested receipt ${state}`, async t => {
    const storage = new RepositoryArtifactStorage(128_000, 160_000);
    const f = fixture(t, "sha1", storage);
    const { parent, ticket, path, captured, journal } = interruptedReceipt(f, "issued");
    const nested = join(captured, ".receipt"), proof = join(parent, ticket);
    const saved = join(f.root, "genuine-receipt"), replacement = join(f.root, "saved-replacement");
    if (state === "before publication") {
      // Restore the durable state after exclusive issuance, before its no-replace rename.
      renameSync(nested, journal + ".mint.0");
      linkSync(proof, join(captured, "owner.json"));
    } else {
      renameSync(nested, saved);
    }
    mkdirSync(nested);
    const inode = lstatSync(nested, { bigint: true }).ino;
    const releases = t.mock.method(storage, "release");
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    assert.equal(lstatSync(nested, { bigint: true }).ino, inode);
    assert.deepEqual(readdirSync(nested), []);
    assert.ok(existsSync(proof));
    if (state === "before publication") assert.equal(lstatSync(join(captured, "owner.json")).ino, lstatSync(proof).ino);
    assert.ok(storage.hasCharge(path));
    assert.equal(releases.mock.callCount(), 0);
    renameSync(nested, replacement);
    if (state === "after publication") {
      assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
      assert.ok(storage.hasCharge(path));
      renameSync(saved, nested);
    }
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
    assert.equal(lstatSync(replacement, { bigint: true }).ino, inode);
    assert.deepEqual(readdirSync(dirname(journal)), []);
  });
}

test("fresh replay retries the armed overwrite only after recovering its original", async t => {
  const storage = new RepositoryArtifactStorage(128_000, 160_000);
  const f = fixture(t, "sha1", storage);
  const { parent, ticket, path, installed } = interruptedReceipt(f, "before-deletion");
  const work = dirname(installed);
  const seal = join(work, ticket.replace(/\.prepared$/, ".seal"));
  const authorization = join(work, ticket.replace(/\.prepared$/, ".armed"));
  assert.equal(lstatSync(seal).mode & 0o777, 0o600);
  assert.throws(() => lstatSync(join(seal, "source", "receipt")), { code: "EACCES" });
  assert.equal(lstatSync(authorization).ino, lstatSync(join(parent, ticket)).ino);
  const moved = join(f.root, "saved-original");
  renameSync(installed, moved);
  const releases = t.mock.method(storage, "release");
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.equal(lstatSync(seal).mode & 0o777, 0o600);
  assert.ok(existsSync(authorization));
  assert.ok(existsSync(join(parent, ticket)));
  assert.ok(storage.hasCharge(path));
  assert.equal(releases.mock.callCount(), 0);
  assert.equal(readFileSync(join(moved, "keep"), "utf8"), "original");
  rmSync(join(moved, "keep"));
  renameSync(moved, installed);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
  assert.deepEqual(readdirSync(work), []);
  assert.equal(storage.hasCharge(path), false);
});

test("capture, promotion and reader allocation require usable cleanup credentials", async t => {
  const f = fixture(t);
  const holder = await f.service.promote(await f.prepare(), f.submission());
  f.activate(holder);
  const candidate = await f.prepare(), submission = f.submission();
  const gate = join(f.root, ".repository-cleanup");
  const denial = process.platform === "darwin" ? undefined : t.mock.method(cleanup, "checkCleanupAccess", async () => {
    throw Object.assign(new Error("cleanup gate is searchable"), { code: "EACCES" });
  });
  if (!denial) execFileSync("/bin/chmod", ["+a", "everyone allow search", gate]);
  try {
    await assert.rejects(f.prepare(), { code: "artifact_unavailable" });
    await assert.rejects(f.service.promote(candidate, submission), { code: "artifact_unavailable" });
    await assert.rejects(f.service.materialize(f.request(holder), signal), { code: "artifact_unavailable" });
    assert.deepEqual(readdirSync(join(f.root, "pending")), [candidate.id]);
    assert.deepEqual(readdirSync(join(f.root, "leases")), []);
    assert.equal(existsSync(join(f.root, "pending", candidate.id, "promotion")), false);
  } finally {
    if (denial) denial.mock.restore();
    else execFileSync("/bin/chmod", ["-N", gate]);
  }
  const published = await f.service.promote(candidate, submission);
  await f.service.release(published.submissionId);
  await f.service.release(holder.submissionId);
  await f.service.reconcile();
});

test("cleanup checks whether the worker can traverse its 0600 gate", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const id = basename(issueInterruptedCleanup(f));
  const path = realpathSync(join(f.root, "pending", id));
  const captured = withdrawnDirectory(path);
  const original = lstatSync(path, { bigint: true }).ino;
  const payload = join("artifact", "manifest.json");
  const manifest = readFileSync(join(path, payload));
  const gate = join(f.root, ".repository-cleanup"), entries = join(gate, "entries");
  mkdirSync(entries, { recursive: true, mode: 0o700 });
  // On macOS a search ACL exercises the privileged lookup without elevating
  // the test process. On Linux the probe uses the runner's actual credentials.
  if (process.platform === "darwin") execFileSync("/bin/chmod", ["+a", "everyone allow search", gate]);
  const canTraverse = () => {
    chmodSync(gate, 0o600);
    try { return lstatSync(entries).isDirectory(); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
      return false;
    } finally { chmodSync(gate, 0o700); }
  };
  const bypass = canTraverse();
  if (process.platform === "darwin") assert.ok(bypass, "the fixture must permit search through mode 0600");
  const releases = t.mock.method(storage, "release");
  if (bypass) {
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
      assert.equal(lstatSync(captured, { bigint: true }).ino, original);
      assert.deepEqual(readFileSync(join(captured, payload)), manifest);
      assert.equal(lstatSync(captured.replace(/\.removing$/, ".binding")).ino, lstatSync(join(captured, "owner.json")).ino);
      assert.ok(storage.hasCharge(path));
      assert.equal(releases.mock.callCount(), 0);
    }
    t.diagnostic("Lookup through mode 0600 succeeded. Both cleanup attempts preserved the original, ticket and charge.");
    if (process.platform === "darwin") execFileSync("/bin/chmod", ["-N", gate]);
    if (canTraverse()) return;
  }
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(storage.hasCharge(path), false);
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
});

for (const phase of ["after-deletion", "confirmed"] as const) {
  test(`replay refuses a searchable receipt seal at ${phase}`, {
    skip: process.platform !== "darwin" || process.geteuid?.() === 0 ? "requires an unprivileged macOS search ACL fixture" : false,
  }, async t => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    const { parent, ticket, path, installed, journal } = interruptedReceipt(f, phase);
    const seal = join(dirname(journal), ticket.replace(/\.(prepared|confirmed)$/, ".seal"));
    const receipt = lstatSync(installed, { bigint: true }).ino, records = lstatSync(journal, { bigint: true }).ino;
    execFileSync("/bin/chmod", ["+a", "everyone allow search", seal]);
    assert.equal(lstatSync(seal).mode & 0o777, 0o600);
    assert.ok(lstatSync(join(seal, "source")).isDirectory());
    const releases = t.mock.method(storage, "release");
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    assert.ok(existsSync(join(parent, ticket)));
    assert.equal(lstatSync(journal, { bigint: true }).ino, records);
    assert.equal(lstatSync(installed, { bigint: true }).ino, receipt);
    assert.ok(storage.hasCharge(path));
    assert.equal(releases.mock.callCount(), 0);
    execFileSync("/bin/chmod", ["-N", seal]);
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
  });
}

test("fresh confirmed replay preserves a replacement payload journal until the original returns", async t => {
  const storage = new RepositoryArtifactStorage(128_000, 160_000);
  const f = fixture(t, "sha1", storage);
  const { parent, ticket, path, journal } = interruptedReceipt(f, "confirmed");
  const original = join(f.root, "original-journal"), replacement = join(f.root, "replacement-journal");
  const held = readdirSync(journal).find(name => name.startsWith("d"));
  assert.ok(held);
  renameSync(journal, original);
  mkdirSync(journal);
  const inode = lstatSync(journal, { bigint: true }).ino;
  const release = t.mock.method(storage, "release");
  for (const occupied of [true, false]) {
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    assert.ok(existsSync(join(parent, ticket)));
    assert.ok(existsSync(join(original, held)));
    assert.ok(storage.hasCharge(path));
    assert.equal(release.mock.callCount(), 0);
    if (occupied) {
      assert.equal(lstatSync(journal, { bigint: true }).ino, inode);
      renameSync(journal, replacement);
    }
  }
  renameSync(original, journal);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [[path]]);
  assert.equal(storage.hasCharge(path), false);
  assert.deepEqual(readdirSync(parent), []);
  assert.deepEqual(readdirSync(dirname(journal)), []);
  assert.equal(lstatSync(replacement, { bigint: true }).ino, inode);
});

for (const state of ["journal moved", "replacement in custody", "journal missing after reopen", "issued unlinked without disposition", "issued missing from nonempty journal", "held directory missing after custody", "held directory and inventory entry missing after custody"] as const) {
  test(`fresh confirmed replay across the custody move: ${state}`, async t => {
    const storage = new RepositoryArtifactStorage(128_000, 160_000);
    const f = fixture(t, "sha1", storage);
    const { parent, ticket, path, journal } = interruptedReceipt(f, "confirmed");
    const seal = join(dirname(journal), ticket.replace(/\.confirmed$/, ".seal"));
    const source = join(seal, "source"), inside = join(source, "journal");
    const saved = join(f.root, "original-journal"), replacement = join(f.root, "saved-replacement");
    const held = readdirSync(journal).find(name => name.startsWith("d"));
    assert.ok(held);
    const releases = t.mock.method(storage, "release");
    let replacementInode: bigint | undefined;
    chmodSync(seal, 0o700);
    renameSync(journal, inside);
    if (state === "journal missing after reopen") {
      renameSync(journal + ".identity", join(source, "journal.identity"));
      chmodSync(seal, 0o600);
      // A second process exits after making the seal searchable, before resealing.
      execFileSync(process.execPath, ["-e", "require('node:fs').chmodSync(process.argv[1], 0o700)", seal]);
      renameSync(inside, saved);
    } else if (state === "issued unlinked without disposition") {
      renameSync(journal + ".identity", join(source, "journal.identity"));
      mkdirSync(saved);
      for (const name of readdirSync(inside)) renameSync(join(inside, name), join(saved, name));
      chmodSync(seal, 0o600);
      assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
      assert.ok(existsSync(join(saved, held)));
      assert.ok(existsSync(join(parent, ticket)));
      assert.ok(storage.hasCharge(path));
      assert.equal(releases.mock.callCount(), 0);
      chmodSync(seal, 0o700);
      for (const name of readdirSync(saved)) renameSync(join(saved, name), join(inside, name));
      chmodSync(seal, 0o600);
    } else if (state === "held directory missing after custody" || state === "held directory and inventory entry missing after custody") {
      renameSync(journal + ".identity", join(source, "journal.identity"));
      const child = join(inside, held), inventory = join(inside, "i" + held.slice(1));
      const original = lstatSync(child, { bigint: true }).ino;
      const record = readlinkSync(inventory);
      const paired = state === "held directory and inventory entry missing after custody";
      if (paired) renameSync(inventory, saved + ".inventory");
      assert.ok(lstatSync(join(inside, "issued")).isSymbolicLink());
      renameSync(child, saved);
      chmodSync(seal, 0o600);
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
        assert.ok(existsSync(join(parent, ticket)));
        assert.ok(storage.hasCharge(path));
        assert.equal(releases.mock.callCount(), 0);
        assert.equal(lstatSync(saved, { bigint: true }).ino, original);
      }
      chmodSync(seal, 0o700);
      if (paired) renameSync(saved + ".inventory", inventory);
      assert.equal(readlinkSync(inventory), record);
      renameSync(saved, child);
      chmodSync(seal, 0o600);
    } else if (state === "issued missing from nonempty journal") {
      renameSync(journal + ".identity", join(source, "journal.identity"));
      const heldInode = lstatSync(join(inside, held), { bigint: true }).ino;
      const issued = join(inside, "issued"), savedIssued = join(f.root, "saved-issuance");
      renameSync(issued, savedIssued);
      chmodSync(seal, 0o600);
      assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
      assert.ok(existsSync(join(parent, ticket)));
      assert.ok(storage.hasCharge(path));
      assert.equal(releases.mock.callCount(), 0);
      chmodSync(seal, 0o700);
      assert.equal(lstatSync(join(inside, held), { bigint: true }).ino, heldInode);
      assert.ok(lstatSync(join(inside, "i" + held.slice(1))).isSymbolicLink());
      renameSync(savedIssued, issued);
      chmodSync(seal, 0o600);
    } else {
      assert.ok(lstatSync(journal + ".identity").isSymbolicLink());
      if (state === "replacement in custody") {
        renameSync(inside, saved);
        mkdirSync(inside);
        replacementInode = lstatSync(inside, { bigint: true }).ino;
      }
      chmodSync(seal, 0o600);
    }
    if (state === "replacement in custody" || state === "journal missing after reopen") {
      for (let retry = 0; retry < 2; retry++) {
        assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
        assert.ok(storage.hasCharge(path));
        assert.ok(existsSync(join(parent, ticket)));
        assert.ok(existsSync(join(saved, held)));
        assert.equal(releases.mock.callCount(), 0);
      }
      chmodSync(seal, 0o700);
      if (state === "replacement in custody") {
        assert.equal(lstatSync(inside, { bigint: true }).ino, replacementInode);
        assert.deepEqual(readdirSync(inside), []);
        renameSync(inside, replacement);
      }
      renameSync(saved, inside);
      chmodSync(seal, 0o600);
    }
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
    assert.equal(storage.hasCharge(path), false);
    assert.deepEqual(readdirSync(parent), []);
    assert.deepEqual(readdirSync(dirname(journal)), []);
    if (replacementInode !== undefined) assert.equal(lstatSync(replacement, { bigint: true }).ino, replacementInode);
  });
}

test("retry makes the journal drain durable before unlinking issuance", async t => {
  const storage = new RepositoryArtifactStorage(), f = fixture(t, "sha1", storage);
  const { parent, ticket, path, journal } = interruptedReceipt(f, "before-issued-unlink");
  const fault = join(dirname(journal), ".fail-retirement-sync");
  symlinkSync(basename(journal) + ".retiring", fault);
  const injected = t.mock.method(cleanup, "finalizeCleanupReceipt", cleanupWithSyscallFaults().finalizeCleanupReceipt);
  const releases = t.mock.method(storage, "release");
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.ok(lstatSync(join(journal + ".retiring", "issued")).isSymbolicLink());
  assert.ok(existsSync(join(parent, ticket)));
  assert.ok(storage.hasCharge(path));
  assert.equal(releases.mock.callCount(), 0);
  injected.mock.restore();
  rmSync(fault);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
});

for (const phase of ["before-issued-unlink", "after-issued-unlink"] as const) {
  test(`fresh replay recognizes durable drain after the native worker exits at ${phase}`, async t => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    const { parent, ticket, path, journal } = interruptedReceipt(f, phase);
    assert.ok(lstatSync(journal + ".drained").isSymbolicLink());
    if (phase === "before-issued-unlink") {
      const seal = join(dirname(journal), ticket.replace(/\.confirmed$/, ".seal"));
      chmodSync(seal, 0o700);
      const records = readdirSync(join(seal, "source", "journal"));
      assert.ok(records.includes("issued") && records.includes("observed"));
      assert.ok(records.some(name => name.startsWith("x")));
      assert.ok(records.every(name => name === "issued" || name === "observed" || name.startsWith("x") || name.startsWith("members.")));
      chmodSync(seal, 0o600);
    } else {
      assert.deepEqual(readdirSync(journal + ".retiring"), []);
    }
    const release = t.mock.method(storage, "release");
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.deepEqual(release.mock.calls.map(call => call.arguments), [[path]]);
    assert.equal(storage.hasCharge(path), false);
    assert.deepEqual(readdirSync(parent), []);
    assert.deepEqual(readdirSync(dirname(journal)), []);
  });
}

test("withdrawn replay requires its original journal after payload collection", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const { path, parent, ticket, journal, captured } = interruptedReceipt(f, "payload-collected");
  const saved = join(f.root, "saved-journal");
  const held = readdirSync(journal).find(name => name.startsWith("d"));
  assert.ok(held);
  const original = lstatSync(join(journal, held), { bigint: true }).ino;
  assert.deepEqual(readdirSync(captured), ["owner.json"]);
  const expectedTicket = boundWithdrawalTicket(captured);
  assert.equal(join(parent, ticket), expectedTicket);
  const issuance = readlinkSync(journal + ".identity");
  renameSync(journal, saved);
  renameSync(journal + ".identity", saved + ".identity");
  const releases = t.mock.method(storage, "release");
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    assert.ok(existsSync(join(parent, ticket)));
    assert.equal(lstatSync(join(saved, held), { bigint: true }).ino, original);
    assert.equal(existsSync(journal), false);
    assert.ok(storage.hasCharge(path));
    assert.equal(releases.mock.callCount(), 0);
  }
  // Even a consistent pair at the private names cannot substitute for the
  // journal independently pinned in the ownership ticket.
  mkdirSync(journal);
  const substitute = lstatSync(journal, { bigint: true });
  symlinkSync(issuance.replace(/[^/]+$/, substitute.dev + "." + substitute.ino), journal + ".identity");
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.equal(lstatSync(journal, { bigint: true }).ino, substitute.ino);
  assert.ok(existsSync(expectedTicket));
  assert.ok(storage.hasCharge(path));
  assert.equal(releases.mock.callCount(), 0);
  renameSync(journal, saved + ".substitute");
  rmSync(journal + ".identity");
  renameSync(saved, journal);
  renameSync(saved + ".identity", journal + ".identity");
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
  assert.equal(storage.hasCharge(path), false);
  assert.deepEqual(readdirSync(parent), []);
});

test("withdrawn replay requires the sealed inventory after payload collection", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const { parent, ticket, path, journal } = interruptedReceipt(f, "payload-collected");
  const journalInode = lstatSync(journal, { bigint: true }).ino;
  const issuance = readlinkSync(journal + ".identity");
  const saved = join(f.root, "saved-inventory");
  mkdirSync(saved);
  for (const name of readdirSync(journal)) renameSync(join(journal, name), join(saved, name));
  const held = readdirSync(saved).find(name => name.startsWith("d"));
  assert.ok(held);
  const heldInode = lstatSync(join(saved, held), { bigint: true }).ino;
  const release = t.mock.method(storage, "release");
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.deepEqual(readdirSync(journal), []);
  assert.equal(lstatSync(journal, { bigint: true }).ino, journalInode);
  assert.equal(readlinkSync(journal + ".identity"), issuance);
  assert.equal(lstatSync(join(saved, held), { bigint: true }).ino, heldInode);
  assert.ok(existsSync(join(parent, ticket)));
  assert.ok(storage.hasCharge(path));
  assert.equal(release.mock.callCount(), 0);
  for (const name of readdirSync(saved)) renameSync(join(saved, name), join(journal, name));
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [[path]]);
  assert.deepEqual(readdirSync(parent), []);
  assert.equal(storage.hasCharge(path), false);
});

test("fresh binding replay reuses the issued journal before the ticket rename", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const { parent, ticket, path, journal } = interruptedReceipt(f, "journal-bound");
  const original = lstatSync(journal, { bigint: true });
  const bind = cleanup.bindCleanupJournal;
  const rebound = t.mock.method(cleanup, "bindCleanupJournal", async (...args: Parameters<typeof bind>) => {
    const identity = await bind(...args);
    assert.equal(identity, original.dev + "." + original.ino);
    assert.ok(existsSync(join(parent, ticket)));
    return identity;
  });
  const release = t.mock.method(storage, "release");
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(rebound.mock.callCount(), 1);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [[path]]);
  assert.deepEqual(readdirSync(parent), []);
  assert.equal(storage.hasCharge(path), false);
});

test("fresh binding replay records the existing sealed inventory before removing payload", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const { parent, ticket, path, journal, captured } = interruptedReceipt(f, "inventory-sealed");
  const observed = join(journal, "observed");
  const original = lstatSync(observed, { bigint: true });
  assert.ok(original.isSymbolicLink());
  assert.ok(existsSync(join(parent, ticket)));
  const bound = boundWithdrawalTicket(captured);
  const remove = beforePayloadRemoval(t, () => {
    assert.equal(lstatSync(observed, { bigint: true }).ino, original.ino);
    assert.equal(existsSync(join(parent, ticket)), false);
    assert.equal(lstatSync(bound).ino, lstatSync(join(captured, "owner.json")).ino);
    assert.ok(storage.hasCharge(path));
  });
  const release = t.mock.method(storage, "release");
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.ok(remove.mock.callCount() > 0);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.deepEqual(release.mock.calls.map(call => call.arguments), [[path]]);
  assert.equal(storage.hasCharge(path), false);
  assert.deepEqual(readdirSync(parent), []);
});

test("an older withdrawn ticket cannot initialize a missing journal", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const { path, parent, ticket, journal } = interruptedReceipt(f, "payload-collected");
  const older = join(parent, ticket.replace(/\.cleanup\..+$/, ".cleanup.withdrawn"));
  renameSync(join(parent, ticket), older);
  const saved = join(f.root, "saved-journal");
  renameSync(journal, saved);
  renameSync(journal + ".identity", saved + ".identity");
  const releases = t.mock.method(storage, "release");
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.ok(existsSync(older));
  assert.equal(existsSync(journal), false);
  assert.ok(storage.hasCharge(path));
  assert.equal(releases.mock.callCount(), 0);
  renameSync(saved, journal);
  renameSync(saved + ".identity", journal + ".identity");
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
  assert.deepEqual(readdirSync(parent), []);
});

for (const phase of ["armed", "disposed", "disposed with receipt"] as const) {
  const title = phase === "armed" ? "fresh replay verifies the installed receipt after an individual held directory is deleted"
    : phase === "disposed" ? "fresh replay completes after a durable child deletion disposition and receipt removal"
    : "fresh replay protects the installed child receipt after a durable deletion disposition";
  test(title, async t => {
    const storage = new RepositoryArtifactStorage(128_000, 160_000);
    const f = fixture(t, "sha1", storage);
    const { parent, ticket, path, journal } = interruptedReceipt(f, "confirmed");
    const work = dirname(journal), seal = join(work, ticket.replace(/\.confirmed$/, ".seal"));
    const inside = join(seal, "source", "journal");
    const held = readdirSync(journal).find(name => name.startsWith("d"));
    assert.ok(held);
    const key = held.slice(1), target = join(inside, held), armed = join(inside, "a" + key);
    // Reconstruct the protected overwrite, then exit on either side of the
    // durable disposition for this individual directory.
    assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmdirSync, symlinkSync } from "node:fs";
      import { dirname, join } from "node:path";
      const [journal, seal, key, phase] = process.argv.slice(1);
      const identity = path => {
        const st = lstatSync(path, { bigint: true });
        return st.dev + "." + st.ino;
      };
      const journalKey = identity(journal);
      const childSeal = join(dirname(journal), ".payload-" + journalKey + "-" + key);
      const childSource = join(childSeal, "source"), receipt = join(childSource, "receipt");
      mkdirSync(receipt, { recursive: true, mode: 0o700 });
      symlinkSync([journalKey, identity(childSeal), identity(childSource)].join("/") + ":0", childSeal + ".identity");
      chmodSync(seal, 0o700);
      const source = join(seal, "source"), inside = join(source, "journal");
      renameSync(journal, inside);
      renameSync(journal + ".identity", join(source, "journal.identity"));
      symlinkSync([journalKey, key, "0", identity(receipt)].join("/"), join(inside, "a" + key));
      renameSync(receipt, join(inside, "d" + key));
      if (phase !== "armed") {
        const fd = openSync(inside, "r");
        fsyncSync(fd);
        renameSync(join(inside, "a" + key), join(inside, "x" + key));
        fsyncSync(fd);
        if (phase === "disposed") rmdirSync(join(inside, "d" + key));
        fsyncSync(fd);
        closeSync(fd);
      }
      chmodSync(childSeal, 0o600);
      chmodSync(seal, 0o600);
      process.exit(71);
    `, journal, seal, key, phase]), { status: 71 });
    const saved = join(f.root, "genuine-child-authorization");
    const releases = t.mock.method(storage, "release");
    chmodSync(seal, 0o700);
    if (phase === "disposed") {
      assert.ok(lstatSync(join(inside, "x" + key)).isSymbolicLink());
      assert.equal(existsSync(target), false);
    } else if (phase === "disposed with receipt") {
      const disposition = join(inside, "x" + key), genuine = lstatSync(target, { bigint: true }).ino;
      renameSync(target, saved);
      mkdirSync(target);
      const replacement = lstatSync(target, { bigint: true }).ino;
      chmodSync(seal, 0o600);
      assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
      assert.ok(storage.hasCharge(path));
      assert.ok(existsSync(join(parent, ticket)));
      assert.equal(releases.mock.callCount(), 0);
      chmodSync(seal, 0o700);
      assert.equal(lstatSync(target, { bigint: true }).ino, replacement);
      assert.ok(lstatSync(disposition).isSymbolicLink());
      renameSync(target, saved + ".replacement");
      renameSync(saved, target);
      assert.equal(lstatSync(target, { bigint: true }).ino, genuine);
    } else {
      const receipt = lstatSync(target, { bigint: true }).ino;
      renameSync(armed, saved);
      for (const wrong of [false, true]) {
        if (wrong) symlinkSync(readlinkSync(saved).replace(/\.\d+$/, ".0"), armed);
        chmodSync(seal, 0o600);
        assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
        assert.ok(existsSync(join(parent, ticket)));
        assert.ok(storage.hasCharge(path));
        assert.equal(releases.mock.callCount(), 0);
        chmodSync(seal, 0o700);
        assert.equal(lstatSync(target, { bigint: true }).ino, receipt);
      }
      rmSync(armed);
      renameSync(saved, armed);
    }
    chmodSync(seal, 0o600);
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
    assert.equal(storage.hasCharge(path), false);
    assert.deepEqual(readdirSync(parent), []);
    assert.deepEqual(readdirSync(work), []);
  });
}

for (const operation of ["promotion", "fresh replay"] as const) {
  test(`${operation} retires issued and releases the confirmed charge once`, async t => {
    const storage = new RepositoryArtifactStorage();
    const f = fixture(t, "sha1", storage);
    const fs = (await import("node:fs/promises")).default;
    const unlink = fs.unlink;
    const retired: string[] = [];
    t.mock.method(fs, "unlink", async (...args: Parameters<typeof unlink>) => {
      const file = String(args[0]);
      if (file.endsWith(".retired")) {
        assert.ok(lstatSync(file).isFile());
        retired.push(file);
      }
      return unlink(...args);
    });
    let path: string;
    let submissionId: string | undefined;
    const release = t.mock.method(storage, "release");
    if (operation === "promotion") {
      const candidate = await f.prepare();
      path = realpathSync(join(f.root, "pending", candidate.id));
      const snapshot = await f.service.promote(candidate, f.submission());
      f.activate(snapshot);
      submissionId = snapshot.submissionId;
    } else {
      const fixture = interruptedReceipt(f, "confirmed");
      path = fixture.path;
      assert.ok(lstatSync(join(fixture.journal, "issued")).isSymbolicLink());
      assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    }
    assert.equal(retired.length, 1);
    assert.ok(retired[0]!.startsWith(path + "."));
    assert.equal(storage.hasCharge(path), false);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.deepEqual(release.mock.calls.map(call => call.arguments), [[path]]);
    assert.deepEqual(readdirSync(join(f.root, ".repository-cleanup", "entries")), []);
    if (submissionId) {
      await f.service.release(submissionId);
      await f.service.reconcile();
    }
  });
}

test("fresh confirmed replay validates issued before retiring the journal", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const { parent, ticket, path, journal } = interruptedReceipt(f, "confirmed");
  const issued = join(journal, "issued"), original = readlinkSync(issued);
  rmSync(issued);
  symlinkSync(original.replace(/\.\d+$/, ".0"), issued);
  const releases = t.mock.method(storage, "release");
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.ok(existsSync(join(parent, ticket)));
  assert.ok(storage.hasCharge(path));
  assert.equal(releases.mock.callCount(), 0);
  rmSync(issued);
  symlinkSync(original, issued);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
  assert.deepEqual(readdirSync(dirname(journal)), []);
});

test("fresh replay keeps an armed journal overwrite sealed until its original returns", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const { parent, ticket, path, journal } = interruptedReceipt(f, "confirmed");
  const proof = join(parent, ticket), target = journal + ".retiring";
  const seal = join(dirname(journal), ticket.replace(/\.confirmed$/, ".seal"));
  const stamp = join(seal, "source", "journal-receipt");
  const key = (file: string) => {
    const st = lstatSync(file, { bigint: true });
    return st.dev + "." + st.ino;
  };
  // Reconstruct the durable state immediately before the native overwrite.
  for (const name of readdirSync(journal)) rmSync(join(journal, name), { recursive: true });
  renameSync(journal, target);
  renameSync(journal + ".identity", journal + ".drained");
  chmodSync(seal, 0o700);
  mkdirSync(stamp);
  symlinkSync([key(proof), key(target), "0", key(stamp)].join("/"), journal + ".armed");
  chmodSync(seal, 0o600);
  const saved = join(f.root, "saved-drained-journal"), inode = key(target);
  renameSync(target, saved);
  const releases = t.mock.method(storage, "release");
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.equal(lstatSync(seal).mode & 0o777, 0o600);
  assert.ok(storage.hasCharge(path));
  assert.ok(lstatSync(journal + ".armed").isSymbolicLink());
  assert.ok(existsSync(proof));
  assert.equal(releases.mock.callCount(), 0);
  assert.equal(key(saved), inode);
  renameSync(saved, target);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
  assert.deepEqual(readdirSync(dirname(journal)), []);
});

test("fresh confirmed replay recognizes completed journal deletion before the ticket rename", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  const { parent, ticket, path, journal } = interruptedReceipt(f, "after-journal-deletion");
  assert.ok(existsSync(join(parent, ticket)));
  assert.equal(existsSync(journal), false);
  assert.equal(existsSync(journal + ".identity"), false);
  const proof = journal + ".armed", installed = journal + ".retiring";
  const stamp = lstatSync(installed, { bigint: true });
  assert.equal(readlinkSync(proof).split("/").at(-1), stamp.dev + "." + stamp.ino);
  assert.notEqual(readlinkSync(journal + ".drained").split("/").at(-1), stamp.dev + "." + stamp.ino);
  const releases = t.mock.method(storage, "release");
  // Even the genuine installed stamp is insufficient without its authorization.
  renameSync(proof, journal + ".stamp");
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.ok(storage.hasCharge(path));
  assert.equal(releases.mock.callCount(), 0);
  assert.equal(lstatSync(installed, { bigint: true }).ino, stamp.ino);
  renameSync(journal + ".stamp", proof);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
  assert.deepEqual(readdirSync(parent), []);
  assert.deepEqual(readdirSync(dirname(journal)), []);
  assert.equal(storage.hasCharge(path), false);
});

for (const kind of ["receipt source", "private receipt"] as const) {
  test(`fresh replay skips an occupied unrecorded ${kind} and releases exactly once`, async t => {
    const storage = new RepositoryArtifactStorage(128_000, 160_000);
    const f = fixture(t, "sha1", storage);
    const { parent, ticket, path, captured, journal } = interruptedReceipt(f, kind === "receipt source" ? "prepared" : "issued");
    const work = dirname(journal), proof = join(parent, ticket);
    let occupant: string;
    if (kind === "receipt source") {
      occupant = join(work, ticket.replace(/\.prepared$/, ".seal"));
      // The writer created the shell and stopped before recording either inode.
      mkdirSync(occupant, { mode: 0o700 });
      assert.equal(existsSync(occupant + ".identity"), false);
      renameSync(occupant, join(f.root, "interrupted-seal"));
      mkdirSync(occupant, { mode: 0o700 });
    } else {
      // Reconstruct the mkdir preceding issuance, while the authentic owner still exists.
      occupant = journal + ".mint.0";
      renameSync(join(captured, ".receipt"), occupant);
      rmSync(join(journal, "issued"));
      linkSync(proof, join(captured, "owner.json"));
    }
    const inode = lstatSync(occupant, { bigint: true }).ino;
    const finish = cleanup.finalizeCleanupReceipt;
    const finalizer = t.mock.method(cleanup, "finalizeCleanupReceipt", (...args: Parameters<typeof finish>) => {
      if (kind === "private receipt") assert.notEqual(args[5], inode);
      return finish(...args);
    });
    const release = storage.release.bind(storage);
    const releases = t.mock.method(storage, "release", (allocation: string) => {
      assert.ok(storage.hasCharge(allocation));
      assert.equal(existsSync(captured), false);
      assert.deepEqual(readdirSync(parent), []);
      release(allocation);
    });
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.equal(lstatSync(occupant, { bigint: true }).ino, inode);
    assert.deepEqual(readdirSync(occupant), []);
    assert.deepEqual(readdirSync(work), [basename(occupant)]);
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.equal(storage.hasCharge(path), false);
    assert.ok(finalizer.mock.callCount() > 0);
    assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
  });
}

test("fresh replay completes deletion interrupted before ticket confirmation and releases once", async t => {
  const storage = new RepositoryArtifactStorage(128_000, 160_000);
  const f = fixture(t, "sha1", storage);
  const { parent, ticket, path, captured, installed } = interruptedReceipt(f, "after-deletion");
  assert.equal(existsSync(captured), false);
  assert.equal(lstatSync(installed, { bigint: true }).ino.toString(), ticket.split(".").at(-2));
  const release = storage.release.bind(storage);
  const releases = t.mock.method(storage, "release", (allocation: string) => {
    assert.ok(storage.hasCharge(allocation));
    assert.equal(existsSync(installed), false);
    assert.deepEqual(readdirSync(parent), []);
    release(allocation);
  });
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
  assert.equal(storage.hasCharge(path), false);
  await storage.write(f.root, join(f.root, "probe"), "x", "additional", signal);
});

test("fresh replay refuses a wrong-inode authorization for the genuine installed receipt", async t => {
  const storage = new RepositoryArtifactStorage(128_000, 160_000);
  const f = fixture(t, "sha1", storage);
  const { parent, ticket, path, installed } = interruptedReceipt(f, "after-deletion");
  const proof = join(parent, ticket);
  const authorization = join(dirname(installed), ticket.replace(/\.prepared$/, ".armed"));
  const saved = join(f.root, "genuine-authorization");
  renameSync(authorization, saved);
  writeFileSync(authorization, readFileSync(proof));
  assert.notEqual(lstatSync(authorization).ino, lstatSync(proof).ino);
  const receipt = lstatSync(installed, { bigint: true }).ino;
  const releases = t.mock.method(storage, "release");
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.equal(lstatSync(installed, { bigint: true }).ino, receipt);
  assert.ok(existsSync(proof));
  assert.ok(storage.hasCharge(path));
  await assert.rejects(storage.write(f.root, join(f.root, "probe"), "x", "additional", signal), { code: "artifact_storage_limit" });
  assert.equal(releases.mock.callCount(), 0);
  rmSync(authorization);
  renameSync(saved, authorization);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(storage.hasCharge(path), false);
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
});

test("fresh replay retains the prepared ticket and charge when its receipt was relocated without deleting the original", async t => {
  const storage = new RepositoryArtifactStorage(128_000, 160_000);
  const f = fixture(t, "sha1", storage);
  const { parent, ticket, path, captured, installed } = interruptedReceipt(f, "prepared");
  const moved = join(f.root, "surviving-original");
  const originalInode = lstatSync(captured, { bigint: true }).ino;
  renameSync(captured, moved);
  renameSync(join(moved, ".receipt"), installed);
  assert.equal(lstatSync(installed, { bigint: true }).ino.toString(), ticket.split(".").at(-2));
  const releases = t.mock.method(storage, "release");
  for (let pass = 0; pass < 2; pass++) {
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
    assert.ok(existsSync(join(parent, ticket)));
    assert.ok(existsSync(installed));
    assert.equal(lstatSync(moved, { bigint: true }).ino, originalInode);
    assert.ok(storage.hasCharge(path));
    await assert.rejects(storage.write(f.root, join(f.root, "probe"), "x", "additional", signal), { code: "artifact_storage_limit" });
    assert.equal(releases.mock.callCount(), 0);
  }
  renameSync(installed, join(moved, ".receipt"));
  renameSync(moved, captured);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
  assert.equal(storage.hasCharge(path), false);
});

for (const phase of ["prepared", "confirmed"] as const) {
  const obstruction = phase === "prepared" ? "a journaled child is missing" : "a replacement occupies the private receipt name";
  test(`fresh ${phase} replay retains its ticket and charge when ${obstruction}`, async t => {
    const storage = new RepositoryArtifactStorage(128_000, 160_000);
    const f = fixture(t, "sha1", storage);
    const { parent, ticket, path, captured, installed, journal } = interruptedReceipt(f, phase);
    const holding = join(f.root, "saved-entry");
    let obstructed: string;
    if (phase === "prepared") {
      const child = readdirSync(journal).find(name => name.startsWith("d"));
      assert.ok(child, "expected an emptied child held for this ticket");
      obstructed = join(journal, child);
      renameSync(obstructed, holding);
    } else {
      obstructed = installed;
      renameSync(installed, holding);
      mkdirSync(installed);
    }
    const survivor = phase === "prepared" ? captured : installed;
    const inode = lstatSync(survivor, { bigint: true }).ino;
    const releases = t.mock.method(storage, "release");
    for (let pass = 0; pass < 2; pass++) {
      assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
      assert.equal(lstatSync(survivor, { bigint: true }).ino, inode);
      assert.ok(existsSync(join(parent, ticket)));
      assert.ok(existsSync(holding));
      assert.ok(storage.hasCharge(path));
      await assert.rejects(storage.write(f.root, join(f.root, "quota-probe"), "x", "additional", signal),
        { code: "artifact_storage_limit" });
      assert.equal(releases.mock.callCount(), 0);
    }
    if (phase === "confirmed") {
      const savedReplacement = join(f.root, "saved-replacement");
      renameSync(installed, savedReplacement);
      assert.equal(lstatSync(savedReplacement, { bigint: true }).ino, inode);
    }
    renameSync(holding, obstructed);
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.deepEqual(readdirSync(parent), []);
    assert.deepEqual(releases.mock.calls.map(call => call.arguments), [[path]]);
    assert.equal(storage.hasCharge(path), false);
  });
}
