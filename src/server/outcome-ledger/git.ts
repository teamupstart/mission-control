import { createHash } from "node:crypto";
import type { LessonChange } from "@shared/outcome-ledger.ts";
import { MEMORY_DIR, MEMORY_INDEX_PATH } from "@shared/memory.ts";
import { fetchOrigin } from "../git/remote-default.ts";
import { run } from "../util/exec.ts";
import type { ReportCommit } from "./store.ts";

// What a retro's memory commits changed, read by the daemon itself: the agent names only commit
// shas, never paths or hashes. Read-only git, in the reporting task's own checkouts; the daemon
// never commits. See `docs/outcome-ledger.md#retro-reports`.

/** A memory file larger than this is refused rather than hashed: a memory is a paragraph. */
export const LESSON_FILE_MAX_BYTES = 256 * 1024;

const GIT_TIMEOUT_MS = 15_000;

/** One checkout a reporting task works in, and the repository it belongs to. */
export interface MemoryCheckout {
  repoRoot: string;
  /** The directory git runs in: the task's worktree, or the repository itself. */
  path: string;
}

/** One memory file a report's commits changed, as git shows it at the last commit that touched it. */
export interface MemoryChange {
  repoRoot: string;
  path: string;
  change: LessonChange;
  contentSha256: string | null;
  commit: string;
  /** The file's front matter `approval:` value at `commit`, or null (always null for `removed`). */
  approval: string | null;
}

export type MemoryCommitRead =
  | { ok: true; commits: ReportCommit[]; lessons: MemoryChange[] }
  | { ok: false; error: string };

/**
 * Resolve each claimed sha in the first checkout where it is a commit reachable from `HEAD`, then
 * list what the commits changed under `.agents/memory/`, excluding the `MEMORY.md` index.
 *
 * - A rename is a removal plus an addition (`--no-renames`), so each path is its own lesson.
 * - Several commits touching one path in one repository make one lesson: `added` when the file
 *   did not exist before the first of them and does after the last, `removed` for the reverse,
 *   `updated` when it existed throughout; a file added and removed again is no lesson. Its commit
 *   is the last one that touched it, and its hash is of the bytes there.
 * - A file over `LESSON_FILE_MAX_BYTES`, an unknown or unreachable sha, a merge commit, two
 *   commits in one repository that are not on one line of history, and commits that change no
 *   memory file at all refuse the whole read.
 */
export async function readMemoryCommits(checkouts: readonly MemoryCheckout[], claims: readonly string[]): Promise<MemoryCommitRead> {
  const resolved: Array<ReportCommit & { checkout: MemoryCheckout }> = [];
  for (const claim of claims) {
    const found = await resolveReachable(checkouts, claim);
    if (!found.ok) return found;
    // A merge commit's own diff is empty to `diff-tree` and ambiguous against its parents; the
    // retro commits memory directly, so the commit that changed the files is the one to name.
    const parents = await parentCount(found.checkout.path, found.sha);
    if (parents === null) return { ok: false, error: `could not read commit ${claim}` };
    if (parents > 1) return { ok: false, error: `commit ${claim} is a merge commit; name the commit that changed the memory files` };
    if (!resolved.some((entry) => entry.repoRoot === found.checkout.repoRoot && entry.sha === found.sha)) {
      resolved.push({ repoRoot: found.checkout.repoRoot, sha: found.sha, checkout: found.checkout });
    }
  }

  const lessons: MemoryChange[] = [];
  for (const checkout of uniqueCheckouts(resolved.map((entry) => entry.checkout))) {
    const ordered = await ancestryOrder(checkout.path, resolved.filter((entry) => entry.checkout === checkout).map((entry) => entry.sha));
    if (!ordered.ok) return { ok: false, error: `${ordered.error} in ${checkout.repoRoot}` };
    const touched = new Map<string, { first: ChangeStatus; last: ChangeStatus; commit: string; blob: string }>();
    for (const sha of ordered.shas) {
      const changes = await memoryChanges(checkout.path, sha);
      if (!changes) return { ok: false, error: `could not list the changes of commit ${sha}` };
      for (const change of changes) {
        const seen = touched.get(change.path);
        touched.set(change.path, { first: seen?.first ?? change.status, last: change.status, commit: sha, blob: change.blob });
      }
    }
    for (const [path, entry] of [...touched].sort(([a], [b]) => a.localeCompare(b))) {
      const change = netChange(entry.first, entry.last);
      if (!change) continue;
      let contentSha256: string | null = null;
      let approval: string | null = null;
      if (change !== "removed") {
        const hashed = await hashBlob(checkout.path, entry.blob, path);
        if (!hashed.ok) return hashed;
        contentSha256 = hashed.sha256;
        approval = approvalKeyOf(hashed.bytes);
      }
      lessons.push({ repoRoot: checkout.repoRoot, path, change, contentSha256, commit: entry.commit, approval });
    }
  }

  if (lessons.length === 0) {
    return { ok: false, error: `the named commits change no memory file under ${MEMORY_DIR}/ (${MEMORY_INDEX_PATH} alone is not a lesson)` };
  }
  return { ok: true, commits: resolved.map(({ repoRoot, sha }) => ({ repoRoot, sha })), lessons };
}

async function resolveReachable(
  checkouts: readonly MemoryCheckout[],
  claim: string,
): Promise<{ ok: true; sha: string; checkout: MemoryCheckout } | { ok: false; error: string }> {
  let unreachable = false;
  for (const checkout of checkouts) {
    // `claim` is 7 to 40 hex characters (`ReportRetroOutcomeSchema`), so it cannot read as an option.
    const parsed = await git(checkout.path, ["rev-parse", "--verify", "--quiet", `${claim}^{commit}`]);
    const sha = parsed?.trim() ?? "";
    if (!/^[0-9a-f]{40}$/.test(sha)) continue;
    const reachable = await run("git", ["-C", checkout.path, "merge-base", "--is-ancestor", sha, "HEAD"], { timeoutMs: GIT_TIMEOUT_MS });
    if (reachable.code === 0) return { ok: true, sha, checkout };
    unreachable = true;
  }
  return {
    ok: false,
    error: unreachable
      ? `commit ${claim} is not reachable from HEAD in this task's checkouts`
      : `commit ${claim} is not a commit in this task's checkouts`,
  };
}

/**
 * Oldest first. The commits in one repository must form one line of history: each pair is
 * ancestor and descendant. Two siblings (say, both sides of a merge) have no order, so which one's
 * version of a file is "the last" would depend on the order the claims were listed in. That is
 * refused rather than guessed.
 */
async function ancestryOrder(path: string, shas: string[]): Promise<{ ok: true; shas: string[] } | { ok: false; error: string }> {
  if (shas.length < 2) return { ok: true, shas };
  const below = new Map(shas.map((sha) => [sha, 0]));
  for (let i = 0; i < shas.length; i += 1) {
    for (let j = i + 1; j < shas.length; j += 1) {
      const [a, b] = [shas[i]!, shas[j]!];
      const forward = await isAncestor(path, a, b);
      const backward = forward === false ? await isAncestor(path, b, a) : false;
      if (forward === null || backward === null) return { ok: false, error: "could not read the commit history" };
      if (forward) below.set(b, below.get(b)! + 1);
      else if (backward) below.set(a, below.get(a)! + 1);
      else return { ok: false, error: `commits ${a} and ${b} are on different lines of history; name commits from one branch` };
    }
  }
  return { ok: true, shas: [...shas].sort((a, b) => below.get(a)! - below.get(b)!) };
}

async function isAncestor(path: string, ancestor: string, descendant: string): Promise<boolean | null> {
  const result = await run("git", ["-C", path, "merge-base", "--is-ancestor", ancestor, descendant], { timeoutMs: GIT_TIMEOUT_MS });
  return result.code === 0 ? true : result.code === 1 ? false : null;
}

type ChangeStatus = "A" | "M" | "D";

/** Regular files only: a symlink or submodule under the memory directory is not a lesson. */
const REGULAR_FILE = /^100(644|755)$/;

/**
 * One commit's changes to memory files, judged by whether a regular file is there before and
 * after, not by git's status letter. A type change counts both ways: a regular file replaced by a
 * symlink is a removal, and a symlink replaced by a regular file is an addition. Only a
 * single-parent or root commit is diffed here; `readMemoryCommits` refuses a merge first.
 */
async function memoryChanges(path: string, sha: string): Promise<Array<{ path: string; status: ChangeStatus; blob: string }> | null> {
  const out = await git(path, ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-commit-id", "--root", sha, "--", `${MEMORY_DIR}/`]);
  if (out === null) return null;
  const fields = out.split("\0");
  const changes: Array<{ path: string; status: ChangeStatus; blob: string }> = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([A-Z])\d*$/.exec(fields[i]!);
    const file = fields[i + 1]!;
    if (!meta || !file.startsWith(`${MEMORY_DIR}/`) || file === MEMORY_INDEX_PATH) continue;
    const [, srcMode, dstMode, , dstBlob] = meta;
    // An absent side has mode 000000, which is not a regular file.
    const before = REGULAR_FILE.test(srcMode!);
    const after = REGULAR_FILE.test(dstMode!);
    if (before && after) changes.push({ path: file, status: "M", blob: dstBlob! });
    else if (after) changes.push({ path: file, status: "A", blob: dstBlob! });
    else if (before) changes.push({ path: file, status: "D", blob: "" });
  }
  return changes;
}

/** The commit's parent count: 0 for a root commit, 2 or more for a merge. Null when git cannot say. */
async function parentCount(path: string, sha: string): Promise<number | null> {
  const out = await git(path, ["rev-list", "--parents", "-n", "1", sha]);
  if (out === null) return null;
  return out.trim().split(/\s+/).length - 1;
}

function netChange(first: ChangeStatus, last: ChangeStatus): LessonChange | null {
  const before = first !== "A";
  const after = last !== "D";
  if (before && after) return "updated";
  if (!before && after) return "added";
  if (before && !after) return "removed";
  return null;
}

async function hashBlob(path: string, blob: string, file: string): Promise<{ ok: true; sha256: string; bytes: Buffer } | { ok: false; error: string }> {
  const size = Number((await git(path, ["cat-file", "-s", blob]))?.trim());
  if (!Number.isSafeInteger(size) || size < 0) return { ok: false, error: `could not read ${file}` };
  if (size > LESSON_FILE_MAX_BYTES) {
    return { ok: false, error: `${file} is ${size} bytes, larger than the ${LESSON_FILE_MAX_BYTES / 1024} KiB a memory file may be` };
  }
  // Latin-1 keeps every byte as one character, so the hash is of the file's exact bytes.
  const result = await run("git", ["-C", path, "cat-file", "blob", blob], {
    timeoutMs: GIT_TIMEOUT_MS,
    maxBuffer: LESSON_FILE_MAX_BYTES + 1,
    stdoutEncoding: "latin1",
  });
  if (result.code !== 0 || result.overflowed) return { ok: false, error: `could not read ${file}` };
  const bytes = Buffer.from(result.stdout, "latin1");
  if (bytes.length !== size) return { ok: false, error: `could not read ${file}` };
  return { ok: true, sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
}

/**
 * A memory file's `approval:` front matter value: the flat `key: value` lines between a first
 * line of `---` and the next `---` line (`skills/retro/SKILL.md` step 4). Surrounding quotes are
 * dropped. Null when the file has no front matter, no such key, or an empty value.
 */
export function approvalKeyOf(bytes: Buffer): string | null {
  const lines = bytes.toString("utf8").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") return null;
    const match = /^approval\s*:(.*)$/.exec(line);
    if (!match) continue;
    const value = match[1]!.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
    return value === "" ? null : value;
  }
  return null;
}

/** What a lesson's path holds at a carrying pull request's merge commit. */
export type LessonAtMerge =
  | { kind: "file"; sha256: string }
  | { kind: "absent" }
  | { kind: "too-large"; size: number }
  /** The merge commit is not in the repository, even after fetching `origin`. */
  | { kind: "no-commit" }
  /** Git could not answer; try again later. */
  | { kind: "error"; error: string };

/**
 * Read `path` at the merge commit `sha` in the repository at `repoRoot`, fetching `origin` first
 * only when the commit is not there yet. Reading the file, rather than asking whether the lesson
 * commit is an ancestor of the merge, is what makes squash and rebase merges work: both rewrite
 * the commit, and neither changes the file. Read-only apart from the fetch.
 */
export async function readLessonAtMerge(repoRoot: string, sha: string, path: string): Promise<LessonAtMerge> {
  if (!/^[0-9a-f]{40}$/.test(sha)) return { kind: "no-commit" };
  if (!(await hasCommit(repoRoot, sha))) {
    const fetched = await fetchOrigin(repoRoot);
    if (!fetched.ok && fetched.outcomeUnknown) return { kind: "error", error: fetched.reason };
    if (!(await hasCommit(repoRoot, sha))) return { kind: "no-commit" };
  }
  // `ls-tree` names the entry or prints nothing; only a regular file is a lesson.
  const listed = await git(repoRoot, ["ls-tree", "-z", sha, "--", path]);
  if (listed === null) return { kind: "error", error: `could not list ${path} at ${sha}` };
  const entry = /^(\d{6}) (\w+) ([0-9a-f]{40})\t/.exec(listed);
  if (!entry || !REGULAR_FILE.test(entry[1]!) || entry[2] !== "blob") return { kind: "absent" };
  const size = Number((await git(repoRoot, ["cat-file", "-s", entry[3]!]))?.trim());
  if (!Number.isSafeInteger(size) || size < 0) return { kind: "error", error: `could not read ${path} at ${sha}` };
  if (size > LESSON_FILE_MAX_BYTES) return { kind: "too-large", size };
  const hashed = await hashBlob(repoRoot, entry[3]!, path);
  return hashed.ok ? { kind: "file", sha256: hashed.sha256 } : { kind: "error", error: hashed.error };
}

async function hasCommit(repoRoot: string, sha: string): Promise<boolean> {
  const result = await run("git", ["-C", repoRoot, "cat-file", "-e", `${sha}^{commit}`], { timeoutMs: GIT_TIMEOUT_MS });
  return result.code === 0;
}

async function git(path: string, args: string[]): Promise<string | null> {
  const result = await run("git", ["-C", path, ...args], { timeoutMs: GIT_TIMEOUT_MS });
  return result.code === 0 && !result.overflowed ? result.stdout : null;
}

function uniqueCheckouts(checkouts: MemoryCheckout[]): MemoryCheckout[] {
  return [...new Set(checkouts)];
}
