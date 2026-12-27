import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import {
  GUIDANCE_DECISIONS_PATH, GUIDANCE_LIMITS, parseGuidanceDecisions, type GuidanceDecisionsFile,
} from "@shared/guidance-matching.ts";
import { NODE_REPOSITORY_FILES_FS, readWorktreeFile, type RepositoryFilesFs } from "../builtin/repository-files.ts";

/**
 * Reads and writes `.agents/guidance-decisions.json`, the one file setup writes for guidance
 * matching. It is a separate file from `.agents/repo-facts.json` and this module never opens,
 * rewrites or removes that one.
 *
 * A read goes through the shaping gatherer's protected reader with every link refused, and gives
 * a digest of exactly what it read. A write names that digest, rechecks it just before the
 * replacement, and replaces the file by renaming a finished temporary file over it, so a reader
 * never sees half a file and an edit made meanwhile is refused rather than overwritten.
 */

export type DecisionsRead =
  | { state: "absent"; digest: "absent" }
  | { state: "valid"; digest: string; file: GuidanceDecisionsFile; text: string }
  | { state: "invalid"; digest: string; kind: "oversize" | "malformed" | "duplicate-key" | "invalid" | "unreadable"; reason: string };

export function digestOfText(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** The saved decisions of the checkout at `root`, or exactly why they cannot be used. */
export async function readDecisions(root: string, signal?: AbortSignal, fs: RepositoryFilesFs = NODE_REPOSITORY_FILES_FS): Promise<DecisionsRead> {
  const read = await readWorktreeFile(root, GUIDANCE_DECISIONS_PATH, GUIDANCE_LIMITS.decisionsFileBytes, fs, signal, { noLinks: true });
  // No bytes were read, so the digest names the stop. It can never equal `absent` or a file's digest.
  if ("stopped" in read) return { state: "invalid", digest: digestOfText("unreadable:stopped"), kind: "unreadable", reason: "The read was stopped before the decisions file was read." };
  if (!read.ok) {
    if (read.skip === "missing") return { state: "absent", digest: "absent" };
    const reason = read.skip === "too-large" ? "The decisions file is larger than this build reads."
      : read.skip === "empty" ? "The decisions file is empty."
        : "The decisions file is not a plain file inside the repository, so it was not read.";
    // No bytes were read, so the digest names the refusal. A write can never match it by accident.
    return { state: "invalid", digest: digestOfText(`unreadable:${read.skip}`), kind: read.skip === "too-large" ? "oversize" : "unreadable", reason };
  }
  const digest = digestOfText(read.text);
  if (read.truncated) return { state: "invalid", digest, kind: "oversize", reason: "The decisions file is larger than 64 KiB." };
  const parsed = parseGuidanceDecisions(read.text);
  if (!parsed.ok) return { state: "invalid", digest, kind: parsed.kind, reason: parsed.reason };
  return { state: "valid", digest, file: parsed.file, text: read.text };
}

export type DecisionsWrite =
  | { ok: true; digest: string }
  | { ok: false; kind: "conflict" | "unsafe-path" | "io"; reason: string };

const AGENTS_DIR = ".agents";

/** `.agents` as a real directory inside `realRoot`, created when it is missing. Never through a link. */
async function ensureAgentsDirectory(realRoot: string): Promise<DecisionsWrite | { ok: true; directory: string }> {
  const directory = path.join(realRoot, AGENTS_DIR);
  try {
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) return { ok: false, kind: "unsafe-path", reason: "`.agents` is not a plain folder inside the repository, so nothing was written." };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, kind: "io", reason: "`.agents` could not be inspected, so nothing was written." };
    try { await mkdir(directory); } catch { return { ok: false, kind: "io", reason: "`.agents` could not be created, so nothing was written." }; }
  }
  try {
    if ((await realpath(directory)) !== directory) return { ok: false, kind: "unsafe-path", reason: "`.agents` resolves through a link, so nothing was written." };
  } catch { return { ok: false, kind: "io", reason: "`.agents` could not be resolved, so nothing was written." }; }
  return { ok: true, directory };
}

const writeQueues = new Map<string, Promise<void>>();

/** One write at a time per checkout, so the digest check and the rename of one save are never interleaved with another's. */
function serialized<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const result = (writeQueues.get(key) ?? Promise.resolve()).then(operation);
  const settled = result.then(() => {}, () => {});
  writeQueues.set(key, settled);
  void settled.then(() => { if (writeQueues.get(key) === settled) writeQueues.delete(key); });
  return result;
}

/**
 * Replace the decisions file with `text`, only if the file still has `expectedDigest`. The digest
 * is checked before the temporary file is written and again right before the rename, and a
 * temporary file is always removed. `text` must already be validated: this module only moves bytes.
 */
export async function writeDecisions(root: string, text: string, expectedDigest: string, signal?: AbortSignal): Promise<DecisionsWrite> {
  let realRoot: string;
  try { realRoot = await realpath(root); } catch { return { ok: false, kind: "io", reason: "The repository could not be resolved, so nothing was written." }; }
  return serialized(realRoot, () => writeDecisionsNow(realRoot, text, expectedDigest, signal));
}

async function writeDecisionsNow(realRoot: string, text: string, expectedDigest: string, signal?: AbortSignal): Promise<DecisionsWrite> {
  const prepared = await ensureAgentsDirectory(realRoot);
  if (!("directory" in prepared)) return prepared;
  const target = path.join(realRoot, GUIDANCE_DECISIONS_PATH);
  // A target that is a link, a folder or any other non-file is never replaced.
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink() || !info.isFile()) return { ok: false, kind: "unsafe-path", reason: "The decisions file is not a plain file, so nothing was written." };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, kind: "io", reason: "The decisions file could not be inspected, so nothing was written." };
  }
  const conflict = async (): Promise<DecisionsWrite | null> => {
    const current = await readDecisions(realRoot, signal);
    return current.digest === expectedDigest ? null : {
      ok: false, kind: "conflict", reason: "The decisions file changed since it was read, so nothing was written. Read it again and review the differences.",
    };
  };
  const early = await conflict();
  if (early) return early;
  const temporary = path.join(prepared.directory, `.guidance-decisions.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
    try { await handle.writeFile(text, "utf8"); await handle.sync(); } finally { await handle.close(); }
    if (signal?.aborted) return { ok: false, kind: "io", reason: "The save was stopped before the file was replaced, so nothing was written." };
    const late = await conflict();
    if (late) return late;
    await rename(temporary, target);
    return { ok: true, digest: digestOfText(text) };
  } catch {
    return { ok: false, kind: "io", reason: "The decisions file could not be written, so nothing was changed." };
  } finally {
    await unlink(temporary).catch(() => {});
  }
}
