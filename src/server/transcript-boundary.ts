import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, fstatSync, mkdtempSync, openSync, readSync, rmSync, statSync, type BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isMainThread, Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import { nativeStateLockAddonPath } from "./state-ownership-native.ts";
import type { TranscriptByteView } from "./util/file-tail.ts";
import type { PreparedTranscriptBoundaries, TranscriptBoundary } from "./harness/types.ts";

function fileVersion(s: BigIntStats): string {
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}

function fileId(s: BigIntStats): string {
  return [s.dev, s.ino, s.birthtimeNs].join(":");
}

const sourceFlags = constants.O_RDONLY | constants.O_NONBLOCK;
const wrongFileType = { changed: "transcript file type" } as const;

function nonRegularOpenFailure(path: string, error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  return (code === "ENXIO" || code === "ENODEV" || code === "EOPNOTSUPP" || code === "EISDIR")
    && statSync(path, { throwIfNoEntry: false })?.isFile() === false;
}

function descriptorPath(fd: number) {
  return process.platform === "linux" ? `/proc/self/fd/${fd}` : `/dev/fd/${fd}`;
}

/** A pathname may have become a FIFO since discovery. Check the opened inode. */
function openTranscript(path: string) {
  let fd: number;
  try { fd = openSync(path, sourceFlags); }
  catch (error) {
    if (nonRegularOpenFailure(path, error)) return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (stat.isFile()) return { fd, stat };
  } catch (error) { closeSync(fd); throw error; }
  closeSync(fd);
  return null;
}

export function transcriptFileIdentity(path: string, identity: string) {
  return createHash("sha256").update(JSON.stringify([path, identity])).digest("hex");
}

function prefixHash(identity: string, offset: number) {
  return createHash("sha256").update(identity + ":" + offset + "\n");
}

const chunkBytes = 64 * 1024;

function readBlock(fd: number, block: Buffer, start: number, length: number) {
  let filled = 0;
  while (filled < length) {
    const n = readSync(fd, block, filled, length - filled, start + filled);
    if (!n) return false;
    filled += n;
  }
  return true;
}

/** Hash the complete frozen range. Each block used by the parser must match the
 * exact bytes fed into the full proof, including reads for legacy delivery anchors. */
export function verifiedPrefixDigest(fd: number, offset: number, identity: string, parsed?: Map<number, string>,
  reverse = false): { proof: string } | { changed: string } {
  const block = Buffer.allocUnsafe(Math.min(chunkBytes, offset));
  const proof = prefixHash(identity, offset);
  const count = Math.ceil(offset / chunkBytes);
  for (let i = 0; i < count; i++) {
    const pos = (reverse ? count - 1 - i : i) * chunkBytes;
    const bytes = block.subarray(0, Math.min(block.length, offset - pos));
    if (!readBlock(fd, bytes, pos, bytes.length)) return { changed: "transcript truncation" } as const;
    const expected = parsed?.get(pos);
    if (expected && createHash("sha256").update(bytes).digest("hex") !== expected) {
      return { changed: "transcript prefix contents" } as const;
    }
    proof.update(bytes);
  }
  return { proof: proof.digest("hex") };
}

/** Keep only the requested page and a digest per block the parser actually read. */
export async function readFrozenTranscriptPrefix<T>(
  path: string, offset: number, expectedFile: string, parse: (view: TranscriptByteView) => T | Promise<T>,
) {
  let source: FileHandle;
  try { source = await open(path, sourceFlags); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { changed: "transcript path" } as const;
    if (nonRegularOpenFailure(path, error)) return wrongFileType;
    throw error;
  }
  try {
    const stat = await source.stat({ bigint: true });
    if (!stat.isFile()) return wrongFileType;
    if (fileId(stat) !== expectedFile) return { changed: "transcript file identity" } as const;
    if (offset > stat.size) return { changed: "transcript truncation" } as const;
    const first = Buffer.allocUnsafe(Math.min(chunkBytes, offset));
    for (let pos = 0; pos < first.length;) {
      const { bytesRead } = await source.read(first, pos, first.length - pos, pos);
      if (!bytesRead) return { changed: "transcript truncation" } as const;
      pos += bytesRead;
    }
    const metadata = { size: offset, fileId: expectedFile, birthtimeMs: Number(stat.birthtimeNs) / 1e6 };
    if (first.length === offset) {
      return { proof: prefixHash(expectedFile, offset).update(first).digest("hex"),
        value: await parse({ ...metadata, read: (start, end) => first.subarray(start, end) }) };
    }

    const scratch = Buffer.allocUnsafe(chunkBytes);
    const parsed = new Map<number, string>();
    let changed: string | undefined;
    const value = await parse({ ...metadata, read(start, end) {
      const limit = Math.min(end, offset);
      const result = Buffer.allocUnsafe(Math.max(0, limit - start));
      for (let at = start; at < limit;) {
        const pos = at - at % chunkBytes;
        const block = pos === 0 ? first : scratch.subarray(0, Math.min(chunkBytes, offset - pos));
        if (pos) {
          try {
            if (!readBlock(source.fd, block, pos, block.length)) changed = "transcript truncation";
          } catch { changed = "unverifiable transcript prefix"; }
          if (changed) return result.subarray(0, at - start);
        }
        const digest = createHash("sha256").update(block).digest("hex");
        if (parsed.has(pos) && parsed.get(pos) !== digest) changed = "transcript prefix contents";
        parsed.set(pos, digest);
        at += block.copy(result, at - start, at - pos, Math.min(limit - pos, block.length));
      }
      return result;
    } });
    if (changed) return { changed };
    // Worker threads share descriptors. The owner keeps this one open through the reply.
    const verified = isMainThread
      ? await runTranscriptWorker<ReturnType<typeof verifiedPrefixDigest>>({ operation: "verifyParsed", fd: source.fd, offset, identity: expectedFile, parsed })
      : verifiedPrefixDigest(source.fd, offset, expectedFile, parsed);
    return "changed" in verified ? verified : { proof: verified.proof, value };
  } finally { await source.close(); }
}

export function transcriptSnapshot(path: string) {
  try {
    const s = statSync(path, { bigint: true });
    return { size: Number(s.size), version: fileVersion(s), fileId: fileId(s), changedAt: Number(s.ctimeMs) };
  } catch {
    return null;
  }
}

export interface BoundTranscriptView {
  view: TranscriptByteView;
  fileId: string;
  size: number;
  close(): void;
}

/**
 * Open a transcript path once, verify it is a regular file matching `expectedFileId` (when
 * provided), and expose a fixed-size `TranscriptByteView` backed by that single descriptor.
 * Later path replacements cannot redirect reads or poison caches keyed by `fileId`.
 */
export function openVerifiedTranscriptView(
  path: string,
  expectedFileId: string | null,
  maxBytes?: number,
): BoundTranscriptView | null {
  let opened: { fd: number; stat: BigIntStats } | null;
  try {
    opened = openTranscript(path);
  } catch {
    return null;
  }
  if (!opened) return null;
  const { fd, stat } = opened;
  const actualFileId = fileId(stat);
  if (expectedFileId !== null && actualFileId !== expectedFileId) {
    closeSync(fd);
    return null;
  }
  const fullSize = Number(stat.size);
  const viewSize = maxBytes !== undefined ? Math.min(fullSize, maxBytes) : fullSize;
  let closed = false;
  return {
    fileId: actualFileId,
    size: fullSize,
    view: {
      fileId: actualFileId,
      birthtimeMs: Number(stat.birthtimeMs),
      size: viewSize,
      read(start: number, end: number): Buffer {
        if (closed) return Buffer.alloc(0);
        const clampedEnd = Math.min(end, viewSize);
        const len = Math.max(0, clampedEnd - start);
        if (len === 0) return Buffer.alloc(0);
        const buf = Buffer.allocUnsafe(len);
        const n = readSync(fd, buf, 0, len, start);
        return buf.subarray(0, n);
      },
    },
    close() {
      if (closed) return;
      closed = true;
      closeSync(fd);
    },
  };
}

export function transcriptBoundary(path: string, offset?: number): TranscriptBoundary | null {
  try {
    return captureBoundary(path, offset)?.boundary ?? null;
  } catch {
    return null;
  }
}

function readPrefixDigest(fd: number, identity: string, offset: number, reverse = false) {
  const result = verifiedPrefixDigest(fd, offset, identity, undefined, reverse);
  return "proof" in result ? result.proof : null;
}

/** The offset and prefix come from one open file. A replacement inode or a rewritten prefix invalidates it. */
function captureBoundary(path: string, offset?: number) {
  let fd: number | undefined;
  try {
    const source = openTranscript(path);
    if (!source) return null;
    fd = source.fd;
    const original = source.stat;
    const end = offset ?? Number(original.size);
    if (!Number.isSafeInteger(end) || end < 0 || end > original.size) return null;
    const identity = fileId(original);
    const coversPrefix = (s: BigIntStats) => original.dev === s.dev && original.ino === s.ino
      && original.birthtimeNs === s.birthtimeNs && s.size >= end;
    const proof = readPrefixDigest(fd, identity, end);
    let current = statSync(path, { bigint: true });
    if (!proof || !coversPrefix(current)) return null;
    if (current.ctimeNs !== original.ctimeNs || current.size !== original.size) {
      // Growth can coincide with an in-place edit. Verify the original bytes twice on
      // the same descriptor. The confirming pass must belong to a single revision.
      if (readPrefixDigest(fd, identity, end) !== proof) return null;
      const final = statSync(path, { bigint: true });
      if (!coversPrefix(final) || fileVersion(final) !== fileVersion(current)) return null;
      current = final;
    }
    return { boundary: { offset: end, proof }, version: fileVersion(current) };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The private copy is immutable; seed its proof with the source descriptor's identity. */
export function copiedPrefixProof(copy: string, offset: number, identity: string) {
  const fd = openSync(copy, "r");
  try { return readPrefixDigest(fd, identity, offset); } finally { closeSync(fd); }
}

type InitialTranscriptCut = { fileId: string; offset: number; proof: string; version: string } | { changed: string };

const cloneUnsupported = (error: unknown) =>
  ["ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "ENOTTY", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "");

function cloneTranscript(fd: number, copy: string): boolean {
  try {
    copyFileSync(descriptorPath(fd), copy, constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch (error) {
    if (!cloneUnsupported(error)) throw error;
  }
  if (process.platform !== "darwin") return false;
  let addon: { cloneFileView?: (fd: number, copy: string) => boolean };
  try { addon = createRequire(import.meta.url)(nativeStateLockAddonPath()); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return false;
    throw error;
  }
  return addon.cloneFileView?.(fd, copy) ?? false;
}

/** The first published observation includes bytes. On a filesystem without clones,
 * compare the fixed range on both sides of any growth before publishing its proof. */
export function initialTranscriptCut(path: string, through?: number): InitialTranscriptCut {
  let fd: number | undefined;
  let directory: string | undefined;
  try {
    const source = openTranscript(path);
    if (!source) return wrongFileType;
    fd = source.fd;
    directory = mkdtempSync(join(tmpdir(), "mission-transcript-initial-"));
    const copy = join(directory, "view");
    const cloned = cloneTranscript(fd, copy);
    const start = source.stat;
    const identity = fileId(start);
    const offset = through ?? Number(start.size);
    if (offset > start.size) return { changed: "transcript truncation" };
    // With no clone and no prior seal, observe blocks in reverse order first.
    // If a writer advances during the forward pass, compare those observations
    // as well, so a rewrite in its unread tail cannot ride an append.
    const unsealed = !cloned && through === undefined;
    const reverse = unsealed ? readPrefixDigest(fd, identity, offset, true) : undefined;
    if (reverse === null) return { changed: "transcript truncation" };
    const proof = cloned ? copiedPrefixProof(copy, offset, identity) : readPrefixDigest(fd, identity, offset);
    if (!proof) return { changed: "transcript truncation" };
    const live = transcriptSnapshot(path);
    if (!live || live.fileId !== identity) return { changed: "transcript file identity" };
    if (live.size < offset) return { changed: "transcript truncation" };
    if (!cloned) {
      const changed = { changed: "transcript revision during initial prefix proof" };
      if (live.version !== fileVersion(start) && live.size <= start.size) return changed;
      if (unsealed && live.version !== fileVersion(start) && readPrefixDigest(fd, identity, offset, true) !== reverse) return changed;
      if (readPrefixDigest(fd, identity, offset) !== proof) return changed;
      const after = transcriptSnapshot(path);
      if (!after || after.fileId !== identity) return { changed: "transcript file identity" };
      if (after.size < offset) return { changed: "transcript truncation" };
      if (after.version !== live.version
        && (after.size <= live.size || readPrefixDigest(fd, identity, offset) !== proof)) return changed;
    }
    return { fileId: identity, offset, proof, version: fileVersion(start) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { changed: "transcript path" };
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
}

type TranscriptSeal = { file: string; prefix: string };
export type TranscriptCut = { version: string } | { changed: string };
export type TranscriptAdmission = { version: string; materialVersion: string } | { changed: string };
export type TranscriptHandoff = { version: string; observedSize?: number } | { changed: string };
type SelectTranscript = (version: string) => TranscriptHandoff | Promise<TranscriptHandoff>;

/** Certify the revision at the end of the live pass. If that pass spanned a write,
 * corroborate the bytes from a separate material view acquired after the pass. */
export function verifyLiveTranscriptPrefix(path: string, offset: number, seal: TranscriptSeal): TranscriptCut {
  let fd: number | undefined;
  try {
    const source = openTranscript(path);
    if (!source) return wrongFileType;
    fd = source.fd;
    const start = source.stat;
    const identity = fileId(start);
    if (transcriptFileIdentity(path, identity) !== seal.file) return { changed: "transcript file identity" };
    if (start.size < offset) return { changed: "transcript truncation" };
    const proof = readPrefixDigest(fd, identity, offset);
    if (!proof) return { changed: "transcript truncation" };
    const end = transcriptSnapshot(path);
    if (!end || end.fileId !== identity) return { changed: "transcript file identity" };
    if (end.size < offset) return { changed: "transcript truncation" };
    if (proof !== seal.prefix) return { changed: "transcript prefix contents" };
    if (end.version !== fileVersion(start)) {
      const confirmation = initialTranscriptCut(path, offset);
      if ("changed" in confirmation) return confirmation;
      if (confirmation.fileId !== identity) return { changed: "transcript file identity" };
      if (confirmation.proof !== proof) return { changed: "transcript prefix contents" };
      return { version: confirmation.version };
    }
    return { version: end.version };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { changed: "transcript path" };
    throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * Verify the frozen transcript range inside a checkout-revision observation. If
 * the writer advances during that observation, the view taken at its far edge
 * must corroborate the same prefix. Both proofs stop at the frozen offset.
 * Called off-thread. The caller supplies the repository comparison across the cut.
 */
export async function confirmTranscriptCut(path: string, offset: number, seal: TranscriptSeal,
  confirmCheckout: () => boolean, handoff?: (version: string) => Promise<TranscriptHandoff>,
  accept?: (version: string) => Promise<TranscriptHandoff>, scratch?: string): Promise<TranscriptCut> {
  const directory = scratch ?? mkdtempSync(join(tmpdir(), "mission-transcript-cut-"));
  try {
    const capture = async (name: string) => {
      const opened = openTranscript(path);
      if (!opened) return wrongFileType;
      const source = { fileId: fileId(opened.stat), version: fileVersion(opened.stat) };
      const copy = join(directory, name);
      let proof: string | null;
      try {
        if (transcriptFileIdentity(path, source.fileId) !== seal.file) return { changed: "transcript file identity" } as const;
        if (opened.stat.size < offset) return { changed: "transcript truncation" } as const;
        copyFileSync(descriptorPath(opened.fd), copy, constants.COPYFILE_FICLONE_FORCE);
        proof = copiedPrefixProof(copy, offset, source.fileId);
      } catch (error) {
        if (!cloneUnsupported(error)) throw error;
        // Hash the fixed range directly when reflinks are unavailable.
        const frozen = await readFrozenTranscriptPrefix(path, offset, source.fileId, () => undefined);
        if ("changed" in frozen) return { changed: frozen.changed! };
        proof = frozen.proof;
      } finally { closeSync(opened.fd); }
      const current = transcriptSnapshot(path);
      if (!current || current.fileId !== source.fileId) return { changed: "transcript file identity" } as const;
      if (current.size < offset) return { changed: "transcript truncation" } as const;
      return proof === seal.prefix ? { source } : { changed: "transcript prefix contents" } as const;
    };
    const selected = await capture("selected");
    if ("changed" in selected) return { changed: selected.changed! };
    if (!confirmCheckout()) return { changed: "checkout revision during transcript verification" };
    const latest = transcriptSnapshot(path);
    const confirmed = latest?.version === selected.source.version ? selected : await capture("confirmed");
    if ("changed" in confirmed) return { changed: confirmed.changed! };
    const receipt = transcriptSnapshot(path)?.version === confirmed.source.version
      ? { version: confirmed.source.version } : verifyLiveTranscriptPrefix(path, offset, seal);
    if ("changed" in receipt) return receipt;
    if (!confirmCheckout()) return { changed: "checkout revision during transcript verification" };
    // A daemon observation names an exact revision. If either side of the message
    // moved, require the fixed bytes on both sides of that observation. Return its
    // revision, never a later live EOF. Checkout changes invalidate the observation.
    const attest = async (before: { version: string }, observe: (version: string) => Promise<TranscriptHandoff>): Promise<TranscriptCut> => {
      const observation = await observe(before.version);
      if ("changed" in observation) return observation;
      const current = transcriptSnapshot(path);
      if (!current) return { changed: "transcript path" };
      if (transcriptFileIdentity(path, current.fileId) !== seal.file) return { changed: "transcript file identity" };
      if (current.size < offset) return { changed: "transcript truncation" };
      if (observation.observedSize !== undefined && current.version !== observation.version
        && current.size <= observation.observedSize) return { changed: "transcript revision during handoff" };
      if (observation.version !== before.version || current.version !== before.version) {
        const corroborated = verifyLiveTranscriptPrefix(path, offset, seal);
        if ("changed" in corroborated) return corroborated;
      }
      if (!confirmCheckout()) return { changed: "checkout revision during transcript verification" };
      return { version: observation.version };
    };
    if (handoff) {
      const handedOff = await attest(receipt, handoff);
      if ("changed" in handedOff || !accept) return handedOff;
      // Admit only after the last live handoff proof. The daemon selects this cut
      // synchronously; the worker still owns the closing checkout comparison.
      return attest(handedOff, accept);
    }
    return receipt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { changed: "transcript path" };
    throw error;
  } finally { if (!scratch) rmSync(directory, { recursive: true, force: true }); }
}

/** Verify all fixed offsets on one descriptor. Later appends do not move a page's end. */
function fixedBoundaries(path: string, offsets: number[]): PreparedTranscriptBoundaries | null {
  const source = openTranscript(path);
  if (!source) return null;
  const { fd, stat: started } = source;
  try {
    const identity = fileId(started);
    const ends = [...new Set(offsets.filter(n => Number.isSafeInteger(n) && n >= 0 && n <= started.size))].sort((a, b) => a - b);
    const end = ends.at(-1) ?? 0;
    const buffer = Buffer.allocUnsafe(Math.min(65536, end));
    const hashPrefixes = () => {
      // Persisted hashes include the offset in their seed. Feed them together in one file pass.
      const hashes = ends.map(offset => prefixHash(identity, offset));
      for (let pos = 0; pos < end;) {
        const n = readSync(fd, buffer, 0, Math.min(buffer.length, end - pos), pos);
        if (!n) return null;
        for (let i = 0; i < ends.length; i++) {
          if (ends[i]! > pos) hashes[i]!.update(buffer.subarray(0, Math.min(n, ends[i]! - pos)));
        }
        pos += n;
      }
      return new Map(ends.map((offset, i) => [offset, { offset, proof: hashes[i]!.digest("hex") }]));
    };
    const proofs = hashPrefixes();
    let final = statSync(path, { bigint: true });
    if (!proofs || fileId(final) !== identity || final.size < end) return null;
    if (fileVersion(final) !== fileVersion(started)) {
      const checked = hashPrefixes();
      if (!checked || ends.some(offset => proofs.get(offset)!.proof !== checked.get(offset)!.proof)) return null;
      const after = statSync(path, { bigint: true });
      if (fileVersion(after) !== fileVersion(final) || fileId(after) !== identity) return null;
      final = after;
    }
    return { proofs, eof: null, version: fileVersion(final), fileId: identity, size: Number(final.size) };
  } finally {
    closeSync(fd);
  }
}

/** Capture the requested prefix proofs against one revision, including EOF when preparing a handoff. */
export function captureHandoffBoundaries(path: string, offsets: number[], includeEof = true): PreparedTranscriptBoundaries | null {
  try {
    if (!includeEof) return fixedBoundaries(path, offsets);
    const eof = captureBoundary(path);
    if (!eof) return null;
    const proofs = new Map<number, TranscriptBoundary>([[eof.boundary.offset, eof.boundary]]);
    for (const offset of offsets) {
      if (offset > eof.boundary.offset || proofs.has(offset)) continue;
      const receipt = captureBoundary(path, offset);
      if (!receipt || receipt.version !== eof.version) return null;
      proofs.set(offset, receipt.boundary);
    }
    return { version: eof.version, eof: eof.boundary, proofs };
  } catch (error) {
    // A consistently unreadable file still permits delivery, with no text attribution.
    if (!(error instanceof Error) || !("code" in error)) throw error;
    return { version: transcriptSnapshot(path)?.version ?? null, eof: null, proofs: new Map(), unreadable: true };
  }
}

function runTranscriptWorker<T>(data: object, select?: SelectTranscript, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./transcript-boundary-worker.mjs", import.meta.url), {
      workerData: data, execArgv: [],
    });
    const stop = () => { void worker.terminate(); };
    signal?.addEventListener("abort", stop, { once: true });
    worker.on("message", async (message: T | { offer: string }) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      if (select && message && typeof message === "object" && "offer" in message) {
        try { worker.postMessage(await select(message.offer)); }
        catch (error) { stop(); reject(error); }
      } else resolve(message as T);
    });
    worker.once("error", reject);
    worker.once("exit", code => {
      signal?.removeEventListener("abort", stop);
      reject(new Error(`Transcript boundary worker exited before returning proof (code ${code})`));
    });
  });
}

/** Verify the clone before selecting its revision, or bracket selection with
 * worker-side fixed-range reads if the transcript advanced or cloning is unavailable. */
export async function confirmReceivedTranscript(path: string, offset: number, seal: TranscriptSeal,
  select: SelectTranscript, signal: AbortSignal): Promise<TranscriptAdmission> {
  signal.throwIfAborted();
  const directory = mkdtempSync(join(tmpdir(), "mission-transcript-admit-"));
  try {
    const copy = join(directory, "view");
    const source = openTranscript(path);
    if (!source) return wrongFileType;
    const { fd, stat: start } = source;
    try {
      const identity = fileId(start);
      if (transcriptFileIdentity(path, identity) !== seal.file) return { changed: "transcript file identity" };
      if (start.size < offset) return { changed: "transcript truncation" };
      if (cloneTranscript(fd, copy)) {
        // Select after hashing the private bytes and completing the checkout
        // comparison. A new revision at selection needs a new material proof.
        const materialVersion = fileVersion(start);
        const proof = await runTranscriptWorker<string | null>({ operation: "copyProof", path: copy, offset, identity }, undefined, signal);
        if (proof !== seal.prefix) return { changed: "transcript prefix contents" };
        const cut = await select(materialVersion);
        signal.throwIfAborted();
        if ("changed" in cut) return cut;
        if (cut.version === materialVersion) return { version: cut.version, materialVersion };
      }
    } finally { closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { changed: "transcript path" };
    throw error;
  } finally { rmSync(directory, { recursive: true, force: true }); }

  // Without a clone, bracket one explicit admission with independent fixed-range
  // observations. The original material receipt stays pinned even when EOF
  // advances on both legs of the handoff. No quiet interval is required.
  return runTranscriptWorker({ operation: "admission", path, offset, seal }, select, signal);
}

export function prepareInitialTranscriptCut(path: string, through?: number): Promise<InitialTranscriptCut> {
  return runTranscriptWorker({ operation: "initial", path, through });
}

export function prepareHandoffBoundaries(path: string, offsets: number[], includeEof = true): Promise<PreparedTranscriptBoundaries | null> {
  return runTranscriptWorker({ path, offsets, includeEof });
}
