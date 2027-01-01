import { CallStopped, FsGate } from "../../util/fs-gate.ts";
import type { ChildProcess } from "node:child_process";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import {
  clipUtf8,
  SHAPING_LIMITS,
  ShapingFactsSchema,
  utf8Length,
  type ShapingEntry,
  type ShapingFacts,
  type ShapingRequest,
  type ShapingResult,
} from "@shared/shaping.ts";
import { decodeUtf8Whole } from "../../util/utf8.ts";
import { MEMORY_INDEX_PATH } from "@shared/memory.ts";
import type { RepoSetupCheck, RepoSetupReason } from "@shared/repo-setup.ts";
import { sourceRefAnswer } from "../../diff.ts";
import { insideWorkTree } from "../../repos.ts";
import { run, runUnanswered } from "../../util/exec.ts";
import { mainRepoRootAsync } from "../../util/git.ts";
import { gitBlobPrefix, gitTreeModes, OFFLINE_GIT_ARGS, offlineGitEnv } from "../../util/git-tree.ts";
import type { TransportContext, TransportReply } from "../transports/types.ts";

/**
 * `repository-files`: the one gatherer that ships inside Mission Control. It reads only the
 * files its options name, from the worktree of the repository a call is about, and turns them
 * into context entries, a summary and facts. Nothing else in the worktree is listed or read.
 *
 * It runs on the daemon's event loop, so it is bounded by construction: an open that cannot
 * block, a handle whose identity is checked before anything is read from it, a read that stops
 * at its limit, fixed limits, and the call's signal checked between files.
 *
 * Every check is made on the file that is read, never on a path that is read afterwards: a
 * worktree file can be replaced while shaping runs. The checks are portable (Node has no
 * `openat`, `openat2` or `O_NOFOLLOW_ANY`), and they prove that no file outside the worktree is
 * read while the worktree's directories are not being rearranged during the read. A process
 * running as the operator that swaps a directory on the path between the lookup and the
 * identity check, in a tight race, can still get an outside file read. That process can read
 * the file itself, and processes running as the operator are not a boundary (`plan.md`).
 *
 * A file that cannot be used is a skip with one reason, recorded as a note. A skip is not a
 * failure: the reply is never `degraded` because of one, and the launch is never affected.
 */

const KIB = 1024;

/** The largest file this gatherer opens a read on, whatever its cap. Checked on the open handle. */
export const REPOSITORY_FILE_MAX_BYTES = 4 * KIB * KIB;
/** The most a facts file may hold. Facts are at most 64 names of at most 1024 characters a value. */
export const REPOSITORY_FACTS_MAX_BYTES = 64 * KIB;

/** Why a named file contributed nothing. Each has one sentence in the reply's notes. */
export const REPOSITORY_FILE_SKIPS = [
  "missing", "outside-worktree", "not-a-regular-file", "too-large", "unreadable", "empty",
] as const;
export type RepositoryFileSkip = (typeof REPOSITORY_FILE_SKIPS)[number];


/**
 * The filesystem calls the reader makes, so a test can replace a file or a directory at an exact
 * point between them. Production passes `node:fs/promises`.
 */
export interface RepositoryFilesFs {
  realpath(target: string): Promise<string>;
  lstat(target: string): Promise<BigIntStats>;
  open(target: string, flags: number): Promise<Pick<FileHandle, "read" | "close"> & { stat(): Promise<BigIntStats> }>;
}

export const NODE_REPOSITORY_FILES_FS: RepositoryFilesFs = {
  realpath: (target) => realpath(target),
  lstat: (target) => lstat(target, { bigint: true }),
  async open(target, flags) {
    const handle = await open(target, flags);
    return {
      read: handle.read.bind(handle) as FileHandle["read"],
      close: () => handle.close(),
      stat: () => handle.stat({ bigint: true }),
    };
  },
};

export { CallStopped, FsGate } from "../../util/fs-gate.ts";

/** The daemon's gate for this gatherer's lookups, opens, stats and reads. */
export const REPOSITORY_FILES_GATE = new FsGate();

/**
 * Close is cleanup for existing handles. Keep one close in flight independently so a
 * hung lookup or scan cannot defer cleanup indefinitely while another worker is free.
 */
export const REPOSITORY_FILES_CLOSE_GATE = new FsGate();

/**
 * One open file at a time across every `repository-files` call in the daemon. A run takes this
 * slot before it opens a file and gives it back only once that file's close has finished. A close
 * stalled on a hung mount therefore keeps its slot, and every later open waits for it instead of
 * opening another descriptor: the gatherer holds at most one descriptor however long a mount
 * hangs, and a run waiting for the slot holds none and gives up at its deadline.
 */
export const REPOSITORY_FILES_HANDLE_SLOT = new FsGate();

/**
 * `fs` with every call through `gate`. Calls for a stopped `signal` throw `CallStopped` instead of
 * starting. A handle's close goes through `closeGate` instead, and is never stopped: an opened
 * file is always closed, whatever another run's lookup is waiting on.
 */
export function gatedFs(
  fs: RepositoryFilesFs,
  signal: AbortSignal | undefined,
  gate: FsGate = REPOSITORY_FILES_GATE,
  closeGate: FsGate = REPOSITORY_FILES_CLOSE_GATE,
): RepositoryFilesFs {
  return {
    realpath: (target) => gate.run(() => fs.realpath(target), signal),
    lstat: (target) => gate.run(() => fs.lstat(target), signal),
    async open(target, flags) {
      const handle = await gate.run(() => fs.open(target, flags), signal);
      return {
        read: ((...args: Parameters<FileHandle["read"]>) => gate.run(() => handle.read(...args), signal)) as FileHandle["read"],
        stat: () => gate.run(() => handle.stat(), signal),
        close: () => closeGate.run(() => handle.close()),
      };
    },
  };
}

/**
 * `O_NOFOLLOW` refuses a final component that became a link after the lookup. `O_NONBLOCK`
 * makes the open return at once for a named pipe with no writer or a device, instead of waiting
 * past the deadline where no abort check could release it. The handle is never read from
 * unless it is a regular file, for which `O_NONBLOCK` changes nothing.
 */
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export type FileRead =
  | { ok: true; text: string; truncated: boolean }
  | { ok: false; skip: RepositoryFileSkip }
  // The call was stopped before this file was opened or read. Not a skip: nothing is recorded.
  | { ok: false; stopped: true };

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/** A lookup that failed: no such file, or one the operator cannot read. */
function lookupSkip(error: unknown): RepositoryFileSkip {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** A configured path names a file under the worktree: relative, with no `..` segment. */
function pathIsConfinable(configured: string): boolean {
  if (path.isAbsolute(configured) || path.win32.isAbsolute(configured)) return false;
  return !configured.split(/[\\/]/).includes("..");
}

/**
 * Bytes to text: invalid UTF-8 replaced, and at most `cap` bytes of UTF-8, cut at the last line
 * boundary that fits. `exceeded` says the bytes are a prefix of the file, so the line they end in
 * is incomplete even when it fits. A byte order mark is already gone (`contentWithinCap`).
 */
export function fileText(bytes: Buffer, cap: number, exceeded: boolean): { text: string; truncated: boolean } {
  // At a cut, a whole-character decode: the read stopped inside the file, so an incomplete
  // sequence at its end is where the cut fell, and is dropped rather than rendered as U+FFFD.
  // When the whole file was read, its last bytes are the file's own, so an incomplete sequence
  // there is malformed input and is replaced like any other: dropping it could turn a facts file
  // with trailing garbage into valid JSON. Each U+FFFD is three bytes, so the cap is applied to
  // the decoded text rather than to the bytes that were read.
  const text = exceeded ? decodeUtf8Whole(bytes) : bytes.toString("utf8");
  if (!exceeded && utf8Length(text) <= cap) return { text, truncated: false };
  return { text: cutAtLastLine(text, cap), truncated: true };
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/**
 * Bytes kept past the cap, so the line cut can tell whether the cap fell exactly on a line's end:
 * two, the length of a CRLF separator.
 */
const LINE_END_LOOKAHEAD = 2;

/** How many bytes a read of a file capped at `cap` asks for: a byte order mark and the lookahead on top. */
export function boundedReadBytes(cap: number): number {
  return cap + UTF8_BOM.length + LINE_END_LOOKAHEAD;
}

/**
 * A bounded read's content: a leading byte order mark dropped, then at most `cap` bytes and the
 * lookahead past them, and whether the content is longer than `cap`. The mark is removed before
 * the cap applies, so it never counts against a file's limit, and a facts file of exactly 64 KiB
 * behind a mark is whole.
 */
export function contentWithinCap(bytes: Buffer, cap: number): { bytes: Buffer; exceeded: boolean } {
  const content = bytes.subarray(0, UTF8_BOM.length).equals(UTF8_BOM) ? bytes.subarray(UTF8_BOM.length) : bytes;
  return { bytes: content.subarray(0, cap + LINE_END_LOOKAHEAD), exceeded: content.length > cap };
}

/**
 * `text` is longer than `cap`, or is a prefix of a longer file: the longest prefix within `cap`
 * that ends at a line boundary, LF or CRLF. A cap that lands just before either separator keeps
 * the line it ends, and a cut never leaves the carriage return of a CRLF behind. A newline at
 * offset zero is a boundary like any other, so a file that opens with a blank line never
 * publishes part of the line after it. Only text with no boundary in range is cut at a character
 * boundary, so one long line still contributes.
 */
function cutAtLastLine(text: string, cap: number): string {
  const clipped = clipUtf8(text, cap);
  const next = text.slice(clipped.length, clipped.length + 2);
  // The whole CRLF is past the cap: the clipped text ends exactly at a line's end and is the
  // line's own content, a carriage return of its own included.
  if (next === "\r\n") return clipped;
  // An LF just past the cap whose CR is the clipped text's last character: that CR is the
  // separator's, not the line's.
  if (next.startsWith("\n")) return withoutCarriageReturn(clipped);
  const newline = clipped.lastIndexOf("\n");
  return newline >= 0 ? withoutCarriageReturn(clipped.slice(0, newline)) : clipped;
}

/** A line cut at its LF keeps no carriage return of a CRLF. */
function withoutCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * At most `limit` bytes from the start of `handle`, read until the limit or the end of the file,
 * whichever comes first, so a file that grows during the read is still cut off. `stopped` is
 * checked before every read, because one read on a slow mount can return after the deadline:
 * null means the call stopped and no further read was started.
 */
async function readUpTo(handle: Pick<FileHandle, "read">, limit: number, stopped: () => boolean): Promise<Buffer | null> {
  const buffer = Buffer.allocUnsafe(limit);
  let length = 0;
  while (length < limit) {
    if (stopped()) return null;
    const { bytesRead } = await handle.read(buffer, length, limit - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

/**
 * Read one configured file from the worktree whose real path is `root`, at most `cap` bytes of
 * text. The order is the guarantee: the path, then an open that cannot block or follow a final
 * link, then the identity of the handle, and only then the read, from that handle.
 */
export async function readWorktreeFile(
  root: string,
  configured: string,
  cap: number,
  files: RepositoryFilesFs = NODE_REPOSITORY_FILES_FS,
  signal?: AbortSignal,
  /**
   * `noLinks`: follow no link at all. The real path must be the configured path itself, so a link
   * in the final component or in any directory above it is skipped as `outside-worktree`, even one
   * that stays inside the worktree. Without it, links that stay inside the worktree are followed.
   */
  options: { noLinks?: boolean } = {},
): Promise<FileRead> {
  if (!pathIsConfinable(configured)) return { ok: false, skip: "outside-worktree" };
  // A path whose last segment is empty or `.` (`docs/`, `AGENTS.md/.`, `.`) names a directory, as
  // written. `path.join` would drop that segment and resolve `AGENTS.md/.` to the file, so the
  // requirement is decided on the path as configured, before anything normalizes it.
  if (/(?:^|\/)\.?$/.test(configured)) return { ok: false, skip: "not-a-regular-file" };
  // Every call goes through the daemon's one gate (`REPOSITORY_FILES_GATE`).
  const fs = gatedFs(files, signal);
  // A failed call is a skip, unless it was stopped before it started.
  const failed = (error: unknown, skip: RepositoryFileSkip): FileRead =>
    error instanceof CallStopped ? { ok: false, stopped: true } : { ok: false, skip };
  // Every filesystem call below can stall on a slow mount. The signal is checked before each one
  // starts, so a call stopped at its deadline starts no further I/O: a lookup that returns late is
  // the last one, and an open handle goes straight to `finally` to be closed.
  const stopped = () => signal?.aborted === true;
  if (stopped()) return { ok: false, stopped: true };

  // Path. The real path, with every link resolved, must lie inside the worktree's real path.
  let real: string;
  try { real = await fs.realpath(path.join(root, configured)); }
  catch (error) { return failed(error, lookupSkip(error)); }
  if (!inside(root, real)) return { ok: false, skip: "outside-worktree" };
  if (options.noLinks && real.normalize("NFC") !== path.join(root, configured).normalize("NFC")) return { ok: false, skip: "outside-worktree" };
  if (stopped()) return { ok: false, stopped: true };
  try {
    const info = await fs.lstat(real);
    // Never opened: a directory, a socket, a pipe or a device is skipped on its lookup alone.
    if (!info.isFile()) return { ok: false, skip: "not-a-regular-file" };
  } catch (error) {
    return failed(error, lookupSkip(error));
  }

  // Open. The daemon's one handle slot is taken first and given back only once the file's close
  // has finished (`REPOSITORY_FILES_HANDLE_SLOT`), so a stalled close never lets descriptors pile up.
  if (stopped()) return { ok: false, stopped: true };
  let releaseSlot: () => void;
  try { releaseSlot = await REPOSITORY_FILES_HANDLE_SLOT.acquire(signal); }
  catch (error) { return failed(error, "unreadable"); }
  let handle: Awaited<ReturnType<RepositoryFilesFs["open"]>>;
  try { handle = await fs.open(real, OPEN_FLAGS); }
  catch (error) {
    releaseSlot();
    // ELOOP: the final component was replaced by a link after the lookup.
    return failed(error, errorCode(error) === "ELOOP" ? "not-a-regular-file" : lookupSkip(error));
  }
  try {
    // Identity. Everything is decided on the handle, which is the file that will be read.
    if (stopped()) return { ok: false, stopped: true };
    let opened: BigIntStats;
    try { opened = await handle.stat(); }
    catch (error) { return failed(error, "unreadable"); }
    if (!opened.isFile()) return { ok: false, skip: "not-a-regular-file" };
    if (opened.size > BigInt(REPOSITORY_FILE_MAX_BYTES)) return { ok: false, skip: "too-large" };
    if (stopped()) return { ok: false, stopped: true };
    // The real path, looked up again, must still be free of links, inside the worktree, and name
    // the same device and inode as the handle. A directory on the way swapped while the open ran
    // leaves the handle naming some other file, whose inode is not the one inside the worktree.
    // This is an identity check, not a second path check: a file moved or hard-linked into the
    // worktree is a worktree file.
    let again: string;
    let named: BigIntStats;
    try { again = await fs.realpath(real); }
    catch (error) { return failed(error, lookupSkip(error)); }
    if (stopped()) return { ok: false, stopped: true };
    try { named = await fs.lstat(real); }
    catch (error) { return failed(error, lookupSkip(error)); }
    if (again !== real || !inside(root, again) || !named.isFile() || !sameFile(named, opened)) {
      return { ok: false, skip: "outside-worktree" };
    }

    // Read, from the handle, with a hard limit: a file that grows meanwhile is still cut off. The
    // read allows a byte order mark and the line-end lookahead on top of the cap.
    let read: Buffer | null;
    try { read = await readUpTo(handle, boundedReadBytes(cap), stopped); }
    catch (error) { return failed(error, "unreadable"); }
    if (read === null) return { ok: false, stopped: true };
    const bounded = contentWithinCap(read, cap);
    const { text, truncated } = fileText(bounded.bytes, cap, bounded.exceeded);
    // `empty` is a claim about the whole decoded file, so only text that was neither a prefix of
    // the file nor cut can make it. A file whose first `cap` bytes are white space is not empty,
    // and neither is one whose replacement characters pushed it past the cap so the line cut left
    // nothing: both come back truncated, and the caller decides what a blank cut is worth (a
    // facts file still reports its size). White space is one byte a character, so decoded text
    // that is blank and whole never needs cutting, and a cut text was never blank.
    if (!bounded.exceeded && !truncated && text.trim() === "") return { ok: false, skip: "empty" };
    return { ok: true, text, truncated };
  } finally {
    await handle.close().catch(() => {});
    releaseSlot();
  }
}

export interface RepositoryFilesOptions {
  include: ReadonlyArray<{ path: string; maxBytes: number }>;
  summary?: string | undefined;
  facts?: string | undefined;
}

/** The most of a path's escaped form one note quotes. */
const QUOTED_PATH_CHARS = 200;

/**
 * A configured path as a note quotes it: JSON-escaped, with the escaped form held to
 * `QUOTED_PATH_CHARS`. The bound is applied after escaping, because one control character
 * escapes to six (`\u0001`), so a raw clip could still quote more than a note can carry.
 *
 * A longer path keeps its start and its end around `...`: the start names where it is, and the
 * end is its file name, so two long paths under one deep directory still read differently. Each
 * cut is made between characters, never inside an escape or a surrogate pair.
 */
export function quotedPath(configured: string): string {
  const escaped = Array.from(configured, (char) => JSON.stringify(char).slice(1, -1));
  const whole = escaped.join("");
  if (whole.length <= QUOTED_PATH_CHARS) return `"${whole}"`;
  let head = "";
  let start = 0;
  while (start < escaped.length && head.length + escaped[start]!.length <= QUOTED_PATH_CHARS / 2) head += escaped[start++];
  let tail = "";
  for (let end = escaped.length - 1; end >= start && head.length + tail.length + escaped[end]!.length <= QUOTED_PATH_CHARS; end--) {
    tail = escaped[end] + tail;
  }
  return `"${head}...${tail}"`;
}

/**
 * One skip as one short sentence: the role, the path and the reason's id, which the guide's table
 * explains. Kept short because the record holds a shaper's reason to 500 characters, so a terse
 * sentence lets that record name as many skipped files as it can.
 *
 * An include is named by its position as well as its path. A long path is quoted by its start and
 * its end, so two long paths that differ only in the middle could otherwise read alike; their
 * positions never do.
 */
function skipNote(role: { include: number } | "summary" | "facts", configured: string, reason: string): string {
  const what = typeof role === "object" ? `include ${role.include} ` : role === "summary" ? "the summary " : "the facts file ";
  return `Skipped ${what}${quotedPath(configured)} (${reason}).`;
}

/**
 * A read that was cut and left nothing but white space: a capped prefix that is blank, or a whole
 * file whose replacement characters outgrew the cap so no line fit. The file is not empty, so it
 * is not reported as `empty`, but a blank cut is no context either: it is noted and contributes
 * nothing. An include cut to nothing also marks the reply truncated; a summary does not.
 */
function blankCut(read: Extract<FileRead, { ok: true }>): boolean {
  return read.truncated && read.text.trim() === "";
}

function blankCutReason(cap: number): string {
  return `cut to nothing at its ${cap}-byte cap`;
}

/** The note for a summary cut to fit: what the selectors and routers read, and that it is not in turn one. */
function summaryCutNote(configured: string): string {
  return `Cut the summary ${quotedPath(configured)} at its ${SHAPING_LIMITS.summaryBytes}-byte cap for the selectors and routers; a summary is not added to turn one.`;
}

/** A facts file's text as `repo.facts`: one JSON object of strings or lists of strings, at most 64 names. */
function parseFacts(text: string): ShapingFacts | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const parsed = ShapingFactsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * What the gatherer collected from one worktree, before it is a reply. Null when the call was
 * stopped between files.
 */
export async function gatherRepositoryFiles(
  root: string,
  options: RepositoryFilesOptions,
  signal: AbortSignal,
  fs: RepositoryFilesFs = NODE_REPOSITORY_FILES_FS,
): Promise<ShapingResult | null> {
  const guidance: ShapingEntry[] = [];
  // One sentence for each file skipped, cut to nothing, or cut for later stages: the reply's notes.
  const skips: string[] = [];
  let summary: string | undefined;
  // An include cut to nothing: the section gets less than the configured files hold, so the reply
  // says its context is incomplete, entry or not. A summary cut to fit never sets it: the summary
  // goes only to the selectors and routers and is never part of the section, so the record's "cut to fit"
  // would claim the session lost context it was never going to receive. That cut is noted instead.
  let cut = false;
  // The note for a summary cut to fit or cut to nothing, the only record of that cut. It leads the
  // notes: the engine holds a shaper's reason to `reasonChars`, and include skips placed ahead of
  // it could push it past that bound, so the run would report no cut at all.
  let summaryCut: string | undefined;
  let facts: ShapingFacts | undefined;

  // The schema already bounds `include` below the reply's entry cap; this keeps the reply valid
  // even for a build whose schema allows more.
  for (const [index, { path: configured, maxBytes }] of options.include.slice(0, SHAPING_LIMITS.replyEntries).entries()) {
    // The include's position, counted from 1, names it in a note even when two long paths read alike.
    const position = index + 1;
    if (signal.aborted) return null;
    // An entry's id and title are its path, and both are held to fewer characters than a
    // configured path may have. A longer path is skipped unread: as an id it would make the whole
    // reply invalid, and every other entry with it.
    if (configured.length > Math.min(SHAPING_LIMITS.entryIdChars, SHAPING_LIMITS.entryTitleChars)) {
      skips.push(skipNote({ include: position }, configured, `path longer than ${SHAPING_LIMITS.entryIdChars} characters, the limit on an entry's id`));
      continue;
    }
    const cap = Math.min(maxBytes, SHAPING_LIMITS.entryBytes);
    const read = await readWorktreeFile(root, configured, cap, fs, signal);
    if ("stopped" in read) return null;
    if (!read.ok) { skips.push(skipNote({ include: position }, configured, read.skip)); continue; }
    if (blankCut(read)) { cut = true; skips.push(skipNote({ include: position }, configured, blankCutReason(cap))); continue; }
    guidance.push({ id: configured, title: configured, path: configured, body: read.text, ...(read.truncated ? { truncated: true } : {}) });
  }

  if (options.summary !== undefined) {
    if (signal.aborted) return null;
    const read = await readWorktreeFile(root, options.summary, SHAPING_LIMITS.summaryBytes, fs, signal);
    if ("stopped" in read) return null;
    if (!read.ok) skips.push(skipNote("summary", options.summary, read.skip));
    else if (blankCut(read)) summaryCut = skipNote("summary", options.summary, blankCutReason(SHAPING_LIMITS.summaryBytes));
    else {
      summary = read.text;
      if (read.truncated) summaryCut = summaryCutNote(options.summary);
    }
  }

  if (options.facts !== undefined) {
    if (signal.aborted) return null;
    const read = await readWorktreeFile(root, options.facts, REPOSITORY_FACTS_MAX_BYTES, fs, signal);
    if ("stopped" in read) return null;
    if (!read.ok) skips.push(skipNote("facts", options.facts, read.skip));
    else if (read.truncated) {
      skips.push(skipNote("facts", options.facts, `larger than ${REPOSITORY_FACTS_MAX_BYTES / KIB} KiB once decoded, so no facts`));
    } else {
      const parsed = parseFacts(read.text);
      if (parsed) facts = parsed;
      else {
        skips.push(skipNote("facts", options.facts, `not a flat JSON object of strings or string lists with at most ${SHAPING_LIMITS.facts} names, so no facts`));
      }
    }
  }
  if (signal.aborted) return null;

  const notes = summaryCut === undefined ? skips : [summaryCut, ...skips];
  return {
    guidance,
    ...(cut ? { truncated: true } : {}),
    ...(summary !== undefined || facts !== undefined ? { repo: { ...(facts ? { facts } : {}), ...(summary !== undefined ? { summary } : {}) } } : {}),
    ...(notes.length ? { notes: skipNotes(notes) } : {}),
  };
}

/**
 * Every skip, each with its path and reason, within both of the reply's caps on notes: how many,
 * and how long each one is. One note per skip while they fit; past the count, consecutive
 * sentences share a note up to its length.
 *
 * A sentence quotes at most 200 characters of escaped path and a fixed reason, so it is about a
 * third of a note, and even 32 includes, a summary and a facts file pack well inside the count:
 * no skip is dropped or reduced to a count. Both caps are still enforced here rather than
 * assumed, because a reply over either is invalid and would lose the entries that were read.
 */
export function skipNotes(skips: readonly string[]): string[] {
  const { replyNotes, replyNoteChars } = SHAPING_LIMITS;
  const fit = (text: string) => (text.length <= replyNoteChars ? text : `${text.slice(0, replyNoteChars - 3)}...`);
  const sentences = skips.map(fit);
  if (sentences.length <= replyNotes) return sentences;
  const notes: string[] = [];
  for (const sentence of sentences) {
    const last = notes.at(-1);
    if (last !== undefined && last.length + 1 + sentence.length <= replyNoteChars) notes[notes.length - 1] = `${last} ${sentence}`;
    else notes.push(sentence);
  }
  return notes.length <= replyNotes ? notes : [...notes.slice(0, replyNotes - 1), fit(notes.slice(replyNotes - 1).join(" "))];
}

/** The `builtin` transport's entry for `repository-files`. */
export async function callRepositoryFiles(
  request: ShapingRequest,
  options: RepositoryFilesOptions,
  ctx: Pick<TransportContext, "signal">,
  fs: RepositoryFilesFs = NODE_REPOSITORY_FILES_FS,
): Promise<TransportReply> {
  const worktree = request.repo.path;
  if (!worktree) return { kind: "unavailable", reason: "The repository's worktree is not available on this machine." };
  const stoppedReply: TransportReply = { kind: "timed_out", reason: "The shaping step stopped before every configured file was read." };
  // The worktree's own lookups are gated and checked like every file's: none starts once the
  // call stopped.
  if (ctx.signal.aborted) return stoppedReply;
  const gated = gatedFs(fs, ctx.signal);
  let root: string;
  try {
    root = await gated.realpath(worktree);
    if (ctx.signal.aborted) return stoppedReply;
    if (!(await gated.lstat(root)).isDirectory()) throw new Error("not a directory");
  } catch (error) {
    if (error instanceof CallStopped) return stoppedReply;
    return { kind: "unavailable", reason: "The repository's worktree is not available on this machine." };
  }
  const result = await gatherRepositoryFiles(root, options, ctx.signal, fs);
  if (!result) return stoppedReply;
  return { kind: "data", data: result };
}

/* ------------------------------------------------------------ the setup check (repo setup) */

/** The files whose presence on the default branch says a repository has run agent setup. */
export const REPO_SETUP_AGENTS_PATH = "AGENTS.md";
export const REPO_SETUP_MEMORY_INDEX_PATH = MEMORY_INDEX_PATH;

/** How many `(root, commit)` answers the setup check keeps. */
export const REPO_SETUP_CHECK_CACHE_ENTRIES = 256;
/** The most an `AGENTS.md` link's target may hold, read from its blob. */
const SETUP_LINK_TARGET_MAX_BYTES = 4 * KIB;
/** How long each git call of the setup check may run. */
const SETUP_GIT_TIMEOUT_MS = 15_000;

const REGULAR_BLOB_MODES = new Set(["100644", "100755"]);
const SYMLINK_MODE = "120000";

type SetupFileResult = { state: "set-up" } | { state: "needed"; reasons: RepoSetupReason[] };

/**
 * The file result of each commit already read, by `(root, baseOid)`. A commit's tree never
 * changes, so an entry is never stale. `ref` is not cached: each answer carries its own read's.
 */
const setupCheckCache = new Map<string, SetupFileResult>();

/** Forget every cached setup answer. For tests. */
export function clearRepositorySetupCache(): void {
  setupCheckCache.clear();
}

function cacheSetupResult(key: string, result: SetupFileResult): void {
  setupCheckCache.delete(key);
  setupCheckCache.set(key, result);
  while (setupCheckCache.size > REPO_SETUP_CHECK_CACHE_ENTRIES) {
    const oldest = setupCheckCache.keys().next().value;
    if (oldest === undefined) break;
    setupCheckCache.delete(oldest);
  }
}

export interface RepositorySetupCheckOptions {
  signal?: AbortSignal;
  /** The process runner for every `git` call but the link's blob read. Replaceable in tests. */
  run?: typeof run;
  /** Called with the git child of the link's blob read, the one call that does not go through `run`. */
  onChild?: (child: ChildProcess) => void;
}

/**
 * Whether the repository at `repoRoot` has run agent setup, read from the committed default
 * branch with no model call and no network (`docs/repo-setup.md`). Its second entry point beside
 * `callRepositoryFiles`, with fixed paths and no facts file (v1 is generic: `AGENTS.md` and the
 * memory index).
 *
 * The key is the main checkout (`mainRepoRoot`), so every worktree of one repository shares one
 * answer. The default branch is `sourceRef`'s, local only; with none, the main checkout's `HEAD`
 * commit stands in for it. That commit is resolved once, and every later read names it or a blob
 * its listing returned, so a ref that moves mid-check cannot mix two commits, and the cached
 * answer is that commit's.
 *
 * A path counts only as a regular blob. `AGENTS.md` may also be a link whose relative target stays
 * inside the repository and is itself a regular blob in the same commit, since linking `AGENTS.md`
 * and `CLAUDE.md` is common. Every git call has a deadline and honors `signal`.
 */
export async function checkRepositorySetup(
  repoRoot: string,
  options: RepositorySetupCheckOptions = {},
): Promise<RepoSetupCheck> {
  const { signal } = options;
  const runner = options.run ?? run;
  // Every git call is offline: a partial clone missing an object fails the read rather than
  // fetching it (`OFFLINE_GIT_ARGS`, `OFFLINE_GIT_ENV`), so the check never touches the network.
  const git: typeof run = (bin, args, opts = {}) =>
    runner(bin, bin === "git" ? [...OFFLINE_GIT_ARGS, ...args] : args, {
      timeoutMs: SETUP_GIT_TIMEOUT_MS,
      ...opts,
      env: offlineEnv(opts.env),
      ...(signal ? { signal } : {}),
    });
  const stopped: RepoSetupCheck = { state: "error", reason: "The setup check was stopped before it finished." };
  const failed = (step: string): RepoSetupCheck =>
    signal?.aborted ? stopped : { state: "error", reason: `git ${step} did not answer for this repository.` };
  if (signal?.aborted) return stopped;

  // 1. A checkout? A bare repository and a plain directory are not; no answer is `unknown`.
  const inside = await insideWorkTree(repoRoot, git);
  if (signal?.aborted) return stopped;
  if (inside === "not-worktree") return { state: "not-applicable", why: "not-a-checkout" };
  if (inside === "unknown") return { state: "not-applicable", why: "unknown" };
  // Asynchronous and under the check's signal: the lookup reads files and, for a config only Git
  // can parse, runs git, and a caller's deadline must be able to end both.
  const root = await mainRepoRootAsync(repoRoot, { run: git, ...(signal ? { signal } : {}) });
  if (signal?.aborted) return stopped;
  if (!root) return { state: "not-applicable", why: "unknown" };

  // 2. Which commit? The default branch, or the main checkout's HEAD when there is none.
  // Full ref names throughout, so a tag named `main` cannot stand in for the branch.
  const source = await sourceRefAnswer(root, { ...(signal ? { signal } : {}), run: git, qualified: true });
  if (!source.complete) return failed("rev-parse");
  const ref = source.ref ?? "HEAD";
  const resolved = await git("git", ["-C", root, "rev-parse", "--verify", "--quiet", `${source.fullRef ?? "HEAD"}^{commit}`]);
  if (runUnanswered(resolved)) return failed("rev-parse");
  const baseOid = resolved.stdout.trim();
  if (resolved.code !== 0 || !baseOid) {
    if (source.ref !== null) return { state: "error", reason: `${ref} no longer names a commit in this repository.` };
    // No default branch and no commit at HEAD. Only an unborn HEAD has nothing committed; a HEAD
    // naming a missing or damaged commit is a failure, and never nudges.
    const unborn = await headIsUnborn(root, git);
    if (unborn === null) return failed("symbolic-ref");
    if (!unborn) return { state: "error", reason: "HEAD does not name a commit git can read in this repository." };
    return { state: "needed", ref: null, baseOid: null, reasons: ["no-agents-md", "no-memory-index"] };
  }

  // 3. Read the commit's tree once, or reuse the answer already read for this commit.
  const key = `${root}\0${baseOid}`;
  const cached = setupCheckCache.get(key);
  if (cached) return withRef(cached, ref, baseOid);
  const entries = await gitTreeModes(root, baseOid, {
    paths: [REPO_SETUP_AGENTS_PATH, REPO_SETUP_MEMORY_INDEX_PATH],
    recursive: false,
    ...(signal ? { signal } : {}),
    run: git,
  });
  if (!entries) return failed("ls-tree");
  const agents = await agentsFileCounts(root, baseOid, entries.get(REPO_SETUP_AGENTS_PATH), git, signal, options.onChild);
  if (agents === null) return failed("cat-file");
  const memory = entries.get(REPO_SETUP_MEMORY_INDEX_PATH);
  const reasons: RepoSetupReason[] = [];
  if (!agents) reasons.push("no-agents-md");
  if (!memory || !REGULAR_BLOB_MODES.has(memory.mode)) reasons.push("no-memory-index");
  const result: SetupFileResult = reasons.length ? { state: "needed", reasons } : { state: "set-up" };
  if (signal?.aborted) return stopped;
  cacheSetupResult(key, result);
  return withRef(result, ref, baseOid);
}

/**
 * Whether HEAD is unborn, confirmed positively: it names a branch (`symbolic-ref`) and that branch
 * does not exist (`show-ref`). A detached HEAD, or a branch that exists while its commit cannot be
 * read, is not unborn. Null when git did not answer.
 */
async function headIsUnborn(root: string, git: typeof run): Promise<boolean | null> {
  const head = await git("git", ["-C", root, "symbolic-ref", "-q", "HEAD"]);
  if (runUnanswered(head)) return null;
  const branch = head.stdout.trim();
  if (head.code !== 0 || !branch.startsWith("refs/heads/")) return false;
  const exists = await git("git", ["-C", root, "show-ref", "--verify", "--quiet", branch]);
  if (runUnanswered(exists)) return null;
  // `show-ref --verify` exits 0 for a branch that exists and 1 for one that does not; anything
  // else is a failure, not proof of absence.
  if (exists.code === 1) return true;
  return false;
}

/**
 * The process environment for the check's git calls (`offlineGitEnv`): offline, without
 * replacement objects or an inherited repository location, with literal pathspecs. PATH is left
 * to the executable locator, which supplies its own snapshot, so the same git is found as for any
 * other call.
 */
function offlineEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { PATH: _path, ...rest } = offlineGitEnv(base);
  return rest;
}

function withRef(result: SetupFileResult, ref: string, baseOid: string): RepoSetupCheck {
  return result.state === "set-up"
    ? { state: "set-up", ref, baseOid }
    : { state: "needed", ref, baseOid, reasons: [...result.reasons] };
}

/**
 * Whether `AGENTS.md` counts: a regular blob, or a link whose relative target stays inside the
 * repository and is a regular blob in the same commit. Null when git did not answer. The link's
 * content is read by the blob id the listing gave, and its target looked up in `baseOid`.
 */
async function agentsFileCounts(
  root: string,
  baseOid: string,
  entry: { mode: string; oid: string } | undefined,
  git: typeof run,
  signal: AbortSignal | undefined,
  onChild?: (child: ChildProcess) => void,
): Promise<boolean | null> {
  if (!entry) return false;
  if (REGULAR_BLOB_MODES.has(entry.mode)) return true;
  if (entry.mode !== SYMLINK_MODE) return false;
  // One byte past the limit says whether the target is longer than any real link target.
  const content = await gitBlobPrefix(root, entry.oid, SETUP_LINK_TARGET_MAX_BYTES + 1, { offline: true, ...(signal ? { signal } : {}), ...(onChild ? { onSpawn: onChild } : {}) });
  if (!content) return null;
  if (content.length > SETUP_LINK_TARGET_MAX_BYTES) return false;
  const target = linkTargetPath(REPO_SETUP_AGENTS_PATH, content.toString("utf8"));
  if (target === null) return false;
  const listed = await gitTreeModes(root, baseOid, { paths: [target], recursive: false, ...(signal ? { signal } : {}), run: git });
  if (!listed) return null;
  const found = listed.get(target);
  return found !== undefined && REGULAR_BLOB_MODES.has(found.mode);
}

/**
 * A committed link's target as a path from the repository root, or null when it is absolute,
 * leaves the repository, names the root, carries a character no tree path has, or would need a
 * filesystem to walk through directories the tree is never asked about. A `..` segment is refused
 * outright: normalizing `missing/../CLAUDE.md` to `CLAUDE.md` would count a link a real checkout
 * cannot follow, since `missing` must exist for the walk to come back out of it. A target ending
 * in `/` or `/.` names a directory, never the file it would normalize to.
 */
function linkTargetPath(linkPath: string, raw: string): string | null {
  if (!raw || raw.includes("\0") || /[\r\n]/.test(raw) || raw.startsWith("/") || path.win32.isAbsolute(raw)) return null;
  if (raw.split("/").includes("..") || raw.endsWith("/") || raw.endsWith("/.") || raw === ".") return null;
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(linkPath), raw));
  if (joined === "." || joined === ".." || joined.startsWith("../") || joined.endsWith("/")) return null;
  return joined;
}
