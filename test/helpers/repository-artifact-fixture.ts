// Fixtures and I/O interceptors shared by the split workflow-repository-artifact test files.
import { cleanupBinding } from "../../src/server/workflows/repository-artifact/cleanup-native.ts";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import {
  linkSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { deflateSync } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { openDb } from "../../src/server/db.ts";
import { nativePlanFiles } from "../../src/server/plans/native.ts";
import { clearWorkflowTables, WorkflowStore } from "../../src/server/workflows/store.ts";
import { WorkflowRepositoryArtifactService } from "../../src/server/workflows/repository-artifact/service.ts";
import { RepositoryArtifactStorage } from "../../src/server/workflows/repository-artifact/storage.ts";
import type { RepositoryMaterializationRequest } from "../../src/server/workflows/persona-workload/contracts.ts";
import { ensureNativeStateLockAddon } from "./native-state-lock.ts";
import { tempDir } from "../temp-root.mjs";

export const nativeAddon = ensureNativeStateLockAddon();
export function interceptRemovalIO(t: TestContext, overrides: Partial<Pick<ReturnType<typeof nativePlanFiles>, "renamePlanEntry" | "unlinkEntryAt" | "readBoundedRemovalFiles" | "stageRemovalFile" | "linkMissingEntry" | "removePlanDirectory" | "openRemovalSlots" | "openRemovalSlotsAsync">>) {
  const addon = createRequire(import.meta.url).cache[nativeAddon]!;
  const original = addon.exports;
  const replacement = Object.create(original, Object.getOwnPropertyDescriptors(overrides));
  addon.exports = replacement;
  const restore = () => { if (addon.exports === replacement) addon.exports = original; };
  t.after(restore);
  return restore;
}
export const signal = new AbortController().signal;
/**
 * The budget for every wait on BACKGROUND settlement in this file: a scheduled digest cleanup,
 * a background disposal, a released lease. That work is scheduled with `setImmediate` and runs
 * as an asynchronous pass of file-system work, so nothing in it is time-based - but
 * `t.waitFor`'s default one-second budget is, and with the full suite's test files running
 * concurrently that pass can take longer than a second to finish. The assertion is "this
 * eventually settles", not "this settles within a second", so the budget is a ceiling well
 * inside each test's own timeout. A final charged total needs no budget: read it with
 * `f.settledBytes()`, which waits for the service's own background work to finish.
 */
export const SETTLED = { timeout: 10_000 } as const;

export async function interceptAllocationSync(t: TestContext, allocation: () => string | undefined, intercept: (path: string) => void) {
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


export function fixture(t: TestContext, format = "sha1", storage?: RepositoryArtifactStorage) {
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
    // A test can replace the service to simulate a restart, so settle whichever one owns the root now.
    await service.settled();
    await WorkflowRepositoryArtifactService.forRoot(store, root).settled();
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
    /** The charged total once every background cleanup this service started has finished. */
    async settledBytes() {
      await service.settled();
      return service.status().bytes;
    },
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
export function interruptedCapture(f: ReturnType<typeof fixture>, submissionId?: string) {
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


// Intercept only sync on the held digest namespace descriptor.
export async function interceptDigestSync(t: TestContext, parent: string, intercept: () => void) {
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

// Build specific commit graphs and trees, including entries a checkout cannot represent.
export function objects(checkout: string) {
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

export const cleanup = cleanupBinding();

export function withdrawnDirectory(path: string) {
  const dir = lstatSync(path, { bigint: true });
  const { nonce } = JSON.parse(readFileSync(join(path, "owner.json"), "utf8"));
  return path + "." + dir.dev + "." + dir.ino + "." + nonce + ".cleanup.removing";
}

export function boundWithdrawalTicket(captured: string) {
  const journal = join(dirname(dirname(captured)), ".repository-cleanup", "entries", basename(captured) + ".payload");
  const stat = lstatSync(journal, { bigint: true });
  const inventory = lstatSync(join(journal, "observed"), { bigint: true });
  return captured.replace(/\.removing$/, "." + [stat.dev, stat.ino, inventory.dev, inventory.ino, "withdrawn"].join("."));
}

// Recreate a durable payload-cleanup ticket left by an interrupted writer.
export function issueInterruptedCleanup(f: ReturnType<typeof fixture>) {
  const candidate = interruptedCapture(f);
  const parent = realpathSync(join(f.root, "pending"));
  const path = join(parent, candidate.id);
  const marker = JSON.parse(readFileSync(join(path, "owner.json"), "utf8"));
  const ticket = [marker.id, marker.directory.dev, marker.directory.ino, marker.nonce, "cleanup"].join(".");
  linkSync(join(path, "owner.json"), join(parent, ticket));
  return path;
}

export function beforePayloadRemoval(t: TestContext, before: (path: string) => void) {
  const remove = cleanup.removeCleanupPayload;
  return t.mock.method(cleanup, "removeCleanupPayload", (...args: Parameters<typeof remove>) => {
    before(join(args[0], args[5].toString()));
    return remove(...args);
  });
}
