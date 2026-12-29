// Repository artifact records that outlive a reboot which gave the volume a new device number.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import {
  chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync,
  rmSync, writeFileSync,
} from "node:fs";
import {
  cleanup, fixture, interceptRemovalIO, issueInterruptedCleanup, nativeAddon, signal,
} from "./helpers/repository-artifact-fixture.ts";
import { WorkflowRepositoryArtifactService } from "../src/server/workflows/repository-artifact/service.ts";
import { renumberStoredDevice, restartedService } from "./helpers/renumbered-device.ts";

type Fixture = ReturnType<typeof fixture>;
type Scenario = "remove" | "capture" | "promote" | "read";

/** Run the daemon in another process and stop it at the nth call of one native operation. */
function stopDaemon(f: Fixture, scenario: Scenario, submissionId: string, at: { operation?: string; after?: boolean; call?: number } = {}) {
  const stopped = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { createRequire } from "node:module";
    import { nativePlanFiles } from "./src/server/plans/native.ts";
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    const { root, checkout, addon, scenario, submissionId, at } = JSON.parse(process.argv[1]);
    const io = nativePlanFiles(), signal = new AbortController().signal;
    let calls = 0;
    if (at.operation) createRequire(import.meta.url).cache[addon].exports = Object.create(io, { [at.operation]: { value: (...args) => {
      if (++calls !== (at.call ?? 1)) return io[at.operation](...args);
      if (!at.after) process.exit(79);
      const result = io[at.operation](...args);
      return result instanceof Promise ? result.then(() => process.exit(79)) : process.exit(79);
    } } });
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), root);
    if (scenario === "remove") { await service.release(submissionId); await service.reconcile(); }
    if (scenario === "capture" || scenario === "promote") {
      const candidate = await service.prepare({ checkout, sourceBase: null }, signal);
      if (scenario === "promote") await service.promote(candidate, submissionId);
    }
    if (scenario === "read") {
      const { digest, locator } = service.activeSnapshot(submissionId);
      const request = { submissionId, digest, locator, workloadId: "w", attemptId: "a" };
      service.setActiveRequestLookup(() => request);
      const lease = await service.materialize(request, signal);
      if (at.operation) await lease.release();
    }
    await service.settled();
    process.exit(at.operation ? 1 : 79);
  `, JSON.stringify({ root: f.root, checkout: f.checkout, addon: nativeAddon, scenario, submissionId, at })], { encoding: "utf8" });
  assert.equal(stopped.status, 79, stopped.stderr);
}

async function publish(f: Fixture, content = "submitted content") {
  f.write("file", content);
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  f.activate(snapshot);
  return { ...snapshot, path: join(realpathSync(f.root), "digests", snapshot.digest) };
}

function cleanupWarnings(t: TestContext) {
  const lines: string[] = [];
  t.mock.method(console, "warn", (line: string) => { if (/repository_(digest|orphan)_cleanup/.test(line)) lines.push(line); });
  return lines;
}

const entries = (f: Fixture, kind: string) => existsSync(join(f.root, kind)) ? readdirSync(join(f.root, kind)) : [];
const removals = (f: Fixture) => f.db.prepare("SELECT * FROM workflow_repository_digest_removals").all();

/** Nothing is left behind and the temporary allowance is free for the next capture. */
async function assertDrained(f: Fixture, service = restartedService(f)) {
  await service.reconcile();
  await service.settled();
  for (const kind of ["pending", "leases", "digests"]) assert.deepEqual(entries(f, kind), [], kind);
  assert.deepEqual(entries(f, ".repository-cleanup/entries"), []);
  assert.deepEqual(entries(f, "removals/entries"), []);
  assert.deepEqual(removals(f), []);
  assert.equal(service.status().bytes, 0);
  assert.deepEqual(await service.reconcile(), { deleted: 0, orphans: 0 });
  await service.discard(await service.prepare({ checkout: f.checkout, sourceBase: null }, signal));
  await service.settled();
}

test("a fresh daemon drains released snapshots already stuck on an earlier device number", async t => {
  const f = fixture(t);
  const stuck = [await publish(f, "first"), await publish(f, "second")];
  renumberStoredDevice(f.db, f.root);
  // The state an earlier version left: claims released, deletion refused, no removal journal.
  f.db.prepare("UPDATE workflow_repository_snapshot_claims SET state='released', released_at=1").run();
  f.db.prepare(`UPDATE workflow_repository_artifacts SET state='cleanup_pending', cleanup_requested_at=1,
    cleanup_attempted_at=1, cleanup_error='deletion_failed'`).run();
  const daemon = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    const service = WorkflowRepositoryArtifactService.forRoot(new WorkflowStore(), process.argv[1]);
    const { deleted } = await service.reconcile();
    await service.settled();
    console.log("deleted=" + deleted);
  `, f.root], { encoding: "utf8" });
  assert.equal(daemon.status, 0, daemon.stderr);
  assert.match(daemon.stdout, /deleted=2/);
  assert.doesNotMatch(daemon.stderr, /repository_digest_cleanup/);
  for (const { path } of stuck) assert.equal(existsSync(path), false);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM workflow_repository_manifest_objects").get()!.n, 0);
  await assertDrained(f);
});

for (const replacement of ["a copy with a new inode", "changed content in the same inode", "an extra file in the same inode"] as const) {
  test(`after a device change cleanup refuses ${replacement} and warns once`, async t => {
    const f = fixture(t);
    const snapshot = await publish(f);
    const charge = f.service.status().bytes;
    renumberStoredDevice(f.db, f.root);
    const object = join(snapshot.path, f.git("hash-object", "file"));
    const inode = lstatSync(snapshot.path).ino;
    if (replacement === "a copy with a new inode") {
      renameSync(snapshot.path, join(f.root, "original"));
      cpSync(join(f.root, "original"), snapshot.path, { recursive: true });
      assert.notEqual(lstatSync(snapshot.path).ino, inode);
    } else {
      if (replacement === "an extra file in the same inode") writeFileSync(join(snapshot.path, "keep"), "foreign");
      else {
        chmodSync(object, 0o600);
        writeFileSync(object, Buffer.alloc(lstatSync(object).size, 0x78));
      }
      assert.equal(lstatSync(snapshot.path).ino, inode);
    }
    const names = readdirSync(snapshot.path), bytes = readFileSync(object);
    const warnings = cleanupWarnings(t);
    const service = restartedService(f);
    await service.release(snapshot.submissionId);
    await service.settled();
    for (let sweep = 0; sweep < 3; sweep++) assert.equal((await service.reconcile()).deleted, 0);
    assert.deepEqual(readdirSync(snapshot.path), names);
    assert.deepEqual(readFileSync(object), bytes);
    assert.equal(service.status().bytes, charge);
    assert.equal(service.artifacts()[0]!.cleanupError, "deletion_failed");
    assert.equal(warnings.length, 1, warnings.join("\n"));
  });
}

test("a directory on another disk is refused even when that disk now has the recorded number", async t => {
  const f = fixture(t);
  const snapshot = await publish(f);
  const recorded = BigInt(renumberStoredDevice(f.db, f.root));
  const service = restartedService(f);
  const fs = (await import("node:fs")).default;
  const lstat = fs.lstatSync;
  const mock = t.mock.method(fs, "lstatSync", ((...args: Parameters<typeof lstat>) => {
    const stat = lstat(...args);
    if (String(args[0]) === snapshot.path && stat && typeof stat.dev === "bigint") Object.assign(stat, { dev: recorded });
    return stat;
  }) as typeof lstat);
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  await service.release(snapshot.submissionId);
  await service.settled();
  assert.equal((await service.reconcile()).deleted, 0);
  assert.ok(existsSync(join(snapshot.path, "manifest.json")));
  assert.deepEqual(removals(f), []);
  mock.mock.restore();
  syncBuiltinESMExports();
  assert.equal((await service.reconcile()).deleted, 1);
  await assertDrained(f, service);
});

test("a repeated deletion failure is logged again only for a new reason", async t => {
  const f = fixture(t);
  const snapshot = await publish(f);
  let code = "EIO";
  const restore = interceptRemovalIO(t, { async stageRemovalFile() { throw Object.assign(new Error("disk"), { code }); } });
  const warnings = cleanupWarnings(t);
  await f.service.release(snapshot.submissionId);
  await f.service.settled();
  for (let sweep = 0; sweep < 3; sweep++) await f.service.reconcile();
  assert.deepEqual(warnings.map(line => /error=(\S+)/.exec(line)![1]), ["EIO"]);
  code = "EROFS";
  for (let sweep = 0; sweep < 3; sweep++) await f.service.reconcile();
  assert.deepEqual(warnings.map(line => /error=(\S+)/.exec(line)![1]), ["EIO", "EROFS"]);
  restore();
  await assertDrained(f, f.service);
});

for (const [operation, after] of [
  ["renamePlanEntry", false], ["renamePlanEntry", true], ["stageRemovalFile", true], ["unlinkEntryAt", true],
  ["replaceEmptyDirectoryAt", false], ["replaceEmptyDirectoryAt", true],
] as const) {
  test(`a removal stopped ${after ? "after" : "before"} ${operation} finishes on either side of a device change`, async t => {
    const f = fixture(t);
    const before = await publish(f, "stopped before the reboot");
    stopDaemon(f, "remove", before.submissionId, { operation, after });
    assert.equal(removals(f).length, 1);
    renumberStoredDevice(f.db, f.root);
    await assertDrained(f);
    // The snapshot is published under one number, its removal starts under the next and ends under a third.
    const across = await publishAfterRestart(f);
    renumberStoredDevice(f.db, f.root);
    stopDaemon(f, "remove", across.submissionId, { operation, after });
    assert.equal(removals(f).length, 1);
    renumberStoredDevice(f.db, f.root);
    await assertDrained(f);
  });
}

async function publishAfterRestart(f: Fixture, service = restartedService(f)) {
  const snapshot = await service.promote(await service.prepare({ checkout: f.checkout, sourceBase: null }, signal), f.submission());
  f.activate(snapshot);
  await service.settled();
  return snapshot;
}

test("one unreadable file inventory keeps its own removal and does not stop the others", async t => {
  const f = fixture(t);
  const damaged = await publish(f, "first"), released = await publish(f, "second");
  stopDaemon(f, "remove", damaged.submissionId, { operation: "unlinkEntryAt" });
  renumberStoredDevice(f.db, f.root);
  f.db.prepare("UPDATE workflow_repository_removal_files SET inventory_json='[{'").run();
  const warnings = cleanupWarnings(t), service = restartedService(f);
  await service.release(released.submissionId);
  await service.reconcile();
  await service.settled();
  assert.equal(existsSync(released.path), false);
  assert.deepEqual(removals(f).map(row => row.digest), [damaged.digest]);
  assert.ok(service.status().bytes > 0);
  assert.equal(warnings.length, 1);
  chmodSync(join(f.root, "removals"), 0o700); // The retained removal keeps its slot sealed.
});

test("an interrupted removal still refuses a private file replaced before the reboot", async t => {
  const f = fixture(t);
  const snapshot = await publish(f);
  const charge = f.service.status().bytes;
  stopDaemon(f, "remove", snapshot.submissionId, { operation: "unlinkEntryAt" });
  renumberStoredDevice(f.db, f.root);
  chmodSync(join(f.root, "removals"), 0o700);
  const slots = join(f.root, "removals", "entries");
  const staged = join(slots, readdirSync(slots).find(name => name.includes(".file."))!);
  const bytes = readFileSync(staged);
  renameSync(staged, join(f.root, "original-leaf"));
  writeFileSync(staged, bytes, { mode: 0o400 });
  const service = restartedService(f);
  assert.equal((await service.reconcile()).deleted, 0);
  assert.equal(service.status().bytes, charge);
  chmodSync(join(f.root, "removals"), 0o700);
  assert.deepEqual(readFileSync(staged), bytes);
  rmSync(staged);
  renameSync(join(f.root, "original-leaf"), staged);
  await assertDrained(f, service);
});

test("capturing the same content after a device change charges one snapshot once", async t => {
  const f = fixture(t);
  const first = await publish(f);
  const charge = f.service.status().bytes;
  renumberStoredDevice(f.db, f.root);
  const second = await publishAfterRestart(f);
  assert.equal(second.digest, first.digest);
  assert.deepEqual(removals(f), []);
  const service = restartedService(f);
  assert.equal(service.status().bytes, charge);
  await service.release(first.submissionId);
  await service.release(second.submissionId);
  await assertDrained(f, service);
});

for (const state of ["published", "already deleted"] as const) {
  test(`a duplicate charge recorded after an earlier device change is dropped once its snapshot is ${state}`, async t => {
    const f = fixture(t);
    const snapshot = await publish(f);
    const charge = f.service.status().bytes;
    const recorded = renumberStoredDevice(f.db, f.root);
    const manifest = f.db.prepare("SELECT * FROM workflow_repository_manifest_objects WHERE digest=?").get(snapshot.digest)!;
    const superseded = f.db.prepare(`INSERT INTO workflow_repository_digest_removals
      (id,digest,device,inode,byte_count,superseded,cleanup_error) VALUES(?,?,?,?,?,1,'deletion_failed')`);
    // The duplicate names the published directory. The other one names a directory that is really gone.
    superseded.run("11111111-1111-4111-8111-111111111111", snapshot.digest, recorded, manifest.published_inode!, charge);
    superseded.run("22222222-2222-4222-8222-222222222222", snapshot.digest, recorded, "1", charge);
    f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=?").run(String(lstatSync(f.root).dev));
    const service = restartedService(f);
    if (state === "already deleted") {
      rmSync(snapshot.path, { recursive: true });
      f.db.prepare("DELETE FROM workflow_repository_snapshot_claims").run();
      f.db.prepare("DELETE FROM workflow_repository_artifacts").run();
    }
    const warnings = cleanupWarnings(t);
    for (let sweep = 0; sweep < 3; sweep++) await service.reconcile();
    assert.deepEqual(removals(f).map(row => row.inode), ["1"], "only the generation without a directory stays charged");
    assert.equal(service.status().bytes, state === "published" ? 2 * charge : charge);
    assert.equal(warnings.length, 1);
    if (state === "published") assert.ok(await service.verify(snapshot, signal));
  });
}

test("a published snapshot damaged before the reboot is still replaced by a verified capture", async t => {
  const f = fixture(t);
  const holder = await publish(f);
  const object = join(holder.path, f.git("hash-object", "file"));
  const original = readFileSync(object);
  chmodSync(object, 0o600);
  writeFileSync(object, Buffer.alloc(original.length, 0x78));
  renumberStoredDevice(f.db, f.root);
  const next = await publishAfterRestart(f);
  assert.equal(next.digest, holder.digest);
  assert.deepEqual(readFileSync(object), original);
  // The damaged files keep their charge. Nothing proves whose bytes they are.
  await WorkflowRepositoryArtifactService.forRoot(f.store, f.root).reconcile();
  assert.deepEqual(removals(f).map(row => row.quarantined), [1]);
});

for (const [name, scenario, at] of [
  ["a sealed capture", "capture", {}],
  ["a capture stopped before publishing", "promote", { operation: "renamePlanEntry" }],
  ["a capture stopped after publishing", "promote", { operation: "renamePlanEntry", after: true }],
  ["an open reader lease", "read", {}],
  ["a reader lease stopped while emptying", "read", { operation: "removePlanDirectory", after: true }],
  ["a reader lease stopped while deleting", "read", { operation: "unlinkEntryAt", after: true, call: 2 }],
] as const) {
  test(`${name} left by the reboot is reclaimed and does not block the next capture`, async t => {
    const f = fixture(t);
    f.write("file", "submitted content");
    const submission = scenario === "read" ? (await publish(f)).submissionId : f.submission();
    stopDaemon(f, scenario, submission, at);
    assert.ok(entries(f, scenario === "read" ? "leases" : "pending").length);
    renumberStoredDevice(f.db, f.root);
    const service = restartedService(f);
    if (scenario === "read") await service.release(submission);
    await service.reconcile();
    await service.settled();
    await assertDrained(f, service);
  });
}

const journalBoundaries = [
  ["bindCleanupJournal", false], ["bindCleanupJournal", true], ["sealCleanupInventory", true],
  ["removeCleanupPayload", true], ["prepareCleanupReceipt", false], ["prepareCleanupReceipt", true],
  ["finalizeCleanupReceipt", false], ["finalizeCleanupReceipt", true],
] as const;
for (const [operation, after] of journalBoundaries) {
  test(`staging cleanup stopped ${after ? "after" : "before"} ${operation} resumes its journal under a new device number`, async t => {
    const f = fixture(t);
    f.write("file", "submitted content");
    const holder = f.submission();
    stopDaemon(f, "promote", holder, { operation, after });
    f.activate({ submissionId: holder, digest: entries(f, "digests")[0]! });
    assert.ok(entries(f, "pending").length);
    renumberStoredDevice(f.db, f.root);
    const service = restartedService(f);
    await service.reconcile();
    assert.deepEqual(entries(f, "pending"), []);
    await service.release(holder);
    await assertDrained(f, service);
  });
}

test("a staging journal survives a second device change while its payload is half removed", async t => {
  const f = fixture(t);
  issueInterruptedCleanup(f);
  renumberStoredDevice(f.db, f.root);
  stopDaemon(f, "remove", "none", { operation: "removeCleanupPayload", after: true });
  assert.ok(entries(f, "pending").some(name => name.endsWith(".withdrawn")));
  await assertDrained(f);
});

for (const target of ["the withdrawn directory", "a nested payload directory", "the owner marker"] as const) {
  test(`a journal from an earlier device number refuses a replacement of ${target}`, async t => {
    const f = fixture(t);
    issueInterruptedCleanup(f);
    stopDaemon(f, "remove", "none", { operation: "removeCleanupPayload" });
    renumberStoredDevice(f.db, f.root);
    const parent = join(f.root, "pending");
    const captured = join(parent, readdirSync(parent).find(name => name.endsWith(".removing"))!);
    const nested = target === "a nested payload directory";
    const replaced = target === "the withdrawn directory" ? captured : join(captured, nested ? "artifact" : "owner.json");
    const saved = join(f.root, "original");
    renameSync(replaced, saved);
    if (target === "the owner marker") writeFileSync(replaced, readFileSync(saved), { mode: 0o600 });
    else {
      mkdirSync(replaced);
      // The authentic marker in a different directory proves nothing.
      if (!nested) linkSync(join(saved, "owner.json"), join(replaced, "owner.json"));
      writeFileSync(join(replaced, "keep"), "replacement");
    }
    const inode = lstatSync(replaced).ino;
    const warnings = cleanupWarnings(t), service = restartedService(f);
    for (let sweep = 0; sweep < 4; sweep++) assert.equal((await service.reconcile()).deleted, 0);
    assert.equal(warnings.length, 1, warnings.join("\n"));
    assert.equal(lstatSync(replaced).ino, inode);
    if (target !== "the owner marker") assert.equal(readFileSync(join(replaced, "keep"), "utf8"), "replacement");
    assert.ok(existsSync(saved));
    rmSync(replaced, { recursive: true });
    renameSync(saved, replaced);
    await assertDrained(f, service);
  });
}

test("a journal from an earlier device number refuses an owner marker altered in place", async t => {
  const f = fixture(t);
  issueInterruptedCleanup(f);
  stopDaemon(f, "remove", "none", { operation: "removeCleanupPayload" });
  renumberStoredDevice(f.db, f.root);
  const parent = join(f.root, "pending");
  const captured = join(parent, readdirSync(parent).find(name => name.endsWith(".removing"))!);
  const marker = join(captured, "owner.json"), original = readFileSync(marker, "utf8"), { ino } = lstatSync(marker);
  const other = { ...JSON.parse(original), nonce: "00000000-0000-4000-8000-000000000000" };
  writeFileSync(marker, JSON.stringify(other));
  assert.equal(lstatSync(marker).ino, ino);
  const service = restartedService(f);
  assert.equal((await service.reconcile()).deleted, 0);
  assert.ok(readdirSync(join(captured, "artifact")).length);
  writeFileSync(marker, original);
  await assertDrained(f, service);
});

test("the native journal refuses a directory on another disk that has the recorded number", async () => {
  // /dev is a separate filesystem on macOS and Linux. Record exactly its own identity, below the parent "/".
  const other = lstatSync("/dev", { bigint: true });
  assert.notEqual(other.dev, lstatSync("/", { bigint: true }).dev);
  await assert.rejects(cleanup.bindCleanupJournal("//dev", other.dev, other.ino, other.dev, other.ino, false), { code: "ESTALE" });
});

test("an operator's recovery proof is accepted after a device change", async t => {
  const f = fixture(t);
  issueInterruptedCleanup(f);
  const parent = join(f.root, "pending");
  const ticket = readdirSync(parent).find(name => name.endsWith(".cleanup"))!;
  const owner = join(parent, ticket.split(".")[0]!, "owner.json");
  const { id, nonce, createdAt } = JSON.parse(readFileSync(owner, "utf8"));
  writeFileSync(owner, JSON.stringify({ id, nonce, kind: "pending", createdAt }));
  renameSync(join(parent, ticket), join(parent, ticket + ".recover"));
  renumberStoredDevice(f.db, f.root);
  await assertDrained(f);
});
