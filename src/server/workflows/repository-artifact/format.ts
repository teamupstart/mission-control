import { createHash } from "node:crypto";
import { constants, fstatSync, read } from "node:fs";
import { open, lstat, opendir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { deflate } from "node:zlib";
import { promisify } from "node:util";
import { z } from "zod";
import { approvedPath } from "@shared/repository-policy.ts";
import { cleanupBinding, openPublicationFile } from "./cleanup-native.ts";
import { snapshotWrite, type RepositoryArtifactStorage, type RepositorySnapshotWriteError } from "./storage.ts";
import {
  RepositoryViewFieldsSchema,
  RepositoryViewDescriptorSchema,
  type RepositoryViewDescriptor,
  REPOSITORY_MAX_BLOB_BYTES,
} from "@shared/repository-access.ts";

const compress = promisify(deflate);
export const MAX_CAPTURE_OBJECT_BYTES = REPOSITORY_MAX_BLOB_BYTES;
export function decodedPath(key: string) {
  const raw = Buffer.from(key, "hex");
  const text = raw.toString("utf8");
  return Buffer.from(text).equals(raw) ? text : null;
}
export const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export function publishedFilename(name: string) {
  return name === "manifest.json" || oid.safeParse(name).success;
}

export const digestSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
export const objectBytes = (type: string, body: Buffer) =>
  Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);

export class RepositoryArtifactUnavailable extends Error {
  readonly code = "artifact_unavailable";
  constructor(options?: ErrorOptions & { write?: RepositorySnapshotWriteError | null }) {
    const change = options?.write?.change;
    super(options?.write
      ? "Repository snapshot write failed. Check that Mission Control can write to its data volume before capturing again."
        + (change ? ` Concurrent checkout change detected (${change.input}).` : "")
      : "Repository artifact unavailable", options);
  }
}
/** Safe to report in run events. Never put checkout paths, contents or raw Git errors here. */
export class RepositoryCaptureChanged extends RepositoryArtifactUnavailable {
  constructor(readonly input: string) { super(); }
}
export class RepositoryContentMismatch extends RepositoryArtifactUnavailable {}
export const unavailable = (): never => {
  throw new RepositoryArtifactUnavailable();
};

/** Only a verification error that establishes missing or invalid bytes invalidates every claim. */
export function isArtifactIntegrityFailure(error: unknown): boolean {
  if (error instanceof RepositoryArtifactUnavailable || error instanceof SyntaxError || error instanceof z.ZodError)
    return true;
  return error instanceof Error && "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP");
}

export const objectRecord = z.strictObject({
  id: oid,
  mode: z.literal(0o400),
  type: z.enum(["blob", "tree", "commit"]),
  size: z.number().int().nonnegative(),
  sha256: digestSchema,
});
export type ObjectRecord = z.infer<typeof objectRecord>;
export const manifestSchema = z.strictObject({
  version: z.literal(1),
  repository: digestSchema,
  // The outer digest and lease identity are supplied only after verification.
  view: RepositoryViewFieldsSchema.omit({ snapshotDigest: true, objectView: true }),
  paths: z.array(
    z.strictObject({
      bytes: z.string().regex(/^(?:[a-f0-9]{2})+$/),
      allowed: z.boolean(),
      classifications: z.array(z.string()),
    }),
  ),
  objects: z.array(objectRecord),
});
export type Manifest = z.infer<typeof manifestSchema>;
// Older v1 writers also marked base-only paths as deleted. Every real checkout
// deletion differs from HEAD to index or from index to worktree.
function checkoutDeletion(classes: readonly string[]) {
  return classes.includes("deleted") && (classes.includes("staged") || classes.includes("unstaged"));
}
export function descriptor(manifest: Manifest, digest: string, objectView: string): RepositoryViewDescriptor {
  const { view } = manifest;
  for (const layer of [view.worktree, view.index]) {
    if (layer.some(e => e.kind === "submodule" && e.blob !== null && e.blob.length !== view.worktreeTree.length))
      unavailable();
  }
  const indexed = new Set(view.index.map(entry => entry.path));
  const worktree = view.worktree.filter(e => e.blob !== null || !e.classifications.includes("deleted") ||
    checkoutDeletion(e.classifications)).map(e => {
    // Older writers omitted the staged deletion when a working file occupied the path again.
    if (e.blob && e.classifications.includes("staged") && !indexed.has(e.path) && !e.classifications.includes("deleted"))
      return { ...e, classifications: [...e.classifications, "deleted" as const] };
    return e;
  });
  const listed = new Set(worktree.map(entry => entry.path));
  const statusDeletions = [];
  for (const entry of manifest.paths) {
    if (!entry.allowed || !checkoutDeletion(entry.classifications)) continue;
    const path = decodedPath(entry.bytes);
    if (path && approvedPath(path) && !listed.has(path))
      statusDeletions.push({ path, classifications: entry.classifications });
  }
  return RepositoryViewDescriptorSchema.parse({ ...view, worktree, snapshotDigest: digest, objectView,
    ...(statusDeletions.length ? { statusDeletions } : {}) });
}

type FileReader = { read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }> };

/** Probe one byte beyond the sampled size. Short reads may precede EOF. */
export async function readExactFile(fd: FileReader, size: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const buffer = Buffer.allocUnsafe(size + 1);
  let offset = 0;
  while (offset < buffer.length) {
    signal.throwIfAborted();
    const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return offset === size ? buffer.subarray(0, size) : null;
}

async function readFileBytes(fd: FileReader, size: number, expected: number | string, signal: AbortSignal) {
  // Only the manifest lacks an authenticated size. Authenticate a large one in
  // chunks before allowing its observed size to determine an allocation.
  if (typeof expected === "string" && size > MAX_CAPTURE_OBJECT_BYTES) {
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    for (let offset = 0; offset < size;) {
      signal.throwIfAborted();
      const { bytesRead } = await fd.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
      if (!bytesRead) unavailable();
      hash.update(chunk.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (hash.digest("hex") !== expected) unavailable();
  }
  return (await readExactFile(fd, size, signal)) ?? unavailable();
}

type VerificationRoot = string | FileHandle;

async function ordinaryFile(root: VerificationRoot, name: string, mode: number, signal: AbortSignal, expected: number | string, syncFiles: boolean) {
  const fd = typeof root === "string"
    ? await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    : await openPublicationFile(root.fd, name);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || (stat.mode & 0o777) !== mode ||
        (typeof expected === "number" && stat.size !== expected)) unavailable();
    const data = await readFileBytes(fd, stat.size, expected, signal);
    if (syncFiles) await snapshotWrite(() => fd.sync());
    return data;
  } finally {
    await fd.close();
  }
}

function verifiedManifest(bytes: Buffer, digest: string) {
  if (sha256(bytes) !== digest) unavailable();
  const manifest = manifestSchema.parse(JSON.parse(bytes.toString()));
  if (!bytes.equals(Buffer.from(JSON.stringify(manifest)))) unavailable();
  descriptor(manifest, digest, "verified");
  return manifest;
}

// Older snapshots may predate the durable list of verified object IDs.
// The caller pins the regular manifest file in its published or private slot.
const readFd = promisify(read);
export async function verifiedManifestFromFd(fd: number, digest: string, signal = AbortSignal.timeout(600_000)) {
  const stat = fstatSync(fd);
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o400) unavailable();
  const reader: FileReader = { read: (buffer, offset, length, position) => readFd(fd, buffer, offset, length, position) };
  return verifiedManifest(await readFileBytes(reader, stat.size, digest, signal), digest);
}

async function readManifest(root: VerificationRoot, digest: string, signal: AbortSignal, syncFiles: boolean) {
  if (typeof root === "string" && !(await lstat(root)).isDirectory()) unavailable();
  const bytes = await ordinaryFile(root, "manifest.json", 0o400, signal, digest, syncFiles);
  const manifest = verifiedManifest(bytes, digest);
  const files = new Set(["manifest.json", ...manifest.objects.map(object => object.id)]);
  if (files.size !== manifest.objects.length + 1) unavailable();
  const entries = typeof root === "string" ? await opendir(root) :
    (await cleanupBinding().readPlanDirectoryEntries(root.fd, files.size + 1, 600_000, true)).map(entry => ({ name: entry.name.toString("utf8") }));
  for await (const entry of entries) if (!files.delete(entry.name)) unavailable();
  if (files.size) unavailable();
  return { manifest, bytes: bytes.length };
}

async function readObject(root: VerificationRoot, entry: ObjectRecord, signal: AbortSignal, syncFiles: boolean) {
  const header = Buffer.from(`${entry.type} ${entry.size}\0`);
  const size = header.length + entry.size;
  const data = await ordinaryFile(root, entry.id, entry.mode, signal, size, syncFiles);
  if (data.length !== size || !data.subarray(0, header.length).equals(header) ||
      sha256(data) !== entry.sha256 || createHash(entry.id.length === 40 ? "sha1" : "sha256")
        .update(data).digest("hex") !== entry.id) unavailable();
  return data;
}

/** Only verified source bytes enter a lease. Destination errors do not describe the source. */
type VerificationOptions = {
  lease?: { root: string; storage: RepositoryArtifactStorage };
  onIntegrityFailure?: () => void;
  syncFiles?: boolean;
};
export async function verifyDirectoryAndMeasure(root: VerificationRoot, digest: string, signal: AbortSignal,
  { lease, onIntegrityFailure, syncFiles = false }: VerificationOptions = {}) {
  const sourceFailure = (error: unknown): never => {
    if (!signal.aborted && isArtifactIntegrityFailure(error)) onIntegrityFailure?.();
    throw error;
  };
  signal.throwIfAborted();
  const result = await readManifest(root, digest, signal, syncFiles).catch(sourceFailure);
  const { manifest } = result;
  for (const entry of manifest.objects) {
    signal.throwIfAborted();
    const data = await readObject(root, entry, signal, syncFiles).catch(sourceFailure);
    result.bytes += data.length;
    if (lease) {
      const path = join(lease.root, "objects", entry.id.slice(0, 2), entry.id.slice(2));
      await lease.storage.write(lease.root, path, await compress(data), "lease", signal);
    }
  }
  if (lease && manifest.view.frontier.length)
    await lease.storage.write(lease.root, join(lease.root, "shallow"),
      manifest.view.frontier.map((r) => r.revision + "\n").join(""), "lease", signal);
  signal.throwIfAborted();
  return result;
}

export async function verifyDirectory(root: string, digest: string, signal: AbortSignal, options?: VerificationOptions) {
  return (await verifyDirectoryAndMeasure(root, digest, signal, options)).manifest;
}
