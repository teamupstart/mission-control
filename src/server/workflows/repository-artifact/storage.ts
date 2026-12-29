import { existsSync, statfsSync } from "node:fs";
import { lstat, mkdir, opendir, writeFile } from "node:fs/promises";
import type { DigestRemoval } from "./ownership.ts";
import { dirname, join } from "node:path";
import { isRepositoryCaptureSpaceCode } from "@shared/workflow-lifecycle.ts";
import type { RepositoryCaptureChanged } from "./format.ts";
import { sameVolumeInode } from "./identity.ts";

/** Keep output failures distinct from Git reads, which can fail with the same errno. */
export class RepositorySnapshotWriteError extends Error {
  constructor(cause: unknown, readonly change?: RepositoryCaptureChanged) {
    super("Repository snapshot write failed", { cause });
  }
}

export async function snapshotWrite<T>(write: () => Promise<T>, signal?: AbortSignal) {
  try {
    return await write();
  } catch (error) {
    // throwIfAborted throws the caller's reason verbatim. Node's writeFile
    // can instead reject with AbortError. A concurrent EIO is still a write failure.
    if ((signal?.aborted && error === signal.reason) || (error instanceof Error && error.name === "AbortError")) throw error;
    throw new RepositorySnapshotWriteError(error);
  }
}

/** Publication must finish synchronously inside the snapshot claim transaction. */
export function snapshotWriteSync(write: () => void): void {
  try {
    write();
  } catch (error) {
    throw new RepositorySnapshotWriteError(error);
  }
}

/** Keep OS paths and raw write errors out of run state. */
export class RepositoryCaptureSpaceError extends Error {
  constructor(readonly code: "artifact_storage_space" | "ENOSPC", cause: unknown, change?: RepositoryCaptureChanged) {
    const reason = code === "artifact_storage_space"
      ? "The repository snapshot would leave too little free disk space."
      : "The filesystem ran out of space while writing the repository snapshot.";
    const context = change ? ` Concurrent checkout change detected (${change.input}).` : "";
    super(reason + " Free space on the Mission Control data volume, then retry capture." + context, { cause });
  }

  static from(error: unknown, change?: RepositoryCaptureChanged) {
    if (error instanceof RepositoryCaptureSpaceError && !change) return error;
    return error instanceof Error && "code" in error && isRepositoryCaptureSpaceCode(error.code)
      ? new RepositoryCaptureSpaceError(error.code, error, change) : null;
  }
}

/** Measure surviving payloads, including partial writes, without reading file contents. */
async function payloadBytes(path: string, depth: number): Promise<number> {
  const stat = await lstat(path).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.size;
  if (depth === 0) throw Object.assign(new Error("Unexpected artifact directory"), { code: "artifact_layout" });
  let total = 0;
  for await (const entry of await opendir(path)) total += await payloadBytes(join(path, entry.name), depth - 1);
  return total;
}

/** Shared by all pending candidates and reader leases in this state root. */
export class RepositoryArtifactStorage {
  private readonly accounts = new Map<string, {
    required: number; total: number; displaced: number; cleanupTicket?: string; unmeasured?: true;
  }>();
  private temporaryBytes = 0;
  private quarantinedBytes = 0;
  private writingBytes = 0;

  constructor(private readonly requiredLimit = 512 * 1024 ** 2, private readonly temporaryLimit = 2 * 1024 ** 3) {}

  private checkRequired(pending: string | undefined, extra: number) {
    if ((pending ? this.accounts.get(pending)?.required ?? 0 : 0) + extra > this.requiredLimit)
      throw Object.assign(new Error("Required repository objects exceed storage limit"), { code: "required_storage_limit" });
  }

  /** Include each required blob once, before reading the next worktree path. */
  requiredBlobBudget(pending?: string) {
    const seen = new Set<string>();
    let total = 0;
    return (id: string, size: number) => {
      if (!seen.has(id)) {
        total += size + Buffer.byteLength(`blob ${size}\0`);
        seen.add(id);
      }
      // Metadata written since the last scan also consumes the required allowance.
      this.checkRequired(pending, total);
    };
  }

  setQuarantinedBytes(bytes: number) {
    this.quarantinedBytes = bytes;
  }

  checkTemporary(extra: number) {
    if (this.temporaryBytes + this.quarantinedBytes + extra > this.temporaryLimit)
      throw Object.assign(new Error("Temporary repository artifacts exceed storage limit"), { code: "artifact_storage_limit" });
  }

  /** An unmeasured allocation already reserves the full allowance. Bound a promotion rename
   * by the bytes that can coexist there, without reducing that conservative charge. */
  async reservedPromotionMove(pending: string, retained: "artifact" | "previous") {
    const reserved = this.accounts.get(pending)?.total ?? 0;
    const retainedBytes = await payloadBytes(join(pending, retained), 1);
    return (incoming: number) => this.checkTemporary(retainedBytes + incoming - reserved);
  }

  /** An in-process candidate may still carry its original charge. A recovered
   * empty candidate needs a new reservation before the published bytes return. */
  async reclaimPublished(pending: string, bytes: number, move: () => Promise<void>) {
    const account = this.accounts.get(pending) ?? { required: 0, total: 0, displaced: 0 };
    const extra = Math.max(0, bytes - (account.total - account.displaced));
    if (extra) this.checkTemporary(extra);
    this.temporaryBytes += extra;
    account.total += extra;
    this.accounts.set(pending, account);
    try { await move(); }
    catch (error) {
      this.temporaryBytes -= extra;
      account.total -= extra;
      throw error;
    }
  }

  reserveUnmeasured(path: string, cleanupTicket?: string) {
    return this.retainAllocation(path, this.temporaryLimit, cleanupTicket);
  }

  retainAllocation(path: string, minimum = this.temporaryLimit, cleanupTicket?: string) {
    const previous = this.accounts.get(path);
    const old = previous?.total ?? 0;
    const reserved = Math.max(old, minimum);
    this.temporaryBytes += reserved - old;
    this.accounts.set(path, { required: 0, total: reserved, displaced: previous?.displaced ?? 0, unmeasured: minimum >= this.temporaryLimit || previous?.unmeasured ? true : undefined,
      cleanupTicket: cleanupTicket ?? previous?.cleanupTicket });
    return reserved;
  }

  hasCharge(path: string) {
    return this.accounts.has(path);
  }

  hasUnmeasuredReservation(path: string) {
    return this.accounts.get(path)?.unmeasured === true;
  }

  /** Only the issuer can attest that this charge predates removal under this ticket. */
  recordCleanupTicket(path: string, ticket: string) {
    const account = this.accounts.get(path);
    if (account && account.cleanupTicket === undefined) account.cleanupTicket = ticket;
  }

  /** An inherited ticket can own payload outside the visible tree even before replay opens the journal. */
  reserveForReplay(path: string, ticket: string) {
    if (this.accounts.get(path)?.cleanupTicket !== ticket) this.reserveUnmeasured(path, ticket);
  }

  /** Measure an abandoned allocation before issuing its first cleanup ticket. */
  async restoreAbandoned(path: string, kind: "pending" | "leases", rollback?: DigestRemoval | null) {
    if (this.accounts.get(path)?.cleanupTicket !== undefined) return;
    const reserved = this.reserveUnmeasured(path);
    // A reserved first publication may still be in the digest namespace. Its
    // durable charge is independent of the temporary allowance for the move.
    const pendingBytes = async (entry: "previous" | "artifact") => {
      const measured = await payloadBytes(join(path, entry), 1);
      if (rollback?.rollback_entry !== entry || (entry === "artifact" && rollback.rollback_phase === "reserved")) return measured;
      return Math.max(rollback.byte_count, measured);
    };
    if (rollback?.rollback_phase === "reserved" && rollback.rollback_entry === "artifact") {
      const parentStat = await lstat(path, { bigint: true });
      const staged = await lstat(join(path, "artifact"), { bigint: true }).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (staged && !sameVolumeInode(staged, parentStat.dev, rollback).matched) return;
    }
    const displaced = kind === "pending" ? await pendingBytes("previous") : 0;
    const total = kind === "pending" ? displaced + await pendingBytes("artifact")
      : await payloadBytes(join(path, "objects"), 2) + await payloadBytes(join(path, "shallow"), 0);
    this.temporaryBytes += total - reserved;
    this.accounts.set(path, { required: 0, total, displaced });
  }

  async write(allocation: string, path: string, data: Buffer | string, scope: "required" | "additional" | "lease", signal: AbortSignal) {
    signal.throwIfAborted();
    const bytes = Buffer.byteLength(data);
    if (scope === "required") this.checkRequired(allocation, bytes);
    this.checkTemporary(bytes);
    const { bsize, bavail } = statfsSync(allocation);
    const parent = dirname(path);
    const createDirectory = scope === "lease" && !existsSync(parent);
    const directoryBlocks = createDirectory ? (existsSync(dirname(parent)) ? 1 : 2) : 0;
    const blocks = (Math.ceil(bytes / bsize) + directoryBlocks) * bsize;
    if (bsize * bavail - this.writingBytes - blocks < 64 * 1024 ** 2)
      throw Object.assign(new Error("Insufficient space for repository capture"), { code: "artifact_storage_space" });
    // Reserve before yielding. Other writers see the charge even before the filesystem
    // reports the new allocation. Partial writes stay charged until directory cleanup.
    const account = this.accounts.get(allocation) ?? { required: 0, total: 0, displaced: 0 };
    account.total += bytes;
    if (scope === "required") account.required += bytes;
    this.accounts.set(allocation, account);
    this.temporaryBytes += bytes;
    this.writingBytes += blocks;
    try {
      if (createDirectory) await mkdir(parent, { recursive: true, mode: 0o700 });
      await writeFile(path, data, { flag: "wx", mode: 0o400, signal });
    } finally {
      this.writingBytes -= blocks;
    }
  }

  allocationBytes(path: string) {
    const account = this.accounts.get(path);
    if (!account) throw new Error("Missing repository allocation");
    return account.total;
  }

  release(allocation: string) {
    this.temporaryBytes -= this.accounts.get(allocation)?.total ?? 0;
    this.accounts.delete(allocation);
  }
}
