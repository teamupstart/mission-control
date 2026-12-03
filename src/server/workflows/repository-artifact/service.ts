import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  rmdirSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import * as fs from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { nativePlanFiles, type RemovalFile } from "../../plans/native.ts";
import { STATE_DIR } from "../../config.ts";
import { workflowErrorCode, workflowLog } from "../log.ts";
import type {
  RepositoryArtifactMaterializer,
  RepositoryMaterializationRequest,
  RepositoryViewLease,
} from "../persona-workload/contracts.ts";
import type { WorkflowStore } from "../store.ts";
import {
  descriptor,
  isArtifactIntegrityFailure,
  RepositoryArtifactUnavailable,
  RepositoryCaptureChanged,
  RepositoryContentMismatch,
  publishedFilename,
  digestSchema,
  unavailable,
  verifyDirectory,
  type Manifest,
} from "./format.ts";
import { locatorFor, RepositoryOwnership, type DigestRemoval } from "./ownership.ts";
import { seal, sampleCheckoutBoundary, type RepositoryCaptureInput } from "./seal.ts";
import { RepositoryArtifactStorage } from "./storage.ts";
import { DetachedDigestDirectory } from "./detached-directory.ts";

export interface WorkflowRepositoryArtifactCandidate {
  readonly boundary: string;
  id: string;
  nonce: string;
  digest: string;
}
export interface WorkflowRepositoryProvisionalSnapshot {
  submissionId: string;
  digest: string;
  locator: string;
}
const generationSchema = z.strictObject({
  digest: digestSchema, device: z.string().regex(/^\d+$/), inode: z.string().regex(/^\d+$/), bytes: z.int().nonnegative(),
});
const markerSchema = z.strictObject({
  id: z.uuid(),
  nonce: z.uuid(),
  kind: z.enum(["pending", "leases"]),
  createdAt: z.int().positive(),
  sealed: generationSchema.optional(),
  reader: generationSchema.optional(),
});
type Marker = z.infer<typeof markerSchema>;
type Namespace = Marker["kind"] | "digests" | "removals" | "detaching";
type ActiveRequestLookup = (workloadId: string) => RepositoryMaterializationRequest | null;

function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Only flat artifact files may be removed or displaced, even in a digest directory we own.
async function publishedFiles(path: string, limit: number) {
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) return null;
  const files: string[] = [];
  let bytes = 0;
  for await (const entry of await fs.opendir(path)) {
    if (files.length >= limit || !publishedFilename(entry.name)) return null;
    files.push(entry.name);
    const stat = await fs.lstat(join(path, entry.name));
    if (!stat.isFile()) return null;
    bytes += stat.size;
  }
  return { files, bytes };
}

// A hard link to the lease owner carries the original charge across partial
// removal and restart. "empty" is installed only after the payload removal is synced.
const leaseTicket = /^([a-f0-9-]{36})\.(\d+)\.(\d+)\.(releasing|empty)$/;
const cleanupTicket = /^([a-f0-9-]{36})\.(\d+)\.(\d+)\.cleanup$/;

function removalReceipt(parent: string, ticket: string, nonce?: string) {
  const match = cleanupTicket.exec(ticket) ?? (basename(parent) === "leases" ? leaseTicket.exec(ticket) : null) ?? unavailable();
  const id = z.uuid().parse(match[1]);
  const proof = join(parent, ticket);
  const linked = lstatSync(proof, { bigint: true });
  if (!linked.isFile()) unavailable();
  const marker = markerSchema.parse(JSON.parse(readFileSync(proof, "utf8")));
  if (marker.id !== id || marker.kind !== basename(parent) || (nonce && marker.nonce !== nonce)) unavailable();
  const path = join(parent, id);
  const dir = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  let owner;
  if (dir) {
    if (!dir.isDirectory() || String(dir.dev) !== match[2] || String(dir.ino) !== match[3]) unavailable();
    const name = join(path, "owner.json");
    const inside = lstatSync(name, { bigint: true, throwIfNoEntry: false });
    if (inside) {
      if (inside.dev !== linked.dev || inside.ino !== linked.ino) unavailable();
      owner = name;
    }
  }
  return { path, dir, proof, owner, marker };
}

function finishRemoval(parent: string, ticket: string) {
  const { path, dir, proof, owner } = removalReceipt(parent, ticket);
  if (owner) {
    syncDirectory(parent);
    unlinkSync(owner);
  }
  if (dir) rmdirSync(path);
  syncDirectory(parent);
  unlinkSync(proof);
  return path;
}

async function syncDirectoryAsync(path: string) {
  const directory = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await directory.sync(); } finally { await directory.close(); }
}

function removeMarkedDirectory(path: string) {
  const owner = join(path, "owner.json");
  const names = readdirSync(path);
  if (names.includes("previous") || (basename(dirname(path)) === "pending" && existsSync(join(path, "artifact", "manifest.json")))) unavailable();
  for (const name of names) {
    if (name !== "owner.json") rmSync(join(path, name), { recursive: true });
  }
  // Keep a durable link to the marker outside the directory until its removal
  // is durable. The directory identity prevents a replay from removing a replacement.
  const dir = lstatSync(path, { bigint: true });
  const parent = dirname(path);
  const ticket = basename(path) + "." + dir.dev + "." + dir.ino + ".cleanup";
  syncDirectory(path);
  linkSync(owner, join(parent, ticket));
  finishRemoval(parent, ticket);
}

export class WorkflowRepositoryArtifactService implements RepositoryArtifactMaterializer {
  private static readonly services = new Map<string, WorkflowRepositoryArtifactService>();
  static forRoot(store: WorkflowStore, root = join(STATE_DIR, "workflow-repositories"), storage?: RepositoryArtifactStorage) {
    const path = resolve(root);
    const canonical = join(realpathSync(dirname(path)), basename(path));
    let service = this.services.get(canonical);
    if (!service) {
      service = new WorkflowRepositoryArtifactService(store, canonical, storage);
      this.services.set(canonical, service);
    }
    return service;
  }

  private readonly ownership: RepositoryOwnership;
  private readonly live = new Set<string>();
  private readonly candidates = new Map<string, WorkflowRepositoryArtifactCandidate>();
  private readonly sealed = new WeakMap<WorkflowRepositoryArtifactCandidate, { checkout: string; dev: bigint; ino: bigint }>();
  private tail: Promise<void> = Promise.resolve();
  private readonly releasingLeases = new Map<string, { nonce: string; work: Promise<boolean> }>();
  private readonly readerDigests = new Map<string, string>();
  private readonly removals = new Map<string, Promise<boolean>>();
  private readonly scheduledCleanup = new Set<string>();
  private finalizing: Promise<void> = Promise.resolve();
  private started = false;
  private failures = 0;
  private activeRequest?: ActiveRequestLookup;

  private constructor(store: WorkflowStore, private readonly root: string, private readonly storage = new RepositoryArtifactStorage()) {
    this.ownership = new RepositoryOwnership(store);
  }

  /** Install or revoke the trusted supervisor's dispatch lookup on the daemon's existing service. */
  setActiveRequestLookup(lookup: ActiveRequestLookup | undefined) {
    this.activeRequest = lookup;
  }

  private exclusive<T>(fn: () => Promise<T>) {
    const next = this.tail.then(fn);
    this.tail = next.then(
      () => {},
      () => {},
    );
    return next;
  }
  private async measured<T>(event: string, fn: () => Promise<T>) {
    const start = Date.now();
    try {
      return await fn();
    } catch (error) {
      if (error instanceof RepositoryCaptureChanged) throw error;
      this.failures++;
      workflowLog("warn", { event, error: workflowErrorCode(error) });
      throw new RepositoryArtifactUnavailable(event === "repository_seal" ? { cause: error } : undefined);
    } finally {
      workflowLog("info", { event, duration_ms: Date.now() - start });
    }
  }
  private namespace(kind: Namespace): string;
  private namespace(kind: Namespace, create: false): string | undefined;
  private namespace(kind: Namespace, create = true) {
    const path = join(this.root, kind);
    for (const directory of [this.root, path]) {
      const containsDigests = directory === this.root || kind === "digests";
      try {
        const entry = lstatSync(directory, { throwIfNoEntry: false });
        if (!entry) {
          if (!create) return undefined;
          if (containsDigests) this.ownership.unavailable(null);
          mkdirSync(directory, { mode: 0o700 });
        } else if (!entry.isDirectory()) unavailable();
        if (realpathSync(directory) !== directory) unavailable();
      } catch (error) {
        if (containsDigests && isArtifactIntegrityFailure(error)) this.ownership.unavailable(null);
        throw error;
      }
    }
    return path;
  }
  private syncAllocationPath(path: string) {
    syncDirectory(path);
    syncDirectory(dirname(path));
    syncDirectory(this.root);
    syncDirectory(dirname(this.root));
  }
  private digestParent(namespace: string | undefined) {
    return namespace ?? (existsSync(this.root) ? this.root : dirname(this.root));
  }
  private allocate(kind: Marker["kind"]) {
    const marker: Marker = { kind, id: randomUUID(), nonce: randomUUID(), createdAt: Date.now() };
    const path = join(this.namespace(kind), marker.id);
    mkdirSync(path, { mode: 0o700 });
    try {
      writeFileSync(join(path, "owner.tmp"), JSON.stringify(marker), { flag: "wx", mode: 0o600, flush: true });
      renameSync(join(path, "owner.tmp"), join(path, "owner.json"));
      this.syncAllocationPath(path);
    } catch (error) {
      // This call created the directory exclusively and has not handed it to anyone.
      try {
        rmSync(path, { recursive: true });
      } catch (cleanupError) {
        workflowLog("warn", { event: "repository_allocation_cleanup", error: workflowErrorCode(cleanupError) });
      }
      throw error;
    }
    this.live.add(marker.id);
    return { marker, path };
  }
  private allocation(kind: Marker["kind"], id: string, nonce?: string) {
    const path = join(this.namespace(kind), z.uuid().parse(id));
    if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) unavailable();
    const owner = join(path, "owner.json");
    if (!lstatSync(owner).isFile()) unavailable();
    const marker = markerSchema.parse(JSON.parse(readFileSync(owner, "utf8")));
    if (marker.id !== id || marker.kind !== kind || (nonce && nonce !== marker.nonce)) unavailable();
    return { path, marker };
  }
  private marked(kind: Marker["kind"], id: string, nonce?: string) {
    return this.allocation(kind, id, nonce).path;
  }
  private forget(id: string) {
    this.live.delete(id);
    this.candidates.delete(id);
  }
  private remove(kind: Marker["kind"], id: string, nonce: string) {
    this.forget(id);
    this.removeDirectory(this.marked(kind, id, nonce));
  }
  private removeDirectory(path: string) {
    removeMarkedDirectory(path);
    this.storage.release(path);
  }
  private abandon(marker: Pick<Marker, "kind" | "id" | "nonce">) {
    try {
      this.remove(marker.kind, marker.id, marker.nonce);
    } catch (error) {
      workflowLog("warn", { event: marker.kind === "pending" ? "repository_pending_cleanup" : "repository_lease_cleanup",
        error: workflowErrorCode(error) });
    }
  }
  async prepare(
    input: RepositoryCaptureInput,
    signal: AbortSignal,
  ): Promise<WorkflowRepositoryArtifactCandidate> {
    return this.measured("repository_seal", async () => {
      await this.start();
      signal.throwIfAborted();
      const { marker, path } = this.allocate("pending");
      try {
        const { digest, boundary } = await seal(input, path, signal, { storage: this.storage });
        const { dev, ino } = lstatSync(join(path, "artifact"), { bigint: true });
        marker.sealed = { digest, device: String(dev), inode: String(ino), bytes: this.storage.allocationBytes(path) };
        writeFileSync(join(path, "owner.tmp"), JSON.stringify(marker), { flag: "wx", mode: 0o600, flush: true });
        renameSync(join(path, "owner.tmp"), join(path, "owner.json"));
        syncDirectory(path);
        const candidate = Object.freeze({ id: marker.id, nonce: marker.nonce, digest, boundary });
        this.candidates.set(marker.id, candidate);
        this.sealed.set(candidate, { checkout: input.checkout, dev, ino });
        return candidate;
      } catch (error) {
        // The final checkout-boundary check can fail after the manifest is
        // written. That payload has the same disposal contract as a returned seal.
        if (existsSync(join(path, "artifact", "manifest.json"))) {
          try {
            const disposal = await this.reserveAbandonedCandidate(this.marked("pending", marker.id, marker.nonce), marker);
            if (disposal) void this.drainRemoval(disposal);
          } catch (cleanupError) {
            workflowLog("warn", { event: "repository_pending_cleanup", error: workflowErrorCode(cleanupError) });
          } finally { this.forget(marker.id); }
        } else this.abandon(marker);
        throw error;
      }
    });
  }
  sampleBoundary(checkout: string, signal: AbortSignal) {
    return this.measured("repository_boundary", () => sampleCheckoutBoundary(checkout, signal, { storage: this.storage }));
  }
  async stillCurrent(candidate: WorkflowRepositoryArtifactCandidate, signal: AbortSignal) {
    const checkout = this.sealed.get(candidate)?.checkout;
    if (!checkout || this.candidates.get(candidate.id) !== candidate) return false;
    try {
      return await this.sampleBoundary(checkout, signal) === candidate.boundary;
    } catch (error) {
      if (error instanceof RepositoryCaptureChanged) return false;
      throw error;
    }
  }
  private async inspectRemovalFiles(path: string, digest: string, identity: { dev: bigint; ino: bigint }, manifest?: Manifest, signal?: AbortSignal) {
    const directory = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const held = await directory.stat({ bigint: true });
      if (held.dev !== identity.dev || held.ino !== identity.ino || realpathSync(path) !== path) unavailable();
      const limit = manifest ? manifest.objects.length + 1 : this.ownership.removalFileLimit(digest)
        ?? (await DetachedDigestDirectory.loadRemovalManifest(digest, directory.fd, undefined, signal)).objects.length + 1;
      const files = await nativePlanFiles().readBoundedRemovalFiles(directory.fd, limit);
      const expected = await this.ownership.removalFileHashes(digest, files, async () =>
        manifest ?? DetachedDigestDirectory.loadRemovalManifest(digest, directory.fd, undefined, signal));
      const inventory = [];
      for (const { file, hash } of expected) {
        const bytes = await DetachedDigestDirectory.verifyFileContents(directory.fd, file.name, file, hash, { signal }) ?? unavailable();
        inventory.push({ ...file, bytes });
      }
      return inventory;
    } finally { await directory.close(); }
  }
  private async repairMissingFiles(src: string, dest: string, digest: string, manifest: Manifest,
    identity: { dev: bigint; ino: bigint }, survivors: RemovalFile[], signal: AbortSignal) {
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const directory = await fs.open(dest, flags);
    try {
      const held = await directory.stat({ bigint: true });
      if (held.dev !== identity.dev || held.ino !== identity.ino) unavailable();
      const io = nativePlanFiles();
      const authenticated = new Map(survivors.map(file => [file.name, file.identity]));
      const hashes = new Map(manifest.objects.map(object => [object.id, object.sha256]));
      hashes.set("manifest.json", digest);
      const source = await fs.open(src, flags);
      try {
        for (const name of hashes.keys()) {
          signal.throwIfAborted();
          if (!authenticated.has(name)) io.linkMissingEntry(source.fd, directory.fd, name);
        }
      } finally { await source.close(); }
      // Keep both directories intact. A concurrent writer through a held
      // descriptor cannot turn a changed survivor into pending cleanup data.
      const complete = await io.readBoundedRemovalFiles(directory.fd, hashes.size);
      if (complete.length !== hashes.size) unavailable();
      for (const file of complete) {
        signal.throwIfAborted();
        const original = authenticated.get(file.name);
        if (original !== undefined && original !== file.identity) unavailable();
        const hash = hashes.get(file.name) ?? unavailable();
        await DetachedDigestDirectory.verifyFileContents(directory.fd, file.name, file, hash, { seal: true, signal });
      }
      await directory.sync();
    } finally { await directory.close(); }
  }
  private async publicationEntry(dest: string, retirement: DigestRemoval | null) {
    const stat = () => lstatSync(dest, { bigint: true, throwIfNoEntry: false });
    const entry = stat();
    if (!retirement) return entry;
    const reserved = (dir: typeof entry) => dir && String(dir.dev) === retirement.device && String(dir.ino) === retirement.inode;
    // A journaled move can still need to restore an entry at the published name.
    // Otherwise only the reserved inode must leave before verification or installation.
    if (retirement.transit_guard === null && !reserved(entry)) return entry;
    await this.detachReservedDirectory(retirement);
    const remaining = stat();
    if (reserved(remaining)) unavailable();
    return remaining;
  }

  private async preparePublication(pending: string, digest: string, recordIntent = false) {
    const retirement = this.ownership.currentRemoval(digest);
    const src = join(pending, "artifact");
    const dest = join(this.namespace("digests"), digestSchema.parse(digest));
    const existing = await this.publicationEntry(dest, retirement);
    let identity = existing ?? lstatSync(src, { bigint: true });
    let suspect: { bytes: number; verifiedManifest: boolean } | undefined;
    const rollback = lstatSync(join(pending, "previous"), { bigint: true, throwIfNoEntry: false });
    if (recordIntent && rollback) unavailable();
    const signal = AbortSignal.timeout(600_000);
    let manifest: Manifest;
    let survivors: RemovalFile[] | undefined;
    try {
      manifest = await verifyDirectory(existing ? dest : src, digest, signal, { syncFiles: true });
    } catch (error) {
      if (!existing || retirement || signal.aborted || !isArtifactIntegrityFailure(error) || !this.ownership.hasArtifact(digest))
        throw error;
      this.ownership.unavailable(digest);
      if (rollback) unavailable();
      const candidateIdentity = lstatSync(src, { bigint: true });
      manifest = await verifyDirectory(src, digest, signal, { syncFiles: true });
      try { survivors = await this.inspectRemovalFiles(dest, digest, existing, manifest, signal); }
      catch (failure) {
        if (!(failure instanceof RepositoryContentMismatch)) throw failure;
        const layout = await publishedFiles(dest, manifest.objects.length + 1) ?? unavailable();
        const expected = new Set(["manifest.json", ...manifest.objects.map(object => object.id)]);
        if (layout.files.some(name => !expected.has(name))) unavailable();
        // Historical rows may lack the published inode. In that case only
        // a genuine manifest in this directory can establish its provenance.
        const dir = await fs.open(dest, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          const held = await dir.stat({ bigint: true });
          if (held.ino !== existing.ino || held.dev !== existing.dev) unavailable();
          const verifiedManifest = await DetachedDigestDirectory.loadRemovalManifest(digest, dir.fd, undefined, signal).then(() => true, error => {
            if (!isArtifactIntegrityFailure(error)) throw error;
            return false;
          });
          suspect = { bytes: layout.bytes, verifiedManifest };
        } finally { await dir.close(); }
        identity = candidateIdentity;
      }
    }
    syncDirectory(existing && !survivors && !suspect ? dest : src);
    const persistCandidate = () => {
      if (recordIntent) {
        writeFileSync(join(pending, "promotion.tmp"), digest, { mode: 0o600, flush: true });
        renameSync(join(pending, "promotion.tmp"), join(pending, "promotion"));
      }
      this.syncAllocationPath(pending);
    };
    if (existing && suspect) {
      // Capacity refusal leaves the sealed candidate discardable. Once accepted,
      // persist its replay intent before committing the reservation and detaching.
      const ticket = this.ownership.reserveCorruptPublication(digest, existing, suspect.bytes, suspect.verifiedManifest, bytes => {
        this.storage.checkTemporary(bytes);
        persistCandidate();
      });
      this.storage.setQuarantinedBytes(this.ownership.quarantineBytes());
      await this.detachReservedDirectory(ticket);
    } else {
      persistCandidate();
    }
    if (survivors) await this.repairMissingFiles(src, dest, digest, manifest, identity, survivors, signal);
    const publish = () => {
      if (!existing || suspect) {
        const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
        const from = openSync(pending, flags);
        try {
          const to = openSync(dirname(dest), flags);
          try { nativePlanFiles().renamePlanEntry(from, "artifact", digest, false, to); }
          finally { closeSync(to); }
        } finally { closeSync(from); }
      }
      syncDirectory(pending);
      syncDirectory(dirname(dest));
      const published = lstatSync(dest, { bigint: true });
      if (published.dev !== identity.dev || published.ino !== identity.ino) unavailable();
      return published;
    };
    const prior = { installedAtMissingName: !existing || !existsSync(src), rollback };
    return { manifest, publish, prior };
  }
  private async firstPublicationFiles(path: string, digest: string, identity: { dev: bigint; ino: bigint }) {
    const entry = await fs.lstat(path, { bigint: true });
    if (!entry.isDirectory() || entry.dev !== identity.dev || entry.ino !== identity.ino) unavailable();
    const manifest = await verifyDirectory(path, digest, AbortSignal.timeout(600_000));
    const files = await this.inspectRemovalFiles(path, digest, identity, manifest);
    if (files.length !== manifest.objects.length + 1) unavailable();
    return files;
  }

  /** A first publication can outlive the transaction that would have attached its
   * claim. Journal the exact generation before moving it back to its allocation.
   * Both names can survive a failed attempt. Only the reserved inode may proceed. */
  private async recoverAbandonedPublication(pending: string, digest: string, ticket: DigestRemoval | null) {
    const id = basename(pending);
    const { marker: owner, path } = this.allocation("pending", id, ticket?.rollback_nonce ?? undefined);
    if (path !== pending) unavailable();
    const seal = owner.sealed;
    if (!ticket && seal) {
      // The rename may have survived even when neither name still identifies
      // our directory. Its durable seal owns this charge before any inspection.
      ticket = this.ownership.reserveRollback(id, owner.nonce, seal.digest, { dev: BigInt(seal.device), ino: BigInt(seal.inode) },
        { byteCount: seal.bytes }, "artifact");
    }
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const allocation = openSync(pending, flags);
    try {
      const root = this.namespace("digests", false);
      const payload = join(pending, "artifact");
      const published = root && join(root, digest);
      const sourcePath = () => lstatSync(payload, { throwIfNoEntry: false }) ? payload : published;
      if (!ticket) {
        // Older owner markers have no seal. Establish their identity and inventory together.
        const source = sourcePath();
        const identity = source && lstatSync(source, { bigint: true, throwIfNoEntry: false });
        if (!source || !identity) {
          syncDirectory(this.digestParent(root));
          return null;
        }
        const files = await this.firstPublicationFiles(source, digest, identity);
        ticket = this.ownership.reserveRollback(id, owner.nonce, digest, identity, files, "artifact");
      }
      if (seal && (seal.digest !== digest || seal.device !== ticket.device || seal.inode !== ticket.inode)) unavailable();
      const current = published ? lstatSync(published, { bigint: true, throwIfNoEntry: false }) : undefined;
      if (current?.isDirectory() && current.dev.toString() === ticket.device && current.ino.toString() === ticket.inode
        && this.ownership.adoptAbandonedPublication(digest, current)) return this.ownership.removalById(id) ?? unavailable();
      let inventory = this.ownership.removalFiles(id)?.files;
      if (!inventory) {
        if (!seal) return unavailable();
        const files = await this.firstPublicationFiles(sourcePath() ?? unavailable(), digest, { dev: BigInt(seal.device), ino: BigInt(seal.inode) });
        if (files.reduce((sum, file) => sum + file.bytes, 0) !== seal.bytes) unavailable();
        inventory = files.map(({ name, identity }) => ({ name, identity }));
        this.ownership.recordRemovalFiles(id, inventory, true);
      }
      let recovered = DetachedDigestDirectory.open(allocation, "artifact", ticket);
      if (!recovered) {
        if (this.ownership.hasArtifact(digest) && !this.ownership.currentRemoval(digest)) unavailable();
        const parent = openSync(root ?? unavailable(), flags);
        try {
          const source = DetachedDigestDirectory.open(parent, digest, ticket) ?? unavailable();
          try {
            recovered = this.storage.reservePublished(pending, ticket.byte_count, () => source.moveTo(allocation, "artifact"));
          } finally { source.close(); }
        } finally { closeSync(parent); }
      }
      try {
        await recovered.checkInventory(inventory);
        fsyncSync(allocation);
        syncDirectory(this.digestParent(root));
        return this.ownership.readyRollback(ticket);
      } finally { recovered.close(); }
    } catch (error) {
      if (ticket) this.ownership.recordDeletionFailure(ticket.digest, error, ticket);
      throw error;
    } finally { closeSync(allocation); }
  }

  private async recoverPromotion(pending: string, owner: Marker) {
    const id = owner.id;
    let rollback = this.ownership.removalById(id);
    if (rollback) rollback = this.ownership.transferDisplacedCharge(rollback);
    if (rollback && rollback.rollback_phase !== "reserved") return rollback;
    const ready = () => rollback ? this.ownership.readyRollback(rollback) : null;
    const intent = join(pending, "promotion");
    if (!existsSync(intent)) { if (rollback) unavailable(); return; }
    if (!lstatSync(intent).isFile()) unavailable();
    const digest = digestSchema.parse(readFileSync(intent, "utf8"));
    // An interrupted older writer could have moved unauthenticated contents
    // into its rollback directory. Keep the allocation and its storage charge
    // until each surviving file is proven to belong to the snapshot.
    const previous = join(pending, "previous");
    const previousStat = lstatSync(previous, { bigint: true, throwIfNoEntry: false });
    if (rollback && rollback.digest !== digest) unavailable();
    if (rollback?.rollback_entry === "artifact") return this.recoverAbandonedPublication(pending, digest, rollback);
    const reservePrevious = async (manifest?: Manifest) => {
      if (!rollback && previousStat) {
        const files = await this.inspectRemovalFiles(previous, digest, previousStat, manifest);
        if (this.marked("pending", id, owner.nonce) !== pending) unavailable();
        rollback = this.ownership.reserveRollback(id, owner.nonce, digest, previousStat, files);
      }
    };
    const retiring = this.ownership.currentRemoval(digest);
    const namespace = this.namespace("digests", false);
    const dest = namespace && join(namespace, digest);
    if (retiring && dest) await this.publicationEntry(dest, retiring);
    if ((!retiring || retiring.quarantined) && this.ownership.hasArtifact(digest)) {
      const payload = lstatSync(join(pending, "artifact"), { throwIfNoEntry: false });
      // A later claim can own the same digest while the first publication's sealed
      // inode is missing. Its allocation can settle only against that exact generation.
      const seal = !payload && !previousStat && !rollback ? owner.sealed : undefined;
      const matchesSeal = (dir: { dev: bigint; ino: bigint } | undefined) => !seal ||
        (seal.digest === digest && seal.device === dir?.dev.toString() && seal.inode === dir?.ino.toString());
      const incumbent = dest ? lstatSync(dest, { bigint: true, throwIfNoEntry: false }) : undefined;
      if (!matchesSeal(incumbent)) return this.recoverAbandonedPublication(pending, digest, null);
      // An earlier writer could record an intent before discovering foreign entries.
      // The untouched candidate and absence of a displaced directory prove no swap began.
      if (dest && incumbent && payload && !previousStat && !await publishedFiles(dest, this.ownership.removalFileLimit(digest) ?? 0)) {
        this.ownership.unavailable(digest);
        return;
      }
      // The intent precedes publication. Replaying it verifies whichever copy
      // survived, including when a missing directory left no "previous" backup.
      // Only the original transaction can attach the incoming submission.
      const { manifest, publish, prior } = await this.preparePublication(pending, digest);
      await reservePrevious(manifest);
      // A replay can see a different entry at the old rollback name. The
      // reservation accounts only for the generation authenticated before it.
      const reserved = this.ownership.removalById(id);
      const accounted = reserved?.rollback_nonce ? { dev: BigInt(reserved.device!), ino: BigInt(reserved.inode!) } : prior.rollback;
      const published = publish();
      if (!matchesSeal(published)) return this.recoverAbandonedPublication(pending, digest, null);
      this.ownership.recordPublication(digest, manifest, published, { ...prior, rollback: accounted });
      this.ownership.verified(digest);
      return ready();
    }
    if (rollback || previousStat) {
      const root = this.namespace("digests", false);
      // A second generation at the published name needs its own reservation.
      // Keep both while the earlier repair still owns the allocation.
      if (root && existsSync(join(root, digest)) && !existsSync(join(pending, "artifact"))) unavailable();
      await reservePrevious();
      return ready();
    }
    return this.recoverAbandonedPublication(pending, digest, null);
  }
  private reserveCandidate(path: string, candidate: WorkflowRepositoryArtifactCandidate) {
    if (existsSync(join(path, "previous"))) unavailable();
    return this.ownership.reserveCandidateDisposal(candidate.id, candidate.nonce, candidate.digest,
      this.sealed.get(candidate) ?? unavailable(), this.storage.allocationBytes(path));
  }

  private async reserveAbandonedCandidate(path: string, marker: Marker) {
    if (existsSync(join(path, "previous"))) unavailable();
    const artifact = join(path, "artifact");
    if (!existsSync(artifact) && existsSync(join(path, "promotion"))) return;
    const sealed = marker.sealed;
    if (sealed) {
      const bytes = this.storage.retainAllocation(path, sealed.bytes);
      return this.ownership.reserveCandidateDisposal(marker.id, marker.nonce, sealed.digest,
        { dev: BigInt(sealed.device), ino: BigInt(sealed.inode) }, bytes);
    }
    // Older captures have only the final manifest. The worker authenticates its
    // canonical encoding and every surviving object before staging any leaf.
    if (!existsSync(join(artifact, "manifest.json"))) return;
    const identity = await fs.lstat(artifact, { bigint: true });
    if (!identity.isDirectory() || realpathSync(artifact) !== artifact) unavailable();
    const intent = join(path, "promotion");
    let digest: string;
    if (existsSync(intent)) digest = digestSchema.parse(readFileSync(intent, "utf8"));
    else {
      const file = await fs.open(join(artifact, "manifest.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const signal = AbortSignal.timeout(600_000);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || !stat.size) unavailable();
        const hash = createHash("sha256");
        for await (const chunk of file.createReadStream({ autoClose: false, end: stat.size - 1, signal })) hash.update(chunk);
        digest = hash.digest("hex");
      } finally { await file.close(); }
    }
    return this.ownership.reserveCandidateDisposal(marker.id, marker.nonce, digest, identity, this.storage.allocationBytes(path));
  }

  async discard(candidate: WorkflowRepositoryArtifactCandidate) {
    const rollback = await this.exclusive(async () => {
      if (this.candidates.get(candidate.id) !== candidate) return;
      // Discard ends the caller's ownership. If recovery fails, maintenance
      // can replay the durable intent as soon as this operation leaves the queue.
      this.forget(candidate.id);
      const { path, marker } = this.allocation("pending", candidate.id, candidate.nonce);
      const hasIntent = existsSync(join(path, "promotion"));
      let ticket = hasIntent ? await this.recoverPromotion(path, marker) : null;
      if (!ticket && (!hasIntent || existsSync(join(path, "artifact")))) {
        ticket = this.reserveCandidate(path, candidate);
      }
      if (!ticket) this.removeDirectory(path);
      return ticket;
    });
    if (rollback) void this.drainRemoval(rollback);
  }
  promote(
    candidate: WorkflowRepositoryArtifactCandidate,
    submissionId: string,
  ): Promise<WorkflowRepositoryProvisionalSnapshot> {
    return this.exclusive(() =>
      this.measured("repository_promote", async () => {
        if (this.candidates.get(candidate.id) !== candidate) unavailable();
        const pending = this.marked("pending", candidate.id, candidate.nonce);
        const sealed = this.sealed.get(candidate) ?? unavailable();
        const { manifest, publish, prior } = await this.preparePublication(pending, candidate.digest, true);
        let disposal: DigestRemoval | undefined;
        const snapshot = this.ownership.attach(submissionId, candidate.digest, manifest, () => {
          const published = publish();
          if (published.dev !== sealed.dev || published.ino !== sealed.ino) disposal = this.reserveCandidate(pending, candidate);
          return published;
        }, prior);
        if (disposal) {
          this.forget(candidate.id);
          void this.drainRemoval(disposal);
        } else this.abandon({ kind: "pending", id: candidate.id, nonce: candidate.nonce });
        return snapshot;
      }),
    );
  }
  private checkClaim(snapshot: WorkflowRepositoryProvisionalSnapshot) {
    const active = this.ownership.active(snapshot.submissionId);
    if (
      !active ||
      active.artifact.digest !== snapshot.digest ||
      active.artifact.locator !== snapshot.locator ||
      snapshot.locator !== locatorFor(snapshot.digest)
    )
      unavailable();
  }
  private checkRequest(request: RepositoryMaterializationRequest) {
    const active = this.activeRequest?.(request.workloadId);
    if (
      !active ||
      (["submissionId", "workloadId", "attemptId", "digest", "locator"] as const).some(
        (key) => !request[key] || active[key] !== request[key],
      )
    )
      unavailable();
    this.checkClaim(request);
  }
  private verifyPublished(digest: string, signal: AbortSignal, lease?: string) {
    signal.throwIfAborted();
    const root = this.namespace("digests", false);
    if (!root) {
      this.ownership.unavailable(null);
      return unavailable();
    }
    return verifyDirectory(join(root, digest), digest, signal, {
      lease: lease ? { root: lease, storage: this.storage } : undefined,
      onIntegrityFailure: () => this.ownership.unavailable(digest),
    });
  }
  verify(snapshot: WorkflowRepositoryProvisionalSnapshot, signal: AbortSignal) {
    return this.exclusive(() =>
      this.measured("repository_verify", async () => {
        this.checkClaim(snapshot);
        const manifest = await this.verifyPublished(snapshot.digest, signal);
        this.checkClaim(snapshot);
        this.ownership.verified(snapshot.digest);
        return { digest: snapshot.digest, objectCount: manifest.objects.length };
      }),
    );
  }
  materialize(request: RepositoryMaterializationRequest, signal: AbortSignal): Promise<RepositoryViewLease> {
    const identity = Object.freeze({ ...request });
    return this.measured("repository_materialize", async () => {
      if (!this.started) {
        this.checkRequest(identity);
        signal.throwIfAborted();
        await this.start();
      }
      return this.exclusive(async () => {
        this.checkRequest(identity);
        signal.throwIfAborted();
        const { marker, path } = this.allocate("leases");
        try {
          this.ownership.recordLocalLease(identity.workloadId, marker.id, marker.nonce);
          const manifest = await this.verifyPublished(identity.digest, signal, path);
          this.checkRequest(identity);
          const { dev, ino } = lstatSync(path, { bigint: true });
          marker.reader = { digest: identity.digest, device: String(dev), inode: String(ino), bytes: this.storage.retainAllocation(path, 0) };
          writeFileSync(join(path, "owner.tmp"), JSON.stringify(marker), { flag: "wx", mode: 0o600, flush: true });
          renameSync(join(path, "owner.tmp"), join(path, "owner.json"));
          syncDirectory(path);
          this.ownership.verified(identity.digest);
          this.readerDigests.set(marker.id, identity.digest);
          return {
            identity,
            descriptor: descriptor(manifest, identity.digest, marker.id),
            objectDirectory: path,
            release: async () => { await this.queueReaderRelease(marker.id, marker.nonce); },
          };
        } catch (error) {
          this.abandon(marker);
          throw error;
        }
      });
    });
  }
  async release(submissionId: string) {
    const digest = this.ownership.release(submissionId);
    if (typeof digest === "string") this.scheduleDigestCleanup(digest);
  }
  private finishReader(id: string) {
    const digest = this.ownership.finishLease(id) ?? this.readerDigests.get(id);
    this.readerDigests.delete(id);
    if (typeof digest === "string") this.scheduleDigestCleanup(digest);
  }

  scheduleDigestCleanup(digest: string) {
    if (this.scheduledCleanup.has(digest)) return;
    this.scheduledCleanup.add(digest);
    setImmediate(() => {
      void this.cleanupScheduledDigest(digest).catch(error => {
        this.scheduledCleanup.delete(digest);
        workflowLog("warn", { event: "repository_digest_cleanup", error: workflowErrorCode(error) });
      });
    });
  }

  private async cleanupScheduledDigest(digest: string) {
    // Recover prior publication intents before reserving a digest for deletion.
    await this.start();
    if (this.scheduledCleanup.delete(digest)) await this.beginDigestRemoval(digest);
  }

  /** A cleanup worker prepares the directory links before entering the publication
   * queue. A publication already holding the queue can replay an interrupted move. */
  private async detachReservedDirectory(ticket: DigestRemoval, acquireQueue = false) {
    if (ticket.detached || ticket.inode === null) return;
    const root = this.namespace("digests", false);
    if (!root) return;
    const transit = this.namespace("detaching");
    await DetachedDigestDirectory.withDurableInitialSlots(transit, this.ownership, async slots => {
      const move = async () => {
        const current = this.ownership.removalById(ticket.id) ?? unavailable();
        if (!current.detached) DetachedDigestDirectory.detach(root, this.removalName(current), current, transit, this.ownership, slots);
      };
      if (acquireQueue) await this.exclusive(move);
      else await move();
    });
  }

  private removalName(ticket: DigestRemoval) {
    return `.removing-${ticket.id}`;
  }

  private async beginDigestRemoval(digest: string) {
    let ticket: DigestRemoval | null = null;
    try {
      if ([...this.readerDigests.values()].includes(digest) || !this.ownership.canRemove(digest)) return false;
      // Inspect names/types off the queue. Refuse foreign content in place. Only the
      // ownership recheck, durable reservation and generation-specific rename serialize.
      const root = this.namespace("digests", false);
      const source = root && join(root, digestSchema.parse(digest));
      const stat = source ? lstatSync(source, { bigint: true, throwIfNoEntry: false }) : undefined;
      let files: RemovalFile[] | undefined;
      if (source && stat && !this.ownership.currentRemoval(digest)) {
        if (!stat.isDirectory() || realpathSync(source) !== source) unavailable();
        files = await this.inspectRemovalFiles(source, digest, stat);
      }
      const detached = await this.exclusive(async () => {
        if ([...this.readerDigests.values()].includes(digest) || !this.ownership.canRemove(digest)) return null;
        const existing = this.ownership.currentRemoval(digest);
        if (!existing) {
          const dir = this.namespace("digests", false);
          const current = dir ? lstatSync(join(dir, digest), { bigint: true, throwIfNoEntry: false }) : undefined;
          if (current?.dev !== stat?.dev || current?.ino !== stat?.ino || (current && !files)) unavailable();
          if (dir && current && files) {
            const parent = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
            try {
              const snapshot = DetachedDigestDirectory.open(parent.fd, digest, { device: String(current.dev), inode: String(current.ino) }) ?? unavailable();
              try {
                // Publication can repair missing leaves in the same inode between inspection and reservation.
                if (!await snapshot.matchesInventory(files, this.ownership.removalFileLimit(digest) ?? files.length)) {
                  this.scheduleDigestCleanup(digest);
                  return null;
                }
              } finally { snapshot.close(); }
            } finally { await parent.close(); }
          }
        }
        ticket = existing ?? this.ownership.reserveRemoval(digest, stat, files);
        if (!existing && !stat) unavailable();
        return ticket;
      });
      return detached ? await this.drainRemoval(detached) : false;
    } catch (error) {
      this.ownership.recordDeletionFailure(digest, error, ticket ?? undefined);
      return false;
    }
  }

  private drainRemoval(ticket: DigestRemoval) {
    const active = this.removals.get(ticket.id);
    if (active) return active;
    const work = this.removeDetachedDirectory(ticket).finally(() => this.removals.delete(ticket.id));
    this.removals.set(ticket.id, work);
    return work;
  }

  private finalizeRemoval(parent: fs.FileHandle, ticket: DigestRemoval, directory: DetachedDigestDirectory | null) {
    const work = this.finalizing.then(() => DetachedDigestDirectory.finalize(
      this.namespace("removals"), parent, ticket, directory, this.ownership,
    ));
    this.finalizing = work.catch(() => {});
    return work;
  }

  private async retireRollbackPayload(path: string, ticket: DigestRemoval) {
    const parent = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const directory = DetachedDigestDirectory.open(parent.fd, ticket.rollback_entry, ticket);
      try {
        let inventory = this.ownership.removalFiles(ticket.id);
        if (!inventory) {
          if (!directory || ticket.rollback_entry !== "artifact" || ticket.device === null || ticket.inode === null) return unavailable();
          const artifact = join(path, ticket.rollback_entry);
          const { marker } = this.allocation("pending", ticket.id, ticket.rollback_nonce ?? unavailable());
          // A legacy capture without a recorded digest must also prove the Git
          // object names and headers in its manifest before it can authorize disposal.
          const manifest = !marker.sealed && !existsSync(join(path, "promotion"))
            ? await verifyDirectory(artifact, ticket.digest, AbortSignal.timeout(600_000)) : undefined;
          const files = await this.inspectRemovalFiles(artifact, ticket.digest,
            { dev: BigInt(ticket.device), ino: BigInt(ticket.inode) }, manifest);
          this.ownership.recordRemovalFiles(ticket.id, files.map(({ name, identity }) => ({ name, identity })), true);
          inventory = this.ownership.removalFiles(ticket.id) ?? unavailable();
        }
        if (directory && inventory.phase === "reserved") await directory.checkInventory(inventory.files);
        await this.finalizeRemoval(parent, ticket, directory);
      } finally { directory?.close(); }
      await parent.sync();
    } finally { await parent.close(); }
    this.ownership.confirmRollbackSynced(ticket.id);
  }

  private async removeRollback(ticket: DigestRemoval) {
    const nonce = ticket.rollback_nonce ?? unavailable();
    if (ticket.rollback_phase === "reserved") unavailable();
    const namespace = this.namespace("pending");
    const path = join(namespace, ticket.id);
    if (ticket.rollback_phase === "ready") await this.retireRollbackPayload(this.marked("pending", ticket.id, nonce), ticket);
    let receipt = (await fs.readdir(namespace)).find(name => cleanupTicket.exec(name)?.[1] === ticket.id);
    if (!receipt && lstatSync(path, { throwIfNoEntry: false })) {
      this.marked("pending", ticket.id, nonce);
      const candidate = join(path, "artifact");
      const remaining = lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
      if (ticket.rollback_entry === "previous" && remaining) {
        const files = await this.inspectRemovalFiles(candidate, ticket.digest, remaining);
        ticket = this.ownership.reserveRollbackRemainder(ticket, remaining, files);
        await this.retireRollbackPayload(path, ticket);
      }
      // Both snapshot payloads go through the verified remover. Only sealing
      // controls may remain in the allocation when its marker receipt is made.
      const entries = await fs.readdir(path);
      if (entries.some(name => !["owner.json", "owner.tmp", "wrapper", "promotion", "promotion.tmp"].includes(name))) unavailable();
      for (const entry of entries) {
        if (entry === "owner.json") continue;
        if (entry === "wrapper") await fs.rm(join(path, entry), { recursive: true });
        else await fs.unlink(join(path, entry));
      }
      const dir = await fs.lstat(path, { bigint: true });
      receipt = ticket.id + "." + dir.dev + "." + dir.ino + ".cleanup";
      await syncDirectoryAsync(path);
      await fs.link(join(path, "owner.json"), join(namespace, receipt));
    }
    if (receipt) {
      const { owner, dir, proof } = removalReceipt(namespace, receipt, nonce);
      if (owner) {
        await syncDirectoryAsync(namespace);
        await fs.unlink(owner);
      }
      if (dir) await fs.rmdir(path);
      await syncDirectoryAsync(namespace);
      await fs.unlink(proof);
    }
    await syncDirectoryAsync(namespace);
    return this.exclusive(async () => {
      const finished = this.ownership.finishRemoval(ticket);
      if (finished) this.storage.release(path);
      return finished;
    });
  }

  private async removeDetachedDirectory(ticket: DigestRemoval) {
    try {
      if (ticket.rollback_nonce) return await this.removeRollback(ticket);
      // Legacy reservations for an absent published name contain no proof of
      // removal. A parent sync alone cannot discharge those bytes.
      if (ticket.inode === null && !ticket.directory_removed) unavailable();
      const root = this.namespace("digests", false);
      const parent = await fs.open(this.digestParent(root), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        if (ticket.inode !== null) {
          if (!root) unavailable();
          let synced = false;
          if (!ticket.detached && (!ticket.superseded || ticket.transit_guard !== null)) {
            try {
              await this.detachReservedDirectory(ticket, true);
            } finally {
              // Even a failed detach can have moved a substitute back to its source.
              ticket = this.ownership.removalById(ticket.id) ?? unavailable();
              if (!ticket.detached && ticket.transit_guard !== null) {
                await DetachedDigestDirectory.settleDetach(this.namespace("detaching"), parent, ticket, this.ownership);
                synced = true;
              }
            }
          }
          const name = this.removalName(ticket);
          let directory: DetachedDigestDirectory | null = null;
          if (!ticket.directory_removed) {
            try { directory = DetachedDigestDirectory.open(parent.fd, name, ticket); }
            catch (error) {
              // A confirmed detach may already be in its private slot on restart.
              // Only a verified slot or its recorded receipt can finish that case.
              if (!ticket.detached) throw error;
            }
          }
          try {
            if (!ticket.detached) {
              if (!directory) unavailable();
              if (!synced) await parent.sync();
              ticket = this.ownership.confirmDetach(ticket.id);
            }
            if (ticket.quarantined && !this.ownership.removalFiles(ticket.id)) {
              if (!root || !directory) return unavailable();
              const files = await this.inspectRemovalFiles(join(root, name), ticket.digest, {
                dev: BigInt(ticket.device!), ino: BigInt(ticket.inode!),
              });
              this.ownership.recordRemovalFiles(ticket.id, files, true);
            }
            // Only finalizers share this queue. Publication and readers can proceed.
            await this.finalizeRemoval(parent, ticket, directory);
          } finally { if (directory) directory.close(); }
        }
        await parent.sync();
      } finally { await parent.close(); }
      const finished = this.ownership.finishRemoval(ticket);
      if (finished && ticket.quarantined) this.storage.setQuarantinedBytes(this.ownership.quarantineBytes());
      return finished;
    } catch (error) {
      this.ownership.recordDeletionFailure(ticket.digest, error, ticket);
      return false;
    }
  }
  private async handoffReaderLease(path: string, marker: Marker) {
    const reader = marker.reader ?? unavailable();
    const { dev, ino } = lstatSync(path, { bigint: true });
    if (reader.device !== String(dev) || reader.inode !== String(ino)) unavailable();
    const parent = dirname(path), receipt = `${marker.id}.${dev}.${ino}.releasing`;
    await fs.link(join(path, "owner.json"), join(parent, receipt));
    await syncDirectoryAsync(parent);
    return { work: this.drainReaderLease(parent, receipt, marker.nonce) };
  }

  private drainReaderLease(parent: string, receipt: string, nonce?: string) {
    const match = leaseTicket.exec(receipt) ?? unavailable();
    const id = z.uuid().parse(match[1]);
    const [, , device, inode, phase] = match;
    const proof = join(parent, receipt);
    if (!lstatSync(proof).isFile()) unavailable();
    const marker = markerSchema.parse(JSON.parse(readFileSync(proof, "utf8")));
    const reader = marker.reader ?? unavailable();
    if (marker.kind !== "leases" || marker.id !== id || (nonce && marker.nonce !== nonce) ||
        reader.device !== device || reader.inode !== inode || this.ownership.localLease(id)?.group_pid != null) unavailable();
    const path = join(parent, id);
    this.storage.retainAllocation(path, reader.bytes);
    this.readerDigests.set(id, reader.digest);
    const work = (async () => {
      const namespace = await fs.open(parent, constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        let proofName = receipt;
        const verified = removalReceipt(parent, receipt, marker.nonce);
        const io = nativePlanFiles();
        const directory = await fs.open(path, constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(error => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        try {
          if (directory) {
            const stat = await directory.stat({ bigint: true });
            if (String(stat.dev) !== device || String(stat.ino) !== inode) unavailable();
          }
          if (phase === "releasing") {
            if (!directory || !verified.owner) return unavailable();
            // Only the private materialization payloads are disposable. The
            // native worker traverses objects relative to the held lease fd.
            await namespace.sync();
            await io.removePlanDirectory(directory.fd, "objects");
            let shallow: number | undefined;
            try { shallow = io.openPlanEntry(directory.fd, "shallow", constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
            if (shallow !== undefined) {
              try { await io.unlinkEntryAt(directory.fd, "shallow", io.heldRemovalFileIdentity(shallow)); }
              finally { closeSync(shallow); }
            }
            const remaining = await io.readBoundedRemovalFiles(directory.fd, 1);
            if (remaining.length !== 1 || remaining[0]?.name !== "owner.json") unavailable();
            await directory.sync();
            proofName = receipt.replace(/\.releasing$/, ".empty");
            io.renamePlanEntry(namespace.fd, receipt, proofName, false);
          }
          const confirmed = removalReceipt(parent, proofName, marker.nonce);
          await namespace.sync();
          if (directory) {
            if (confirmed.owner) {
              const fd = io.openPlanEntry(namespace.fd, proofName, constants.O_RDONLY | constants.O_NOFOLLOW);
              try { await io.unlinkEntryAt(directory.fd, "owner.json", io.heldRemovalFileIdentity(fd)); }
              finally { closeSync(fd); }
            }
            await io.unlinkEntryAt(namespace.fd, id, directory.fd);
          }
          // The empty receipt and its charge survive a failed final parent sync.
          await namespace.sync();
          this.ownership.finishLease(id);
          await fs.unlink(confirmed.proof);
          this.storage.release(path);
          this.forget(id);
          this.readerDigests.delete(id);
          this.scheduleDigestCleanup(reader.digest);
          return true;
        } finally { await directory?.close(); }
      } finally { await namespace.close(); }
    })().catch(error => {
      workflowLog("warn", { event: "repository_lease_cleanup", error: workflowErrorCode(error) });
      return false;
    }).finally(() => this.releasingLeases.delete(id));
    this.releasingLeases.set(id, { nonce: marker.nonce, work });
    return work;
  }

  /** A supervisor confirming cleanup needs the worker result. Wait outside the publication queue. */
  async releaseLocalLease(id: string, nonce: string) {
    const removal = await this.queueReaderRelease(id, nonce);
    if (removal && !await removal.work) unavailable();
  }

  private queueReaderRelease(id: string, nonce: string) {
    return this.exclusive(async () => {
      z.uuid().parse(id);
      z.uuid().parse(nonce);
      if (this.ownership.localLease(id)?.group_pid != null) unavailable();
      const active = this.releasingLeases.get(id);
      if (active) {
        if (active.nonce !== nonce) unavailable();
        return active;
      }
      const dir = this.namespace("leases", false);
      if (!dir) {
        this.storage.release(join(this.root, "leases", id));
        this.forget(id);
        this.finishReader(id);
        return;
      }
      const names = readdirSync(dir);
      const receipt = names.find(name => leaseTicket.exec(name)?.[1] === id);
      if (receipt) {
        await syncDirectoryAsync(dir);
        return { work: this.drainReaderLease(dir, receipt, nonce) };
      }
      const ticket = names.find(name => cleanupTicket.exec(name)?.[1] === id);
      if (ticket) {
        const proof = join(dir, ticket);
        if (!lstatSync(proof).isFile() || markerSchema.parse(JSON.parse(readFileSync(proof, "utf8"))).nonce !== nonce) unavailable();
        this.storage.release(finishRemoval(dir, ticket));
        this.forget(id);
      } else if (lstatSync(join(dir, id), { throwIfNoEntry: false })) {
        const { marker, path } = this.allocation("leases", id, nonce);
        if (marker.reader) return this.handoffReaderLease(path, marker);
        this.remove("leases", id, nonce);
      } else {
        this.storage.release(join(dir, id));
        this.forget(id);
      }
      syncDirectory(dir);
      this.finishReader(id);
    });
  }
  activeSnapshot(submissionId: string) {
    return this.ownership.active(submissionId);
  }
  artifacts() {
    return this.ownership.artifacts();
  }
  status() {
    return { ...this.ownership.status(), failuresByCode: { artifact_unavailable: this.failures } };
  }

  private async start() {
    if (!this.started) await this.reconcile("startup");
  }
  private async accountRetainedLease(directory: string, id: string, ticket?: RegExpExecArray) {
    const path = join(directory, id);
    try {
      if (ticket) {
        const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (!stat) {
          this.storage.release(path);
          return true;
        }
        if (!stat.isDirectory() || String(stat.dev) !== ticket[2] || String(stat.ino) !== ticket[3]) unavailable();
      } else this.marked("leases", id);
      await this.storage.restoreAbandoned(path, "leases");
      return true;
    } catch (error) {
      this.storage.retainAllocation(path);
      workflowLog("warn", { event: "repository_orphan_accounting", error: workflowErrorCode(error) });
      return false;
    }
  }

  async reconcile(mode: "startup" | "maintenance" = "maintenance") {
    const startupOnly = mode === "startup";
    // Restore the full charge before admitting new writes. Maintenance can
    // wait for a lease worker without holding the foreground publication queue.
    const leaseJobs = await this.exclusive(async () => {
      const jobs: Promise<boolean | "in_progress">[] = [];
      const parent = this.namespace("leases", false);
      if (parent) for (const name of readdirSync(parent)) {
        const match = leaseTicket.exec(name);
        if (!match) continue;
        const id = match[1]!;
        const active = this.releasingLeases.get(id);
        if (active) { jobs.push(active.work.then(ok => ok ? "in_progress" as const : false)); continue; }
        try {
          jobs.push(this.drainReaderLease(parent, name));
        } catch (error) {
          workflowLog("warn", { event: "repository_lease_cleanup", error: workflowErrorCode(error) });
          jobs.push(Promise.resolve(false));
        }
      }
      return jobs;
    });
    const leaseResults = startupOnly ? [] : await Promise.all(leaseJobs);
    const result = await this.exclusive(async () => {
      const pending: Promise<boolean>[] = [];
      const rollbacks: Promise<boolean>[] = [];
      if (startupOnly && this.started) return { deleted: 0, orphans: 0, pending, rollbacks };
      let deleted = 0,
        orphans = 0;
      const promotions: { path: string; marker: Marker }[] = [];
      const cleanupFailed = async (error: unknown, owned: string | undefined, kind: "pending" | "leases") => {
        workflowLog("warn", { event: "repository_orphan_cleanup", error: workflowErrorCode(error) });
        if (owned) {
          try { await this.storage.restoreAbandoned(owned, kind, this.ownership.removalById(basename(owned))); }
          catch (sizeError) {
            workflowLog("warn", { event: "repository_orphan_accounting", error: workflowErrorCode(sizeError) });
          }
        }
        orphans++;
      };
      this.storage.setQuarantinedBytes(this.ownership.quarantineBytes());
      if (!this.started) {
        this.ownership.recoverProvisional();
        // The allocation may be gone before its final namespace sync. Restore
        // the durable charge before admitting a write or replaying a promotion.
        for (const ticket of this.ownership.removals()) {
          if (ticket.rollback_nonce && ticket.rollback_entry === "artifact"
            && (ticket.rollback_phase === "ready" || ticket.rollback_phase === "synced")) {
            this.storage.retainAllocation(join(this.root, "pending", ticket.id), ticket.byte_count);
          }
        }
      }
      for (const kind of ["pending", "leases"] as const) {
        const directory = this.namespace(kind, false);
        if (!directory) continue;
        const names = readdirSync(directory);
        const removing = new Set<string>();
        for (const name of names) {
          const releasing = kind === "leases" && leaseTicket.exec(name);
          if (releasing) { removing.add(releasing[1]!); continue; }
          const ticket = cleanupTicket.exec(name);
          if (!ticket) continue;
          removing.add(ticket[1]!);
          if (kind === "pending" && this.ownership.removalById(ticket[1]!)?.rollback_nonce) continue;
          if (kind === "leases" && this.ownership.localLease(ticket[1]!)) {
            if (!await this.accountRetainedLease(directory, ticket[1]!, ticket)) orphans++;
            continue;
          }
          try {
            if (this.live.has(ticket[1]!)) unavailable();
            const path = finishRemoval(directory, name);
            this.storage.release(path);
            if (kind === "leases") this.finishReader(ticket[1]!);
            deleted++;
          } catch (error) {
            workflowLog("warn", { event: "repository_orphan_cleanup", error: workflowErrorCode(error) });
            orphans++;
          }
        }
        for (const id of names) {
          if ((kind === "leases" && leaseTicket.test(id)) || cleanupTicket.test(id) || this.live.has(id) || removing.has(id) || (kind === "pending" && this.removals.has(id))) continue;
          if (kind === "leases" && this.ownership.localLease(id)) {
            // Retain the lease and its storage charge until provider cleanup is confirmed.
            if (!await this.accountRetainedLease(directory, id)) orphans++;
            continue;
          }
          let owned: string | undefined;
          try {
            const allocation = this.allocation(kind, id);
            owned = allocation.path;
            if (kind === "leases" && allocation.marker.reader) {
              const { work } = await this.handoffReaderLease(owned, allocation.marker);
              rollbacks.push(work);
              continue;
            }
            const rollback = kind === "pending" ? this.ownership.removalById(id) : null;
            const hasIntent = kind === "pending" && existsSync(join(owned, "promotion"));
            if (kind === "pending" && (rollback?.rollback_nonce || hasIntent || allocation.marker.sealed || existsSync(join(owned, "artifact", "manifest.json")))) {
              if (allocation.marker.sealed && !rollback && !hasIntent) this.storage.retainAllocation(owned, allocation.marker.sealed.bytes);
              else await this.storage.restoreAbandoned(owned, kind, rollback);
              promotions.push(allocation);
              continue;
            }
            this.removeDirectory(owned);
            if (kind === "leases") this.finishReader(id);
            deleted++;
          } catch (error) {
            await cleanupFailed(error, owned, kind);
          }
        }
      }
      // Account for surviving candidates and leases before a rollback moves
      // any published bytes back into the shared temporary allowance.
      for (const { path: pending, marker } of promotions) {
        try {
          if (await this.recoverPromotion(pending, marker)) continue;
          if (await this.reserveAbandonedCandidate(pending, marker)) continue;
          this.removeDirectory(pending);
          deleted++;
        } catch (error) { await cleanupFailed(error, pending, "pending"); }
      }
      this.ownership.recoverUnusedClaims();
      this.ownership.queueUnclaimed();
      const rows = this.ownership.artifacts();
      const root = this.namespace("digests", false);
      const present = new Set(root ? readdirSync(root) : []);
      for (const ticket of this.ownership.removals()) {
        if (ticket.rollback_nonce) {
          if (ticket.rollback_phase !== "reserved") rollbacks.push(this.drainRemoval(ticket));
          continue;
        }
        present.delete(this.removalName(ticket));
        if (ticket.superseded) pending.push(this.drainRemoval(ticket));
      }
      for (const row of rows) {
        if (row.state === "cleanup_pending") {
          this.scheduledCleanup.delete(row.digest);
          pending.push(this.beginDigestRemoval(row.digest));
        } else if (!present.has(row.digest)) this.ownership.unavailable(row.digest);
        present.delete(row.digest);
      }
      // Unknown bytes without a durable publication intent have no proven owner.
      orphans += present.size;
      this.started = true;
      return { deleted, orphans, pending, rollbacks };
    });
    const { pending } = result;
    const settled = startupOnly ? [] : await Promise.all(result.rollbacks);
    const orphans = result.orphans + settled.filter(ok => !ok).length + leaseResults.filter(ok => !ok).length;
    const deleted = result.deleted + leaseResults.filter(ok => ok === true).length + settled.filter(Boolean).length + (startupOnly ? 0 : (await Promise.all(pending)).filter(Boolean).length);
    if (deleted || orphans) workflowLog("info", { event: "repository_reconciled", deleted, failed: orphans });
    return { deleted, orphans };
  }
}
