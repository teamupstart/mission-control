import { spawn } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { sep } from "node:path";
import { taskRepoRefs, type TaskRepoRef, type TaskRepoSource } from "@shared/task-repos.ts";
import { locateExecutable } from "../executables/locator.ts";
import { applyBackgroundQos } from "../platform/background-qos.ts";

// "Has anything Git can SEE changed in this checkout since the last time we looked?"
//
// The activity clock behind automatic stale-worktree retention, and the entire reason it is
// asked of Git rather than of the filesystem: an mtime sweep cannot tell a warm `node_modules`
// from an agent's edit, and `tasks.updated_at` moves for pull request polling and title edits
// while an agent typing into a file moves nothing at all. What this produces is a digest over
// exactly the four things the approved policy names as work worth keeping - HEAD, the whole
// index, tracked worktree changes, and non-ignored untracked files - and nothing else.
//
// Three properties are load-bearing, because a downstream phase deletes trees on this answer:
//
//  1. **Unknown is a real answer.** Every failure - a missing path, a Git non-zero exit, output
//     too large to trust, a file kind that cannot be represented - returns `unknown` with a
//     bounded reason. It never degrades into a clean-looking digest, because a stable digest is
//     read as "quiet", and quiet is what eventually authorizes deletion.
//  2. **Nothing is silently truncated.** A very large visible file is streamed into the digest
//     in full or refused outright. A capped read would produce a digest that stops changing
//     once a file grows past the cap, which is the same failure as (1) wearing a hash.
//  3. **A filename is bytes, not text.** POSIX filenames are byte strings, and decoding them
//     as UTF-8 merges every invalid byte into U+FFFD - so two distinct files can collide onto
//     one record and an edit to one of them stops moving the digest. Status paths stay Buffers
//     end to end; see `ActivityPath`.
//  4. **Nothing is stored but the digest.** No path, no file content, no Git output survives
//     this module - and that includes its ERROR text, which is where such things leak from.
//     A failure is reported as a bounded classification (`readFailureClass`), never as the
//     original message: `String(err)` on a filesystem error reads
//     `EACCES: permission denied, open '<path>'`, and git names paths freely in its
//     diagnostics. The ledger would then persist the name of an untracked file it otherwise
//     never holds. It keeps a hash; a reader entitled to paths reads them off the task.
//
// It is also strictly READ-ONLY, and that takes one deliberate flag rather than good intentions.
// Nothing here fetches or writes a ref - but `git status` is not inherently read-only: when its
// stat cache is stale it REFRESHES the index and writes it back, taking `.git/index.lock` to do
// so. In a retained worktree that is exactly the lock a person's `git add` or `git commit`
// needs, and this probe runs unattended on a six-hour timer against trees somebody may still be
// working in. `--no-optional-locks` (see `gitArgs`) declines that write, so observation can
// never contend with, or mutate, the checkout it is observing.

/**
 * The dominant timeout for a local git read in this daemon (diff, actions, pool all use it).
 *
 * Counted in time this process could actually RUN - see `awakeTimeout` - never in wall time.
 */
export const GIT_READ_TIMEOUT_MS = 15_000;

/**
 * The longest an in-flight read waits between checks of its budget. A check charges at most two
 * ticks, so the tick is also what bounds how much of a suspension can be mistaken for running.
 */
const BUDGET_TICK_MS = 1_000;

/**
 * Call `onExpire` once THIS PROCESS has been running for `budgetMs` - not once `budgetMs` of wall
 * time has gone by. Returns a canceller.
 *
 * The difference is not academic. A read's budget exists to bound a HUNG git, but a single
 * `setTimeout` measures wall time, and on macOS Node's timer clock keeps counting while the
 * machine is asleep: on this host `process.hrtime` matches wall time since boot to within
 * seconds across ~67 hours of recorded sleep. So a Mac that idle-sleeps with a read in flight -
 * the observed case slept 451s, and the probe's test took 449s - wakes with that timer hundreds
 * of seconds overdue. libuv's poll returns on the expired timeout before the resumed git has
 * produced any output, the timers phase runs first, and a read needing milliseconds is
 * SIGKILLed and reported as `git rev-parse did not complete`. Nothing was hung; the whole
 * machine had stopped.
 *
 * So the budget is spent in ticks, and one tick charges at most two ticks' worth. A gap far
 * longer than that is time this process did not run at all - the machine asleep, the process
 * stopped, the event loop blocked - and it is not charged. A genuinely hung read still runs out
 * after `budgetMs` of running, to within one tick, so this bounds exactly what it always meant
 * to and no more: it is not a larger budget.
 *
 * The tick defaults to a tenth of the budget, capped at `BUDGET_TICK_MS`, so the two-tick charge
 * stays small RELATIVE to the budget at every scale. A fixed tick longer than a short budget
 * would let one check charge more than the whole budget, which is a wall clock again. For the
 * production 15s budget the tick is the full second either way.
 */
export function awakeTimeout(
  budgetMs: number,
  onExpire: () => void,
  tickMs: number = Math.min(BUDGET_TICK_MS, Math.max(1, budgetMs / 10)),
): () => void {
  let spent = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const at = performance.now();
    spent += Math.min(at - last, tickMs * 2);
    last = at;
    if (spent < budgetMs) return;
    clearInterval(timer);
    onExpire();
  }, tickMs);
  // Never the reason a process stays alive, as the single timeout before it was not either.
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Bytes of a single git command's stdout we are willing to take.
 *
 * `ls-files --stage -z` is one line per tracked path, so a million-file monorepo is a few tens
 * of megabytes; 64MB is comfortably past any real checkout and still far short of anything that
 * would threaten the daemon. Crossing it is not truncated - it is `unknown`, per property (2).
 */
const GIT_OUTPUT_LIMIT = 64 * 1024 * 1024;

/**
 * Bytes of ONE worktree file we will stream into the digest.
 *
 * Deliberately generous (1GB): the point of a limit here is to refuse the pathological case
 * loudly, not to sample. A file past it reports `unknown`, leaving the clock exactly where it
 * was, which is the conservative direction - the tree keeps living.
 */
const FILE_READ_LIMIT = 1024 * 1024 * 1024;

/** Bytes of diagnosis carried out of a failed probe. */
const REASON_LIMIT = 200;

/** The `code` this module puts on its own refusal to read an oversized file. */
export const FILE_TOO_LARGE = "ACTIVITY_FILE_TOO_LARGE";

/**
 * The codes a probe failure may be reported as, and nothing else.
 *
 * An ALLOWLIST rather than "whatever `err.code` says", because the value is persisted: an
 * unrecognised code is reported as `unknown` rather than passed through, so a future error
 * carrying something path-shaped in `code` cannot reach the ledger by default.
 */
const REPORTABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  FILE_TOO_LARGE,
  "EACCES",
  "EPERM",
  "ENOENT",
  "EISDIR",
  "ENOTDIR",
  "ELOOP",
  "ENAMETOOLONG",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
  "EBUSY",
  "EIO",
  "EXDEV",
  "ENOSPC",
  "ETIMEDOUT",
]);

/**
 * What went wrong, as a bounded token safe to persist.
 *
 * The whole of the error that survives this module. It answers "what CLASS of thing failed",
 * which is what a stuck probe needs to be diagnosable, without carrying the one detail that
 * would turn the ledger into a record of filenames.
 */
export function readFailureClass(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && REPORTABLE_ERROR_CODES.has(code) ? code : "unknown";
}

/**
 * How many checkouts deep this will follow a nested repository before refusing.
 *
 * A submodule is its own checkout and gets its own full fingerprint (see `pathContentIdentity`),
 * and a submodule may itself contain one. The bound exists so a pathological chain cannot turn
 * one observation into an unbounded walk; past it the answer is `unknown`, which holds the tree
 * rather than declaring a depth nobody looked at to be quiet.
 */
const MAX_NESTED_CHECKOUT_DEPTH = 8;

/**
 * One worktree's, or one task's, Git-visible identity.
 *
 * `known` carries a hex digest and, for a task probe, its component digests. `unknown` carries a short internal reason and
 * is the answer to every question this module cannot settle - see property (1) above.
 */
export type ActivityFingerprint =
  | { kind: "known"; digest: string; head?: string; checkouts?: ReadonlyMap<string, string> }
  | { kind: "unknown"; reason: string };

function unknown(reason: string): ActivityFingerprint {
  return { kind: "unknown", reason: reason.slice(0, REASON_LIMIT) };
}

/**
 * A path as this module carries one: the ORIGINAL BYTES, or a string when they came from us.
 *
 * On POSIX a filename is a byte string with no encoding attached, and Git hands it back
 * verbatim through `-z`. Decoding that as UTF-8 is lossy in a way that matters here: every
 * invalid byte becomes U+FFFD, so `x-\xff.txt` and a genuinely-named `x-�.txt` sitting in the
 * same checkout decode to ONE path. The probe would then hash the second file's contents for
 * both records - and every later edit to the first would leave the digest untouched, which is
 * this module's one unacceptable failure: a tree somebody is working in reads as quiet, and
 * quiet is what eventually authorizes deletion.
 *
 * So status paths stay Buffers from `git status` through sorting, hashing, and the filesystem
 * reads (`lstat`, `readlink`, `createReadStream` all take a Buffer path). `pathAsString` marks
 * the single place that cannot - a child process `cwd` - and refuses instead of approximating.
 */
type ActivityPath = string | Buffer;

/** Drop the single trailing newline a one-line git read ends with, in byte space. */
function trimTrailingNewline(bytes: Buffer): Buffer {
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) end -= 1;
  return bytes.subarray(0, end);
}

/** Join a relative git-reported path onto its checkout, without leaving byte space. */
function childPath(parent: string, child: Buffer): Buffer {
  return Buffer.concat([Buffer.from(parent, "utf8"), Buffer.from(sep, "utf8"), child]);
}

/**
 * The text spelling of a path, or `null` if the bytes do not survive the round trip.
 *
 * A plain `toString("utf8")` always succeeds and sometimes lies. Re-encoding and comparing is
 * what turns "this name is not representable" into an answer the caller has to handle.
 */
function pathAsString(path: ActivityPath): string | null {
  if (typeof path === "string") return path;
  const text = path.toString("utf8");
  return Buffer.from(text, "utf8").equals(path) ? text : null;
}

/** The subprocess and filesystem seam, so a test can drive the real logic without a repository. */
export interface WorktreeActivityDeps {
  /**
   * Stream one git command's stdout, chunk by chunk, and report how it ended.
   *
   * A streaming spawn rather than this daemon's buffered `run`: `run` resolves with the whole
   * of stdout in a string, and the two commands here are exactly the ones whose output scales
   * with repository size. Streaming lets `ls-files` go straight into the digest without ever
   * existing as a value, and lets `status` be refused at a byte count instead of at an 8MB
   * default that surfaces as an ordinary non-zero exit.
   */
  gitStream: (
    cwd: string,
    args: string[],
    onChunk: (chunk: Buffer) => void,
  ) => Promise<GitStreamResult>;
  /** `realpath`, so the recorded path can be proven to still BE the checkout it names. */
  realpath: (path: string) => Promise<string>;
  /** `lstat` without following links - a symlink must be hashed as a link, not as its target. */
  lstat: typeof lstat;
  /**
   * `readlink` in BUFFER mode, so a link target that is not valid UTF-8 hashes as itself.
   * The same lossiness argument as `ActivityPath` applies to the target as to the path.
   */
  readlink: (path: ActivityPath) => Promise<Buffer>;
  /** Stream one file's bytes into a digest. Refuses rather than truncates past `limit`. */
  hashFile: (path: ActivityPath, hash: Hash, limit: number) => Promise<void>;
}

export interface GitStreamResult {
  code: number | null;
  /** The command produced more than `GIT_OUTPUT_LIMIT` bytes and was killed. */
  overflowed: boolean;
  /** The child died rather than answering (timeout, signal, spawn refusal). */
  died: boolean;
}

/**
 * Every git invocation this module makes, with the read-only guarantee attached.
 *
 * `--no-optional-locks` is a GLOBAL option and so must precede the subcommand. It is applied
 * here, at the single place a child is spawned, rather than at each call site, because a reader
 * added later that forgot it would silently reintroduce a background writer.
 */
function gitArgs(args: string[]): string[] {
  return ["--no-optional-locks", ...args];
}

export async function gitStream(
  cwd: string,
  args: string[],
  onChunk: (chunk: Buffer) => void,
  // A test seam only: production always takes the module's budget.
  budgetMs: number = GIT_READ_TIMEOUT_MS,
): Promise<GitStreamResult> {
  const executable = await locateExecutable("git");
  if (!executable) return { code: null, overflowed: false, died: true };
  return await new Promise((resolve) => {
    let seen = 0;
    let overflowed = false;
    let settled = false;
    let child: ReturnType<typeof spawn>;
    let cancelBudget = (): void => {};
    const finish = (result: GitStreamResult): void => {
      if (settled) return;
      settled = true;
      cancelBudget();
      resolve(result);
    };
    // Spent only while this process runs - see `awakeTimeout`.
    cancelBudget = awakeTimeout(budgetMs, () => {
      child?.kill("SIGKILL");
      finish({ code: null, overflowed, died: true });
    });
    try {
      const launch = applyBackgroundQos(executable.path, gitArgs(args));
      child = spawn(launch.command, launch.args, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        // The same refusal as `--no-optional-locks`, through the environment, so any helper
        // git chooses to invoke on its own inherits it too.
        env: { ...executable.env, GIT_OPTIONAL_LOCKS: "0" },
      });
    } catch {
      // A spawn refusal (no git on PATH, EAGAIN, a cwd that vanished) is reported as a died
      // child and nothing more: the error's message would name the cwd.
      finish({ code: null, overflowed: false, died: true });
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      seen += chunk.length;
      if (seen > GIT_OUTPUT_LIMIT) {
        // Past the bound the output is not trustworthy and there is no partial answer worth
        // keeping: stop reading, kill the child, and let the caller report `unknown`.
        overflowed = true;
        child.kill("SIGKILL");
        return;
      }
      if (!overflowed) onChunk(chunk);
    });
    // DRAINED, never read. A child whose stderr pipe fills would block, so it has to be
    // consumed - but git names paths freely in its diagnostics ("error: unable to read
    // '<path>'"), and the only place this module's failures go is a persisted ledger column.
    // Discarding here is what makes "no Git output survives" a property of the code rather
    // than a promise about how carefully each caller formats a message.
    child.stderr?.resume();
    child.on("error", () => {
      finish({ code: null, overflowed, died: true });
    });
    child.on("close", (code, signal) => {
      finish({ code, overflowed, died: signal !== null && !overflowed });
    });
  });
}

async function hashFileInto(path: ActivityPath, hash: Hash, limit: number): Promise<void> {
  let seen = 0;
  const stream = createReadStream(path);
  for await (const chunk of stream) {
    const buf = chunk as Buffer;
    seen += buf.length;
    // Refuse rather than truncate: a digest that stops changing once a file passes a cap is a
    // stable-looking fingerprint over a file somebody is actively writing.
    if (seen > limit) {
      stream.destroy();
      // Carries a `code` so the refusal survives classification as itself rather than as
      // `unknown` - "this tree holds a file too big to fingerprint" is a different operational
      // problem from "this tree could not be read".
      throw Object.assign(new Error("file exceeds the activity read limit"), {
        code: FILE_TOO_LARGE,
      });
    }
    hash.update(buf);
  }
}

export const defaultWorktreeActivityDeps: WorktreeActivityDeps = {
  gitStream,
  realpath,
  lstat,
  readlink: (path) => readlink(path, { encoding: "buffer" }),
  hashFile: hashFileInto,
};

/**
 * Split NUL-delimited git output into RECORDS OF BYTES, dropping the empty tail `-z` ends with.
 *
 * Bytes, not a string, for the reason `ActivityPath` exists: NUL (0x00) cannot occur inside a
 * UTF-8 sequence, so splitting on it is exactly as correct over a Buffer as over a string, and
 * the Buffer form is the one that still holds the original filename afterwards.
 */
function splitNul(buf: Buffer): Buffer[] {
  const records: Buffer[] = [];
  let start = 0;
  for (;;) {
    const end = buf.indexOf(0, start);
    if (end === -1) break;
    if (end > start) records.push(buf.subarray(start, end));
    start = end + 1;
  }
  if (start < buf.length) records.push(buf.subarray(start));
  return records;
}

/**
 * The Git-visible fingerprint of ONE checkout.
 *
 * Four reads, in a fixed order, each feeding one labelled section of a single digest:
 *
 *  1. `rev-parse HEAD` - which commit this tree is on. An unborn HEAD (a branch with no commit
 *     yet) is a legitimate state and is recorded as such rather than refused; `rev-parse`
 *     failing for any OTHER reason is not distinguishable from it by exit code alone, so the
 *     repository is confirmed first (step 0) and only then is a failure here read as unborn.
 *  2. `ls-files --stage -z` - the COMPLETE index: mode, blob id, merge stage and path for every
 *     entry. This is what makes `git add` visible: staging changes an entry's blob id even
 *     though HEAD and the file on disk both stand still.
 *  3. `status --porcelain=v1 -z -uall --no-renames --ignored=no` - which paths differ in the
 *     worktree, plus every non-ignored untracked path. `--ignored=no` is the policy: a warm
 *     `node_modules` or a build cache must never keep a tree alive. `--no-renames` is a
 *     determinism choice, see the note on `parseStatus`.
 *  4. For each path status reported as changed IN THE WORKTREE or untracked, its current
 *     content identity - streamed file bytes, a symlink's target, or an explicit marker for a
 *     deletion, a directory or a submodule. Status alone cannot supply this: a file edited
 *     twice is ` M` both times.
 *
 * Step 0 comes before all of it: `rev-parse --show-toplevel` must resolve to the path we were
 * asked about. A recorded worktree that has been removed, replaced, or nested inside some other
 * repository is `unknown`, never "clean".
 */
export async function worktreeActivityFingerprint(
  worktreePath: string,
  deps: WorktreeActivityDeps = defaultWorktreeActivityDeps,
  depth = 0,
): Promise<ActivityFingerprint> {
  const hash = createHash("sha256");

  // 0. This path still IS the checkout it claims to be.
  let canonical: string;
  try {
    canonical = await deps.realpath(worktreePath);
  } catch {
    return unknown("worktree path is not readable");
  }
  const top = await captureBytes(deps, worktreePath, ["rev-parse", "--show-toplevel"]);
  if (top.kind === "unknown") return unknown(top.reason);
  // `--show-toplevel` emits a PATH, so it is read as bytes and only then spelled - see
  // `pathAsString`. A toplevel we cannot spell exactly is `unknown`, never assumed to match.
  const topText = pathAsString(trimTrailingNewline(top.bytes));
  if (topText === null) return unknown("worktree toplevel is not representable as text");
  let canonicalTop: string;
  try {
    canonicalTop = await deps.realpath(topText);
  } catch {
    return unknown("worktree toplevel is not readable");
  }
  if (canonicalTop !== canonical) return unknown("path is not the root of its own checkout");

  // 1. HEAD.
  const head = await capture(deps, worktreePath, ["rev-parse", "HEAD"]);
  if (head.kind === "unknown") {
    // The repository answered step 0, so the only ordinary reason `rev-parse HEAD` fails here
    // is an unborn HEAD - a branch that exists with no commit on it. That is a real state a
    // fresh worktree can sit in, and it must fingerprint stably rather than pin the tree
    // forever on an `unknown`.
    if (head.exitFailure) hash.update("head:unborn\0");
    else return unknown(head.reason);
  } else {
    hash.update(`head:${head.text.trim()}\0`);
  }

  // 2. The complete index, streamed straight into the digest - never materialised.
  hash.update("index:\0");
  const index = await deps.gitStream(worktreePath, ["ls-files", "--stage", "-z"], (chunk) =>
    hash.update(chunk));
  if (index.overflowed) return unknown("index listing exceeded the safe output bound");
  if (index.died) return unknown("index listing did not complete");
  if (index.code !== 0) return unknown(`index listing failed (exit ${index.code})`);

  // 3. Worktree status.
  const status = await captureBytes(deps, worktreePath, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--no-renames",
    "--ignored=no",
  ]);
  if (status.kind === "unknown") return unknown(status.reason);
  const entries = parseStatus(status.bytes);
  if (entries === null) return unknown("status output could not be parsed");

  // 4. Content identity for everything status says differs on disk.
  hash.update("worktree:\0");
  for (const entry of entries) {
    // Fed to the digest as three writes rather than one interpolated string, because
    // `${buffer}` is `buffer.toString()` - the very UTF-8 coercion this path avoids.
    hash.update(`${entry.code}\0`);
    hash.update(entry.path);
    hash.update("\0");
    if (!entry.readContent) continue;
    const content = await pathContentIdentity(childPath(worktreePath, entry.path), deps, depth);
    if (content.kind === "unknown") return content;
    hash.update(`${content.digest}\0`);
  }
  return { kind: "known", digest: hash.digest("hex"), head: head.kind === "text" ? head.text.trim() : undefined };
}

/** One `git status -z` record: its two-letter code and the path it is about. */
interface StatusEntry {
  code: string;
  /** The path EXACTLY as git emitted it. See `ActivityPath`. */
  path: Buffer;
  /** Whether the WORKTREE side of the code means "there are bytes on disk to identify". */
  readContent: boolean;
}

/**
 * Parse `--porcelain=v1 -z` records.
 *
 * `-z` and never a newline split: a filename may legally contain one, and a parser that splits
 * on newlines silently merges two paths into a nonsense entry - which then fingerprints
 * stably while real edits go unnoticed.
 *
 * `--no-renames` is passed so this never has to consume the second, origin-path record a
 * rename entry emits. That is a deliberate simplification and it costs nothing the policy
 * cares about: with detection off a rename is reported as a delete plus an add, both of which
 * change the fingerprint exactly as a rename would. What it buys is a record format with one
 * shape, so a malformed stream is detectable rather than an off-by-one that shifts every
 * subsequent path onto the wrong code.
 */
function parseStatus(bytes: Buffer): StatusEntry[] | null {
  const records = splitNul(bytes);
  const entries: StatusEntry[] = [];
  for (const record of records) {
    // "XY <path>" - two status letters, one space, then the path verbatim.
    if (record.length < 4 || record[2] !== 0x20) return null;
    // The code is two bytes of a fixed ASCII alphabet, so decoding THAT is lossless; the path
    // after it is the part that stays bytes.
    const code = record.toString("latin1", 0, 2);
    const path = record.subarray(3);
    const worktreeSide = code[1] ?? " ";
    // `D` is a deletion (nothing on disk to read, and the code itself is the change) and a
    // space means the worktree side is unchanged - the difference is staged, which the index
    // digest already carries. Everything else - modified, added, untracked, unmerged, typechange
    // - has bytes at that path whose identity is the only thing that distinguishes one edit
    // from the next.
    entries.push({ code, path, readContent: worktreeSide !== "D" && worktreeSide !== " " });
  }
  // Deterministic order regardless of locale or Git version, so two observations of an
  // unchanged tree cannot differ on ordering alone.
  entries.sort((a, b) => Buffer.compare(a.path, b.path));
  return entries;
}

/**
 * What is at this path RIGHT NOW, as a digest.
 *
 * `lstat`, not `stat`: a symlink is hashed as its target string, because replacing a link's
 * target is a Git-visible change and following it would instead hash whatever it points at -
 * possibly outside the checkout entirely.
 *
 * A directory is a marker rather than a walk. Status with `-uall` already enumerates every
 * untracked FILE individually, so a directory reaching here is a submodule or a race, and
 * recursing would be a second, slower enumeration that disagrees with Git's.
 */
async function pathContentIdentity(
  path: ActivityPath,
  deps: WorktreeActivityDeps,
  depth: number,
): Promise<{ kind: "known"; digest: string } | { kind: "unknown"; reason: string }> {
  let stat: Awaited<ReturnType<typeof lstat>>;
  try {
    stat = await deps.lstat(path);
  } catch {
    // Status named it and it is gone: the tree changed under the read. Reporting `unknown`
    // leaves the clock untouched and the next pass sees a settled tree - which is right, since
    // a tree being written to is the opposite of an idle one.
    return { kind: "unknown", reason: "a listed path vanished during the read" };
  }
  if (stat.isSymbolicLink()) {
    try {
      const target = await deps.readlink(path);
      const linkHash = createHash("sha256").update("link:");
      linkHash.update(target);
      return { kind: "known", digest: linkHash.digest("hex") };
    } catch {
      return { kind: "unknown", reason: "a symlink target could not be read" };
    }
  }
  if (stat.isDirectory()) {
    // A directory reaching here is a CHECKOUT, in both of the two ways status can produce one:
    // a submodule whose contents differ, and an untracked nested repository (`?? nested/`),
    // which Git reports as a single entry and refuses to descend into even with `-uall`.
    //
    // Both must be fingerprinted as the repositories they are. A constant digest here was a
    // real hole: once a submodule is dirty its parent's status stays ` M sub` and the parent's
    // gitlink stays put, so every later edit AND every commit inside it left the parent
    // fingerprint identical - an agent working steadily in a submodule looked exactly like an
    // abandoned tree, and a stable digest is what eventually authorizes deletion.
    //
    // Recursing gives the nested checkout the same four-part treatment as the top-level one -
    // its HEAD, its whole index, its tracked changes, its untracked files - so a commit inside
    // it moves the parent digest through the nested HEAD, and a dirty file through the nested
    // worktree section. Its own `.gitignore` still applies at its own level, so a submodule's
    // warm caches stay excluded exactly as the parent's are.
    if (depth >= MAX_NESTED_CHECKOUT_DEPTH) {
      return { kind: "unknown", reason: "nested checkouts are deeper than the probe follows" };
    }
    // The ONE place a path has to become a string again: it is spawned as a child's `cwd`, and
    // `cwd` takes no Buffer. A name that cannot make the round trip is `unknown` rather than
    // approximated - the whole point of carrying bytes this far is that a lossy spelling may
    // name a DIFFERENT file that happens to exist.
    const nestedPath = pathAsString(path);
    if (nestedPath === null) {
      return { kind: "unknown", reason: "a nested checkout path is not representable as text" };
    }
    const nested = await worktreeActivityFingerprint(nestedPath, deps, depth + 1);
    if (nested.kind === "unknown") return nested;
    return { kind: "known", digest: `nested:${nested.digest}` };
  }
  if (!stat.isFile()) {
    // A fifo, socket or device is not something a digest can stand for, and pretending
    // otherwise would make it invisible to the clock forever.
    return { kind: "unknown", reason: "a path is not a regular file, link or directory" };
  }
  const hash = createHash("sha256");
  // The executable bit is Git-visible on its own: `chmod +x` with no content change is a
  // change, and every other stat field (size, mtime, inode) is deliberately excluded because
  // it moves without the content moving.
  hash.update(`file:${(stat.mode & 0o111) !== 0 ? "x" : "-"}:`);
  try {
    await deps.hashFile(path, hash, FILE_READ_LIMIT);
  } catch (err) {
    return { kind: "unknown", reason: `a file could not be read (${readFailureClass(err)})` };
  }
  return { kind: "known", digest: hash.digest("hex") };
}

/**
 * One small, bounded git read.
 *
 * `exitFailure` distinguishes "git ran and said no" from "we never got an answer", which is
 * the difference between an unborn HEAD and a broken repository - see step 1 above. Every
 * other caller treats both as `unknown` and does not have to look.
 */
type CaptureFailure = { kind: "unknown"; reason: string; exitFailure: boolean };
type Captured = { kind: "text"; text: string } | CaptureFailure;
type CapturedBytes = { kind: "bytes"; bytes: Buffer } | CaptureFailure;

async function captureBytes(
  deps: WorktreeActivityDeps,
  cwd: string,
  args: string[],
): Promise<CapturedBytes> {
  const chunks: Buffer[] = [];
  const result = await deps.gitStream(cwd, args, (chunk) => chunks.push(chunk));
  const fail = (reason: string, exitFailure = false): CaptureFailure => ({
    kind: "unknown",
    reason: reason.slice(0, REASON_LIMIT),
    exitFailure,
  });
  if (result.overflowed) return fail(`git ${args[0]} exceeded the safe output bound`);
  if (result.died) return fail(`git ${args[0]} did not complete`);
  if (result.code !== 0) {
    return fail(`git ${args[0]} exit ${result.code}`, true);
  }
  return { kind: "bytes", bytes: Buffer.concat(chunks) };
}

/**
 * `captureBytes` for a command whose output is known to be ASCII - an object id, a ref name.
 *
 * Every command that can emit a FILENAME uses `captureBytes` directly.
 */
async function capture(
  deps: WorktreeActivityDeps,
  cwd: string,
  args: string[],
): Promise<Captured> {
  const result = await captureBytes(deps, cwd, args);
  if (result.kind !== "bytes") return result;
  return { kind: "text", text: result.bytes.toString("utf8") };
}

/**
 * ONE fingerprint for a whole task, across its primary and every attached repository.
 *
 * Combined in persisted repository-position order - `taskRepoRefs`' order - because the
 * approved policy gives a task ONE retention boundary: whichever tree moved most recently
 * protects the whole set. Position is included in the digest alongside the path so that
 * attaching a second repository is itself a change rather than a silent reshuffle.
 *
 * Any single tree reporting `unknown` makes the aggregate `unknown`. There is no partial
 * answer worth persisting: a digest over three of four checkouts is stable while the fourth
 * is being worked in.
 */
export async function taskActivityFingerprint(
  task: TaskRepoSource,
  deps: WorktreeActivityDeps = defaultWorktreeActivityDeps,
  /**
   * A checkout this returns a fingerprint for is read through it instead of Git's own probe;
   * null leaves it to the probe. Automatic retention uses it for checkouts Git no longer
   * recognizes, which have their own read-only fingerprint.
   */
  checkout?: (ref: TaskRepoRef & { worktreePath: string }) => Promise<ActivityFingerprint | null>,
): Promise<ActivityFingerprint> {
  const refs = taskRepoRefs(task).filter(
    (ref): ref is TaskRepoRef & { worktreePath: string } => ref.worktreePath !== null,
  );
  if (refs.length === 0) return unknown("task holds no worktree");
  const checkouts = new Map<string, string>();
  for (const ref of refs) {
    const one = (await checkout?.(ref)) ?? await worktreeActivityFingerprint(ref.worktreePath, deps);
    if (one.kind === "unknown") return one;
    checkouts.set(ref.worktreePath, one.digest);
  }
  return { kind: "known", digest: checkoutSetDigest(refs, checkouts)!, checkouts };
}

/** Project a previously observed set onto the checkouts a task still owns. */
export function checkoutSetDigest(refs: readonly TaskRepoRef[], checkouts: ReadonlyMap<string, string>): string | null {
  const hash = createHash("sha256");
  for (const ref of refs) {
    if (!ref.worktreePath) continue;
    const digest = checkouts.get(ref.worktreePath);
    if (!digest) return null;
    hash.update(`${ref.position}\0${ref.worktreePath}\0${digest}\0`);
  }
  return hash.digest("hex");
}
