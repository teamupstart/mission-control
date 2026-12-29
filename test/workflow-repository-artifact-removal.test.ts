// Repository artifact digest removal, detach and displaced-publication recovery.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import {
  chmodSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { nativePlanFiles } from "../src/server/plans/native.ts";
import { WorkflowRepositoryArtifactService } from "../src/server/workflows/repository-artifact/service.ts";
import { DetachedDigestDirectory } from "../src/server/workflows/repository-artifact/detached-directory.ts";
import {
  fileIdentityDevice,
  guardInodes,
  matchGuardKey,
  sameVolumeInode,
  stripDeviceFromFileIdentity,
} from "../src/server/workflows/repository-artifact/identity.ts";
import { RepositoryOwnership } from "../src/server/workflows/repository-artifact/ownership.ts";
import { manifestSchema } from "../src/server/workflows/repository-artifact/format.ts";
import { createRepositoryReader } from "../src/server/workflows/persona-workload/reader.ts";
import { captureStableWorkflowContext } from "../src/server/workflows/context.ts";
import { deferred } from "./helpers/deferred.ts";
import { holdInheritedLock } from "./helpers/inherited-lock.ts";
import {
  nativeAddon,
  interceptRemovalIO,
  signal,
  SETTLED,
  fixture,
  interruptedCapture,
  interceptDigestSync,
  cleanup,
} from "./helpers/repository-artifact-fixture.ts";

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
  assert.equal(await f.settledBytes(), charge);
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
  assert.equal(await f.settledBytes(), 0);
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
  assert.equal(await f.settledBytes(), 0);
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
    assert.equal(await f.settledBytes(), charged);
    await f.service.release(next.submissionId);
    assert.equal(await f.settledBytes(), baseline);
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
    assert.equal(await f.settledBytes(), base + 2 * bytes);
    const old = f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=? AND superseded=1").get(first.digest)!;
    assert.equal(old.device, String(original.dev));
    assert.equal(old.inode, String(original.ino));
    assert.equal(old.byte_count, bytes);
    const duplicate = await f.service.promote(await f.prepare(), f.submission());
    assert.equal(await f.settledBytes(), base + 2 * bytes);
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

test("a background disposal waits out a removal slot lock that a spawned child briefly inherited", async t => {
  const f = fixture(t);
  assert.ok(f.activate(await f.service.promote(await f.prepare(), f.submission())));
  // A first same-digest disposal creates the removal namespace this test then holds.
  await f.service.promote(await f.prepare(), f.submission());
  const charge = await f.settledBytes();
  const removals = f.db.prepare("SELECT count(*) AS n FROM workflow_repository_digest_removals");
  assert.equal(removals.get()!.n, 0);
  const guard = join(f.root, "removals"), guardInode = lstatSync(guard).ino;
  const release = await holdInheritedLock(guard);
  try {
    // Release only after finalize has tried the held lock, through whichever entry point it uses.
    const planFiles = nativePlanFiles(), attempted = deferred(), onGuard = (fd: number) => fstatSync(fd).ino === guardInode;
    interceptRemovalIO(t, {
      openRemovalSlots: (fd: number) => { try { return planFiles.openRemovalSlots(fd); } finally { if (onGuard(fd)) attempted.resolve(); } },
      openRemovalSlotsAsync: (fd: number) => { const opening = planFiles.openRemovalSlotsAsync(fd); if (onGuard(fd)) attempted.resolve(); return opening; },
    });
    await f.service.promote(await f.prepare(), f.submission());
    await attempted.promise;
    assert.equal(removals.get()!.n, 1);
    await release();
  } finally { await release(); }
  assert.equal(await f.settledBytes(), charge);
  assert.equal(removals.get()!.n, 0);
});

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
  f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=?, published_inode=? WHERE digest=?")
    .run(String(recycled.dev), String(recycled.ino), snapshot.digest);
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

test("reboot-safe identity helpers enforce same-volume, persistent inode, and consistent guard devices", () => {
  assert.deepEqual(
    sameVolumeInode({ dev: 16777229n, ino: 42n }, 16777229n, { device: "16777229", inode: "42" }),
    { matched: true, deviceChanged: false },
  );
  assert.deepEqual(
    sameVolumeInode({ dev: 16777229n, ino: 42n }, 16777229n, { device: "16777232", inode: "42" }),
    { matched: true, deviceChanged: true },
  );
  // Cross-volume mount must be refused even when inode and persisted device match.
  assert.deepEqual(
    sameVolumeInode({ dev: 999n, ino: 42n }, 16777229n, { device: "999", inode: "42" }),
    { matched: false, deviceChanged: false },
  );
  assert.deepEqual(
    sameVolumeInode({ dev: 999n, ino: 42n }, 16777229n, { device: "16777232", inode: "42" }),
    { matched: false, deviceChanged: false },
  );
  // Replaced directory (different inode) must be refused.
  assert.deepEqual(
    sameVolumeInode({ dev: 16777229n, ino: 43n }, 16777229n, { device: "16777232", inode: "42" }),
    { matched: false, deviceChanged: false },
  );

  assert.deepEqual(guardInodes("16777232:10/16777232:20/16777232:30"), ["10", "20", "30"]);
  assert.equal(guardInodes("not-a-guard"), null);
  assert.deepEqual(
    matchGuardKey("16777232:10/16777232:20/16777232:30", [
      { dev: 16777229n, ino: 10n },
      { dev: 16777229n, ino: 20n },
      { dev: 16777229n, ino: 30n },
    ]),
    { matched: true, deviceChanged: true },
  );
  // Cross-volume live descriptor in guard tuple must be refused.
  assert.deepEqual(
    matchGuardKey("16777232:10/16777232:20/16777232:30", [
      { dev: 16777229n, ino: 10n },
      { dev: 16777229n, ino: 20n },
      { dev: 888n, ino: 30n },
    ]),
    { matched: false, deviceChanged: false },
  );
  // Mixed pre-reboot devices in one guard key must be refused.
  assert.deepEqual(
    matchGuardKey("16777232:10/16777233:20", [
      { dev: 16777229n, ino: 10n },
      { dev: 16777229n, ino: 20n },
    ]),
    { matched: false, deviceChanged: false },
  );

  assert.equal(fileIdentityDevice("16777232:55:128:100:0:99:0"), "16777232");
  assert.equal(stripDeviceFromFileIdentity("16777232:55:128:100:0:99:0"), "55:128:100:0:99:0");
});

test("released snapshot drains and rebinds published_device after a macOS reboot reassigns st_dev", async t => {
  const f = fixture(t);
  f.write("file", "surviving snapshot across reboot");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(snapshot));
  const digestDir = join(f.root, "digests", snapshot.digest);
  const liveStat = lstatSync(digestDir, { bigint: true });
  const staleDevice = String(liveStat.dev + 3n);

  // Re-promoting the same digest after a reboot must not double-charge a displaced generation.
  f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=? WHERE digest=?")
    .run(staleDevice, snapshot.digest);
  const second = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(second));
  await f.service.settled();
  assert.equal(
    f.db.prepare("SELECT published_device FROM workflow_repository_manifest_objects WHERE digest=?").get(snapshot.digest)?.published_device,
    String(liveStat.dev),
  );
  assert.deepEqual(f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=?").all(snapshot.digest), []);
  assert.equal(f.service.status().bytes, f.service.activeSnapshot(snapshot.submissionId)!.artifact.byteCount);

  // Release both claims without running automatic cleanup yet, then simulate another reboot.
  const sched = t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  try {
    await f.service.release(snapshot.submissionId);
    await f.service.release(second.submissionId);
  } finally { sched.mock.restore(); }

  f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=? WHERE digest=?")
    .run(staleDevice, snapshot.digest);
  f.db.prepare("UPDATE workflow_repository_artifacts SET state='cleanup_pending', cleanup_error='deletion_failed' WHERE digest=?")
    .run(snapshot.digest);

  // Observe that reserveRemoval rebinds published_device to the live st_dev in SQLite.
  let observedReboundDevice: unknown;
  const io = nativePlanFiles();
  const restore = interceptRemovalIO(t, {
    renamePlanEntry(...args) {
      if (args[1] === snapshot.digest && observedReboundDevice === undefined) {
        observedReboundDevice = f.db.prepare("SELECT published_device FROM workflow_repository_manifest_objects WHERE digest=?")
          .get(snapshot.digest)?.published_device;
      }
      io.renamePlanEntry(...args);
    },
  });
  try {
    assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  } finally { restore(); }

  assert.equal(observedReboundDevice, String(liveStat.dev));
  assert.equal(existsSync(digestDir), false);
  assert.deepEqual(f.service.artifacts(), []);
  assert.deepEqual(f.db.prepare("SELECT * FROM workflow_repository_digest_removals").all(), []);
  assert.equal(await f.settledBytes(), 0);
});

test("changed st_dev refuses a replaced digest directory with a different inode", async t => {
  const f = fixture(t);
  f.write("file", "original snapshot bytes");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(snapshot));
  const sched = t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  try { await f.service.release(snapshot.submissionId); } finally { sched.mock.restore(); }

  const digestDir = join(f.root, "digests", snapshot.digest);
  const originalStat = lstatSync(digestDir, { bigint: true });
  const staleDevice = String(originalStat.dev + 3n);
  f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=? WHERE digest=?")
    .run(staleDevice, snapshot.digest);

  // Replace the published directory with a freshly created copy (new st_ino, identical valid files).
  const replacement = join(f.root, "replacement-copy");
  cpSync(digestDir, replacement, { recursive: true });
  for (const name of readdirSync(replacement)) chmodSync(join(replacement, name), 0o400);
  rmSync(digestDir, { recursive: true });
  renameSync(replacement, digestDir);
  const replacementStat = lstatSync(digestDir, { bigint: true });
  assert.notEqual(replacementStat.ino, originalStat.ino);

  const charge = f.service.status().bytes;
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(f.service.artifacts()[0]?.cleanupError, "deletion_failed");
  assert.equal(f.service.status().bytes, charge);
  assert.equal(existsSync(digestDir), true);
  assert.equal(lstatSync(digestDir, { bigint: true }).ino, replacementStat.ino);
  assert.equal(
    f.db.prepare("SELECT published_device FROM workflow_repository_manifest_objects WHERE digest=?").get(snapshot.digest)?.published_device,
    staleDevice,
  );
});

for (const target of ["manifest.json", "object"] as const) {
  test(`changed st_dev refuses a digest directory with tampered ${target} even when inode matches`, async t => {
    const f = fixture(t);
    f.write("file", "authentic snapshot content");
    const snapshot = await f.service.promote(await f.prepare(), f.submission());
    assert.ok(f.activate(snapshot));
    const sched = t.mock.method(f.service, "scheduleDigestCleanup", () => {});
    try { await f.service.release(snapshot.submissionId); } finally { sched.mock.restore(); }

    const digestDir = join(f.root, "digests", snapshot.digest);
    const liveStat = lstatSync(digestDir, { bigint: true });
    const staleDevice = String(liveStat.dev + 5n);
    f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=? WHERE digest=?")
      .run(staleDevice, snapshot.digest);

    const fileName = target === "manifest.json" ? "manifest.json" : f.git("hash-object", "file");
    const filePath = join(digestDir, fileName);
    const tampered = Buffer.from("tampered-foreign-bytes");
    rmSync(filePath);
    writeFileSync(filePath, tampered, { mode: 0o400 });
    assert.equal(lstatSync(digestDir, { bigint: true }).ino, liveStat.ino);

    const charge = f.service.status().bytes;
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.equal(f.service.artifacts()[0]?.cleanupError, "deletion_failed");
    assert.equal(f.service.status().bytes, charge);
    assert.deepEqual(readFileSync(filePath), tampered);
    assert.equal(
      f.db.prepare("SELECT published_device FROM workflow_repository_manifest_objects WHERE digest=?").get(snapshot.digest)?.published_device,
      staleDevice,
    );
  });
}

test("cross-volume digest directory is refused even when st_ino matches published_inode", async t => {
  const f = fixture(t);
  f.write("file", "cross-volume guard");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(snapshot));
  const sched = t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  try { await f.service.release(snapshot.submissionId); } finally { sched.mock.restore(); }

  const digestDir = join(realpathSync(f.root), "digests", snapshot.digest);
  const liveStat = lstatSync(digestDir, { bigint: true });
  const foreignDev = liveStat.dev + 99n;
  f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=? WHERE digest=?")
    .run(String(foreignDev), snapshot.digest);

  const fsMod = (await import("node:fs")).default;
  const origLstatSync = fsMod.lstatSync;
  const mock = t.mock.method(fsMod, "lstatSync", (...args: Parameters<typeof origLstatSync>) => {
    const stat = origLstatSync(...args);
    if (stat && String(args[0]) === digestDir && (args[1] as { bigint?: boolean } | undefined)?.bigint) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: foreignDev });
    }
    return stat;
  });
  syncBuiltinESMExports();
  try {
    const charge = f.service.status().bytes;
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
    assert.equal(f.service.artifacts()[0]?.cleanupError, "deletion_failed");
    assert.equal(f.service.status().bytes, charge);
    assert.equal(existsSync(digestDir), true);
    assert.deepEqual(f.db.prepare("SELECT * FROM workflow_repository_digest_removals").all(), []);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("interrupted digest removal ticket with stale device, transit_guard, and file inventory recovers after reboot", async t => {
  const f = fixture(t);
  f.write("file", "interrupted removal payload");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(snapshot));
  const sched = t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  try { await f.service.release(snapshot.submissionId); } finally { sched.mock.restore(); }

  const io = nativePlanFiles();
  let interrupted = false;
  const restore = interceptRemovalIO(t, {
    async stageRemovalFile(...args) {
      if (!interrupted) {
        interrupted = true;
        throw Object.assign(new Error("simulated reboot mid-removal"), { code: "EIO" });
      }
      return io.stageRemovalFile(...args);
    },
  });
  try {
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  } finally { restore(); }
  assert.ok(interrupted);

  const ticket = f.db.prepare("SELECT id, device, inode, transit_guard FROM workflow_repository_digest_removals WHERE digest=?")
    .get(snapshot.digest) as { id: string; device: string; inode: string; transit_guard: string };
  assert.ok(ticket.transit_guard);
  const liveDevice = ticket.device;
  const staleDevice = String(BigInt(liveDevice) + 7n);
  const staleGuard = ticket.transit_guard.split("/").map(part => `${staleDevice}:${part.split(":")[1]}`).join("/");

  const invRow = f.db.prepare("SELECT inventory_json FROM workflow_repository_removal_files WHERE removal_id=?")
    .get(ticket.id) as { inventory_json: string };
  const staleInventory = (JSON.parse(invRow.inventory_json) as Array<{ name: string; identity: string }>)
    .map(entry => ({ name: entry.name, identity: `${staleDevice}:${stripDeviceFromFileIdentity(entry.identity)}` }));

  f.db.prepare("UPDATE workflow_repository_digest_removals SET device=?, transit_guard=? WHERE id=?")
    .run(staleDevice, staleGuard, ticket.id);
  f.db.prepare("UPDATE workflow_repository_removal_files SET inventory_json=? WHERE removal_id=?")
    .run(JSON.stringify(staleInventory), ticket.id);

  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(f.service.artifacts(), []);
  assert.deepEqual(f.db.prepare("SELECT * FROM workflow_repository_digest_removals").all(), []);
  assert.equal(await f.settledBytes(), 0);
});

test("interrupted digest removal ticket refuses tampered file or replaced directory after reboot", async t => {
  const f = fixture(t);
  f.write("file", "protected detached payload");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(snapshot));
  const sched = t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  try { await f.service.release(snapshot.submissionId); } finally { sched.mock.restore(); }

  const io = nativePlanFiles();
  let interrupted = false;
  const restore = interceptRemovalIO(t, {
    async openRemovalSlotsAsync(...args) {
      if (!interrupted) {
        interrupted = true;
        throw Object.assign(new Error("simulated reboot right after detach"), { code: "EIO" });
      }
      return io.openRemovalSlotsAsync(...args);
    },
  });
  try {
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  } finally { restore(); }
  assert.ok(interrupted);

  const ticket = f.db.prepare("SELECT id, device, inode FROM workflow_repository_digest_removals WHERE digest=?")
    .get(snapshot.digest) as { id: string; device: string; inode: string };
  const retiredPath = join(f.root, "digests", `.removing-${ticket.id}`);
  assert.equal(existsSync(retiredPath), true);
  const staleDevice = String(BigInt(ticket.device) + 11n);
  f.db.prepare("UPDATE workflow_repository_digest_removals SET device=? WHERE id=?").run(staleDevice, ticket.id);

  // Replace the detached directory with a new directory carrying the same files (different inode).
  const replacement = join(f.root, "detached-replacement");
  cpSync(retiredPath, replacement, { recursive: true });
  for (const name of readdirSync(replacement)) chmodSync(join(replacement, name), 0o400);
  rmSync(retiredPath, { recursive: true });
  renameSync(replacement, retiredPath);
  const replacedIno = lstatSync(retiredPath, { bigint: true }).ino;
  assert.notEqual(String(replacedIno), ticket.inode);

  const charge = f.service.status().bytes;
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(existsSync(retiredPath), true);
  assert.equal(lstatSync(retiredPath, { bigint: true }).ino, replacedIno);
  assert.equal(f.service.status().bytes, charge);

  // Also test tampered object content inside a staged removal slot with stale device and inventory_json.
  f.write("file", "protected staged payload for tamper check");
  const second = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(second));
  const sched2 = t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  try { await f.service.release(second.submissionId); } finally { sched2.mock.restore(); }

  let paused = false;
  const restore2 = interceptRemovalIO(t, {
    async stageRemovalFile(...args) {
      if (!paused) {
        paused = true;
        throw Object.assign(new Error("simulated reboot inside removals slot"), { code: "EIO" });
      }
      return io.stageRemovalFile(...args);
    },
  });
  try {
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  } finally { restore2(); }
  assert.ok(paused);

  const secondTicket = f.db.prepare("SELECT id, device, inode, transit_guard FROM workflow_repository_digest_removals WHERE digest=?")
    .get(second.digest) as { id: string; device: string; inode: string; transit_guard: string };
  const staleSecondDev = String(BigInt(secondTicket.device) + 13n);
  const staleSecondGuard = secondTicket.transit_guard.split("/").map(part => `${staleSecondDev}:${part.split(":")[1]}`).join("/");
  const secondInv = f.db.prepare("SELECT inventory_json FROM workflow_repository_removal_files WHERE removal_id=?")
    .get(secondTicket.id) as { inventory_json: string };
  const staleSecondInv = (JSON.parse(secondInv.inventory_json) as Array<{ name: string; identity: string }>)
    .map(entry => ({ name: entry.name, identity: `${staleSecondDev}:${stripDeviceFromFileIdentity(entry.identity)}` }));
  f.db.prepare("UPDATE workflow_repository_digest_removals SET device=?, transit_guard=? WHERE id=?")
    .run(staleSecondDev, staleSecondGuard, secondTicket.id);
  f.db.prepare("UPDATE workflow_repository_removal_files SET inventory_json=? WHERE removal_id=?")
    .run(JSON.stringify(staleSecondInv), secondTicket.id);

  // Temporarily open the private removals guard to tamper with the staged object file in place.
  const guardDir = join(f.root, "removals");
  chmodSync(guardDir, 0o700);
  const stagedObj = join(guardDir, "entries", secondTicket.id, f.git("hash-object", "file"));
  const tamperedBytes = Buffer.from("tampered-staged-bytes");
  rmSync(stagedObj);
  writeFileSync(stagedObj, tamperedBytes, { mode: 0o400 });
  chmodSync(guardDir, 0o600);

  const totalCharge = f.service.status().bytes;
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(f.service.status().bytes, totalCharge);
  // Pre-reboot transit_guard keeps the private guard directory locked (0o600) while refusal holds.
  assert.equal(lstatSync(guardDir).mode & 0o777, 0o600);
  chmodSync(guardDir, 0o700);
  assert.deepEqual(readFileSync(stagedObj), tamperedBytes);
});

test("reserveCorruptPublication rebinds stale st_dev only when manifest.json verifies and refuses unverified manifest", async t => {
  const f = fixture(t);
  f.write("file", "corrupt publication reboot test");
  const holder = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(holder));
  const digestDir = join(f.root, "digests", holder.digest);
  const liveStat = lstatSync(digestDir, { bigint: true });
  const staleDevice = String(liveStat.dev + 17n);
  const objName = f.git("hash-object", "file");
  const objPath = join(digestDir, objName);
  const manifestPath = join(digestDir, "manifest.json");
  const validManifest = readFileSync(manifestPath);

  // Subcase 1: stale st_dev + corrupt manifest.json (verifiedManifest === false) MUST be refused.
  f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=? WHERE digest=?")
    .run(staleDevice, holder.digest);
  const corruptManifest = Buffer.from("corrupt-manifest-bytes");
  rmSync(manifestPath);
  writeFileSync(manifestPath, corruptManifest, { mode: 0o400 });
  const unverifiedCandidate = await f.prepare();
  await assert.rejects(f.service.promote(unverifiedCandidate, f.submission()), { code: "artifact_unavailable" });
  assert.deepEqual(
    f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE digest=? AND quarantined=1").all(holder.digest),
    [],
  );
  assert.equal(
    f.db.prepare("SELECT published_device FROM workflow_repository_manifest_objects WHERE digest=?").get(holder.digest)?.published_device,
    staleDevice,
  );
  assert.deepEqual(readFileSync(manifestPath), corruptManifest);
  await f.discardAndWait(unverifiedCandidate);

  // Subcase 2: stale st_dev + valid manifest.json + corrupt object file (verifiedManifest === true) MUST rebind & quarantine.
  rmSync(manifestPath);
  writeFileSync(manifestPath, validManifest, { mode: 0o400 });
  const corruptObj = Buffer.from("corrupt-object-bytes-after-reboot");
  rmSync(objPath);
  writeFileSync(objPath, corruptObj, { mode: 0o400 });
  const fresh = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(fresh));
  const quarantine = f.db.prepare("SELECT id, device, inode, quarantined FROM workflow_repository_digest_removals WHERE digest=? AND quarantined=1")
    .get(holder.digest) as { id: string; device: string; inode: string; quarantined: number } | undefined;
  assert.ok(quarantine);
  assert.equal(quarantine.device, String(liveStat.dev));
  assert.equal(quarantine.inode, String(liveStat.ino));
  assert.equal(
    f.db.prepare("SELECT published_device FROM workflow_repository_manifest_objects WHERE digest=?").get(holder.digest)?.published_device,
    String(liveStat.dev),
  );
  assert.ok(await f.service.verify(fresh, signal));
  // Ensure test cleanup can traverse detaching/ when a quarantined ticket still holds a transit guard.
  const detachingDir = join(f.root, "detaching");
  if (existsSync(detachingDir)) chmodSync(detachingDir, 0o700);
});

test("rebindPublishedDevice leaves NULL published_inode untouched and guards 5-arg rebind by expectedDevice", async t => {
  const f = fixture(t);
  f.write("file", "rebindPublishedDevice null-inode and 5-arg guard");
  const holder = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(holder));
  const digestDir = join(f.root, "digests", holder.digest);
  const liveStat = lstatSync(digestDir, { bigint: true });
  const ownership = new RepositoryOwnership(f.store);

  // 1. Legacy row with published_inode IS NULL: reserveCorruptPublication with verifiedManifest=true
  // must NOT invent a published_device on the NULL-inode manifest row.
  f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=NULL, published_inode=NULL WHERE digest=?")
    .run(holder.digest);
  const ticket = ownership.reserveCorruptPublication(holder.digest, liveStat, 100, true, () => {}, { verifiedRebootRebind: true });
  assert.equal(
    f.db.prepare("SELECT published_device, published_inode FROM workflow_repository_manifest_objects WHERE digest=?")
      .get(holder.digest)?.published_device,
    null,
  );
  f.db.prepare("DELETE FROM workflow_repository_digest_removals WHERE id=?").run(ticket.id);

  // 2. 5-argument rebindRemovalDevice only updates published_device when published_device matches the ticket's prior device.
  const priorDev = String(liveStat.dev + 31n);
  const otherDev = String(liveStat.dev + 32n);
  f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=?, published_inode=? WHERE digest=?")
    .run(otherDev, String(liveStat.ino), holder.digest);
  const removalId = randomUUID();
  f.db.prepare(`INSERT INTO workflow_repository_digest_removals(id, digest, device, inode, byte_count, detached, superseded)
    VALUES(?, ?, ?, ?, 100, 1, 1)`).run(removalId, holder.digest, priorDev, String(liveStat.ino));
  ownership.rebindRemovalDevice(removalId, String(liveStat.dev));
  // Because published_device was otherDev (not priorDev), 5-arg expectedDevice guard leaves it untouched.
  assert.equal(
    f.db.prepare("SELECT published_device FROM workflow_repository_manifest_objects WHERE digest=?").get(holder.digest)?.published_device,
    otherDev,
  );
  // When published_device matches the ticket's prior device, 5-arg rebind updates it to liveDev.
  f.db.prepare("UPDATE workflow_repository_digest_removals SET device=? WHERE id=?").run(otherDev, removalId);
  ownership.rebindRemovalDevice(removalId, String(liveStat.dev));
  assert.equal(
    f.db.prepare("SELECT published_device FROM workflow_repository_manifest_objects WHERE digest=?").get(holder.digest)?.published_device,
    String(liveStat.dev),
  );
});

test("adoptAbandonedPublication rebinds stale st_dev after manifest verification and refuses tampered manifest or retired inode", async t => {
  const f = fixture(t);
  f.write("file", "abandoned publication adoption across reboot");
  const holder = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(holder));
  const digestDir = join(f.root, "digests", holder.digest);
  const liveStat = lstatSync(digestDir, { bigint: true });
  const staleDevice = String(liveStat.dev + 19n);

  // Seed an abandoned pending directory claiming the same digest and inode with a pre-reboot device.
  const seedAbandoned = (id: string, nonce: string, device: string) => {
    const pendingDir = join(realpathSync(f.root), "pending", id);
    mkdirSync(pendingDir, { mode: 0o700, recursive: true });
    const pendingStat = lstatSync(pendingDir, { bigint: true });
    const marker = {
      id,
      nonce,
      kind: "pending",
      createdAt: Date.now(),
      directory: { dev: device, ino: String(pendingStat.ino) },
      sealed: { digest: holder.digest, device, inode: String(liveStat.ino), bytes: f.service.activeSnapshot(holder.submissionId)!.artifact.byteCount },
    };
    writeFileSync(join(pendingDir, "owner.json"), JSON.stringify(marker), { mode: 0o600 });
    writeFileSync(join(pendingDir, "promotion"), holder.digest, { mode: 0o600 });
    f.db.prepare(`INSERT INTO workflow_repository_digest_removals
      (id, digest, device, inode, byte_count, detached, superseded, rollback_nonce, rollback_entry, rollback_phase)
      VALUES(?, ?, ?, ?, ?, 1, 1, ?, 'artifact', 'reserved')`)
      .run(id, holder.digest, device, String(liveStat.ino), marker.sealed.bytes, nonce);
    return pendingDir;
  };

  // Subcase 1: retired removal with same inode (even with stale device) blocks adoption.
  const retiredId = randomUUID();
  f.db.prepare(`INSERT INTO workflow_repository_digest_removals
    (id, digest, device, inode, byte_count, detached, directory_removed, superseded)
    VALUES(?, ?, ?, ?, 10, 1, 1, 0)`).run(retiredId, holder.digest, staleDevice, String(liveStat.ino));
  f.db.prepare("UPDATE workflow_repository_manifest_objects SET published_device=? WHERE digest=?")
    .run(staleDevice, holder.digest);
  const ownership = new RepositoryOwnership(f.store);
  const blockedId = randomUUID(), blockedNonce = randomUUID();
  const blockedPending = seedAbandoned(blockedId, blockedNonce, staleDevice);
  assert.equal(ownership.adoptAbandonedPublication(holder.digest, liveStat, { verifiedRebootRebind: true }), false);
  f.db.prepare("DELETE FROM workflow_repository_digest_removals WHERE id IN (?, ?)").run(retiredId, blockedId);
  rmSync(blockedPending, { recursive: true });

  // Subcase 2: stale st_dev + tampered manifest.json -> recoverAbandonedPublication MUST refuse adoption.
  const manifestPath = join(digestDir, "manifest.json");
  const validManifest = readFileSync(manifestPath);
  const tamperedId = randomUUID(), tamperedNonce = randomUUID();
  const tamperedPending = seedAbandoned(tamperedId, tamperedNonce, staleDevice);
  rmSync(manifestPath);
  writeFileSync(manifestPath, Buffer.from("tampered-manifest-blocks-adoption"), { mode: 0o400 });
  const tamperedResult = await f.service.reconcile();
  assert.equal(tamperedResult.deleted, 0);
  assert.ok(tamperedResult.orphans >= 1);
  assert.equal(
    f.db.prepare("SELECT rollback_phase FROM workflow_repository_digest_removals WHERE id=?").get(tamperedId)?.rollback_phase,
    "reserved",
  );
  assert.equal(
    f.db.prepare("SELECT published_device FROM workflow_repository_manifest_objects WHERE digest=?").get(holder.digest)?.published_device,
    staleDevice,
  );
  rmSync(manifestPath);
  writeFileSync(manifestPath, validManifest, { mode: 0o400 });
  f.db.prepare("DELETE FROM workflow_repository_digest_removals WHERE id=?").run(tamperedId);
  rmSync(tamperedPending, { recursive: true });

  // Subcase 3: stale st_dev + valid published manifest -> recoverAbandonedPublication verifies manifest, adopts & rebinds.
  const adoptId = randomUUID(), adoptNonce = randomUUID();
  const adoptPending = seedAbandoned(adoptId, adoptNonce, staleDevice);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.equal(existsSync(adoptPending), false);
  assert.deepEqual(f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE id=?").all(adoptId), []);
  assert.equal(
    f.db.prepare("SELECT published_device FROM workflow_repository_manifest_objects WHERE digest=?").get(holder.digest)?.published_device,
    String(liveStat.dev),
  );
  assert.ok(await f.service.verify(holder, signal));
});

test("rebindInventoryIfNeeded recovers staged sibling files after reboot and refuses a tampered sibling file", async t => {
  const f = fixture(t);
  f.write("file", "staged sibling recovery payload");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(snapshot));
  const sched = t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  try { await f.service.release(snapshot.submissionId); } finally { sched.mock.restore(); }

  const io = nativePlanFiles();
  let interrupted = false;
  const restore = interceptRemovalIO(t, {
    async unlinkEntryAt(...args) {
      if (!interrupted && String(args[1]).includes(".file.")) {
        interrupted = true;
        throw Object.assign(new Error("simulated reboot during staged unlinks"), { code: "EIO" });
      }
      return io.unlinkEntryAt(...args);
    },
  });
  try {
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  } finally { restore(); }
  assert.ok(interrupted);

  const ticket = f.db.prepare("SELECT id, device, inode, transit_guard FROM workflow_repository_digest_removals WHERE digest=?")
    .get(snapshot.digest) as { id: string; device: string; inode: string; transit_guard: string };
  const invRow = f.db.prepare("SELECT phase, inventory_json FROM workflow_repository_removal_files WHERE removal_id=?")
    .get(ticket.id) as { phase: string; inventory_json: string };
  assert.equal(invRow.phase, "staged");
  const staleDevice = String(BigInt(ticket.device) + 23n);
  const staleGuard = ticket.transit_guard.split("/").map(part => `${staleDevice}:${part.split(":")[1]}`).join("/");
  const staleInventory = (JSON.parse(invRow.inventory_json) as Array<{ name: string; identity: string }>)
    .map(entry => ({ name: entry.name, identity: `${staleDevice}:${stripDeviceFromFileIdentity(entry.identity)}` }));
  f.db.prepare("UPDATE workflow_repository_digest_removals SET device=?, transit_guard=? WHERE id=?")
    .run(staleDevice, staleGuard, ticket.id);
  f.db.prepare("UPDATE workflow_repository_removal_files SET inventory_json=? WHERE removal_id=?")
    .run(JSON.stringify(staleInventory), ticket.id);

  // Tamper with a staged sibling file first: replay MUST refuse and preserve it.
  const guardDir = join(f.root, "removals");
  const objName = f.git("hash-object", "file");
  const stagedSibling = join(guardDir, "entries", `${ticket.id}.file.${objName}`);
  chmodSync(guardDir, 0o700);
  const originalBytes = readFileSync(stagedSibling);
  const tamperedBytes = Buffer.from("tampered-staged-sibling");
  rmSync(stagedSibling);
  writeFileSync(stagedSibling, tamperedBytes, { mode: 0o400 });
  chmodSync(guardDir, 0o600);

  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  chmodSync(guardDir, 0o700);
  assert.deepEqual(readFileSync(stagedSibling), tamperedBytes);
  // Restore original bytes & exact inode identity in inventory_json with stale device prefix, then replay MUST recover.
  rmSync(stagedSibling);
  writeFileSync(stagedSibling, originalBytes, { mode: 0o400 });
  const restoredFd = openSync(stagedSibling, constants.O_RDONLY);
  let restoredLiveIdentity: string;
  try { restoredLiveIdentity = io.heldRemovalFileIdentity(restoredFd); } finally { closeSync(restoredFd); }
  chmodSync(guardDir, 0o600);
  const restoredStaleInventory = staleInventory.map(entry =>
    entry.name === objName ? { name: entry.name, identity: `${staleDevice}:${stripDeviceFromFileIdentity(restoredLiveIdentity)}` } : entry,
  );
  f.db.prepare("UPDATE workflow_repository_removal_files SET inventory_json=? WHERE removal_id=?")
    .run(JSON.stringify(restoredStaleInventory), ticket.id);

  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(f.service.artifacts(), []);
  assert.deepEqual(f.db.prepare("SELECT * FROM workflow_repository_digest_removals").all(), []);
  assert.equal(await f.settledBytes(), 0);
});

test("prepareRebootDetach recovers a snapshot staged in detaching/entries under a legacy two-part transit_guard", async t => {
  const f = fixture(t);
  f.write("file", "detaching staged slot recovery");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(snapshot));
  const sched = t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  try { await f.service.release(snapshot.submissionId); } finally { sched.mock.restore(); }

  const io = nativePlanFiles();
  let interrupted = false;
  const restore = interceptRemovalIO(t, {
    renamePlanEntry(...args) {
      // Allow moving digests/<digest> -> detaching/entries/<id>, then abort right before moving to .removing-<id>.
      if (!interrupted && String(args[2]).startsWith(".removing-")) {
        interrupted = true;
        throw Object.assign(new Error("simulated reboot mid-detach in detaching/entries"), { code: "EIO" });
      }
      io.renamePlanEntry(...args);
    },
  });
  try {
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  } finally { restore(); }
  assert.ok(interrupted);

  const ticket = f.db.prepare("SELECT id, device, inode, transit_guard FROM workflow_repository_digest_removals WHERE digest=?")
    .get(snapshot.digest) as { id: string; device: string; inode: string; transit_guard: string | null };
  // The snapshot is now staged inside detaching/entries/<id>; seed a legacy two-part guard with stale device.
  const detachingGuard = join(f.root, "detaching");
  const detachingEntries = join(detachingGuard, "entries");
  chmodSync(detachingGuard, 0o700);
  const guardStat = lstatSync(detachingGuard, { bigint: true });
  const entriesStat = lstatSync(detachingEntries, { bigint: true });
  assert.equal(existsSync(join(detachingEntries, ticket.id)), true);
  chmodSync(detachingGuard, 0o600);

  const staleDevice = String(guardStat.dev + 29n);
  // Legacy two-part guard format: "<staleDev>:<guardIno>/<staleDev>:<entriesIno>" (no parent component).
  const legacyTwoPartGuard = `${staleDevice}:${guardStat.ino}/${staleDevice}:${entriesStat.ino}`;
  const wrongGuard = `${staleDevice}:${guardStat.ino + 1n}/${staleDevice}:${entriesStat.ino}`;

  // Wrong guard inode MUST be refused and keep the staged directory intact.
  f.db.prepare("UPDATE workflow_repository_digest_removals SET device=?, detached=0, transit_guard=? WHERE id=?")
    .run(staleDevice, wrongGuard, ticket.id);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  chmodSync(detachingGuard, 0o700);
  assert.equal(existsSync(join(detachingEntries, ticket.id)), true);
  chmodSync(detachingGuard, 0o600);

  // Valid legacy two-part guard with stale device MUST rebind via prepareRebootDetach and drain cleanly.
  f.db.prepare("UPDATE workflow_repository_digest_removals SET device=?, detached=0, transit_guard=? WHERE id=?")
    .run(staleDevice, legacyTwoPartGuard, ticket.id);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(f.service.artifacts(), []);
  assert.deepEqual(f.db.prepare("SELECT * FROM workflow_repository_digest_removals").all(), []);
  assert.equal(await f.settledBytes(), 0);
});

test("publicationEntry refuses a cross-volume directory matching a reserved removal inode", async t => {
  const f = fixture(t);
  f.write("file", "cross-volume publicationEntry guard");
  const holder = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(holder));
  const digestDir = join(realpathSync(f.root), "digests", holder.digest);
  const liveStat = lstatSync(digestDir, { bigint: true });
  const foreignDev = liveStat.dev + 77n;

  // Seed an active (non-superseded) removal reservation for this digest with foreignDev + real ino.
  const removalId = randomUUID();
  f.db.prepare(`INSERT INTO workflow_repository_digest_removals(id, digest, device, inode, byte_count, detached, superseded)
    VALUES(?, ?, ?, ?, 10, 0, 0)`).run(removalId, holder.digest, String(foreignDev), String(liveStat.ino));

  const fsPromises = (await import("node:fs/promises")).default;
  const origLstat = fsPromises.lstat;
  const mock = t.mock.method(fsPromises, "lstat", async (...args: Parameters<typeof origLstat>) => {
    const stat = await origLstat(...args);
    if (String(args[0]) === digestDir && (args[1] as { bigint?: boolean } | undefined)?.bigint) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: foreignDev });
    }
    return stat;
  });
  syncBuiltinESMExports();
  try {
    const candidate = await f.prepare();
    await assert.rejects(f.service.promote(candidate, f.submission()), { code: "artifact_unavailable" });
    // Directory was neither detached nor removed.
    assert.equal(existsSync(digestDir), true);
    assert.equal(existsSync(join(f.root, "digests", `.removing-${removalId}`)), false);
    await f.discardAndWait(candidate);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("finishSlot rebinds a stale-device empty receipt directory after reboot and refuses a non-empty receipt directory", async t => {
  const f = fixture(t);
  f.write("file", "receipt directory reboot recovery");
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(snapshot));
  const sched = t.mock.method(f.service, "scheduleDigestCleanup", () => {});
  try { await f.service.release(snapshot.submissionId); } finally { sched.mock.restore(); }

  const io = nativePlanFiles();
  let interrupted = false;
  const restore = interceptRemovalIO(t, {
    async unlinkEntryAt(...args) {
      // Interrupt right after replaceEmptyDirectoryAt installed the receipt (directory unlink passes numeric fd).
      if (!interrupted && typeof args[2] === "number") {
        interrupted = true;
        throw Object.assign(new Error("simulated reboot with installed receipt directory"), { code: "EIO" });
      }
      return io.unlinkEntryAt(...args);
    },
  });
  try {
    assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  } finally { restore(); }
  assert.ok(interrupted);

  const ticket = f.db.prepare("SELECT id, device, inode, receipt_inode, transit_guard FROM workflow_repository_digest_removals WHERE digest=?")
    .get(snapshot.digest) as { id: string; device: string; inode: string; receipt_inode: string | null; transit_guard: string | null };
  assert.ok(ticket.receipt_inode);
  const guardDir = join(f.root, "removals");
  const receiptDir = join(guardDir, "entries", ticket.id);
  chmodSync(guardDir, 0o700);
  const receiptStat = lstatSync(receiptDir, { bigint: true });
  assert.equal(String(receiptStat.ino), ticket.receipt_inode);
  const staleDevice = String(receiptStat.dev + 37n);
  const staleGuard = ticket.transit_guard
    ? ticket.transit_guard.split("/").map(part => `${staleDevice}:${part.split(":")[1]}`).join("/")
    : null;

  // Negative case: a receipt directory containing a stray file MUST be refused under a stale st_dev.
  const strayFile = join(receiptDir, "stray");
  writeFileSync(strayFile, "must-not-delete");
  chmodSync(guardDir, 0o600);
  f.db.prepare("UPDATE workflow_repository_digest_removals SET device=?, transit_guard=?, directory_removed=0 WHERE id=?")
    .run(staleDevice, staleGuard, ticket.id);

  const charge = f.service.status().bytes;
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 0 });
  assert.equal(f.service.status().bytes, charge);
  chmodSync(guardDir, 0o700);
  assert.equal(readFileSync(strayFile, "utf8"), "must-not-delete");
  assert.equal(
    f.db.prepare("SELECT device FROM workflow_repository_digest_removals WHERE id=?").get(ticket.id)?.device,
    staleDevice,
  );

  // Positive case: once the receipt directory is empty, finishSlot rebinds the stale device and completes drain.
  rmSync(strayFile);
  chmodSync(guardDir, 0o600);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(f.service.artifacts(), []);
  assert.deepEqual(f.db.prepare("SELECT * FROM workflow_repository_digest_removals").all(), []);
  assert.equal(await f.settledBytes(), 0);
});
