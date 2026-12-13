// Repository artifact supervisor leases, provider workers and cleanup receipt journals.
import { waitForWorkerObservation } from "./helpers/worker-observation.ts";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { basename, dirname, join, relative } from "node:path";
import {
  linkSync,
  readlinkSync,
  chmodSync,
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
import {
  REPOSITORY_DEFAULT_BUDGETS,
  REPOSITORY_OPERATION_IDS,
  type PersonaWorkloadRequest,
} from "../src/shared/repository-access.ts";
import { RepositoryArtifactStorage } from "../src/server/workflows/repository-artifact/storage.ts";
import { cleanupWithSyscallFaults } from "./helpers/repository-cleanup-syscalls.ts";
import { deferred } from "./helpers/deferred.ts";
import {
  signal,
  fixture,
  cleanup,
  withdrawnDirectory,
  boundWithdrawalTicket,
  issueInterruptedCleanup,
  beforePayloadRemoval,
} from "./helpers/repository-artifact-fixture.ts";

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
