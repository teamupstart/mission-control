// Repository artifact cleanup tickets, staging removal, rollback and replay.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { basename, dirname, join } from "node:path";
import {
  linkSync,
  chmodSync,
  cpSync,
  truncateSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { nativePlanFiles } from "../src/server/plans/native.ts";
import { stripDeviceFromFileIdentity } from "../src/server/workflows/repository-artifact/identity.ts";
import { RepositoryArtifactStorage } from "../src/server/workflows/repository-artifact/storage.ts";
import { RepositoryOwnership } from "../src/server/workflows/repository-artifact/ownership.ts";
import { cleanupWithSyscallFaults } from "./helpers/repository-cleanup-syscalls.ts";
import { deferred } from "./helpers/deferred.ts";
import {
  interceptRemovalIO,
  signal,
  fixture,
  interruptedCapture,
  cleanup,
  withdrawnDirectory,
  boundWithdrawalTicket,
  issueInterruptedCleanup,
  beforePayloadRemoval,
} from "./helpers/repository-artifact-fixture.ts";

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

test("abandoned pending allocation and reader lease receipt survive macOS reboot st_dev reassignment", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "reboot-safe staging and lease");

  // Materialize a reader lease and capture an abandoned pending allocation before seeding stale tickets
  // (interruptedCapture runs startup reconciliation in a child process).
  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(snapshot));
  const candidate = interruptedCapture(f);
  const lease = await f.service.materialize(f.request(snapshot), signal);

  const pendingParent = realpathSync(join(f.root, "pending"));
  const pendingPath = join(pendingParent, candidate.id);
  const pendingStat = lstatSync(pendingPath, { bigint: true });
  const stalePendingDev = String(pendingStat.dev + 5n);
  const pendingOwnerPath = join(pendingPath, "owner.json");
  const pendingMarker = JSON.parse(readFileSync(pendingOwnerPath, "utf8"));
  pendingMarker.directory.dev = stalePendingDev;
  if (pendingMarker.sealed) pendingMarker.sealed.device = stalePendingDev;
  writeFileSync(pendingOwnerPath, JSON.stringify(pendingMarker));
  const stalePendingTicket = [pendingMarker.id, stalePendingDev, String(pendingStat.ino), pendingMarker.nonce, "cleanup"].join(".");
  linkSync(pendingOwnerPath, join(pendingParent, stalePendingTicket));

  const leasesParent = realpathSync(join(f.root, "leases"));
  const leasePath = realpathSync(lease.objectDirectory);
  const leaseId = basename(leasePath);
  const leaseStat = lstatSync(leasePath, { bigint: true });
  const staleLeaseDev = String(leaseStat.dev + 5n);
  const leaseOwnerPath = join(leasePath, "owner.json");
  const leaseMarker = JSON.parse(readFileSync(leaseOwnerPath, "utf8"));
  leaseMarker.directory.dev = staleLeaseDev;
  leaseMarker.reader.device = staleLeaseDev;
  writeFileSync(leaseOwnerPath, JSON.stringify(leaseMarker));
  const staleLeaseReceipt = `${leaseId}.${staleLeaseDev}.${leaseStat.ino}.releasing`;
  linkSync(leaseOwnerPath, join(leasesParent, staleLeaseReceipt));

  assert.deepEqual(await f.service.reconcile(), { deleted: 2, orphans: 0 });
  assert.deepEqual(readdirSync(pendingParent), []);
  assert.deepEqual(readdirSync(leasesParent), []);
  assert.equal(storage.hasCharge(pendingPath), false);
  assert.equal(storage.hasCharge(leasePath), false);

  // 3. Refusal: stale reader lease receipt whose directory was replaced (different inode) stays untouched.
  const secondLease = await f.service.materialize(f.request(snapshot), signal);
  const secondLeasePath = realpathSync(secondLease.objectDirectory);
  const secondLeaseId = basename(secondLeasePath);
  const secondStat = lstatSync(secondLeasePath, { bigint: true });
  const secondOwnerPath = join(secondLeasePath, "owner.json");
  const secondMarker = JSON.parse(readFileSync(secondOwnerPath, "utf8"));
  const staleSecondDev = String(secondStat.dev + 9n);
  secondMarker.directory.dev = staleSecondDev;
  secondMarker.reader.device = staleSecondDev;
  writeFileSync(secondOwnerPath, JSON.stringify(secondMarker));
  const staleSecondReceipt = `${secondLeaseId}.${staleSecondDev}.${secondStat.ino}.releasing`;
  linkSync(secondOwnerPath, join(leasesParent, staleSecondReceipt));

  // Replace lease directory with a newly created directory (different inode).
  const replacedLease = join(f.root, "replaced-lease");
  cpSync(secondLeasePath, replacedLease, { recursive: true });
  rmSync(secondLeasePath, { recursive: true });
  renameSync(replacedLease, secondLeasePath);
  const replacedLeaseIno = lstatSync(secondLeasePath, { bigint: true }).ino;
  assert.notEqual(replacedLeaseIno, secondStat.ino);

  const result = await f.service.reconcile();
  assert.equal(result.deleted, 0);
  assert.ok(result.orphans >= 1);
  assert.equal(existsSync(secondLeasePath), true);
  assert.equal(lstatSync(secondLeasePath, { bigint: true }).ino, replacedLeaseIno);
});

test("interrupted rollback ticket recovers after macOS reboot st_dev reassignment", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "rollback payload across reboot");

  const candidate = await f.prepare();
  const pendingParent = realpathSync(join(f.root, "pending"));
  const pendingPath = join(pendingParent, candidate.id);
  const io = nativePlanFiles();
  let interrupted = false;
  const restore = interceptRemovalIO(t, {
    async openRemovalSlotsAsync(...args) {
      if (!interrupted) {
        interrupted = true;
        throw Object.assign(new Error("simulated reboot mid-rollback"), { code: "EIO" });
      }
      return io.openRemovalSlotsAsync(...args);
    },
  });
  try {
    await f.service.discard(candidate);
    await f.service.settled();
  } finally { restore(); }
  assert.ok(interrupted);

  const ticket = f.db.prepare("SELECT id, device, inode FROM workflow_repository_digest_removals WHERE id=?")
    .get(candidate.id) as { id: string; device: string; inode: string };
  assert.ok(ticket);
  const staleDevice = String(BigInt(ticket.device) + 6n);
  const ownerPath = join(pendingPath, "owner.json");
  const marker = JSON.parse(readFileSync(ownerPath, "utf8"));
  marker.directory.dev = staleDevice;
  if (marker.sealed) marker.sealed.device = staleDevice;
  writeFileSync(ownerPath, JSON.stringify(marker));

  f.db.prepare("UPDATE workflow_repository_digest_removals SET device=? WHERE id=?").run(staleDevice, ticket.id);
  const invRow = f.db.prepare("SELECT inventory_json FROM workflow_repository_removal_files WHERE removal_id=?")
    .get(ticket.id) as { inventory_json: string } | undefined;
  if (invRow) {
    const staleInventory = (JSON.parse(invRow.inventory_json) as Array<{ name: string; identity: string }>)
      .map(entry => ({ name: entry.name, identity: `${staleDevice}:${stripDeviceFromFileIdentity(entry.identity)}` }));
    f.db.prepare("UPDATE workflow_repository_removal_files SET inventory_json=? WHERE removal_id=?")
      .run(JSON.stringify(staleInventory), ticket.id);
  }

  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(readdirSync(pendingParent), []);
  assert.deepEqual(f.db.prepare("SELECT * FROM workflow_repository_digest_removals WHERE id=?").all(ticket.id), []);
  assert.equal(storage.hasCharge(pendingPath), false);
});

test("binding cleanup ticket survives macOS reboot st_dev reassignment", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "binding ticket across reboot");

  const candidate = interruptedCapture(f);
  const pendingParent = realpathSync(join(f.root, "pending"));
  const pendingPath = join(pendingParent, candidate.id);
  const pendingStat = lstatSync(pendingPath, { bigint: true });
  const staleDev = String(pendingStat.dev + 15n);
  const ownerPath = join(pendingPath, "owner.json");
  const marker = JSON.parse(readFileSync(ownerPath, "utf8"));
  marker.directory.dev = staleDev;
  if (marker.sealed) marker.sealed.device = staleDev;
  writeFileSync(ownerPath, JSON.stringify(marker));

  const staleBase = [marker.id, staleDev, String(pendingStat.ino), marker.nonce, "cleanup"].join(".");
  const captured = join(pendingParent, staleBase + ".removing");
  const bindingProof = join(pendingParent, staleBase + ".binding");
  linkSync(ownerPath, bindingProof);
  renameSync(pendingPath, captured);

  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(readdirSync(pendingParent), []);
  assert.equal(storage.hasCharge(pendingPath), false);
});

test("legacy .recover cleanup ticket survives macOS reboot st_dev reassignment and refuses wrong nonce or inode", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "legacy recover ticket across reboot");

  const candidate = interruptedCapture(f);
  const pendingParent = realpathSync(join(f.root, "pending"));
  const pendingPath = join(pendingParent, candidate.id);
  const pendingStat = lstatSync(pendingPath, { bigint: true });
  const staleDev = String(pendingStat.dev + 19n);

  // Strip directory and sealed fields from owner.json to create a legacy pending allocation without allocation identity.
  const ownerPath = join(pendingPath, "owner.json");
  const { id, nonce, kind, createdAt } = JSON.parse(readFileSync(ownerPath, "utf8"));
  writeFileSync(ownerPath, JSON.stringify({ id, nonce, kind, createdAt }));

  // Negative case 1: wrong nonce in stale-device .recover ticket must not be picked up.
  const wrongNonceTicket = join(pendingParent, [id, staleDev, String(pendingStat.ino), randomUUID(), "cleanup", "recover"].join("."));
  linkSync(ownerPath, wrongNonceTicket);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.equal(existsSync(pendingPath), true);
  rmSync(wrongNonceTicket);

  // Negative case 2: wrong inode in stale-device .recover ticket must not be picked up.
  const wrongInodeTicket = join(pendingParent, [id, staleDev, String(pendingStat.ino + 1n), nonce, "cleanup", "recover"].join("."));
  linkSync(ownerPath, wrongInodeTicket);
  assert.deepEqual(await f.service.reconcile(), { deleted: 0, orphans: 1 });
  assert.equal(existsSync(pendingPath), true);
  rmSync(wrongInodeTicket);

  // Positive case: matching id, inode, and nonce with stale st_dev rebinds to live device and drains cleanly.
  const validStaleRecoverTicket = join(pendingParent, [id, staleDev, String(pendingStat.ino), nonce, "cleanup", "recover"].join("."));
  linkSync(ownerPath, validStaleRecoverTicket);
  assert.deepEqual(await f.service.reconcile(), { deleted: 1, orphans: 0 });
  assert.deepEqual(readdirSync(pendingParent), []);
  assert.equal(storage.hasCharge(pendingPath), false);
});

test("cross-volume pending allocation, cleanup ticket, and reader lease receipt are refused", async t => {
  const storage = new RepositoryArtifactStorage();
  const f = fixture(t, "sha1", storage);
  f.write("file", "cross-volume allocation guard");

  const snapshot = await f.service.promote(await f.prepare(), f.submission());
  assert.ok(f.activate(snapshot));
  const candidate = interruptedCapture(f);
  const lease = await f.service.materialize(f.request(snapshot), signal);
  const leaseWithoutReceipt = await f.service.materialize(f.request(snapshot), signal);

  const pendingParent = realpathSync(join(f.root, "pending"));
  const pendingPath = join(pendingParent, candidate.id);
  const pendingStat = lstatSync(pendingPath, { bigint: true });
  const foreignDev = pendingStat.dev + 88n;

  // Give pending/<id> a cleanup ticket whose device matches foreignDev, while pending/ stays on live dev.
  const pendingOwner = join(pendingPath, "owner.json");
  const pendingMarker = JSON.parse(readFileSync(pendingOwner, "utf8"));
  pendingMarker.directory.dev = String(foreignDev);
  writeFileSync(pendingOwner, JSON.stringify(pendingMarker));
  const pendingTicket = join(pendingParent, [pendingMarker.id, String(foreignDev), String(pendingStat.ino), pendingMarker.nonce, "cleanup"].join("."));
  linkSync(pendingOwner, pendingTicket);

  const leasesParent = realpathSync(join(f.root, "leases"));
  const leasePath = realpathSync(lease.objectDirectory);
  const leaseId = basename(leasePath);
  const leaseStat = lstatSync(leasePath, { bigint: true });
  const leaseOwner = join(leasePath, "owner.json");
  const leaseMarker = JSON.parse(readFileSync(leaseOwner, "utf8"));
  leaseMarker.directory.dev = String(foreignDev);
  leaseMarker.reader.device = String(foreignDev);
  writeFileSync(leaseOwner, JSON.stringify(leaseMarker));
  const leaseReceipt = join(leasesParent, `${leaseId}.${foreignDev}.${leaseStat.ino}.releasing`);
  linkSync(leaseOwner, leaseReceipt);

  // Also test marked() + handoffReaderLease() for an unmarked-ticket cross-volume lease directory.
  const bareLeasePath = realpathSync(leaseWithoutReceipt.objectDirectory);
  const bareLeaseId = basename(bareLeasePath);
  const bareLeaseOwner = join(bareLeasePath, "owner.json");
  const bareMarker = JSON.parse(readFileSync(bareLeaseOwner, "utf8"));
  bareMarker.directory.dev = String(foreignDev);
  bareMarker.reader.device = String(foreignDev);
  writeFileSync(bareLeaseOwner, JSON.stringify(bareMarker));
  // Mark bareLeaseId non-live so reconcile() attempts marked() -> handoffReaderLease().
  (f.service as unknown as { live: Set<string> }).live.delete(bareLeaseId);

  const crossVolumePaths = new Set([pendingPath, leasePath, bareLeasePath]);
  const fsMod = (await import("node:fs")).default;
  const fsPromises = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const origLstatSync = fsMod.lstatSync;
  const origLstat = fsPromises.lstat;
  const origOpen = fsPromises.open;
  const mockLstatSync = t.mock.method(fsMod, "lstatSync", (...args: Parameters<typeof origLstatSync>) => {
    const stat = origLstatSync(...args);
    if (stat && crossVolumePaths.has(String(args[0])) && (args[1] as { bigint?: boolean } | undefined)?.bigint) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: foreignDev });
    }
    return stat;
  });
  const mockLstat = t.mock.method(fsPromises, "lstat", async (...args: Parameters<typeof origLstat>) => {
    const stat = await origLstat(...args);
    if (crossVolumePaths.has(String(args[0])) && (args[1] as { bigint?: boolean } | undefined)?.bigint) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: foreignDev });
    }
    return stat;
  });
  const mockOpen = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof origOpen>) => {
    const handle = await origOpen(...args);
    if (crossVolumePaths.has(String(args[0]))) {
      const origStat = handle.stat.bind(handle);
      t.mock.method(handle, "stat", async (...statArgs: Parameters<typeof origStat>) => {
        const stat = await origStat(...statArgs);
        if ((statArgs[0] as { bigint?: boolean } | undefined)?.bigint) {
          return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: foreignDev });
        }
        return stat;
      });
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    const result = await f.service.reconcile();
    assert.equal(result.deleted, 0);
    assert.equal(result.orphans, 3);
    assert.equal(existsSync(pendingPath), true);
    assert.equal(existsSync(pendingTicket), true);
    assert.equal(existsSync(leasePath), true);
    assert.equal(existsSync(leaseReceipt), true);
    assert.equal(existsSync(bareLeasePath), true);
  } finally {
    mockLstatSync.mock.restore();
    mockLstat.mock.restore();
    mockOpen.mock.restore();
    syncBuiltinESMExports();
  }
});
