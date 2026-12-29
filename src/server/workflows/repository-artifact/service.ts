import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { renameNoReplaceAsync } from "../../symlink-publication.ts";
import { cleanupBinding, type AllocationIdentity } from "./cleanup-native.ts";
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
  verifyDirectoryAndMeasure,
  type Manifest,
} from "./format.ts";
import { locatorFor, RepositoryOwnership, type DigestRemoval } from "./ownership.ts";
import { seal, sampleCheckoutBoundary, type RepositoryCaptureInput } from "./seal.ts";
import {
  RepositoryArtifactStorage,
  RepositoryCaptureSpaceError,
  RepositorySnapshotWriteError,
  snapshotWrite,
  snapshotWriteSync,
} from "./storage.ts";
import { DetachedDigestDirectory } from "./detached-directory.ts";
import { parseRollbackSource, sameVolumeInode } from "./identity.ts";

export { RepositoryCaptureSpaceError };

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
  directory: z.strictObject({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) }).optional(),
  sealed: generationSchema.optional(),
  reader: generationSchema.optional(),
});
type Marker = z.infer<typeof markerSchema>;
type MarkedDirectory = { path: string; ticket: string };
type VerifyAllocation = () => Promise<AllocationIdentity>;
type VerifiedDirectory = MarkedDirectory & { verifyAllocation: VerifyAllocation; marker: Marker };
type Namespace = Marker["kind"] | "digests" | "removals" | "detaching";
type ActiveRequestLookup = (workloadId: string) => RepositoryMaterializationRequest | null;

function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { snapshotWriteSync(() => fsyncSync(fd)); } finally { closeSync(fd); }
}

// Only flat artifact files may be removed or displaced, even in a digest directory we own.
async function publishedFiles(path: string, limit: number) {
  if (!(await fs.lstat(path)).isDirectory() || await fs.realpath(path) !== path) return null;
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
const ownerFileName = Buffer.from("owner.json");
const receiptFileName = Buffer.from(".receipt");
const cleanupTicket = /^([a-f0-9-]{36})\.(\d+)\.(\d+)(?:\.([a-f0-9-]{36}))?\.cleanup(?:\.(?<recover>recover)|\.(?<deletionConfirmed>deletion-confirmed)|\.(?<binding>binding)|\.(?:(?<journal>\d+\.\d+)\.(?:(?<inventory>\d+\.\d+)\.)?)?(?<withdrawn>withdrawn)|\.(?<receiptDev>\d+)\.(?<receiptIno>\d+)\.(?<phase>prepared|confirmed|deleted|retired))?$/;

function formatCleanupTicket(
  parts: { id: string; dev: bigint | string; ino: bigint | string; nonce?: string; suffix?: string },
) {
  const segments = [parts.id, String(parts.dev), String(parts.ino)];
  if (parts.nonce) segments.push(parts.nonce);
  segments.push("cleanup");
  if (parts.suffix) segments.push(parts.suffix);
  return segments.join(".");
}



function removalReceipt(parent: string, ticket: string, nonce?: string) {
  const match = cleanupTicket.exec(ticket) ?? (basename(parent) === "leases" ? leaseTicket.exec(ticket) : null) ?? unavailable();
  const id = z.uuid().parse(match[1]);
  const parentStat = lstatSync(parent, { bigint: true });
  const proof = join(parent, ticket);
  const linked = lstatSync(proof, { bigint: true });
  if (!linked.isFile() || linked.dev !== parentStat.dev) unavailable();
  const marker = markerSchema.parse(JSON.parse(readFileSync(proof, "utf8")));
  if (marker.id !== id || marker.kind !== basename(parent) || (nonce && marker.nonce !== nonce)) unavailable();
  const path = join(parent, id);
  const dir = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  let owner;
  if (dir) {
    if (!dir.isDirectory() || !sameVolumeInode(dir, parentStat.dev, { device: match[2], inode: match[3] }).matched) unavailable();
    const name = join(path, "owner.json");
    const inside = lstatSync(name, { bigint: true, throwIfNoEntry: false });
    if (inside) {
      if (inside.dev !== linked.dev || inside.ino !== linked.ino) unavailable();
      owner = name;
    }
  }
  return { path, dir, proof, owner, marker };
}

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

function matchesTicketDirectory(stat: Awaited<ReturnType<typeof lstatIfPresent>>, parentDev: bigint, ticket: RegExpExecArray) {
  return Boolean(stat?.isDirectory() && sameVolumeInode(stat, parentDev, { device: ticket[2], inode: ticket[3] }).matched);
}

function cleanupBase(ticket: string) {
  return ticket.replace(/\.cleanup\..+$/, ".cleanup");
}

type CleanupGate = <T>(operation: () => Promise<T>) => Promise<T>;

async function finishDirectoryReceipt(parent: string, ticket: string, gate: CleanupGate) {
  const match = cleanupTicket.exec(ticket) ?? unavailable();
  const { receiptDev, receiptIno, phase } = match.groups ?? {};
  if ((phase !== "prepared" && phase !== "confirmed" && phase !== "deleted" && phase !== "retired")
    || (receiptDev === match[2] && receiptIno === match[3])) return unavailable();
  const base = cleanupBase(ticket);
  const path = join(parent, match[1]!);
  const proof = join(parent, base + "." + receiptDev + "." + receiptIno + ".retired");
  if (await lstatIfPresent(path)) unavailable();
  const finish = (step: typeof phase) => gate(() => cleanupBinding().finalizeCleanupReceipt(
    parent, base, BigInt(match[2]!), BigInt(match[3]!), BigInt(receiptDev!), BigInt(receiptIno!), step));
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
  const [parentStat, linked] = await Promise.all([fs.lstat(parent, { bigint: true }), fs.lstat(proof, { bigint: true })]);
  if (!linked.isFile() || linked.dev !== parentStat.dev) unavailable();
  const marker = markerSchema.parse(JSON.parse(await fs.readFile(proof, "utf8")));
  const payloadNonce = match[4];
  const directoryDeviceMatches = !marker.directory
    || marker.directory.dev === match[2]
    || match[2] === String(parentStat.dev);
  if (marker.id !== id || marker.kind !== basename(parent)
    || (match.groups?.recover && (marker.directory || !payloadNonce))
    || (match.groups?.deletionConfirmed && (marker.directory || payloadNonce))
    || (marker.directory && (!directoryDeviceMatches || marker.directory.ino !== match[3]))
    || (payloadNonce !== undefined && marker.nonce !== payloadNonce)
    || (nonce !== undefined && marker.nonce !== nonce)) unavailable();
  return { match, id, proof, linked, payloadNonce, parentDev: parentStat.dev };
}

async function finishRemoval(parent: string, ticket: string, nonce: string | undefined, gate: CleanupGate): Promise<string> {
  const { match, id, proof, linked, payloadNonce, parentDev } = await readRemovalTicket(parent, ticket, nonce);
  if (match.groups?.phase) return finishDirectoryReceipt(parent, ticket, gate);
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
  const initialBase = cleanupBase(ticket);
  let state = { match, base: initialBase, proof, captured: join(parent, initialBase + ".removing") };
  const rebindTicketToLiveDevice = async (liveDev: bigint, moveCaptured: boolean, suffix?: string) => {
    if (String(liveDev) === state.match[2]) return;
    const liveBase = formatCleanupTicket({ id, dev: liveDev, ino: state.match[3]!, nonce: payloadNonce });
    const liveTicket = suffix ? `${liveBase}.${suffix}` : liveBase;
    const liveProof = join(parent, liveTicket);
    const liveCaptured = join(parent, liveBase + ".removing");
    if (moveCaptured) await renameNoReplaceAsync(state.captured, liveCaptured);
    await renameNoReplaceAsync(state.proof, liveProof);
    state = { match: cleanupTicket.exec(liveTicket) ?? unavailable(), base: liveBase, proof: liveProof, captured: liveCaptured };
  };
  const withdrawn = Boolean(match.groups?.withdrawn || match.groups?.binding);
  const verifyOwner = async (directory: string) => {
    const owner = join(directory, "owner.json");
    const inside = await lstatIfPresent(owner);
    if (inside && (inside.dev !== linked.dev || inside.ino !== linked.ino)) unavailable();
    return inside ? owner : undefined;
  };

  let entry = await lstatIfPresent(state.captured);
  if (!withdrawn && !entry && await lstatIfPresent(path)) {
    // Pin the inode across withdrawal. A rename takes whichever entry occupies
    // the public name at the syscall, so verify the captured inode afterwards.
    const pinned = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const pinnedStat = await pinned.stat({ bigint: true });
      if (!matchesTicketDirectory(pinnedStat, parentDev, state.match)) unavailable();
      await verifyOwner(path);
      await rebindTicketToLiveDevice(pinnedStat.dev, false);
      await syncCleanupDirectory(parent); // persist the ticket before moving its directory
      await renameNoReplaceAsync(path, state.captured);
      entry = await fs.lstat(state.captured, { bigint: true });
    } finally {
      await pinned.close();
    }
  }
  if (!entry) return unavailable();
  if (!matchesTicketDirectory(entry, parentDev, state.match)) {
    // Also recover a crash between withdrawal and inspection. Never overwrite
    // another arrival while returning the unexpected entry to its public name.
    if (withdrawn) unavailable();
    await renameNoReplaceAsync(state.captured, path);
    await syncCleanupDirectory(parent);
    unavailable();
  }
  if (await lstatIfPresent(path)) unavailable();
  if ((!withdrawn || Boolean(state.match.groups?.binding)) && String(entry.dev) !== state.match[2]) {
    await verifyOwner(state.captured);
    await rebindTicketToLiveDevice(entry.dev, true, state.match.groups?.binding ? "binding" : undefined);
    await syncCleanupDirectory(parent);
  }
  // Once withdrawal is recorded, a later arrival at the withdrawn name belongs
  // there. Replay must never move it back to the public allocation.
  let withdrawnProof = withdrawn ? state.proof : join(parent, state.base + ".binding");
  if (!withdrawn) {
    await syncCleanupDirectory(parent); // persist the move before acknowledging it in the ticket
    await renameNoReplaceAsync(state.proof, withdrawnProof);
  }
  await syncCleanupDirectory(parent);
  const identity = [state.captured, BigInt(state.match[2]!), BigInt(state.match[3]!), linked.dev, linked.ino] as const;
  const cleanup = cleanupBinding();
  // Payload removal can start only after both identities are durable in the
  // ticket. Older withdrawn tickets can adopt a surviving sealed inventory,
  // but a missing inventory after withdrawal has no safe reconstruction.
  const binding = !withdrawn || Boolean(state.match.groups?.binding);
  const journal = state.match.groups?.journal ?? await gate(() => cleanup.bindCleanupJournal(...identity, binding));
  let inventory = state.match.groups?.inventory;
  if (!inventory) {
    inventory = await gate(() => cleanup.sealCleanupInventory(...identity, journal, binding, Boolean(payloadNonce)));
    const bound = join(parent, [state.base, journal, inventory, "withdrawn"].join("."));
    await renameNoReplaceAsync(withdrawnProof, bound);
    await syncCleanupDirectory(parent);
    withdrawnProof = bound;
  }
  if (await verifyOwner(state.captured)) {
    // A listing can race a rename. The worker resolves each byte name relative
    // to the directory descriptor on which it verified the ticket and owner.
    for (const name of await fs.readdir(state.captured, { encoding: "buffer" })) {
      if (name.equals(ownerFileName) || name.equals(receiptFileName)) continue;
      if (!payloadNonce) unavailable();
      await gate(() => cleanup.removeCleanupPayload(...identity, name, journal, inventory!));
    }
  }
  // The worker checks the directory and linked owner on the descriptor used
  // for removal. Only an empty original can advance to the receipt phase.
  const receipt = await gate(() => cleanup.prepareCleanupReceipt(...identity, journal, inventory!));
  const prepared = state.base + "." + receipt + ".prepared";
  await renameNoReplaceAsync(withdrawnProof, join(parent, prepared));
  return finishDirectoryReceipt(parent, prepared, gate);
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
  private readonly cleanupWork = new Set<Promise<void>>();
  private cleanupGate: Promise<void> = Promise.resolve();
  private finalizing: Promise<void> = Promise.resolve();
  private started = false;
  private readonly failuresByCode = { artifact_unavailable: 0, ENOSPC: 0, artifact_storage_space: 0 };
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
      const write = error instanceof RepositorySnapshotWriteError ? error : null;
      const cause = write ? write.cause : error;
      const code = workflowErrorCode(cause);
      workflowLog("warn", { event, error: code });
      const capturing = event === "repository_seal" || event === "repository_promote";
      const space = capturing ? RepositoryCaptureSpaceError.from(cause) : null;
      if (space) {
        this.failuresByCode[space.code]++;
        throw space;
      }
      this.failuresByCode.artifact_unavailable++;
      throw new RepositoryArtifactUnavailable(capturing ? { cause, write } : undefined);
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
            if ((error as NodeJS.ErrnoException).code !== "EEXIST")
              throw kind === "digests" ? new RepositorySnapshotWriteError(error) : error;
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
  private digestParent(namespace: string | undefined) {
    return namespace ?? (existsSync(this.root) ? this.root : dirname(this.root));
  }
  private async allocate(kind: Marker["kind"]) {
    const marker: Marker = { kind, id: randomUUID(), nonce: randomUUID(), createdAt: Date.now() };
    const parent = await this.namespace(kind);
    await this.withCleanupGate(() => cleanupBinding().checkCleanupAccess(parent));
    const path = join(parent, marker.id);
    mkdirSync(path, { mode: 0o700 });
    try {
      const dir = lstatSync(path, { bigint: true });
      marker.directory = { dev: String(dir.dev), ino: String(dir.ino) };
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
  private async marked(kind: Marker["kind"], id: string, nonce?: string): Promise<VerifiedDirectory> {
    const parent = await this.namespace(kind);
    const parentStat = await fs.lstat(parent, { bigint: true });
    const path = join(parent, z.uuid().parse(id));
    const dir = await fs.lstat(path, { bigint: true });
    if (!dir.isDirectory() || await fs.realpath(path) !== path) unavailable();
    const owner = join(path, "owner.json");
    const ownerStat = await fs.lstat(owner, { bigint: true });
    if (!ownerStat.isFile()) unavailable();
    const marker = markerSchema.parse(JSON.parse(await fs.readFile(owner, "utf8")));
    if (marker.id !== id || marker.kind !== kind || (nonce && nonce !== marker.nonce)) unavailable();
    // A hard link can put the authentic marker in another directory. A legacy
    // pending allocation needs independent proof of its original directory.
    const allocation = marker.directory ?? (kind === "leases" && marker.reader
      ? { dev: marker.reader.device, ino: marker.reader.inode } : undefined);
    if (!allocation && kind === "pending") {
      let ticket = formatCleanupTicket({ id, dev: dir.dev, ino: dir.ino, nonce: marker.nonce, suffix: "recover" });
      let linked = await lstatIfPresent(join(parent, ticket));
      if (!linked) {
        const candidate = (await fs.readdir(parent)).find(name => {
          const m = cleanupTicket.exec(name);
          return Boolean(m?.groups?.recover && m[1] === id && m[3] === String(dir.ino) && m[4] === marker.nonce);
        });
        if (candidate) {
          ticket = candidate;
          linked = await lstatIfPresent(join(parent, candidate));
        }
      }
      if (linked?.isFile() && linked.dev === ownerStat.dev && linked.ino === ownerStat.ino) {
        const verified = await this.recoveryProof(parent, ticket, nonce);
        return { path, ticket, marker, verifyAllocation: verified };
      }
    }
    if (!allocation && kind === "pending" && nonce === undefined) {
      this.storage.reserveUnmeasured(path);
      throw Object.assign(new Error("Legacy staging cleanup requires the original directory identity"), {
        code: "legacy_pending_identity_required",
      });
    }
    if (!allocation || !sameVolumeInode(dir, parentStat.dev, { device: allocation.dev, inode: allocation.ino }).matched) {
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
    return { path, marker, ticket: formatCleanupTicket({ id, dev: dir.dev, ino: dir.ino, nonce: marker.nonce }), verifyAllocation };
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
  private async recoveryProof(parent: string, ticket: string, nonce?: string) {
    const path = join(parent, basename(ticket).split(".")[0]!);
    const { match, proof, linked, parentDev } = await readRemovalTicket(parent, ticket, nonce);
    const verifyAllocation: VerifyAllocation = async () => {
      const [directory, owner, currentProof] = await Promise.all([
        lstatIfPresent(path), lstatIfPresent(join(path, "owner.json")), lstatIfPresent(proof),
      ]);
      if (!matchesTicketDirectory(directory, parentDev, match) || owner?.dev !== linked.dev || owner.ino !== linked.ino
        || currentProof?.dev !== linked.dev || currentProof.ino !== linked.ino) unavailable();
      return [directory!.dev, directory!.ino, linked.dev, linked.ino];
    };
    await verifyAllocation();
    return verifyAllocation;
  }
  // Admission probes and staging or lease removal use the same nonblocking native
  // lock under this storage root. Queue our own callers before taking that lock.
  private readonly withCleanupGate: CleanupGate = operation => {
    const work = this.cleanupGate.then(operation);
    this.cleanupGate = work.then(() => {}, () => {});
    return work;
  };
  private async removeDirectory(owned: MarkedDirectory, mode: "issue" | "replay" = "issue", nonce?: string, confirm?: () => void) {
    const { work } = await this.startDirectoryRemoval(owned, mode, nonce, confirm);
    await work;
  }
  private async startDirectoryRemoval({ path, ticket }: MarkedDirectory, mode: "issue" | "replay" = "issue", nonce?: string,
    confirm?: () => void) {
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
    if (mode === "issue" && !ticket.endsWith(".recover")) {
      await fs.link(join(path, "owner.json"), join(parent, ticket));
      this.storage.recordCleanupTicket(path, ticket);
      if (owner) await syncCleanupDirectory(parent);
    }
    // A durable SQL disposal reservation already accounts for the authenticated
    // payload before removal. Only sealing controls remain for the staging worker.
    if (confirm) this.storage.recordCleanupTicket(path, base);
    if (!owner?.lease_deleted) this.storage.reserveForReplay(path, base);
    if (ticket.endsWith(".recover")) {
      const verifyAllocation = await this.recoveryProof(parent, ticket, nonce);
      await syncCleanupDirectory(parent);
      const [liveDev, liveIno] = await verifyAllocation();
      const match = cleanupTicket.exec(ticket) ?? unavailable();
      const liveBase = formatCleanupTicket({ id: match[1]!, dev: liveDev, ino: liveIno, nonce: match[4] });
      await renameNoReplaceAsync(join(parent, ticket), join(parent, liveBase));
      ticket = liveBase;
    }
    const work = finishRemoval(parent, ticket, nonce, this.withCleanupGate).then(async disposition => {
      // Keep the filesystem proof until the supervisor can distinguish this
      // completed deletion from an original that moved before ticket creation.
      if (owner && !owner.lease_deleted) this.ownership.confirmLeaseDeletion(id, String(owner.lease_nonce));
      confirm?.();
      await fs.unlink(disposition);
      if (this.storage.hasCharge(path)) this.storage.release(path);
    });
    return { work };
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
      const { marker, path } = await this.allocate("pending");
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
        await this.exclusive(async () => {
          // The final checkout-boundary check can fail after the manifest is
          // written. That payload has the same disposal contract as a returned seal.
          if (existsSync(join(path, "artifact", "manifest.json"))) {
            try {
              const disposal = await this.reserveAbandonedCandidate(await this.marked("pending", marker.id, marker.nonce));
              if (disposal) void this.drainRemoval(disposal);
            } catch (cleanupError) {
              workflowLog("warn", { event: "repository_pending_cleanup", error: workflowErrorCode(cleanupError) });
            } finally { this.forget(marker.id); }
          } else await this.abandon(marker);
        });
        throw error;
      }
    });
  }
  sampleBoundary(checkout: string, signal: AbortSignal) {
    return this.measured("repository_boundary", () => sampleCheckoutBoundary(checkout, signal, { storage: this.storage }));
  }
  async stillCurrent(candidate: WorkflowRepositoryArtifactCandidate, signal: AbortSignal, reportChange = false) {
    const checkout = this.sealed.get(candidate)?.checkout;
    if (!checkout || this.candidates.get(candidate.id) !== candidate) return false;
    try {
      const matches = await this.sampleBoundary(checkout, signal) === candidate.boundary;
      if (!matches && reportChange) throw new RepositoryCaptureChanged("sealed checkout boundary");
      return matches;
    } catch (error) {
      if (!reportChange && error instanceof RepositoryCaptureChanged) return false;
      throw error;
    }
  }
  private async inspectRemovalFiles(path: string, digest: string, identity: { dev: bigint; ino: bigint }, manifest?: Manifest, signal?: AbortSignal) {
    const directory = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const held = await directory.stat({ bigint: true });
      if (held.dev !== identity.dev || held.ino !== identity.ino || await fs.realpath(path) !== path) unavailable();
      return await this.inspectHeldRemovalFiles(directory.fd, digest, manifest, signal);
    } finally { await directory.close(); }
  }
  private async inspectHeldRemovalFiles(fd: number, digest: string, manifest?: Manifest, signal?: AbortSignal) {
    const limit = manifest ? manifest.objects.length + 1 : this.ownership.removalFileLimit(digest)
      ?? (await DetachedDigestDirectory.loadRemovalManifest(digest, fd, undefined, signal)).objects.length + 1;
    const files = await nativePlanFiles().readBoundedRemovalFiles(fd, limit);
    const expected = await this.ownership.removalFileHashes(digest, files, async () =>
      manifest ?? DetachedDigestDirectory.loadRemovalManifest(digest, fd, undefined, signal));
    const inventory = [];
    for (const { file, hash } of expected) {
      const bytes = await DetachedDigestDirectory.verifyFileContents(fd, file.name, file, hash, { signal }) ?? unavailable();
      inventory.push({ ...file, bytes });
    }
    return inventory;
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
          if (!authenticated.has(name)) snapshotWriteSync(() => io.linkMissingEntry(source.fd, directory.fd, name));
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
      await snapshotWrite(() => directory.sync());
    } finally { await directory.close(); }
  }
  private async publicationEntry(dest: string, retirement: DigestRemoval | null) {
    const stat = () => lstatIfPresent(dest);
    const entry = await stat();
    if (!retirement) return entry;
    const parentStat = await fs.lstat(dirname(dest), { bigint: true });
    // Once the reserved directory is removed, the filesystem can reuse its inode number for a new entry.
    const reserved = (dir: typeof entry) => !retirement.directory_removed
      && Boolean(dir && sameVolumeInode(dir, parentStat.dev, retirement).matched);
    // A journaled move can still need to restore an entry at the published name.
    // Otherwise only the reserved inode must leave before verification or installation.
    if (retirement.transit_guard === null && !reserved(entry)) return entry;
    await this.detachReservedDirectory(retirement);
    const remaining = await stat();
    if (reserved(remaining)) unavailable();
    return remaining;
  }

  private async preparePublication(pending: string, digest: string, recordIntent = false, verifyAllocation?: VerifyAllocation) {
    const retirement = this.ownership.currentRemoval(digest);
    const src = join(pending, "artifact");
    const digestsRoot = await this.namespace("digests");
    const digestsStat = await fs.lstat(digestsRoot, { bigint: true });
    const dest = join(digestsRoot, digestSchema.parse(digest));
    const existing = await this.publicationEntry(dest, retirement);
    if (existing && existing.dev !== digestsStat.dev) unavailable();
    let identity = existing ?? await fs.lstat(src, { bigint: true });
    let suspect: { bytes: number; verifiedManifest: boolean } | undefined;
    const rollback = await lstatIfPresent(join(pending, "previous"));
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
      const candidateIdentity = await fs.lstat(src, { bigint: true });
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
    const verifiedPath = existing && !survivors && !suspect ? dest : src;
    if (verifyAllocation) {
      await syncCleanupDirectory(verifiedPath);
      await verifyAllocation();
    } else syncDirectory(verifiedPath);
    const persistCandidate = () => {
      if (recordIntent) {
        snapshotWriteSync(() => {
          writeFileSync(join(pending, "promotion.tmp"), digest, { mode: 0o600, flush: true });
          renameSync(join(pending, "promotion.tmp"), join(pending, "promotion"));
        });
      }
      if (!verifyAllocation) this.syncAllocationPath(pending);
    };
    if (existing && suspect) {
      // Capacity refusal leaves the sealed candidate discardable. Once accepted,
      // persist its replay intent before committing the reservation and detaching.
      const bounded = verifyAllocation && this.storage.hasUnmeasuredReservation(pending)
        ? await this.storage.reservedPromotionMove(pending, "artifact") : undefined;
      const ticket = this.ownership.reserveCorruptPublication(digest, existing, suspect.bytes, suspect.verifiedManifest, bytes => {
        if (bounded) bounded(bytes);
        else this.storage.checkTemporary(bytes);
        persistCandidate();
      }, { verifiedRebootRebind: existing.dev === digestsStat.dev && suspect.verifiedManifest });
      this.storage.setQuarantinedBytes(this.ownership.quarantineBytes());
      await this.detachReservedDirectory(ticket);
      if (verifyAllocation) await syncCleanupDirectory(dirname(dest));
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
          try {
            const io = nativePlanFiles();
            snapshotWriteSync(() => io.renamePlanEntry(from, "artifact", digest, false, to));
          } finally { closeSync(to); }
        } finally { closeSync(from); }
      }
      syncDirectory(pending);
      syncDirectory(dirname(dest));
      const published = lstatSync(dest, { bigint: true });
      if (published.dev !== identity.dev || published.ino !== identity.ino) unavailable();
      return published;
    };
    const replay = async (check: VerifyAllocation) => {
      const allocation = await check();
      const staging = await openVerifiedStaging(pending, allocation);
      try {
        if (!existing || suspect) await cleanupBinding().moveStagedPublicationAsync(
          dest, pending, staging.fd, "install", ...allocation, identity.dev, identity.ino);
        await staging.sync();
        await syncCleanupDirectory(dirname(dest));
        await check();
        const published = await fs.lstat(dest, { bigint: true });
        if (published.dev !== identity.dev || published.ino !== identity.ino) unavailable();
        return published;
      } finally { await staging.close(); }
    };
    const prior = { installedAtMissingName: !existing || !await lstatIfPresent(src), rollback };
    return { manifest, publish, prior, replay };
  }
  private async firstPublicationFiles(path: string, digest: string, identity: { dev: bigint; ino: bigint }) {
    const directory = await fs.open(path, constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const held = await directory.stat({ bigint: true });
      if (held.dev !== identity.dev || held.ino !== identity.ino || await fs.realpath(path) !== path) unavailable();
      const { manifest } = await verifyDirectoryAndMeasure(directory, digest, AbortSignal.timeout(600_000));
      const files = await this.inspectHeldRemovalFiles(directory.fd, digest, manifest);
      if (files.length !== manifest.objects.length + 1) unavailable();
      return { directory, files };
    } catch (error) { await directory.close(); throw error; }
  }

  /** A first publication can outlive the transaction that would have attached its
   * claim. Journal the exact generation before moving it back to its allocation.
   * Both names can survive a failed attempt. Only the reserved inode may proceed. */
  private async recoverAbandonedPublication(pending: string, digest: string, ticket: DigestRemoval | null) {
    const id = basename(pending);
    const { marker: owner, path, verifyAllocation } = await this.marked("pending", id, ticket?.rollback_nonce ?? undefined);
    if (path !== pending) unavailable();
    const seal = owner.sealed;
    if (!ticket && seal) {
      // The rename may have survived even when neither name still identifies
      // our directory. Its durable seal owns this charge before any inspection.
      ticket = this.ownership.reserveRollback(id, owner.nonce, seal.digest, { dev: BigInt(seal.device), ino: BigInt(seal.inode) },
        { byteCount: seal.bytes }, "artifact");
    }
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const allocationId = await verifyAllocation();
    const staging = await openVerifiedStaging(pending, allocationId);
    const allocation = staging.fd;
    let verifiedSource: fs.FileHandle | undefined;
    try {
      const stagingStat = await staging.stat({ bigint: true });
      const root = await this.namespace("digests", false);
      const rootStat = root ? await fs.lstat(root, { bigint: true }) : undefined;
      const payload = join(pending, "artifact");
      const published = root && join(root, digest);
      const sourcePath = async () => await lstatIfPresent(payload) ? payload : published;
      const sourceRecord = join(pending, "rollback-source");
      const oldSource = await fs.readlink(sourceRecord).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (!ticket) {
        // Older owner markers have no seal. Establish their identity and inventory together.
        const source = await sourcePath();
        const identity = source && await lstatIfPresent(source);
        if (!source || !identity) {
          await syncCleanupDirectory(this.digestParent(root));
          return null;
        }
        const sourceParentDev = source === payload ? stagingStat.dev : rootStat?.dev ?? unavailable();
        if (identity.dev !== sourceParentDev) unavailable();
        if (oldSource !== undefined) {
          const parsed = parseRollbackSource(oldSource);
          if (!parsed || parsed.digest !== digest || !sameVolumeInode(identity, sourceParentDev, parsed).matched) unavailable();
        }
        const verified = await this.firstPublicationFiles(source, digest, identity);
        verifiedSource = verified.directory;
        ticket = this.ownership.reserveRollback(id, owner.nonce, digest, identity, verified.files, "artifact");
      }
      if (oldSource !== undefined) {
        const parsed = parseRollbackSource(oldSource);
        if (!parsed || parsed.digest !== digest || parsed.inode !== ticket.inode) unavailable();
        await verifyAllocation();
        // The durable database reservation now owns this identity. Keep the link
        // as a staging control until the rollback payload is positively retired.
        await renameNoReplaceAsync(sourceRecord, join(pending, "rollback-record"));
        await staging.sync();
      }
      if (seal && (seal.digest !== digest || seal.inode !== ticket.inode
        || (seal.device !== ticket.device && ticket.device !== String(stagingStat.dev)))) unavailable();
      const current = published ? await lstatIfPresent(published) : undefined;
      const currentMatch = current?.isDirectory() && rootStat
        ? sameVolumeInode(current, rootStat.dev, ticket) : { matched: false, deviceChanged: false };
      if (currentMatch.matched) {
        if (currentMatch.deviceChanged) {
          const dir = await fs.open(published!, flags);
          try {
            const held = await dir.stat({ bigint: true });
            if (held.dev !== current!.dev || held.ino !== current!.ino) unavailable();
            await DetachedDigestDirectory.loadRemovalManifest(digest, dir.fd);
          } finally { await dir.close(); }
        }
        if (this.ownership.adoptAbandonedPublication(digest, current!, { verifiedRebootRebind: currentMatch.deviceChanged }))
          return this.ownership.removalById(id) ?? unavailable();
      }
      let inventory = this.ownership.removalFiles(id)?.files;
      if (!inventory) {
        if (!seal) return unavailable();
        const src = await sourcePath() ?? unavailable();
        const srcStat = await fs.lstat(src, { bigint: true });
        const srcParentDev = src === payload ? stagingStat.dev : rootStat?.dev ?? unavailable();
        if (!sameVolumeInode(srcStat, srcParentDev, { device: seal.device, inode: seal.inode }).matched) unavailable();
        const { directory, files } = await this.firstPublicationFiles(src, digest, srcStat);
        verifiedSource = directory;
        if (files.reduce((sum, file) => sum + file.bytes, 0) !== seal.bytes) unavailable();
        if (String(srcStat.dev) !== ticket.device) {
          ticket = this.ownership.rebindRemovalDevice(ticket.id, String(srcStat.dev));
        }
        inventory = files.map(({ name, identity }) => ({ name, identity }));
        this.ownership.recordRemovalFiles(id, inventory, true);
      }
      let recovered: DetachedDigestDirectory | null;
      ({ directory: recovered, ticket } = await DetachedDigestDirectory.openVerifiedForRebind(
        allocation, "artifact", ticket, this.ownership,
      ));
      if (!recovered) {
        if (this.ownership.hasArtifact(digest) && !this.ownership.currentRemoval(digest)) unavailable();
        const parent = openSync(root ?? unavailable(), flags);
        try {
          const opened = await DetachedDigestDirectory.openVerifiedForRebind(parent, digest, ticket, this.ownership);
          ticket = opened.ticket;
          const source = opened.directory ?? unavailable();
          try {
            await verifyAllocation();
            const dev = BigInt(ticket.device!), ino = BigInt(ticket.inode!);
            const bounded = this.storage.hasUnmeasuredReservation(pending)
              ? await this.storage.reservedPromotionMove(pending, "previous") : undefined;
            bounded?.(ticket.byte_count);
            await this.storage.reclaimPublished(pending, ticket.byte_count, () =>
              cleanupBinding().moveStagedPublicationAsync(published!, pending, allocation, "rollback", ...allocationId, dev, ino));
            recovered = DetachedDigestDirectory.open(allocation, "artifact", ticket) ?? unavailable();
          } finally { source.close(); }
        } finally { closeSync(parent); }
      }
      try {
        await recovered.checkOrRebindInventory(ticket, this.ownership);
        await staging.sync();
        await syncCleanupDirectory(this.digestParent(root));
        await verifyAllocation();
        return this.ownership.readyRollback(ticket);
      } finally { recovered.close(); }
    } catch (error) {
      if (ticket) this.ownership.recordDeletionFailure(ticket.digest, error, ticket);
      throw error;
    } finally {
      try { await verifiedSource?.close(); } finally { await staging.close(); }
    }
  }

  private async recoverPromotion(pending: string, owner: Marker, verifyAllocation: VerifyAllocation, observedDigest?: string) {
    const id = owner.id;
    let rollback = this.ownership.removalById(id);
    if (rollback) rollback = this.ownership.transferDisplacedCharge(rollback);
    if (rollback && rollback.rollback_phase !== "reserved") return rollback;
    const ready = () => rollback ? this.ownership.readyRollback(rollback) : null;
    const digest = await readPromotionIntent(pending, verifyAllocation);
    if (observedDigest !== undefined && digest !== observedDigest) unavailable();
    if (digest === undefined) { if (rollback) unavailable(); return; }
    // An interrupted older writer could have moved unauthenticated contents
    // into its rollback directory. Keep the allocation and its storage charge
    // until each surviving file is proven to belong to the snapshot.
    const previous = join(pending, "previous");
    const previousStat = await lstatIfPresent(previous);
    if (rollback && rollback.digest !== digest) unavailable();
    if (rollback?.rollback_entry === "artifact") return this.recoverAbandonedPublication(pending, digest, rollback);
    const reservePrevious = async (manifest?: Manifest) => {
      if (!rollback && previousStat) {
        const files = await this.inspectRemovalFiles(previous, digest, previousStat, manifest);
        await verifyAllocation();
        rollback = this.ownership.reserveRollback(id, owner.nonce, digest, previousStat, files);
      }
    };
    const retiring = this.ownership.currentRemoval(digest);
    const namespace = await this.namespace("digests", false);
    const dest = namespace && join(namespace, digest);
    if (retiring && dest) await this.publicationEntry(dest, retiring);
    if ((!retiring || retiring.quarantined) && this.ownership.hasArtifact(digest)) {
      const payload = await lstatIfPresent(join(pending, "artifact"));
      // A later claim can own the same digest while the first publication's sealed
      // inode is missing. Its allocation can settle only against that exact generation.
      const seal = !payload && !previousStat && !rollback ? owner.sealed : undefined;
      const destParentStat = namespace ? await fs.lstat(namespace, { bigint: true }) : undefined;
      const matchesSeal = (dir: { dev: bigint; ino: bigint } | undefined) => !seal ||
        Boolean(dir && destParentStat && seal.digest === digest
          && sameVolumeInode(dir, destParentStat.dev, { device: seal.device, inode: seal.inode }).matched);
      const incumbent = dest ? await lstatIfPresent(dest) : undefined;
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
      const { manifest, replay, prior } = await this.preparePublication(pending, digest, false, verifyAllocation);
      await reservePrevious(manifest);
      // A replay can see a different entry at the old rollback name. The
      // reservation accounts only for the generation authenticated before it.
      const reserved = this.ownership.removalById(id);
      const accounted = reserved?.rollback_nonce ? { dev: BigInt(reserved.device!), ino: BigInt(reserved.inode!) } : prior.rollback;
      const published = await replay(verifyAllocation);
      if (!matchesSeal(published)) return this.recoverAbandonedPublication(pending, digest, null);
      this.ownership.recordPublication(digest, manifest, published, { ...prior, rollback: accounted });
      this.ownership.verified(digest);
      return ready();
    }
    if (rollback || previousStat) {
      const root = await this.namespace("digests", false);
      // A second generation at the published name needs its own reservation.
      // Keep both while the earlier repair still owns the allocation.
      if (root && await lstatIfPresent(join(root, digest)) && !await lstatIfPresent(join(pending, "artifact"))) unavailable();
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

  private async reserveAbandonedCandidate({ path, marker, verifyAllocation }: VerifiedDirectory) {
    if (await lstatIfPresent(join(path, "previous"))) unavailable();
    const artifact = join(path, "artifact");
    if (!await lstatIfPresent(artifact) && await lstatIfPresent(join(path, "promotion"))) return;
    const sealed = marker.sealed;
    if (sealed) {
      const bytes = this.storage.retainAllocation(path, sealed.bytes);
      return this.ownership.reserveCandidateDisposal(marker.id, marker.nonce, sealed.digest,
        { dev: BigInt(sealed.device), ino: BigInt(sealed.inode) }, bytes);
    }
    // Older captures have only the final manifest. The worker authenticates its
    // canonical encoding and every surviving object before staging any leaf.
    if (!await lstatIfPresent(join(artifact, "manifest.json"))) return;
    const identity = await fs.lstat(artifact, { bigint: true });
    if (!identity.isDirectory() || await fs.realpath(artifact) !== artifact) unavailable();
    let digest = await readPromotionIntent(path, verifyAllocation);
    if (digest === undefined) {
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
    await this.exclusive(async () => {
      if (this.candidates.get(candidate.id) !== candidate) return;
      // Discard ends the caller's ownership. If recovery fails, maintenance
      // can replay the durable intent as soon as this operation leaves the queue.
      this.forget(candidate.id);
      const { path, marker, verifyAllocation } = await this.marked("pending", candidate.id, candidate.nonce);
      const hasIntent = existsSync(join(path, "promotion"));
      let ticket = hasIntent ? await this.recoverPromotion(path, marker, verifyAllocation) : null;
      if (!ticket && (!hasIntent || existsSync(join(path, "artifact")))) {
        ticket = this.reserveCandidate(path, candidate);
      }
      if (ticket) void this.drainRemoval(ticket);
      else await this.removeDirectory(await this.marked("pending", marker.id, marker.nonce));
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
        await this.withCleanupGate(() => cleanupBinding().checkCleanupAccess(dirname(pending)));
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
        } else await this.abandon({ kind: "pending", id: candidate.id, nonce: candidate.nonce });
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
          await this.abandon(marker);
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
    const work: Promise<void> = new Promise(resolve => setImmediate(resolve))
      .then(() => this.cleanupScheduledDigest(digest))
      .catch(error => {
        this.scheduledCleanup.delete(digest);
        workflowLog("warn", { event: "repository_digest_cleanup", error: workflowErrorCode(error) });
      })
      .finally(() => this.cleanupWork.delete(work));
    this.cleanupWork.add(work);
  }

  /** Resolve once no cleanup this service started in the background is still running. */
  async settled() {
    while (this.cleanupWork.size || this.removals.size || this.releasingLeases.size) {
      await Promise.allSettled([...this.cleanupWork, ...this.removals.values(), ...Array.from(this.releasingLeases.values(), lease => lease.work)]);
    }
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
    const root = await this.namespace("digests", false);
    if (!root) return;
    const transit = await this.namespace("detaching");
    await DetachedDigestDirectory.prepareRebootDetach(root, this.removalName(ticket), ticket, transit, this.ownership);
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
      const root = await this.namespace("digests", false);
      const source = root && join(root, digestSchema.parse(digest));
      const rootStat = root ? lstatSync(root, { bigint: true }) : undefined;
      const stat = source ? lstatSync(source, { bigint: true, throwIfNoEntry: false }) : undefined;
      let files: RemovalFile[] | undefined;
      if (source && stat && !this.ownership.currentRemoval(digest)) {
        if (!stat.isDirectory() || stat.dev !== rootStat?.dev || await fs.realpath(source) !== source) unavailable();
        files = await this.inspectRemovalFiles(source, digest, stat);
      }
      const detached = await this.exclusive(async () => {
        if ([...this.readerDigests.values()].includes(digest) || !this.ownership.canRemove(digest)) return null;
        const existing = this.ownership.currentRemoval(digest);
        let verifiedRebootRebind = false;
        if (!existing) {
          const dir = await this.namespace("digests", false);
          const current = dir ? lstatSync(join(dir, digest), { bigint: true, throwIfNoEntry: false }) : undefined;
          if (current?.dev !== stat?.dev || current?.ino !== stat?.ino || (current && !files)) unavailable();
          // No dir means the namespace itself is confirmed absent. Lookup errors and foreign entries threw above.
          const missing = current ? null : this.ownership.recordMissingPublication(digest);
          if (missing !== null) {
            if (missing) workflowLog("warn", { event: "repository_digest_missing" });
            return "missing" as const;
          }
          if (dir && current && files) {
            const parent = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
            try {
              const parentStat = await parent.stat({ bigint: true });
              if (current.dev !== parentStat.dev) unavailable();
              const snapshot = DetachedDigestDirectory.open(parent.fd, digest, { device: String(current.dev), inode: String(current.ino) }) ?? unavailable();
              try {
                // Publication can repair missing leaves in the same inode between inspection and reservation.
                if (!await snapshot.matchesInventory(files, this.ownership.removalFileLimit(digest) ?? files.length)) {
                  this.scheduleDigestCleanup(digest);
                  return null;
                }
                verifiedRebootRebind = true;
              } finally { snapshot.close(); }
            } finally { await parent.close(); }
          }
        }
        ticket = existing ?? this.ownership.reserveRemoval(digest, stat, files, { verifiedRebootRebind });
        if (!existing && !stat) unavailable();
        return ticket;
      });
      if (detached === "missing") return false;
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
    const work = this.finalizing.then(async () => DetachedDigestDirectory.finalize(
      await this.namespace("removals"), parent, ticket, directory, this.ownership,
    ));
    this.finalizing = work.catch(() => {});
    return work;
  }

  private async retireRollbackPayload(path: string, ticket: DigestRemoval) {
    const parent = await fs.open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      let directory: DetachedDigestDirectory | null;
      ({ directory, ticket } = await DetachedDigestDirectory.openVerifiedForRebind(
        parent.fd, ticket.rollback_entry, ticket, this.ownership,
      ));
      try {
        let inventory = this.ownership.removalFiles(ticket.id);
        if (!inventory) {
          if (!directory || ticket.rollback_entry !== "artifact" || ticket.device === null || ticket.inode === null) return unavailable();
          const artifact = join(path, ticket.rollback_entry);
          const { marker } = await this.marked("pending", ticket.id, ticket.rollback_nonce ?? unavailable());
          // A legacy capture without a recorded digest must also prove the Git
          // object names and headers in its manifest before it can authorize disposal.
          const manifest = !marker.sealed && !await lstatIfPresent(join(path, "promotion"))
            ? await verifyDirectory(artifact, ticket.digest, AbortSignal.timeout(600_000)) : undefined;
          const files = await this.inspectRemovalFiles(artifact, ticket.digest,
            { dev: BigInt(ticket.device), ino: BigInt(ticket.inode) }, manifest);
          this.ownership.recordRemovalFiles(ticket.id, files.map(({ name, identity }) => ({ name, identity })), true);
          inventory = this.ownership.removalFiles(ticket.id) ?? unavailable();
        }
        if (directory && inventory.phase === "reserved") await directory.checkOrRebindInventory(ticket, this.ownership);
        await this.finalizeRemoval(parent, ticket, directory);
      } finally { directory?.close(); }
      await parent.sync();
    } finally { await parent.close(); }
    this.ownership.confirmRollbackSynced(ticket.id);
  }

  private async removeRollback(ticket: DigestRemoval) {
    const nonce = ticket.rollback_nonce ?? unavailable();
    if (ticket.rollback_phase === "reserved") unavailable();
    const namespace = await this.namespace("pending");
    const path = join(namespace, ticket.id);
    if (ticket.rollback_phase === "ready") {
      await this.retireRollbackPayload((await this.marked("pending", ticket.id, nonce)).path, ticket);
    }
    const receipt = (await fs.readdir(namespace)).find(name => cleanupTicket.exec(name)?.[1] === ticket.id);
    const owned = !receipt || receipt.endsWith(".recover") ? await this.marked("pending", ticket.id, nonce) : undefined;
    if (owned) {
      const remaining = await lstatIfPresent(join(path, "artifact"));
      if (ticket.rollback_entry === "previous" && remaining) {
        const files = await this.inspectRemovalFiles(join(path, "artifact"), ticket.digest, remaining);
        ticket = this.ownership.reserveRollbackRemainder(ticket, remaining, files);
        await this.retireRollbackPayload(path, ticket);
      }
      const controls = new Set(["owner.json", "owner.tmp", "wrapper", "promotion", "promotion.tmp", "rollback-record"]);
      if ((await fs.readdir(path)).some(name => !controls.has(name))) unavailable();
      await owned.verifyAllocation();
    }
    const finish = () => { if (!this.ownership.finishRemoval(ticket)) unavailable(); };
    await this.removeDirectory(owned ?? { path, ticket: receipt! }, receipt ? "replay" : "issue", nonce, finish);
    return true;
  }

  private async removeDetachedDirectory(ticket: DigestRemoval) {
    try {
      if (ticket.rollback_nonce) return await this.removeRollback(ticket);
      // Legacy reservations for an absent published name contain no proof of
      // removal. A parent sync alone cannot discharge those bytes.
      if (ticket.inode === null && !ticket.directory_removed) unavailable();
      const root = await this.namespace("digests", false);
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
                await DetachedDigestDirectory.settleDetach(await this.namespace("detaching"), parent, ticket, this.ownership);
                synced = true;
              }
            }
          }
          const name = this.removalName(ticket);
          let directory: DetachedDigestDirectory | null = null;
          if (!ticket.directory_removed) {
            try {
              ({ directory, ticket } = await DetachedDigestDirectory.openVerifiedForRebind(
                parent.fd, name, ticket, this.ownership,
              ));
            } catch (error) {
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
    const parent = dirname(path);
    const parentStat = lstatSync(parent, { bigint: true });
    const { dev, ino } = lstatSync(path, { bigint: true });
    if (!sameVolumeInode({ dev, ino }, parentStat.dev, reader).matched) unavailable();
    const receipt = `${marker.id}.${dev}.${ino}.releasing`;
    await fs.link(join(path, "owner.json"), join(parent, receipt));
    await syncCleanupDirectory(parent);
    return { work: this.drainReaderLease(parent, receipt, marker.nonce) };
  }

  private drainReaderLease(parent: string, receipt: string, nonce?: string) {
    const match = leaseTicket.exec(receipt) ?? unavailable();
    const id = z.uuid().parse(match[1]);
    const [, , device, inode, phase] = match;
    const parentStat = lstatSync(parent, { bigint: true });
    const proof = join(parent, receipt);
    const proofStat = lstatSync(proof, { bigint: true });
    if (!proofStat.isFile() || proofStat.dev !== parentStat.dev) unavailable();
    const marker = markerSchema.parse(JSON.parse(readFileSync(proof, "utf8")));
    const reader = marker.reader ?? unavailable();
    const deviceMatches = reader.device === device || device === String(parentStat.dev);
    if (marker.kind !== "leases" || marker.id !== id || (nonce && marker.nonce !== nonce) ||
        !deviceMatches || reader.inode !== inode || this.ownership.localLease(id)?.group_pid != null) unavailable();
    const path = join(parent, id);
    const owner = this.ownership.localLease(id);
    if (owner && (owner.lease_nonce !== marker.nonce || (owner.lease_deleted && phase !== "empty"))) unavailable();
    if (owner && !owner.lease_deleted) this.ownership.claimLeaseCleanup(id, marker.nonce);
    this.storage.retainAllocation(path, reader.bytes);
    this.readerDigests.set(id, reader.digest);
    const work = (async () => {
      const namespace = await fs.open(parent, constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const namespaceStat = await namespace.stat({ bigint: true });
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
            if (!sameVolumeInode(stat, namespaceStat.dev, { device, inode }).matched) unavailable();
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
          if (owner && !owner.lease_deleted) this.ownership.confirmLeaseDeletion(id, marker.nonce);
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

  private async handoffSupervisorLease(owned: MarkedDirectory, mode: "issue" | "replay", nonce: string) {
    const id = basename(owned.path);
    const { work } = await this.startDirectoryRemoval(owned, mode, nonce);
    const done = work.then(() => {
      this.finishReader(id);
      return true;
    }).finally(() => this.releasingLeases.delete(id));
    // The materializer can return after handoff. A supervisor awaiting closure
    // receives the same worker result, including the underlying filesystem error.
    void done.catch(error => workflowLog("warn", { event: "repository_lease_cleanup", error: workflowErrorCode(error) }));
    const release = { nonce, work: done };
    this.releasingLeases.set(id, release);
    return release;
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
      const dir = await this.namespace("leases", false);
      const path = join(this.root, "leases", id);
      const owner = this.ownership.localLease(id);
      if (owner && owner.lease_nonce !== nonce) unavailable();
      const names = dir ? await fs.readdir(dir) : [];
      const receipt = names.find(name => leaseTicket.exec(name)?.[1] === id);
      if (dir && receipt) return { work: this.drainReaderLease(dir, receipt, nonce) };
      const ticket = names.find(name => cleanupTicket.exec(name)?.[1] === id);
      if (dir && ticket) {
        if (owner) return this.handoffSupervisorLease({ path, ticket }, "replay", nonce);
        await this.removeDirectory({ path, ticket }, "replay", nonce);
      } else if (owner?.lease_deleted) {
        if (this.storage.hasCharge(path)) this.storage.release(path);
      } else if (dir && await lstatIfPresent(path)) {
        if (!owner) this.forget(id);
        const owned = await this.marked("leases", id, nonce);
        if (owner) return this.handoffSupervisorLease(owned, "issue", nonce);
        if (owned.marker.reader) return this.handoffReaderLease(path, owned.marker);
        await this.removeDirectory(owned, "issue", nonce);
      } else if (owner || this.storage.hasCharge(path)) {
        if (!this.storage.hasCharge(path)) this.storage.reserveUnmeasured(path);
        unavailable();
      }
      this.forget(id);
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
    return { ...this.ownership.status(), failuresByCode: { ...this.failuresByCode } };
  }

  private async start() {
    if (!this.started) await this.reconcile("startup");
  }
  private async accountRetainedLease(directory: string, id: string, ticket?: RegExpExecArray) {
    const path = join(directory, id);
    try {
      if (ticket) {
        this.storage.reserveForReplay(path, cleanupBase(ticket[0]));
        const { parentDev } = await readRemovalTicket(directory, ticket[0]);
        const stat = await lstatIfPresent(path);
        const captured = await lstatIfPresent(join(directory, cleanupBase(ticket[0]) + ".removing"));
        if (captured) {
          if (stat || !matchesTicketDirectory(captured, parentDev, ticket)) unavailable();
          // Keep a conservative charge on the public allocation until supervisor release.
          this.storage.reserveUnmeasured(path);
          return true;
        }
        if (!matchesTicketDirectory(stat, parentDev, ticket)) unavailable();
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

  async reconcile(mode: "startup" | "maintenance" = "maintenance") {
    const startupOnly = mode === "startup";
    // Restore the full charge before admitting new writes. Maintenance can
    // wait for a lease worker without holding the foreground publication queue.
    const leaseJobs = await this.exclusive(async () => {
      const jobs: Promise<boolean | "in_progress">[] = [];
      const parent = await this.namespace("leases", false);
      const releasingAtScan = new Map(this.releasingLeases);
      if (parent) for (const name of await fs.readdir(parent)) {
        const match = leaseTicket.exec(name);
        if (!match) continue;
        const id = match[1]!;
        const active = releasingAtScan.get(id) ?? this.releasingLeases.get(id);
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
      const promotions: (VerifiedDirectory & { observedDigest?: string })[] = [];
      const cleanupFailed = async (error: unknown, owned: string | undefined) => {
        workflowLog("warn", { event: "repository_orphan_cleanup", error: workflowErrorCode(error) });
        if (owned && (!this.storage.hasCharge(owned) || workflowErrorCode(error) === "ESTALE")) this.storage.reserveUnmeasured(owned);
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
        const directory = await this.namespace(kind, false);
        // Worker handoff and enumeration share the publication queue. A worker
        // can settle during readdir, so remember which IDs it owned when the
        // listing started. Its last ticket or bare directory can still be listed.
        const workers = kind === "pending" ? this.removals : this.releasingLeases;
        const activeAtScan = new Set(workers.keys());
        const handledByWorker = (id: string) => activeAtScan.has(id) || workers.has(id);
        const names = directory ? await fs.readdir(directory) : [];
        if (kind === "leases") {
          const present = new Set(names.map(name => cleanupTicket.exec(name)?.[1] ?? leaseTicket.exec(name)?.[1] ?? name));
          for (const id of this.ownership.outstandingLocalLeases()) {
            if (!present.has(id)) {
              const missing = join(this.root, kind, id);
              if (!this.storage.hasCharge(missing)) this.storage.reserveUnmeasured(missing);
              orphans++;
            }
          }
        }
        if (!directory) continue;
        const removing = new Set<string>();
        for (const name of names) {
          const releasing = kind === "leases" && leaseTicket.exec(name);
          if (releasing) { removing.add(releasing[1]!); continue; }
          const ticket = cleanupTicket.exec(name);
          if (!ticket) continue;
          removing.add(ticket[1]!);
          removing.add(cleanupBase(name) + ".removing");
          removing.add(cleanupBase(name) + ".receipt");
          if (handledByWorker(ticket[1]!)) continue;
          const path = join(directory, ticket[1]!);
          const rollback = kind === "pending" ? this.ownership.removalById(ticket[1]!) : null;
          if (rollback?.rollback_nonce && rollback.rollback_phase !== "reserved") continue;
          if (kind === "pending" && name.endsWith(".recover")) {
            try {
              this.storage.reserveForReplay(path, cleanupBase(name));
              const verified = await this.marked(kind, ticket[1]!);
              if (verified.ticket !== name) unavailable();
              promotions.push({ ...verified, observedDigest: await readPromotionIntent(path, verified.verifyAllocation) });
            } catch (error) { await cleanupFailed(error, path); }
            continue;
          }
          if (kind === "pending" && this.ownership.removalById(ticket[1]!)?.rollback_nonce) continue;
          const owner = kind === "leases" && this.ownership.localLease(ticket[1]!);
          if (owner && !owner.lease_cleanup_claimed && !owner.lease_deleted) {
            if (!await this.accountRetainedLease(directory, ticket[1]!, ticket)) orphans++;
            continue;
          }
          try {
            if (this.live.has(ticket[1]!)) unavailable();
            if (owner) {
              const release = await this.handoffSupervisorLease({ path, ticket: name }, "replay", String(owner.lease_nonce));
              rollbacks.push(release.work.catch(() => false));
              continue;
            }
            await this.removeDirectory({ path, ticket: name }, "replay");
            if (kind === "leases") this.finishReader(ticket[1]!);
            deleted++;
          } catch (error) {
            await cleanupFailed(error, path);
          }
        }
        for (const id of names) {
          if (handledByWorker(id) || this.live.has(id) || removing.has(id) || cleanupTicket.test(id)
            || (kind === "leases" && leaseTicket.test(id))) continue;
          const owner = kind === "leases" && this.ownership.localLease(id);
          if (owner && owner.lease_deleted) { orphans++; continue; }
          if (owner && owner.lease_cleanup_claimed) {
            try {
              const nonce = String(owner.lease_nonce);
              const release = await this.handoffSupervisorLease(await this.marked("leases", id, nonce), "issue", nonce);
              rollbacks.push(release.work.catch(() => false));
            }
            catch (error) { await cleanupFailed(error, join(directory, id)); }
            continue;
          }
          if (owner) {
            // Retain the lease and its storage charge until provider cleanup is confirmed.
            if (!await this.accountRetainedLease(directory, id)) orphans++;
            continue;
          }
          let owned: string | undefined;
          try {
            const allocation = await this.marked(kind, id);
            owned = allocation.path;
            if (kind === "leases" && allocation.marker.reader) {
              const { work } = await this.handoffReaderLease(owned, allocation.marker);
              rollbacks.push(work);
              continue;
            }
            const rollback = kind === "pending" ? this.ownership.removalById(id) : null;
            const observedDigest = kind === "pending" ? await readPromotionIntent(owned, allocation.verifyAllocation) : undefined;
            const hasIntent = observedDigest !== undefined;
            if (kind === "pending" && (rollback?.rollback_nonce || hasIntent || allocation.marker.sealed || await lstatIfPresent(join(owned, "artifact", "manifest.json")))) {
              if (allocation.marker.sealed && !rollback && !hasIntent) this.storage.retainAllocation(owned, allocation.marker.sealed.bytes);
              else if (!this.storage.hasCharge(owned)) {
                if (await lstatIfPresent(join(owned, "rollback-source"))) this.storage.reserveUnmeasured(owned);
                else await this.storage.restoreAbandoned(owned, kind, rollback);
              }
              promotions.push({ ...allocation, observedDigest });
              continue;
            }
            if (!this.storage.hasCharge(owned)) {
              try { await this.storage.restoreAbandoned(owned, kind); }
              catch (error) { workflowLog("warn", { event: "repository_orphan_accounting", error: workflowErrorCode(error) }); }
            }
            await this.removeDirectory(allocation);
            if (kind === "leases") this.finishReader(id);
            deleted++;
          } catch (error) {
            await cleanupFailed(error, owned);
          }
        }
      }
      // Account for surviving candidates and leases before a rollback moves
      // any published bytes back into the shared temporary allowance.
      for (const allocation of promotions) {
        try {
          const { path: pending, marker, verifyAllocation, observedDigest } = allocation;
          await verifyAllocation();
          if (await this.recoverPromotion(pending, marker, verifyAllocation, observedDigest)) continue;
          await verifyAllocation();
          if (!(allocation.ticket.endsWith(".recover") && observedDigest === undefined && !marker.sealed)
            && await this.reserveAbandonedCandidate(allocation)) continue;
          await this.removeDirectory(allocation);
          deleted++;
        } catch (error) { await cleanupFailed(error, allocation.path); }
      }
      this.ownership.recoverUnusedClaims();
      this.ownership.queueUnclaimed();
      const rows = this.ownership.artifacts();
      const root = await this.namespace("digests", false);
      const present = new Set(root ? await fs.readdir(root) : []);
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
