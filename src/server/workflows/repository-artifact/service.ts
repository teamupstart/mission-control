import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { renameNoReplaceAsync } from "../../symlink-publication.ts";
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
  RepositoryCaptureChanged,
  oid,
  digestSchema,
  unavailable,
  verifyDirectory,
  verifyDirectoryAndMeasure,
  type Manifest,
} from "./format.ts";
import { cleanupBinding, type AllocationIdentity, type PublicationMove } from "./cleanup-native.ts";
import { locatorFor, RepositoryOwnership } from "./ownership.ts";
import { seal, sampleCheckoutBoundary, type RepositoryCaptureInput } from "./seal.ts";
import { RepositoryArtifactStorage } from "./storage.ts";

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
const markerSchema = z.strictObject({
  id: z.uuid(),
  nonce: z.uuid(),
  kind: z.enum(["pending", "leases"]),
  createdAt: z.int().positive(),
  // Older markers can still be replayed with the identity in an existing ticket.
  directory: z.strictObject({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) }).optional(),
});
type Marker = z.infer<typeof markerSchema>;
type MarkedDirectory = { path: string; ticket: string };
type VerifyAllocation = () => Promise<AllocationIdentity>;
type VerifiedDirectory = MarkedDirectory & { verifyAllocation: VerifyAllocation };
type Namespace = Marker["kind"] | "digests";
type ActiveRequestLookup = (workloadId: string) => RepositoryMaterializationRequest | null;

function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Only flat artifact files may be removed or displaced, even in a digest directory we own.
function isPublishedFile(name: string) {
  return name === "manifest.json" || oid.safeParse(name).success;
}

// Live publication and digest retirement perform their final checks in a SQLite transaction.
function publishedFiles(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) return null;
  const files = readdirSync(path);
  let bytes = 0;
  for (const file of files) {
    if (!isPublishedFile(file)) return null;
    const stat = lstatSync(join(path, file));
    if (!stat.isFile()) return null;
    bytes += stat.size;
  }
  return { files, bytes };
}

async function publishedBytes(path: string) {
  if (!(await fs.lstat(path)).isDirectory() || await fs.realpath(path) !== path) return undefined;
  let bytes = 0;
  for (const file of await fs.readdir(path)) {
    if (!isPublishedFile(file)) return undefined;
    const stat = await fs.lstat(join(path, file));
    if (!stat.isFile()) return undefined;
    bytes += stat.size;
  }
  return bytes;
}

const ownerFileName = Buffer.from("owner.json");
const receiptFileName = Buffer.from(".receipt");
const cleanupTicket = /^([a-f0-9-]{36})\.(\d+)\.(\d+)(?:\.([a-f0-9-]{36}))?\.cleanup(?:\.(?<recover>recover)|\.(?<deletionConfirmed>deletion-confirmed)|\.(?<binding>binding)|\.(?:(?<journal>\d+\.\d+)\.(?:(?<inventory>\d+\.\d+)\.)?)?(?<withdrawn>withdrawn)|\.(?<receiptDev>\d+)\.(?<receiptIno>\d+)\.(?<phase>prepared|confirmed|deleted|retired))?$/;

async function syncCleanupDirectory(path: string) {
  const dir = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await dir.sync(); } finally { await dir.close(); }
}

async function readPromotionIntent(path: string, verifyAllocation: VerifyAllocation) {
  const identity = await verifyAllocation();
  const intent = await cleanupBinding().readPublicationIntent(path, ...identity);
  await verifyAllocation();
  return intent === undefined ? undefined : digestSchema.parse(intent);
}

async function openVerifiedStaging(path: string, identity: AllocationIdentity) {
  const dir = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = await dir.stat({ bigint: true });
    if (stat.dev !== identity[0] || stat.ino !== identity[1]) unavailable();
    return dir;
  } catch (error) {
    await dir.close();
    throw error;
  }
}

async function lstatIfPresent(path: string) {
  try { return await fs.lstat(path, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function matchesTicketDirectory(stat: Awaited<ReturnType<typeof lstatIfPresent>>, ticket: RegExpExecArray) {
  return stat?.isDirectory() && String(stat.dev) === ticket[2] && String(stat.ino) === ticket[3];
}

function cleanupBase(ticket: string) {
  return ticket.replace(/\.cleanup\..+$/, ".cleanup");
}

async function finishDirectoryReceipt(parent: string, ticket: string) {
  const match = cleanupTicket.exec(ticket) ?? unavailable();
  const { receiptDev, receiptIno, phase } = match.groups ?? {};
  if ((phase !== "prepared" && phase !== "confirmed" && phase !== "deleted" && phase !== "retired")
    || (receiptDev === match[2] && receiptIno === match[3])) return unavailable();
  const base = cleanupBase(ticket);
  const path = join(parent, match[1]!);
  const proof = join(parent, base + "." + receiptDev + "." + receiptIno + ".retired");
  if (await lstatIfPresent(path)) unavailable();
  const finish = (step: typeof phase) => cleanupBinding().finalizeCleanupReceipt(
    parent, base, BigInt(match[2]!), BigInt(match[3]!), BigInt(receiptDev!), BigInt(receiptIno!), step);
  if (phase === "prepared" || phase === "deleted") {
    await syncCleanupDirectory(parent); // persist the prepared ticket before withdrawing either directory
    await finish(phase); // the worker records confirmation while it still holds the gate
  }
  // The worker has durably replaced the verified original inside its protected
  // directory. Keep that receipt until the confirmed ticket is itself durable.
  await syncCleanupDirectory(parent);
  await finish(phase === "retired" ? "retired" : "confirmed");
  if (await lstatIfPresent(path)) unavailable();
  return proof;
}

async function readRemovalTicket(parent: string, ticket: string, nonce?: string) {
  const match = cleanupTicket.exec(ticket) ?? unavailable();
  const id = z.uuid().parse(match[1]);
  const proof = join(parent, ticket);
  const linked = await fs.lstat(proof, { bigint: true });
  if (!linked.isFile()) unavailable();
  const marker = markerSchema.parse(JSON.parse(await fs.readFile(proof, "utf8")));
  const payloadNonce = match[4];
  if (marker.id !== id || marker.kind !== basename(parent)
    || (match.groups?.recover && (marker.directory || !payloadNonce))
    || (match.groups?.deletionConfirmed && (marker.directory || payloadNonce))
    || (marker.directory && (marker.directory.dev !== match[2] || marker.directory.ino !== match[3]))
    || (payloadNonce !== undefined && marker.nonce !== payloadNonce)
    || (nonce !== undefined && marker.nonce !== nonce)) unavailable();
  return { match, id, proof, linked, payloadNonce };
}

async function finishRemoval(parent: string, ticket: string, nonce?: string): Promise<string> {
  const { match, id, proof, linked, payloadNonce } = await readRemovalTicket(parent, ticket, nonce);
  if (match.groups?.phase) return finishDirectoryReceipt(parent, ticket);
  const path = join(parent, id);
  if (match.groups?.deletionConfirmed) {
    // Only the operator issues this disposition for an old nonce-less ticket.
    // Persist it and the prior rmdir before retiring the last marker link.
    await syncCleanupDirectory(parent);
    const entries = await fs.readdir(parent);
    if (linked.nlink !== 1n || entries.some(name => name !== ticket && (name === id || name.startsWith(id + "."))))
      return unavailable();
    return proof;
  }
  const base = cleanupBase(ticket);
  const captured = join(parent, base + ".removing");
  const withdrawn = Boolean(match.groups?.withdrawn || match.groups?.binding);
  const verifyOwner = async (directory: string) => {
    const owner = join(directory, "owner.json");
    const inside = await lstatIfPresent(owner);
    if (inside && (inside.dev !== linked.dev || inside.ino !== linked.ino)) unavailable();
    return inside ? owner : undefined;
  };

  let entry = await lstatIfPresent(captured);
  if (!withdrawn && !entry && await lstatIfPresent(path)) {
    // Pin the inode across withdrawal. A rename takes whichever entry occupies
    // the public name at the syscall, so verify the captured inode afterwards.
    const pinned = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (!matchesTicketDirectory(await pinned.stat({ bigint: true }), match)) unavailable();
      await verifyOwner(path);
      await syncCleanupDirectory(parent); // persist the ticket before moving its directory
      await renameNoReplaceAsync(path, captured);
      entry = await fs.lstat(captured, { bigint: true });
    } finally {
      await pinned.close();
    }
  }
  if (!entry) return unavailable();
  if (!matchesTicketDirectory(entry, match)) {
    // Also recover a crash between withdrawal and inspection. Never overwrite
    // another arrival while returning the unexpected entry to its public name.
    if (withdrawn) unavailable();
    await renameNoReplaceAsync(captured, path);
    await syncCleanupDirectory(parent);
    unavailable();
  }
  if (await lstatIfPresent(path)) unavailable();
  // Once withdrawal is recorded, a later arrival at the withdrawn name belongs
  // there. Replay must never move it back to the public allocation.
  let withdrawnProof = withdrawn ? proof : join(parent, base + ".binding");
  if (!withdrawn) {
    await syncCleanupDirectory(parent); // persist the move before acknowledging it in the ticket
    await renameNoReplaceAsync(proof, withdrawnProof);
  }
  await syncCleanupDirectory(parent);
  const identity = [captured, BigInt(match[2]!), BigInt(match[3]!), linked.dev, linked.ino] as const;
  const cleanup = cleanupBinding();
  // Payload removal can start only after both identities are durable in the
  // ticket. Older withdrawn tickets can adopt a surviving sealed inventory,
  // but a missing inventory after withdrawal has no safe reconstruction.
  const binding = !withdrawn || Boolean(match.groups?.binding);
  const journal = match.groups?.journal ?? await cleanup.bindCleanupJournal(...identity, binding);
  let inventory = match.groups?.inventory;
  if (!inventory) {
    inventory = await cleanup.sealCleanupInventory(...identity, journal, binding, Boolean(payloadNonce));
    const bound = join(parent, [base, journal, inventory, "withdrawn"].join("."));
    await renameNoReplaceAsync(withdrawnProof, bound);
    await syncCleanupDirectory(parent);
    withdrawnProof = bound;
  }
  if (await verifyOwner(captured)) {
    // A listing can race a rename. The worker resolves each byte name relative
    // to the directory descriptor on which it verified the ticket and owner.
    for (const name of await fs.readdir(captured, { encoding: "buffer" })) {
      if (name.equals(ownerFileName) || name.equals(receiptFileName)) continue;
      if (!payloadNonce) unavailable();
      await cleanup.removeCleanupPayload(...identity, name, journal, inventory);
    }
  }
  // The worker checks the directory and linked owner on the descriptor used
  // for removal. Only an empty original can advance to the receipt phase.
  const receipt = await cleanup.prepareCleanupReceipt(...identity, journal, inventory);
  const prepared = base + "." + receipt + ".prepared";
  await renameNoReplaceAsync(withdrawnProof, join(parent, prepared));
  return finishDirectoryReceipt(parent, prepared);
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
  private readonly checkouts = new WeakMap<WorkflowRepositoryArtifactCandidate, string>();
  private tail: Promise<void> = Promise.resolve();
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
      return unavailable();
    } finally {
      workflowLog("info", { event, duration_ms: Date.now() - start });
    }
  }
  private namespace(kind: Namespace): Promise<string>;
  private namespace(kind: Namespace, create: false): Promise<string | undefined>;
  private async namespace(kind: Namespace, create = true) {
    const path = join(this.root, kind);
    for (const directory of [this.root, path]) {
      const containsDigests = directory === this.root || kind === "digests";
      try {
        let entry = await lstatIfPresent(directory);
        if (!entry) {
          if (!create) return undefined;
          if (containsDigests) this.ownership.unavailable(null);
          try { await fs.mkdir(directory, { mode: 0o700 }); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          }
          entry = await fs.lstat(directory, { bigint: true });
        }
        if (!entry.isDirectory() || await fs.realpath(directory) !== directory) unavailable();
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
  private syncDigestParent(namespace: string | undefined) {
    syncDirectory(namespace ?? (existsSync(this.root) ? this.root : dirname(this.root)));
  }
  private async allocate(kind: Marker["kind"]) {
    const id = randomUUID();
    const parent = await this.namespace(kind);
    await cleanupBinding().checkCleanupAccess(parent);
    const path = join(parent, id);
    mkdirSync(path, { mode: 0o700 });
    try {
      const dir = lstatSync(path, { bigint: true });
      const marker: Marker = { kind, id, nonce: randomUUID(), createdAt: Date.now(),
        directory: { dev: String(dir.dev), ino: String(dir.ino) } };
      writeFileSync(join(path, "owner.tmp"), JSON.stringify(marker), { flag: "wx", mode: 0o600, flush: true });
      renameSync(join(path, "owner.tmp"), join(path, "owner.json"));
      this.syncAllocationPath(path);
      this.live.add(id);
      return { marker, path };
    } catch (error) {
      // This call created the directory exclusively and has not handed it to anyone.
      try {
        rmSync(path, { recursive: true });
      } catch (cleanupError) {
        workflowLog("warn", { event: "repository_allocation_cleanup", error: workflowErrorCode(cleanupError) });
      }
      throw error;
    }
  }
  private async marked(kind: Marker["kind"], id: string, nonce?: string): Promise<VerifiedDirectory> {
    const path = join(await this.namespace(kind), z.uuid().parse(id));
    const dir = await fs.lstat(path, { bigint: true });
    if (!dir.isDirectory() || await fs.realpath(path) !== path) unavailable();
    const owner = join(path, "owner.json");
    const ownerStat = await fs.lstat(owner, { bigint: true });
    if (!ownerStat.isFile()) unavailable();
    const marker = markerSchema.parse(JSON.parse(await fs.readFile(owner, "utf8")));
    if (marker.id !== id || marker.kind !== kind || (nonce && nonce !== marker.nonce)) unavailable();
    // A hard link can put the authentic marker in another directory. A legacy
    // pending allocation needs independent proof of its original directory.
    const allocation = marker.directory;
    if (!allocation && kind === "pending" && nonce === undefined) {
      this.storage.reserveUnmeasured(path);
      throw Object.assign(new Error("Legacy staging cleanup requires the original directory identity"), {
        code: "legacy_pending_identity_required",
      });
    }
    if (!allocation || allocation.dev !== String(dir.dev) || allocation.ino !== String(dir.ino)) {
      if (!this.storage.hasCharge(path)) this.storage.reserveUnmeasured(path);
      return unavailable();
    }
    const verifyAllocation: VerifyAllocation = async () => {
      const [currentOwner, currentDir] = await Promise.all([lstatIfPresent(owner), lstatIfPresent(path)]);
      if (currentOwner?.dev !== ownerStat.dev || currentOwner.ino !== ownerStat.ino
        || currentDir?.dev !== dir.dev || currentDir.ino !== dir.ino) {
        throw Object.assign(new Error("Repository allocation identity changed"), { code: "ESTALE" });
      }
      return [dir.dev, dir.ino, ownerStat.dev, ownerStat.ino];
    };
    return { path, ticket: id + "." + allocation.dev + "." + allocation.ino + "." + marker.nonce + ".cleanup", verifyAllocation };
  }
  private forget(id: string) {
    this.live.delete(id);
    this.candidates.delete(id);
  }
  private async remove(kind: Marker["kind"], id: string, nonce: string) {
    // A competing provider may still win its launch gate while marked() is reading.
    if (kind !== "leases" || !this.ownership.localLease(id)) this.forget(id);
    const owned = await this.marked(kind, id, nonce);
    await this.removeDirectory(owned);
  }
  private async removeDirectory({ path, ticket }: MarkedDirectory, mode: "issue" | "replay" = "issue", nonce?: string) {
    const parent = dirname(path), base = cleanupBase(ticket);
    const id = basename(path);
    const owner = basename(parent) === "leases" ? this.ownership.localLease(id) : undefined;
    if (owner) {
      const expectedNonce = nonce ?? cleanupTicket.exec(ticket)?.[4];
      if (expectedNonce !== undefined && expectedNonce !== owner.lease_nonce) unavailable();
      nonce = String(owner.lease_nonce);
      if (owner.lease_deleted) {
        if (!ticket.endsWith(".retired") && !ticket.endsWith(".deletion-confirmed")) unavailable();
      } else {
        this.ownership.claimLeaseCleanup(id, nonce);
        if (!this.storage.hasCharge(path)) this.storage.reserveUnmeasured(path);
      }
      this.forget(id);
    }
    if (mode === "issue") {
      await fs.link(join(path, "owner.json"), join(parent, ticket));
      this.storage.recordCleanupTicket(path, ticket);
    }
    if (!owner?.lease_deleted) this.storage.reserveForReplay(path, base);
    if (ticket.endsWith(".recover")) {
      const { match, proof, linked } = await readRemovalTicket(parent, ticket, nonce);
      const verifyAllocation: VerifyAllocation = async () => {
        const [directory, owner, currentProof] = await Promise.all([
          lstatIfPresent(path), lstatIfPresent(join(path, "owner.json")), lstatIfPresent(proof),
        ]);
        if (!matchesTicketDirectory(directory, match) || owner?.dev !== linked.dev || owner.ino !== linked.ino
          || currentProof?.dev !== linked.dev || currentProof.ino !== linked.ino) unavailable();
        return [BigInt(match[2]!), BigInt(match[3]!), linked.dev, linked.ino];
      };
      await verifyAllocation();
      // An external identity proof predates our cleanup ticket. The writer
      // may still have an uncommitted publication to recover at this point.
      if (basename(parent) === "pending") await this.recoverPromotion(path, verifyAllocation);
      await syncCleanupDirectory(parent);
      await verifyAllocation();
      await renameNoReplaceAsync(proof, join(parent, base));
      ticket = base;
    }
    const disposition = await finishRemoval(parent, ticket, nonce);
    // Keep the filesystem proof until the supervisor can distinguish this
    // completed deletion from an original that moved before ticket creation.
    if (owner && !owner.lease_deleted) this.ownership.confirmLeaseDeletion(id, String(owner.lease_nonce));
    await fs.unlink(disposition);
    if (this.storage.hasCharge(path)) this.storage.release(path);
  }
  private async abandon(marker: Pick<Marker, "kind" | "id" | "nonce">) {
    try {
      await this.remove(marker.kind, marker.id, marker.nonce);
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
      const { marker, path } = await this.exclusive(() => this.allocate("pending"));
      try {
        const { digest, boundary } = await seal(input, path, signal, { storage: this.storage });
        const candidate = Object.freeze({ id: marker.id, nonce: marker.nonce, digest, boundary });
        this.candidates.set(marker.id, candidate);
        this.checkouts.set(candidate, input.checkout);
        return candidate;
      } catch (error) {
        await this.exclusive(() => this.abandon(marker));
        throw error;
      }
    });
  }
  sampleBoundary(checkout: string, signal: AbortSignal) {
    return this.measured("repository_boundary", () => sampleCheckoutBoundary(checkout, signal, { storage: this.storage }));
  }
  async stillCurrent(candidate: WorkflowRepositoryArtifactCandidate, signal: AbortSignal) {
    const checkout = this.checkouts.get(candidate);
    if (!checkout || this.candidates.get(candidate.id) !== candidate) return false;
    try {
      return await this.sampleBoundary(checkout, signal) === candidate.boundary;
    } catch (error) {
      if (error instanceof RepositoryCaptureChanged) return false;
      throw error;
    }
  }
  private async preparePublication(pending: string, digest: string, verifyAllocation?: VerifyAllocation, reserved = false) {
    const src = join(pending, "artifact");
    const dest = join(await this.namespace("digests"), digestSchema.parse(digest));
    const existing = await lstatIfPresent(dest);
    const signal = AbortSignal.timeout(600_000);
    let manifest: Manifest;
    let displacedBytes: number | undefined;
    let reserveDisplaced = (bytes: number) => this.storage.trackDisplaced(pending, bytes);
    try {
      manifest = await verifyDirectory(existing ? dest : src, digest, signal, { syncFiles: true });
    } catch (error) {
      if (!existing || signal.aborted || !isArtifactIntegrityFailure(error) || !this.ownership.hasArtifact(digest))
        throw error;
      if (verifyAllocation) await verifyAllocation();
      this.ownership.unavailable(digest);
      // Refuse an unknown layout before the caller records a replacement intent.
      if (await lstatIfPresent(join(pending, "previous"))) unavailable();
      displacedBytes = await publishedBytes(dest) ?? unavailable();
      manifest = await verifyDirectory(src, digest, signal, { syncFiles: true });
      if (reserved) reserveDisplaced = await this.storage.reservedPromotionMove(pending, "artifact");
    }
    if (verifyAllocation) await verifyAllocation();
    const verifiedPath = existing && displacedBytes === undefined ? dest : src;
    if (verifyAllocation) await syncCleanupDirectory(verifiedPath);
    else syncDirectory(verifiedPath);
    if (displacedBytes !== undefined) reserveDisplaced(displacedBytes);

    const parents = [pending, dirname(dest)];
    const allocationParents = [pending, dirname(pending), this.root, dirname(this.root)];
    return {
      manifest,
      publish() {
        // The initial publication commits inside ownership.attach's SQLite transaction.
        for (const path of allocationParents) syncDirectory(path);
        if (displacedBytes !== undefined) {
          const previous = join(pending, "previous");
          reserveDisplaced((publishedFiles(dest) ?? unavailable()).bytes);
          try { renameSync(dest, previous); }
          catch (error) { reserveDisplaced(0); throw error; }
          for (const path of parents) syncDirectory(path);
          try { renameSync(src, dest); }
          catch (error) {
            renameSync(previous, dest);
            reserveDisplaced(0);
            for (const path of parents) syncDirectory(path);
            throw error;
          }
        } else if (!existing) renameSync(src, dest);
        for (const path of parents) syncDirectory(path);
      },
      async replay(staging: FileHandle, identity: AllocationIdentity) {
        const move = (op: PublicationMove) =>
          cleanupBinding().moveStagedPublicationAsync(dest, pending, staging.fd, op, ...identity);
        const flush = async (directories: string[]) => {
          for (const path of directories) {
            if (path === pending) await staging.sync();
            else await syncCleanupDirectory(path);
          }
        };
        await flush(allocationParents);
        if (displacedBytes !== undefined) {
          reserveDisplaced(await publishedBytes(dest) ?? unavailable());
          try { await move("displace"); }
          catch (error) { reserveDisplaced(0); throw error; }
          await flush(parents);
          try { await move("install"); }
          catch (error) {
            await move("restore");
            reserveDisplaced(0);
            await flush(parents);
            throw error;
          }
        } else if (!existing) await move("install");
        await flush(parents);
      },
    };
  }
  private async recoverPromotion(pending: string, verifyAllocation: VerifyAllocation, observedDigest?: string) {
    const digest = await readPromotionIntent(pending, verifyAllocation);
    if (observedDigest !== undefined && observedDigest !== digest) unavailable();
    if (digest === undefined) return;
    const reserved = this.storage.hasUnmeasuredReservation(pending);
    const root = await this.namespace("digests", false);
    const path = root && join(root, digest);
    const published = path && await lstatIfPresent(path);
    const artifact = await lstatIfPresent(join(pending, "artifact"));
    const rollback = await fs.readlink(join(pending, "rollback-source")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    const claimed = this.ownership.hasArtifact(digest);
    if (rollback !== undefined) {
      const source = artifact || published;
      if (!source || !source.isDirectory() || rollback !== digest + "/" + source.dev + "." + source.ino ||
          (!artifact && claimed)) {
        throw Object.assign(new Error("Rollback source identity changed"), { code: "ESTALE" });
      }
    } else if (claimed) {
      // An earlier writer could record an intent before discovering foreign entries.
      // The untouched candidate and absence of a displaced directory prove no swap began.
      if (path && published && artifact && !await lstatIfPresent(join(pending, "previous")) &&
          await publishedBytes(path) === undefined) {
        await verifyAllocation();
        this.ownership.unavailable(digest);
        return;
      }
      // The intent precedes publication. Replaying it verifies whichever copy
      // survived, including when a missing directory left no "previous" backup.
      // Only the original transaction can attach the incoming submission.
      const { replay } = await this.preparePublication(pending, digest, verifyAllocation, reserved);
      const identity = await verifyAllocation();
      const staging = await openVerifiedStaging(pending, identity);
      try { await replay(staging, identity); }
      finally { await staging.close(); }
      await verifyAllocation();
      this.ownership.verified(digest);
      return;
    } else if (published && artifact) {
      if (!artifact.isDirectory()) unavailable();
      return;
    }
    const needsMove = path && !artifact && published;
    const checkMove = needsMove && (reserved || rollback !== undefined)
      ? await this.storage.reservedPromotionMove(pending, "previous") : undefined;
    const identity = await verifyAllocation();
    const staging = await openVerifiedStaging(pending, identity);
    try {
      if (needsMove) {
        // Verify, measure and identify one source. The public name may change
        // while the manifest or its objects are being read.
        const source = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        try {
          const { dev, ino } = await source.stat({ bigint: true });
          if (dev !== needsMove.dev || ino !== needsMove.ino)
            throw Object.assign(new Error("Rollback source identity changed"), { code: "ESTALE" });
          const { bytes } = await verifyDirectoryAndMeasure(source, digest, AbortSignal.timeout(600_000));
          if (this.ownership.hasArtifact(digest)) unavailable();
          checkMove?.(bytes);
          await this.storage.reclaimPublished(pending, bytes,
            () => cleanupBinding().moveStagedPublicationAsync(path, pending, staging.fd, "rollback", ...identity, dev, ino));
        } finally { await source.close(); }
      }
      // A previous move may have succeeded while either flush failed. Retry both
      // barriers with the promotion intent and reservation still in place.
      await staging.sync();
      await syncCleanupDirectory(root ?? (await lstatIfPresent(this.root) ? this.root : dirname(this.root)));
    } finally { await staging.close(); }
  }
  async discard(candidate: WorkflowRepositoryArtifactCandidate) {
    await this.exclusive(async () => {
      if (this.candidates.get(candidate.id) !== candidate) return;
      this.forget(candidate.id);
      const owned = await this.marked("pending", candidate.id, candidate.nonce);
      await this.recoverPromotion(owned.path, owned.verifyAllocation);
      await this.removeDirectory(owned);
    });
  }
  promote(
    candidate: WorkflowRepositoryArtifactCandidate,
    submissionId: string,
  ): Promise<WorkflowRepositoryProvisionalSnapshot> {
    return this.exclusive(() =>
      this.measured("repository_promote", async () => {
        if (this.candidates.get(candidate.id) !== candidate) unavailable();
        const { path: pending } = await this.marked("pending", candidate.id, candidate.nonce);
        await cleanupBinding().checkCleanupAccess(dirname(pending));
        const { manifest, publish } = await this.preparePublication(pending, candidate.digest);
        writeFileSync(join(pending, "promotion.tmp"), candidate.digest, { mode: 0o600, flush: true });
        renameSync(join(pending, "promotion.tmp"), join(pending, "promotion"));
        const snapshot = this.ownership.attach(submissionId, candidate.digest, manifest, publish);
        await this.abandon({ kind: "pending", id: candidate.id, nonce: candidate.nonce });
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
  private async verifyPublished(digest: string, signal: AbortSignal, lease?: string) {
    signal.throwIfAborted();
    const root = await this.namespace("digests", false);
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
        const { marker, path } = await this.allocate("leases");
        try {
          this.ownership.recordLocalLease(identity.workloadId, marker.id, marker.nonce);
          const manifest = await this.verifyPublished(identity.digest, signal, path);
          this.checkRequest(identity);
          this.ownership.verified(identity.digest);
          return {
            identity,
            descriptor: descriptor(manifest, identity.digest, marker.id),
            objectDirectory: path,
            release: () => this.exclusive(async () => {
              if (this.ownership.localLease(marker.id)?.group_pid != null) unavailable();
              if (this.live.has(marker.id)) await this.remove("leases", marker.id, marker.nonce);
            }),
          };
        } catch (error) {
          await this.abandon(marker);
          throw error;
        }
      });
    });
  }
  async release(submissionId: string) {
    this.ownership.release(submissionId);
  }
  /** The local supervisor proved the process group empty. Remove only its recorded lease. */
  releaseLocalLease(id: string, nonce: string) {
    return this.exclusive(async () => {
      z.uuid().parse(id);
      z.uuid().parse(nonce);
      const path = join(this.root, "leases", id);
      const dir = await this.namespace("leases", false);
      const ticket = dir && (await fs.readdir(dir)).find(name => cleanupTicket.exec(name)?.[1] === id);
      const owner = this.ownership.localLease(id);
      if (owner && (owner.lease_nonce !== nonce || owner.group_pid != null)) unavailable();
      if (dir && ticket) {
        await this.removeDirectory({ path, ticket }, "replay", nonce);
      } else if (owner?.lease_deleted) {
        if (this.storage.hasCharge(path)) this.storage.release(path);
      } else if (dir && await lstatIfPresent(path)) {
        await this.remove("leases", id, nonce);
      } else if (owner || this.storage.hasCharge(path)) {
        if (!this.storage.hasCharge(path)) this.storage.reserveUnmeasured(path);
        // The directory or its namespace may have moved before cleanup issued a ticket.
        unavailable();
      }
      this.forget(id);
      if (dir) await syncCleanupDirectory(dir);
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
    if (!this.started) await this.reconcile();
  }
  private async accountRetainedLease(directory: string, id: string, ticket?: RegExpExecArray) {
    const path = join(directory, id);
    try {
      if (ticket) {
        this.storage.reserveForReplay(path, cleanupBase(ticket[0]));
        await readRemovalTicket(directory, ticket[0]);
        const stat = await lstatIfPresent(path);
        const captured = await lstatIfPresent(join(directory, cleanupBase(ticket[0]) + ".removing"));
        if (captured) {
          if (stat || !matchesTicketDirectory(captured, ticket)) unavailable();
          // Keep a conservative charge on the public allocation until supervisor release.
          this.storage.reserveUnmeasured(path);
          return true;
        }
        if (!matchesTicketDirectory(stat, ticket)) unavailable();
        return true;
      }
      await this.marked("leases", id);
      // A retained lease keeps its existing reservation until verified removal.
      if (!this.storage.hasCharge(path)) await this.storage.restoreAbandoned(path, "leases");
      return true;
    } catch (error) {
      this.storage.reserveUnmeasured(path);
      workflowLog("warn", { event: "repository_orphan_accounting", error: workflowErrorCode(error) });
      return false;
    }
  }

  reconcile() {
    return this.exclusive(async () => {
      let deleted = 0,
        orphans = 0;
      const promotions: Array<MarkedDirectory | (VerifiedDirectory & { observedDigest: string })> = [];
      const cleanupFailed = (error: unknown, path?: string) => {
        const code = workflowErrorCode(error);
        workflowLog("warn", { event: "repository_orphan_cleanup", error: code });
        orphans++;
        if (path && (!this.storage.hasCharge(path) || code === "ESTALE")) this.storage.reserveUnmeasured(path);
      };
      if (!this.started) this.ownership.recoverProvisional();
      for (const kind of ["pending", "leases"] as const) {
        const directory = await this.namespace(kind, false);
        const names = directory ? await fs.readdir(directory) : [];
        if (kind === "leases") {
          const present = new Set(names.map(name => cleanupTicket.exec(name)?.[1] ?? name));
          for (const id of this.ownership.outstandingLocalLeases()) {
            if (present.has(id)) continue;
            const missing = join(this.root, kind, z.uuid().parse(id));
            if (!this.storage.hasCharge(missing)) this.storage.reserveUnmeasured(missing);
            orphans++;
          }
        }
        if (!directory) continue;
        const removing = new Set<string>();
        for (const name of names) {
          const ticket = cleanupTicket.exec(name);
          if (!ticket) continue;
          removing.add(ticket[1]!);
          removing.add(cleanupBase(name) + ".removing");
          removing.add(cleanupBase(name) + ".receipt");
          const owner = kind === "leases" && this.ownership.localLease(ticket[1]!);
          if (owner && !owner.lease_deleted && !owner.lease_cleanup_claimed) {
            if (!await this.accountRetainedLease(directory, ticket[1]!, ticket)) orphans++;
            continue;
          }
          try {
            if (this.live.has(ticket[1]!)) unavailable();
            const path = join(directory, ticket[1]!);
            if (kind === "pending" && ticket.groups?.recover) {
              this.storage.reserveForReplay(path, cleanupBase(name));
              promotions.push({ path, ticket: name });
              continue;
            }
            await this.removeDirectory({ path, ticket: name }, "replay");
            deleted++;
          } catch (error) {
            cleanupFailed(error, join(directory, ticket[1]!));
          }
        }
        for (const id of names) {
          if (cleanupTicket.test(id) || this.live.has(id) || removing.has(id)) continue;
          const owner = kind === "leases" && this.ownership.localLease(id);
          if (owner && owner.lease_deleted) {
            // A later occupant at a released lease name does not belong to this owner.
            orphans++;
            continue;
          }
          if (owner) {
            if (owner.lease_cleanup_claimed) {
              // A crash can precede the ticket link. The committed claim still excludes launch.
              const path = join(directory, id);
              try {
                await this.remove("leases", id, String(owner.lease_nonce));
                deleted++;
              } catch (error) { cleanupFailed(error, path); }
            } else if (!await this.accountRetainedLease(directory, id)) orphans++;
            continue;
          }
          let owned: VerifiedDirectory | undefined;
          try {
            owned = await this.marked(kind, id);
            const observedDigest = kind === "pending" ? await readPromotionIntent(owned.path, owned.verifyAllocation) : undefined;
            if (observedDigest !== undefined) {
              if (!this.storage.hasCharge(owned.path)) {
                if (await lstatIfPresent(join(owned.path, "rollback-source"))) this.storage.reserveUnmeasured(owned.path);
                else await this.storage.restoreAbandoned(owned.path, kind);
              }
              promotions.push({ ...owned, observedDigest });
              continue;
            }
            // After the ticket is issued, the visible tree can already be missing
            // charged children. Only measure before removal begins.
            if (!this.storage.hasCharge(owned.path)) {
              try { await this.storage.restoreAbandoned(owned.path, kind); }
              catch (sizeError) {
                // restoreAbandoned reserved the full allowance before inspecting the tree.
                workflowLog("warn", { event: "repository_orphan_accounting", error: workflowErrorCode(sizeError) });
              }
            }
            await this.removeDirectory(owned);
            deleted++;
          } catch (error) {
            cleanupFailed(error, owned?.path);
          }
        }
      }
      // Account for surviving candidates and leases before a rollback moves
      // any published bytes back into the shared temporary allowance.
      for (const pending of promotions) {
        try {
          if ("observedDigest" in pending) {
            await this.recoverPromotion(pending.path, pending.verifyAllocation, pending.observedDigest);
            await pending.verifyAllocation();
            await this.removeDirectory(pending);
          } else {
            await this.removeDirectory(pending, "replay");
          }
          deleted++;
        } catch (error) { cleanupFailed(error, pending.path); }
      }
      this.ownership.queueUnclaimed();
      const root = await this.namespace("digests", false);
      const present = new Set(root ? await fs.readdir(root) : []);
      for (const row of this.ownership.artifacts()) {
        if (row.state === "cleanup_pending") {
          if (
            this.ownership.cleanup(row.digest, () => {
              if (root && present.has(row.digest)) {
                const path = join(root, row.digest);
                for (const file of (publishedFiles(path) ?? unavailable()).files) unlinkSync(join(path, file));
                rmdirSync(path);
              }
              // A prior removal may have succeeded while its sync failed. Persist
              // the observed absence before SQLite forgets who owned these bytes.
              this.syncDigestParent(root);
            })
          )
            deleted++;
        } else if (!present.has(row.digest)) this.ownership.unavailable(row.digest);
        present.delete(row.digest);
      }
      // Unknown bytes without a durable publication intent have no proven owner.
      orphans += present.size;
      this.started = true;
      if (deleted || orphans)
        workflowLog("info", { event: "repository_reconciled", deleted, failed: orphans });
      return { deleted, orphans };
    });
  }
}
