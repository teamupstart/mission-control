import { createHash } from "node:crypto";
import { closeSync, constants, read, fchmodSync, fstatSync, fsync, openSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";
import { nativePlanFiles, type RemovalFile } from "../../plans/native.ts";
import { publishedFilename, RepositoryContentMismatch, unavailable, verifiedManifestFromFd } from "./format.ts";
import type { DigestRemoval, RepositoryOwnership } from "./ownership.ts";
import { snapshotWrite, snapshotWriteSync } from "./storage.ts";

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const syncFd = promisify(fsync);
const readFd = promisify(read);

function identity(fd: number) {
  const stat = fstatSync(fd, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
}

function openSlots(path: string, parent?: number) {
  const guard = parent === undefined ? openSync(path, directoryFlags) : nativePlanFiles().openPlanEntry(parent, basename(path), directoryFlags);
  try {
    const entries = nativePlanFiles().openRemovalSlots(guard);
    try { return { guard, entries, key: identity(guard) + "/" + identity(entries) }; }
    catch (error) { closeSync(entries); throw error; }
  } catch (error) { closeSync(guard); throw error; }
}

function closeGuard(guard: number, ownership: RepositoryOwnership) {
  try { if (!ownership.hasTransit(identity(guard))) fchmodSync(guard, 0o700); }
  finally { closeSync(guard); }
}

// Older initial reservations recorded the guard and entries, without the digest parent.
function matchesInitialGuard(recorded: string | null, slots: string, parent: number) {
  return recorded === slots || recorded === slots + "/" + identity(parent);
}

type DurableInitialSlots = { root: number; key: string };

export class DetachedDigestDirectory {
  private readonly io = nativePlanFiles();
  private readonly stat;
  private constructor(private readonly parent: number, private readonly name: string, private readonly fd: number) {
    this.stat = fstatSync(fd, { bigint: true });
  }

  private static lookup(parent: number, name: string) {
    let fd: number;
    try {
      fd = nativePlanFiles().openPlanEntry(parent, name, directoryFlags);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try { return new DetachedDigestDirectory(parent, name, fd); }
    catch (error) { closeSync(fd); throw error; }
  }

  private matches(device: string | null, inode: string | null) {
    return String(this.stat.dev) === device && String(this.stat.ino) === inode;
  }

  static open(parent: number, name: string, ticket: Pick<DigestRemoval, "device" | "inode">) {
    const dir = this.lookup(parent, name);
    if (dir && !dir.matches(ticket.device, ticket.inode)) {
      dir.close();
      unavailable();
    }
    return dir;
  }

  async matchesInventory(files: RemovalFile[], limit: number) {
    const expected = new Map(files.map(file => [file.name, file.identity]));
    const current = await this.io.readBoundedRemovalFiles(this.fd, limit);
    return current.length === files.length && current.every(file => expected.get(file.name) === file.identity);
  }

  async checkInventory(files: RemovalFile[]) {
    if (!await this.matchesInventory(files, files.length)) unavailable();
  }

  close() { closeSync(this.fd); }

  /** Hold the source open across rename and compare the destination descriptor
   * with it. Only undo a rename we performed, and never overwrite a new source. */
  moveTo(parent: number, name: string) {
    let renamed = false;
    try {
      this.io.renamePlanEntry(this.parent, this.name, name, false, parent);
      renamed = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let moved: DetachedDigestDirectory | null = null;
    try {
      moved = DetachedDigestDirectory.lookup(parent, name);
      if (moved && (moved.stat.dev !== this.stat.dev || moved.stat.ino !== this.stat.ino)) unavailable();
    } catch (error) {
      try {
        if (renamed) this.io.renamePlanEntry(parent, name, this.name, false, this.parent);
      } finally { moved?.close(); }
      throw error;
    }
    return moved ?? unavailable();
  }

  private static vacant(parent: number, name: string) {
    let entry;
    try { entry = this.lookup(parent, name); }
    catch (error) {
      if (["ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    }
    if (!entry) return true;
    entry.close();
    return false;
  }

  /** Only an entry moved from this digest may occupy its reserved private slot.
   * A mismatched public retirement name may be a pre-existing collision. */
  private static finishDetach(parent: number, slots: number, retiredName: string, ticket: DigestRemoval,
    guardKey: string, ownership: RepositoryOwnership) {
    const io = nativePlanFiles();
    let staged: DetachedDigestDirectory | null = null;
    if (ticket.transit_guard !== null && !this.vacant(slots, ticket.id)) {
      ownership.beginTransit(ticket, guardKey);
      try { staged = this.open(slots, ticket.id, ticket); }
      catch (error) {
        // Interrupted after the source rename, before moveTo could undo it.
        io.renamePlanEntry(slots, ticket.id, ticket.digest, false, parent);
        throw error;
      }
    }
    if (!staged) {
      let retired;
      try { retired = this.open(parent, retiredName, ticket); }
      catch (error) {
        // No source remains to detach. Publication may reuse the vacant name;
        // the worker still requires the recorded inode to remove or discharge it.
        if (this.vacant(parent, ticket.digest)) return;
        throw error;
      }
      if (retired) { retired.close(); return; }
      const source = this.open(parent, ticket.digest, ticket);
      if (!source) return;
      try {
        if (!this.vacant(slots, ticket.id)) unavailable();
        ownership.beginTransit(ticket, guardKey);
        staged = source.moveTo(slots, ticket.id);
      } finally { source.close(); }
    }
    try {
      try { io.renamePlanEntry(slots, ticket.id, retiredName, false, parent); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          io.renamePlanEntry(slots, ticket.id, ticket.digest, false, parent);
        }
        throw error;
      }
      // The protected source could not change. If the public destination was
      // subsequently replaced, it is someone else's entry and stays in place.
      (this.open(parent, retiredName, ticket) ?? unavailable()).close();
    } finally { staged.close(); }
  }

  /** Keep the synced guard and entries pinned until the caller checks their
   * identities under the rename lock. The syncs do not need that lock. */
  static async withDurableInitialSlots<T>(path: string, ownership: RepositoryOwnership, move: (slots: DurableInitialSlots) => Promise<T>) {
    const root = await open(dirname(path), directoryFlags);
    try {
      const guard = await open(path, directoryFlags);
      try {
        const slots = openSlots(path, root.fd);
        try {
          try { if (identity(slots.guard) !== identity(guard.fd)) unavailable(); }
          finally { closeGuard(slots.guard, ownership); }
          // Persist the entries link in the guard, then the guard link in the store.
          await guard.sync();
          await root.sync();
          return await move({ root: root.fd, key: slots.key });
        } finally { closeSync(slots.entries); }
      } finally { await guard.close(); }
    } finally { await root.close(); }
  }

  static detach(root: string, retiredName: string, ticket: DigestRemoval, transitRoot: string, ownership: RepositoryOwnership,
    durableSlots: DurableInitialSlots) {
    const parent = openSync(root, directoryFlags);
    try {
      const { guard, entries, key } = openSlots(transitRoot, durableSlots.root);
      try {
        if (durableSlots.key !== key) unavailable();
        if (ticket.transit_guard !== null && !matchesInitialGuard(ticket.transit_guard, key, parent)) unavailable();
        this.finishDetach(parent, entries, retiredName, ticket, key + "/" + identity(parent), ownership);
      } finally {
        closeSync(entries);
        closeGuard(guard, ownership);
      }
    } finally { closeSync(parent); }
  }

  /** The foreground rename releases its lock immediately. Keep the journal until
   * both sides of that rename (or its rollback) are durable. A newer move during
   * either sync changes the revision and needs its own durability barrier. */
  static async settleDetach(transitRoot: string, parent: FileHandle, ticket: DigestRemoval, ownership: RepositoryOwnership) {
    const { guard, entries, key } = openSlots(transitRoot);
    try {
      try {
        if (!matchesInitialGuard(ticket.transit_guard, key, parent.fd) || !this.vacant(entries, ticket.id)) unavailable();
      } finally { closeGuard(guard, ownership); }
      await syncFd(entries);
      await parent.sync();
    } finally { closeSync(entries); }
    const current = openSlots(transitRoot);
    try {
      if (current.key !== key || !this.vacant(current.entries, ticket.id) || !ownership.finishTransit(ticket)) unavailable();
    } finally {
      closeSync(current.entries);
      closeGuard(current.guard, ownership);
    }
  }

  static async loadRemovalManifest(digest: string, directory: number, staged?: { parent: number; name: string }, signal?: AbortSignal) {
    const io = nativePlanFiles();
    let fd;
    try { fd = io.openPlanEntry(directory, "manifest.json", constants.O_RDONLY); }
    catch (error) {
      if (!staged || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      fd = io.openPlanEntry(staged.parent, staged.name, constants.O_RDONLY);
    }
    try { return await verifiedManifestFromFd(fd, digest, signal); }
    finally { closeSync(fd); }
  }

  static async verifyFileContents(parent: number, name: string, file: RemovalFile, hash: string, options: { previouslyStaged?: boolean; seal?: boolean; signal?: AbortSignal } = {}) {
    const io = nativePlanFiles();
    let fd;
    try { fd = io.openPlanEntry(parent, name, constants.O_RDONLY); }
    catch (error) {
      if (options.previouslyStaged && (error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      if (io.heldRemovalFileIdentity(fd) !== file.identity) unavailable();
      const actual = createHash("sha256");
      let bytes = 0;
      const buffer = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        options.signal?.throwIfAborted();
        const { bytesRead } = await readFd(fd, buffer, 0, buffer.length, bytes);
        options.signal?.throwIfAborted();
        if (!bytesRead) break;
        actual.update(buffer.subarray(0, bytesRead));
        bytes += bytesRead;
      }
      if (io.heldRemovalFileIdentity(fd) !== file.identity) unavailable();
      if (actual.digest("hex") !== hash) throw new RepositoryContentMismatch();
      if (options.seal) {
        const stat = fstatSync(fd);
        if ((stat.mode & 0o777) !== 0o400) {
          // A permission repair must not change an alias outside this snapshot.
          if (stat.nlink !== 1) unavailable();
          snapshotWriteSync(() => fchmodSync(fd, 0o400));
        }
        await snapshotWrite(() => syncFd(fd));
      }
      return bytes;
    } finally { closeSync(fd); }
  }

  private async removeFiles(ticket: DigestRemoval, ownership: RepositoryOwnership) {
    let inventory = ownership.removalFiles(ticket.id);
    const limit = inventory?.files.length ?? ownership.removalFileLimit(ticket.digest) ?? 0;
    const remaining = await this.io.readBoundedRemovalFiles(this.fd, limit);
    if (!remaining.every(file => publishedFilename(file.name))) unavailable();
    const prefix = ticket.id + ".file.";
    // Include files already moved to private names by a previous daemon.
    const filesToCheck = inventory?.files ?? remaining;
    if (inventory?.phase === "staged" && !remaining.length && !await this.io.hasEntryWithPrefix(this.parent, prefix)) {
      await syncFd(this.parent);
      return;
    }
    const unverified = inventory?.verified ? [] : await ownership.removalFileHashes(ticket.digest, filesToCheck, () =>
      DetachedDigestDirectory.loadRemovalManifest(ticket.digest, this.fd, { parent: this.parent, name: prefix + "manifest.json" }));
    if (!inventory) {
      // Tickets from before leaf staging may already have removed some files.
      ownership.recordRemovalFiles(ticket.id, remaining, false);
      inventory = ownership.removalFiles(ticket.id) ?? unavailable();
    }
    const { files } = inventory;
    if (inventory.phase !== "staged") {
      const expected = new Map(files.map(file => [file.name, file.identity]));
      if (remaining.some(file => expected.get(file.name) !== file.identity)) unavailable();
      if (inventory.phase === "reserved") {
        if (remaining.length !== files.length || await this.io.hasEntryWithPrefix(this.parent, prefix)) unavailable();
        ownership.advanceRemovalFiles(ticket.id, "reserved", "moving");
      }
      // The snapshot can still be accessed through an older open descriptor.
      // Verify each moved inode in its private sibling slot before any unlink.
      for (const file of files) {
        await this.io.stageRemovalFile(this.fd, file.name, this.parent, prefix + file.name, file.identity);
      }
      if ((await this.io.readBoundedRemovalFiles(this.fd, 0)).length) unavailable();
    } else if (remaining.length) unavailable();
    // Legacy tickets did not bind the recorded inode to verified content.
    for (const { file, hash } of unverified) {
      await DetachedDigestDirectory.verifyFileContents(this.parent, prefix + file.name, file, hash, { previouslyStaged: inventory.phase === "staged" });
    }
    if (inventory.phase !== "staged") {
      await syncFd(this.fd);
      await syncFd(this.parent);
      ownership.advanceRemovalFiles(ticket.id, "moving", "staged");
    }
    // Only a durable staged inventory can interpret a missing private file as
    // an earlier unlink. Replays never adopt a new file in the source directory.
    for (const file of files) await this.io.unlinkEntryAt(this.parent, prefix + file.name, file.identity);
    await syncFd(this.parent);
  }

  /** The old directory and a positive receipt for its removal cannot both occupy
   * the protected slot. A crash between the rename and SQLite commit is replayable. */
  private async replaceWithReceipt(ticket: DigestRemoval, ownership: RepositoryOwnership) {
    const name = ticket.id + ".receipt";
    if (ticket.receipt_inode === null) this.io.makePlanDirectory(this.parent, name);
    const receipt = DetachedDigestDirectory.lookup(this.parent, name) ?? unavailable();
    try {
      const inode = String(receipt.stat.ino);
      if (!receipt.matches(ticket.device, ticket.receipt_inode ?? inode) || (await this.io.readBoundedRemovalFiles(receipt.fd, 0)).length) unavailable();
      await syncFd(this.parent);
      ownership.recordRemovalReceipt(ticket.id, inode);
      await this.io.replaceEmptyDirectoryAt(this.parent, this.name, this.fd, name);
      return inode;
    } finally { receipt.close(); }
  }

  private static async finishSlot(entries: number, key: string, source: FileHandle, ticket: DigestRemoval,
    directory: DetachedDigestDirectory | null, ownership: RepositoryOwnership) {
    const io = nativePlanFiles();
    if (ticket.transit_guard !== null && ticket.transit_guard !== key) unavailable();
    const finishTransit = () => {
      if (ticket.transit_guard !== null && !ownership.finishTransit(ticket)) unavailable();
    };
    const settleVacantSlot = async () => {
      await syncFd(entries);
      await source.sync();
      finishTransit();
    };
    const restoreDisplaced = async () => {
      // Only a slot reserved while vacant can contain a displaced entry from
      // our interrupted move. Never replace its public name on replay.
      if (ticket.transit_guard !== key || ticket.directory_removed || ticket.receipt_inode !== null) unavailable();
      io.renamePlanEntry(entries, ticket.id, ticket.rollback_nonce ? ticket.rollback_entry : `.removing-${ticket.id}`, false, source.fd);
      await settleVacantSlot();
      return unavailable();
    };
    let staged;
    try { staged = this.lookup(entries, ticket.id); }
    catch (error) {
      if (["ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) await restoreDisplaced();
      throw error;
    }
    if (!staged && !ticket.directory_removed) {
      if (!directory) {
        if (ticket.transit_guard !== null) await settleVacantSlot();
        return unavailable();
      }
      ticket = ownership.beginTransit(ticket, key);
      try { staged = directory.moveTo(entries, ticket.id); }
      catch (error) {
        if (this.vacant(entries, ticket.id)) await settleVacantSlot();
        throw error;
      }
    }
    if (staged) {
      let receiptInode = ticket.receipt_inode;
      try {
        if (!staged.matches(ticket.device, receiptInode)) {
          if (ticket.directory_removed) unavailable();
          if (!staged.matches(ticket.device, ticket.inode)) await restoreDisplaced();
          // Earlier tickets can already occupy the slot without a transit guard.
          // Hold it through the entire listing and unlink loop, including retries.
          if (ticket.transit_guard === null) ticket = ownership.beginTransit(ticket, key);
          await syncFd(entries);
          await source.sync();
          await staged.removeFiles(ticket, ownership);
          receiptInode = await staged.replaceWithReceipt(ticket, ownership);
        }
      } finally { staged.close(); }
      const receipt = this.lookup(entries, ticket.id) ?? unavailable();
      try {
        if (!receipt.matches(ticket.device, receiptInode)) unavailable();
        await syncFd(entries);
        finishTransit();
        ownership.confirmDirectoryRemoved(ticket.id);
        await io.unlinkEntryAt(entries, ticket.id, receipt.fd);
      } finally { receipt.close(); }
    }
    await syncFd(entries);
  }

  /** Resolve the final name only below a held descriptor whose enclosing
   * directory is non-searchable for the entire destructive operation. */
  static async finalize(guardPath: string, source: FileHandle, ticket: DigestRemoval,
    directory: DetachedDigestDirectory | null, ownership: RepositoryOwnership) {
    const guard = await open(guardPath, directoryFlags);
    try {
      const entries = await nativePlanFiles().openRemovalSlotsAsync(guard.fd);
      const key = identity(guard.fd) + "/" + identity(entries) + "/" + identity(source.fd);
      try {
        const root = await open(dirname(guardPath), directoryFlags);
        try { await root.sync(); } finally { await root.close(); }
        await guard.sync();
        await this.finishSlot(entries, key, source, ticket, directory, ownership);
      } finally {
        closeSync(entries);
        if (!ownership.hasTransit(identity(guard.fd))) await guard.chmod(0o700);
      }
    } finally { await guard.close(); }
  }
}
