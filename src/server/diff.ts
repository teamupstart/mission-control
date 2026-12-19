import { isUtf8 } from "node:buffer";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { run, runUnanswered } from "./util/exec.ts";
import { isolatedGitEnvironment } from "./git/worktree-tree.ts";
import { readPatchPrefix, streamGit } from "./git/patch-prefix.ts";
import { clipUtf8Bytes, decodeUtf8Whole, utf8Bytes } from "./util/utf8.ts";
import type { SessionDiff } from "@shared/types.ts";

// Computes a session's changes against its source branch (typically main) by
// shelling out to git in the session's worktree. "All changes" means everything
// since the branch diverged: commits on top of the merge-base, plus staged,
// unstaged, and untracked worktree edits - so you see the work done in that
// checkout without the mainline's own newer commits bleeding in. Read-only.

/**
 * Cap on the returned patch text; the numeric stats stay complete past this. Applied in
 * BYTES via `clipUtf8Bytes` - `patch.slice` counted UTF-16 code units, so a patch of CJK or
 * box-drawing content ran to 3x this before being handed to the UI. See `util/utf8.ts`.
 */
const MAX_PATCH_BYTES = 1_200_000;
/** Don't generate new-file diffs for an unbounded pile of untracked files. */
const MAX_UNTRACKED = 100;
/** Per-name byte ceiling, with headroom over filesystem path limits on macOS and Linux. */
const MAX_UNTRACKED_PATH_BYTES = 64 * 1024;
/** Bound subprocess pressure while avoiding one round trip per new file. */
const UNTRACKED_CONCURRENCY = 8;
/** git's empty tree, so a root commit (no parent) still diffs as "all added". */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function git(cwd: string, args: string[]): ReturnType<typeof run> {
  return run("git", ["-C", cwd, ...args], { timeoutMs: 15000 });
}

/**
 * The diff of ONE commit - what that commit alone changed, `<sha>^..<sha>`.
 *
 * Deliberately not a mode of `computeSessionDiff`: that one diffs from
 * `merge-base(HEAD, ref)`, so handing it a sha answers with everything *since*
 * that commit, which for a fix log would silently show the wrong (much larger)
 * diff under the right label. A root commit has no `^`, so it diffs against the
 * empty tree and reads as all-added rather than erroring.
 */
export async function computeCommitDiff(cwd: string | null, sha: string): Promise<SessionDiff> {
  const base0: SessionDiff = {
    ok: false, error: null, base: null, baseSha: null, headSha: null, repoRoot: null, branch: null,
    filesChanged: 0, insertions: 0, deletions: 0, patch: "", truncated: false,
  };
  if (!cwd) return { ...base0, error: "session has no working directory" };

  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) return { ...base0, error: "not a git repository" };
  // Paths in the patch are toplevel-relative, so the viewer needs the root they
  // hang off - same contract computeSessionDiff makes.
  const repoRoot = top.stdout.trim() || null;

  // Resolve and type-check in one step: `^{commit}` fails for a tag/tree/missing
  // object, so a caller can't get a confusing empty diff out of a valid-looking ref.
  const resolved = await git(cwd, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
  if (resolved.code !== 0 || !resolved.stdout.trim()) {
    return { ...base0, error: `commit ${sha} is not reachable (rebased, amended, or garbage-collected?)` };
  }
  const full = resolved.stdout.trim();
  const headSha = full.slice(0, 12);

  const branchRes = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchRes.code === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;

  const parentRes = await git(cwd, ["rev-parse", "--verify", "--quiet", `${full}^`]);
  const parent = parentRes.code === 0 && parentRes.stdout.trim() ? parentRes.stdout.trim() : EMPTY_TREE;

  const baseSha = parent === EMPTY_TREE ? null : parent.slice(0, 12);
  const failed = (error: string): SessionDiff => ({
    ...base0, branch, headSha, repoRoot, baseSha, error,
  });

  // Both exit codes are checked, for the reason computeSessionDiff spells out at
  // length below: `run` reports a timeout or a crash as a plain non-zero exit with
  // whatever stdout was flushed, so an unchecked failure returns `ok: true` with
  // no files and an empty patch. That is exactly what an empty fix commit looks
  // like - a real, tested state the viewer renders as "No changes in this commit."
  // So a diff we couldn't read would claim the fix changed nothing.
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  const numstat = await git(cwd, ["diff", "--numstat", parent, full]);
  if (numstat.code !== 0) return failed("could not read the diff stats");
  for (const line of numstat.stdout.split("\n")) {
    const m = line.match(/^(\d+|-)\t(\d+|-)\t/);
    if (!m) continue;
    filesChanged++;
    if (m[1] !== "-") insertions += Number(m[1]);
    if (m[2] !== "-") deletions += Number(m[2]);
  }

  const patchRes = await git(cwd, ["diff", parent, full]);
  if (patchRes.code !== 0) return failed("could not read the diff");
  let patch = patchRes.stdout;
  let truncated = false;
  if (utf8Bytes(patch) > MAX_PATCH_BYTES) {
    patch = clipUtf8Bytes(patch, MAX_PATCH_BYTES);
    truncated = true;
  }

  return {
    ok: true, error: null,
    // `base` is a branch name ("main"), and a commit isn't diffed against one -
    // it's diffed against its parent, which is what `baseSha` is for. Putting the
    // parent's sha in `base` reads as a branch to every consumer of the field.
    base: null,
    baseSha,
    headSha, branch, repoRoot, filesChanged, insertions, deletions, patch, truncated,
  };
}

/**
 * The ref to diff against: the upstream default branch (origin's HEAD, else a
 * remote-tracking origin/main|master), falling back to a local main|master. The
 * remote-tracking ref is preferred so the diff reflects what this branch changed
 * against the *current* mainline, not a possibly-stale local branch.
 */
export async function sourceRef(cwd: string): Promise<string | null> {
  return (await sourceRefAnswer(cwd)).ref;
}

/** The refs `sourceRef` tries after origin's HEAD, in order. */
const SOURCE_REF_CANDIDATES = ["origin/main", "origin/master", "main", "master"] as const;
/** The same candidates as full ref names, so a tag or other ref of the same short name cannot shadow one. */
const QUALIFIED_SOURCE_REFS: Record<(typeof SOURCE_REF_CANDIDATES)[number], string> = {
  "origin/main": "refs/remotes/origin/main",
  "origin/master": "refs/remotes/origin/master",
  main: "refs/heads/main",
  master: "refs/heads/master",
};

/**
 * `sourceRef`'s answer, and whether Git settled every question that answer rests on. `complete`
 * is false when origin's HEAD, or a candidate ahead of the one chosen, did not come back as
 * plainly absent: it never answered (killed, timed out, stopped or not started), or it failed for
 * another reason, such as a malformed or broken ref. The ref may then not be the one `sourceRef`
 * would choose, and a null ref does not prove there is none. `ref` is chosen exactly as
 * `sourceRef` chooses it.
 *
 * With `qualified`, every lookup names the full ref (`refs/heads/main`, not `main`), and
 * `fullRef` is what to resolve: a short name resolves a tag before a branch, so a tag `main` would
 * otherwise stand in for the branch. `ref` stays the short name for display.
 */
export async function sourceRefAnswer(
  cwd: string,
  options: { signal?: AbortSignal; run?: typeof run; qualified?: boolean } = {},
): Promise<{ ref: string | null; fullRef: string | null; complete: boolean }> {
  const ask = (args: string[]) =>
    (options.run ?? run)("git", ["-C", cwd, ...args], { timeoutMs: 15000, ...(options.signal ? { signal: options.signal } : {}) });
  const qualified = options.qualified === true;
  // `-q`: a ref that is missing or not symbolic exits 1 quietly, so 128 is left meaning a failure.
  const head = await ask(["symbolic-ref", "-q", ...(qualified ? [] : ["--short"]), "refs/remotes/origin/HEAD"]);
  const target = head.stdout.trim();
  if (head.code === 0 && target) {
    // e.g. "origin/main", or with `qualified` "refs/remotes/origin/main"
    return { ref: qualified ? target.replace(/^refs\/(?:remotes|heads)\//, "") : target, fullRef: target, complete: true };
  }
  const results = await Promise.all(SOURCE_REF_CANDIDATES.map((ref) =>
    ask(["rev-parse", "--verify", "--quiet", qualified ? QUALIFIED_SOURCE_REFS[ref] : ref])));
  const index = results.findIndex((result) => result.code === 0 && result.stdout.trim());
  const asked = index < 0 ? results : results.slice(0, index);
  const complete = refAbsent(head) && asked.every(refAbsent);
  const ref = index < 0 ? null : SOURCE_REF_CANDIDATES[index]!;
  return { ref, fullRef: ref === null ? null : qualified ? QUALIFIED_SOURCE_REFS[ref] : ref, complete };
}

/**
 * A lookup that proves its ref is not there: answered, exit 1, nothing on stderr. Both
 * `symbolic-ref -q` and `rev-parse --verify --quiet` exit 1 silently for a missing ref; a broken
 * one also exits 1 from `rev-parse` but warns ("ignoring broken ref"), and a malformed origin HEAD
 * exits 128 from `symbolic-ref`. Neither of those proves absence.
 */
function refAbsent(result: Awaited<ReturnType<typeof run>>): boolean {
  return !runUnanswered(result) && result.code === 1 && !result.stderr.trim();
}

/**
 * Diff an immutable Pipeline attempt commit against a source ref resolved for this request.
 * The head is always the stored object id. No working-tree or moving-branch fallback exists.
 */
export async function computePinnedRefDiff(
  repoRoot: string,
  headCommit: string,
  branch: string | null,
): Promise<SessionDiff> {
  const base0: SessionDiff = {
    ok: false,
    error: null,
    base: null,
    baseSha: null,
    headSha: null,
    repoRoot,
    branch,
    filesChanged: 0,
    insertions: 0,
    deletions: 0,
    patch: "",
    truncated: false,
  };
  const head = await git(repoRoot, ["rev-parse", "--verify", "--quiet", `${headCommit}^{commit}`]);
  if (head.code !== 0 || !/^[0-9a-f]{40,64}$/i.test(head.stdout.trim())) {
    return { ...base0, error: "the pinned Pipeline evidence commit is unavailable" };
  }
  const headFull = head.stdout.trim();
  if (headFull.toLowerCase() !== headCommit.toLowerCase()) {
    return { ...base0, error: "the pinned Pipeline evidence commit is ambiguous" };
  }
  const source = await sourceRef(repoRoot);
  if (!source) return { ...base0, headSha: headFull.slice(0, 12), error: "no source branch is available" };
  const sourceResolved = await git(repoRoot, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${source}^{commit}`,
  ]);
  if (sourceResolved.code !== 0 || !sourceResolved.stdout.trim()) {
    return { ...base0, headSha: headFull.slice(0, 12), error: "the source branch is unavailable" };
  }
  const sourceFull = sourceResolved.stdout.trim();
  const mergeBase = await git(repoRoot, ["merge-base", headFull, sourceFull]);
  if (mergeBase.code !== 0 || !mergeBase.stdout.trim()) {
    return {
      ...base0,
      headSha: headFull.slice(0, 12),
      error: "the pinned Pipeline evidence has no shared history with the source branch",
    };
  }
  const baseFull = mergeBase.stdout.trim();
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  const numstat = await git(repoRoot, ["diff", "--numstat", baseFull, headFull]);
  if (numstat.code !== 0) return { ...base0, error: "could not read the pinned diff stats" };
  for (const line of numstat.stdout.split("\n")) {
    const match = line.match(/^(\d+|-)\t(\d+|-)\t/);
    if (!match) continue;
    filesChanged += 1;
    if (match[1] !== "-") insertions += Number(match[1]);
    if (match[2] !== "-") deletions += Number(match[2]);
  }
  const patchResult = await git(repoRoot, ["diff", baseFull, headFull]);
  if (patchResult.code !== 0) return { ...base0, error: "could not read the pinned diff" };
  let patch = patchResult.stdout;
  let truncated = false;
  if (utf8Bytes(patch) > MAX_PATCH_BYTES) {
    patch = clipUtf8Bytes(patch, MAX_PATCH_BYTES);
    truncated = true;
  }
  return {
    ok: true,
    error: null,
    base: source.replace(/^origin\//, ""),
    baseSha: baseFull.slice(0, 12),
    headSha: headFull.slice(0, 12),
    repoRoot,
    branch,
    filesChanged,
    insertions,
    deletions,
    patch,
    truncated,
  };
}

/** Every repo-relative path a checkout changed since its source branch, or why not. */
export type ChangedPathsResult =
  | { ok: true; repoRoot: string; paths: string[] }
  | { ok: false; reason: string };

/**
 * The PATHS a checkout changed since its source branch - the same question
 * `computeSessionDiff` answers, without building the patch to answer it.
 *
 * Same base selection, deliberately: `merge-base(HEAD, sourceRef)` so the mainline's own
 * newer commits stay out, the same fall back to `HEAD` for a branch with no shared history,
 * and untracked files counted as changes too. What differs is only the cost and the honesty
 * of the answer. `computeSessionDiff` renders every untracked file through its own
 * `--no-index` diff and then clips the result at 1.2 MB, so a caller that wanted file names
 * pays for a patch it throws away and gets a `truncated` flag that means "this list is not
 * the whole list". Two `git` calls produce the complete list at any size, which is what a
 * caller deciding WHICH FILES TO ARCHIVE needs: a partial list there is not a smaller
 * archive, it is a plan that silently went missing.
 *
 * Deletions are excluded (`--diff-filter=d`), matching `changedPaths`, which reads new-side
 * paths off `+++` and so drops a file the diff only removed. A path that no longer exists
 * cannot be captured and must not be reported as though it could.
 *
 * Fails CLOSED. Every exit code is checked, because `run` reports a timeout as a plain
 * non-zero exit with whatever stdout was flushed - so an unchecked failure would answer
 * "this checkout changed nothing", which is indistinguishable from a real empty result and
 * is the one answer a caller must never act on.
 */
export async function changedPathsSince(cwd: string | null): Promise<ChangedPathsResult> {
  if (!cwd) return { ok: false, reason: "there is no working directory to read" };
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || !top.stdout.trim()) return { ok: false, reason: "not a git repository" };
  const repoRoot = top.stdout.trim();

  const ref = await sourceRef(cwd);
  let diffBase = "HEAD";
  if (ref) {
    const mb = await git(cwd, ["merge-base", "HEAD", ref]);
    const merged = mb.code === 0 ? mb.stdout.trim() : "";
    if (merged) diffBase = merged;
  }

  const paths = new Set<string>();
  // An unborn HEAD has nothing tracked to diff against and `git diff HEAD` says so. Confirmed
  // positively through `symbolic-ref`, exactly as `computeSessionDiff` does it: inferring it
  // from a failed `rev-parse` would let a timing-out call skip the tracked half and answer
  // with the untracked one alone, which is the fail-open this function exists to avoid.
  const headRes = await git(cwd, ["rev-parse", "--short", "HEAD"]);
  const unborn =
    !(headRes.code === 0 && headRes.stdout.trim()) && (await git(cwd, ["symbolic-ref", "-q", "HEAD"])).code === 0;
  if (!unborn) {
    const tracked = await git(cwd, ["diff", "--name-only", "--diff-filter=d", diffBase]);
    if (tracked.code !== 0) return { ok: false, reason: "could not read the changed paths" };
    for (const line of tracked.stdout.split("\n")) {
      const path = line.trim();
      if (path) paths.add(path);
    }
  }

  // Run from the TOPLEVEL: `ls-files --others` emits paths relative to where it runs and
  // lists only what sits beneath it, while `git diff` above ignores cwd and reports against
  // the toplevel. Both halves have to share one path base or a session cwd'd in a
  // subdirectory mixes two of them into one list.
  const untracked = await git(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
  if (untracked.code !== 0) return { ok: false, reason: "could not enumerate untracked files" };
  for (const line of untracked.stdout.split("\n")) {
    const path = line.trim();
    if (path) paths.add(path);
  }

  return { ok: true, repoRoot, paths: [...paths].sort() };
}

/**
 * The merge base of `headSha` with the source ref `changedPathsSince` uses (origin's default
 * branch). The same base, so a question about "what this change touched" agrees with the diff
 * the session shows.
 *
 * Fails closed: no source ref, no shared history or a git failure is an error, never an answer
 * that something did or did not change.
 */
export async function mergeBaseWithSource(
  cwd: string,
  headSha: string,
): Promise<{ ok: true; base: string } | { ok: false; reason: string }> {
  const ref = await sourceRef(cwd);
  if (!ref) return { ok: false, reason: "no source branch is available" };
  const mb = await git(cwd, ["merge-base", headSha, ref]);
  const merged = mb.code === 0 ? mb.stdout.trim() : "";
  return merged
    ? { ok: true, base: merged }
    : { ok: false, reason: `${headSha.slice(0, 12)} has no merge base with ${ref}` };
}

/** Git quotes embedded newlines in plain numstat. Only the two counts before the
 * second tab matter, so carry just their prefix across chunks, even for long paths. */
async function trackedTotals(cwd: string, base: string) {
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  let prefix = "";
  const code = await streamGit(cwd, ["diff", "--numstat", base], (chunk) => {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      // Two 64-bit decimal counts and their tabs fit in 42 ASCII bytes.
      prefix += chunk.toString("latin1", offset, Math.min(end, offset + 42 - prefix.length));
      if (newline < 0) break;
      const counts = /^(\d+|-)\t(\d+|-)\t/.exec(prefix);
      if (counts) {
        filesChanged++;
        if (counts[1] !== "-") insertions += Number(counts[1]);
        if (counts[2] !== "-") deletions += Number(counts[2]);
      }
      prefix = "";
      offset = newline + 1;
    }
  });
  return code === 0 ? { filesChanged, insertions, deletions } : null;
}

/** Collect included paths in order. Omitted names need only a final NUL and successful ls-files exit. */
async function untrackedPaths(cwd: string) {
  const paths: string[] = [];
  const pending = Buffer.allocUnsafe(MAX_UNTRACKED_PATH_BYTES);
  let used = 0;
  let omitted = false;
  let endsAtBoundary = true;
  const code = await streamGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], (chunk) => {
    endsAtBoundary = chunk[chunk.length - 1] === 0;
    let offset = 0;
    while (offset < chunk.length) {
      if (paths.length === MAX_UNTRACKED) {
        omitted = true;
        break;
      }
      const nul = chunk.indexOf(0, offset);
      const end = nul < 0 ? chunk.length : nul;
      if (end - offset > pending.length - used) return false;
      used += chunk.copy(pending, used, offset, end);
      if (nul < 0) break;
      const name = pending.subarray(0, used);
      // Git's next argv must identify the same file, even when a literal U+FFFD name exists.
      if (!isUtf8(name)) return false;
      paths.push(name.toString("utf8"));
      used = 0;
      offset = nul + 1;
    }
  });
  return code === 0 && endsAtBoundary ? { paths, omitted } : null;
}

/** Read one untracked file, including its full line count when only a prefix fits. */
async function readUntracked(cwd: string, path: string, limit: number) {
  const args = ["--no-index", "--no-ext-diff", "--no-color", "--output-indicator-new=+", "--", "/dev/null", path];
  let atLineStart = true;
  let inHunk = false;
  let added = 0;
  // Count unified hunk additions as Git writes them, even after the prefix fills.
  // Only inspect the first byte of each line, carrying its boundary across pipe reads.
  const result = await readPatchPrefix(cwd, args, limit, (chunk) => {
    let offset = 0;
    while (offset < chunk.length) {
      if (atLineStart) {
        const first = chunk[offset];
        if (first === 0x40) inHunk = true; // @@ hunk header
        else if (first === 0x64) inHunk = false; // diff --git
        else if (inHunk && first === 0x2b) added++;
      }
      const end = chunk.indexOf(0x0a, offset);
      atLineStart = end >= 0;
      if (!atLineStart) break;
      offset = end + 1;
    }
  });
  if (result.code === null) return null;
  return { ...result, hasOutput: result.prefix.length > 0 || result.truncated, added };
}

/**
 * The git toplevel containing `cwd`, or null when it isn't a repo.
 *
 * Resolved here rather than accepted from the caller: this is what the standards
 * reader treats as the root it may read files under, so it has to come from git, not
 * from a request.
 */
export async function repoRootOf(cwd: string | null): Promise<string | null> {
  if (!cwd) return null;
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  return top.code === 0 && top.stdout.trim() ? top.stdout.trim() : null;
}

/**
 * Compute the diff of `cwd`'s worktree/branch against its source branch. Falls
 * back to a working-tree-vs-HEAD diff when there's no *auto-detected* source
 * branch or no shared history (a brand-new branch), so you always see uncommitted
 * work. An explicitly requested `source` gets no such fallback: see below.
 */
export async function computeSessionDiff(cwd: string | null, source?: string): Promise<SessionDiff> {
  const base0: SessionDiff = {
    ok: false, error: null, base: null, baseSha: null, headSha: null, repoRoot: null,
    branch: null, filesChanged: 0, insertions: 0, deletions: 0, patch: "", truncated: false,
  };
  if (!cwd) return { ...base0, error: "session has no working directory" };

  const [top, branchRes, headRes, ref] = await Promise.all([
    git(cwd, ["rev-parse", "--show-toplevel"]),
    git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    git(cwd, ["rev-parse", "--short", "HEAD"]),
    source ? Promise.resolve(source) : sourceRef(cwd),
  ]);
  if (top.code !== 0) return { ...base0, error: "not a git repository" };
  // Reported, not discarded: `patch`'s paths are relative to the toplevel, so a
  // caller resolving them against the session's cwd would be wrong for any session
  // that isn't sitting at the repo root - the ordinary case in a monorepo.
  const repoRoot = top.stdout.trim() || null;

  const branch = branchRes.code === 0 && branchRes.stdout.trim() ? branchRes.stdout.trim() : null;
  const headSha = headRes.code === 0 && headRes.stdout.trim() ? headRes.stdout.trim() : null;

  const base = ref ? ref.replace(/^origin\//, "") : null; // display name (strip remote prefix)
  // Diff from the merge-base so the mainline's own newer commits don't appear -
  // only what this branch/worktree changed since it diverged.
  let diffBase = "HEAD";
  let baseSha: string | null = null;
  if (ref) {
    const [mb, wanted] = await Promise.all([
      git(cwd, ["merge-base", "HEAD", ref]),
      source ? git(cwd, ["rev-parse", "--verify", "--quiet", `${source}^{commit}`]) : null,
    ]);
    const merged = mb.code === 0 ? mb.stdout.trim() : "";
    // An EXPLICIT base must be an ancestor of HEAD, not merely share one with it.
    //
    // merge-base exits non-zero only when there is no common ancestor at all - the
    // garbage-collected case. After a rebase or an amend the old commit is still
    // alive in the reflog, so merge-base SUCCEEDS and quietly returns an older
    // ancestor, and the diff then spans from there: item 2's diff picks up item 1's
    // committed work, which `diffMayIncludeOtherWork` provably cannot catch (it
    // compares recorded base shas, and these differ). So resolve what was asked for
    // and require the two to be the same commit.
    //
    // Auto-detected refs get no such check, by design: `merge-base(HEAD, origin/main)`
    // is SUPPOSED to be an ancestor of both and equal to neither. Their fall back to
    // HEAD (a brand-new branch with no shared history) is deliberate and stays.
    const ok = source ? Boolean(merged) && merged === wanted?.stdout.trim() : Boolean(merged);
    if (ok) {
      diffBase = merged;
      baseSha = diffBase.slice(0, 12);
    } else if (source) {
      // Falling back to HEAD is right for an *auto-detected* ref but wrong for one
      // the caller explicitly asked for: a caller naming a base wants the diff since
      // THAT commit, and silently answering with a working-tree-vs-HEAD diff instead
      // hides the committed work it asked about. That reads as "nothing was done"
      // rather than "the base is gone" - so fail closed and say which sha we
      // couldn't resolve. Reachability, not `ok`, is the signal callers need here.
      return {
        ...base0,
        branch,
        headSha,
        repoRoot,
        error: `base commit ${source} is not reachable (rebased, amended, or garbage-collected?)`,
      };
    }
  }

  // Tracked changes: numstat for accurate stats alongside the patch itself.
  //
  // Both exit codes are checked, unlike the `--no-index` call below (whose exit 1
  // just means "these files differ"). These two are the calls that PRODUCE the
  // answer, and `run` reports a timeout or a crash as `code: 1` with whatever stdout
  // was flushed - so an unchecked failure returns `ok: true` with an empty patch,
  // which every reader renders as "no changes were made". The verifier then invents
  // gaps for work that may well be done and they get typed back into a live agent:
  // fail-open, in the one place the evidence-first design exists to be fail-closed.
  let filesChanged = 0;
  let insertions = 0;
  let deletions = 0;
  const prefixes: Buffer[] = [];
  let remaining = MAX_PATCH_BYTES;
  let truncated = false;
  // An UNBORN HEAD - a brand-new or orphan branch with no commit yet - has nothing
  // tracked to diff against, and `git diff HEAD` fails saying so. That is an empty
  // tracked half, not a broken command, so it is skipped rather than failed: the
  // untracked scan below is the whole answer there.
  //
  // Confirmed POSITIVELY rather than inferred from the failed `rev-parse` above,
  // because `run` reports a timeout as the same plain non-zero exit as any other
  // failure (see util/exec.ts). "HEAD didn't resolve" alone would therefore let a
  // timing-out rev-parse skip the tracked diff and answer "no changes were made" -
  // reintroducing, on a quieter path, the exact fail-open the exit checks below
  // exist to close. A branch that exists while HEAD resolves to nothing IS what
  // unborn means, and a timeout fails `symbolic-ref` too, so it falls through to the
  // diff and fails closed there.
  const unborn =
    headSha === null && (await git(cwd, ["symbolic-ref", "-q", "HEAD"])).code === 0;
  const untrackedCwd = repoRoot ?? cwd;
  const [totals, patchRes, untrackedRes] = await Promise.all([
    unborn ? null : trackedTotals(cwd, diffBase),
    unborn ? null : readPatchPrefix(cwd, [diffBase], remaining),
    untrackedPaths(untrackedCwd),
  ]);
  if (!unborn) {
    if (!totals) {
      return { ...base0, branch, headSha, repoRoot, base: base ?? null, baseSha, error: "could not read the diff stats" };
    }
    ({ filesChanged, insertions, deletions } = totals);
    if (!patchRes || patchRes.code !== 0) {
      return { ...base0, branch, headSha, repoRoot, base: base ?? null, baseSha, error: "could not read the diff" };
    }
    prefixes.push(patchRes.prefix);
    remaining -= patchRes.prefix.length;
    truncated = patchRes.truncated;
  }

  // Untracked files are worktree changes too - render them as new files. `--no-index`
  // is read-only (exit 1 just signals "differs"), so it never touches the index.
  //
  // Run from the TOPLEVEL, not from `cwd`. `ls-files --others` emits paths relative
  // to where it runs and lists only what sits beneath it, while `git diff` above
  // ignores cwd entirely and reports the whole repo against the toplevel - so
  // running these here mixed two path bases into one patch and scoped the untracked
  // half to a subtree. Both halves toplevel-relative is what `repoRoot` promises
  // callers (see SessionDiff), and it's what lets the standards reader resolve these
  // paths at all: for a session cwd'd in a monorepo package, `src/x.ts` resolved
  // against the toplevel is a directory that doesn't exist, so that package's own
  // CLAUDE.md never loaded.
  if (!untrackedRes) {
    return {
      ...base0,
      branch,
      headSha,
      repoRoot,
      base: base ?? null,
      baseSha,
      error: "could not enumerate untracked files",
    };
  }
  // Batch read-only commands, then consume in Git's original order. Completion order
  // must not change file navigation, truncation, or which failed path we report.
  const included = untrackedRes.paths;
  for (let offset = 0; offset < included.length; offset += UNTRACKED_CONCURRENCY) {
    const paths = included.slice(offset, offset + UNTRACKED_CONCURRENCY);
    const results = await Promise.all(paths.map((path) =>
      readUntracked(untrackedCwd, path, remaining)));
    for (const [index, d] of results.entries()) {
      const path = paths[index]!;
      if (!d) {
        return {
          ...base0,
          branch,
          headSha,
          repoRoot,
          base: base ?? null,
          baseSha,
          error: `could not read untracked file ${path}`,
        };
      }
      if (!d.hasOutput) continue;
      const take = Math.min(remaining, d.prefix.length);
      if (take > 0) prefixes.push(d.prefix.subarray(0, take));
      remaining -= take;
      truncated ||= d.truncated || take < d.prefix.length;
      filesChanged++;
      insertions += d.added;
    }
  }

  truncated ||= untrackedRes.omitted;
  const bytes = Buffer.concat(prefixes);
  const text = remaining === 0 && truncated ? decodeUtf8Whole(bytes) : bytes.toString("utf8");
  // Malformed input can expand to three-byte replacement characters when decoded.
  const patch = utf8Bytes(text) > MAX_PATCH_BYTES ? clipUtf8Bytes(text, MAX_PATCH_BYTES) : text;
  truncated ||= patch.length < text.length;

  return {
    ok: true, error: null, base: base ?? null, baseSha, headSha, repoRoot, branch,
    filesChanged, insertions, deletions, patch, truncated,
  };
}

/** Where a stacked child's review diff is read from, every location explicit. */
export interface StackedDiffInput {
  /** The task's main checkout. Every git command runs here (`-C`), never in the child. */
  repoRoot: string;
  /** The child's checkout, named as `--work-tree` so its files can be read. */
  worktree: string;
  /** The child's HEAD, read from `git worktree list` at the repository root. */
  head: string;
  /** Its branch, or null when detached. Display only. */
  branch: string | null;
  /** Where the child diverged from its verified parent tip, computed at the repository root. */
  mergeBase: string;
  /** The base's display name, e.g. the parent's branch. */
  label: string;
}

/**
 * The review diff of a STACKED child, read without running git inside its worktree.
 *
 * The same content `computeSessionDiff` captures - committed work, tracked edits and
 * untracked files that are not ignored, against the merge base with the parent - but every
 * command runs from the repository root, with the child's checkout named explicitly through
 * `--git-dir` and `--work-tree`, and every commit is an explicit id. Working-tree content is
 * staged into a TEMPORARY index backed by a TEMPORARY object directory (the repository's
 * store as an alternate), the same isolation `captureWorktreeTree` uses, so the child's own
 * index and the shared object store are never written. The diff itself is between two
 * object ids: the merge base and the captured tree.
 *
 * Fails with a named error rather than falling back, like an explicit base does there.
 */
export async function computeStackedDiff(input: StackedDiffInput): Promise<SessionDiff> {
  const shortHead = input.head.slice(0, 12);
  const base0: SessionDiff = {
    ok: false, error: null, base: input.label, baseSha: input.mergeBase.slice(0, 12), headSha: shortHead,
    repoRoot: input.worktree, branch: input.branch, filesChanged: 0, insertions: 0, deletions: 0,
    patch: "", truncated: false,
  };
  const gitDir = stackedGitDir(input.worktree);
  if (!gitDir) return { ...base0, error: `${input.worktree} is not a git checkout` };
  const objects = await run("git", ["-C", input.repoRoot, "rev-parse", "--path-format=absolute", "--git-path", "objects"], {
    timeoutMs: 15000,
  });
  const objectStore = objects.code === 0 ? objects.stdout.trim() : "";
  if (!objectStore) return { ...base0, error: "could not locate the repository's object store" };
  const scratch = mkdtempSync(join(tmpdir(), "mission-stacked-diff-"));
  try {
    const temporaryObjects = join(scratch, "objects");
    mkdirSync(temporaryObjects);
    const env = isolatedGitEnvironment({
      GIT_INDEX_FILE: join(scratch, "index"),
      GIT_OBJECT_DIRECTORY: temporaryObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objectStore,
    });
    const atRoot = (args: string[]) => run(
      "git",
      ["-C", input.repoRoot, `--git-dir=${gitDir}`, `--work-tree=${input.worktree}`, ...args],
      { timeoutMs: 15000, env },
    );
    if ((await atRoot(["read-tree", input.head])).code !== 0) return { ...base0, error: "could not read the child's head" };
    if ((await atRoot(["add", "-A"])).code !== 0) return { ...base0, error: "could not stage the child's working tree" };
    const written = await atRoot(["write-tree"]);
    const tree = written.stdout.trim();
    if (written.code !== 0 || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(tree)) {
      return { ...base0, error: "could not capture the child's working tree" };
    }
    const [numstat, patchRes] = await Promise.all([
      atRoot(["diff", "--numstat", input.mergeBase, tree]),
      atRoot(["diff", input.mergeBase, tree]),
    ]);
    if (numstat.code !== 0) return { ...base0, error: "could not read the diff stats" };
    if (patchRes.code !== 0) return { ...base0, error: "could not read the diff" };
    let filesChanged = 0;
    let insertions = 0;
    let deletions = 0;
    for (const line of numstat.stdout.split("\n")) {
      const m = line.match(/^(\d+|-)\t(\d+|-)\t/);
      if (!m) continue;
      filesChanged++;
      if (m[1] !== "-") insertions += Number(m[1]);
      if (m[2] !== "-") deletions += Number(m[2]);
    }
    let patch = patchRes.stdout;
    let truncated = false;
    if (utf8Bytes(patch) > MAX_PATCH_BYTES) {
      patch = clipUtf8Bytes(patch, MAX_PATCH_BYTES);
      truncated = true;
    }
    return { ...base0, ok: true, filesChanged, insertions, deletions, patch, truncated };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A checkout's git directory, read from the filesystem rather than by asking git inside it:
 * a linked worktree's `.git` is a `gitdir: <path>` file, a main checkout's is the directory.
 */
function stackedGitDir(worktree: string): string | null {
  const dotGit = join(worktree, ".git");
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const line = readFileSync(dotGit, "utf8").split("\n")[0] ?? "";
    if (!line.startsWith("gitdir:")) return null;
    const path = line.slice("gitdir:".length).trim();
    return isAbsolute(path) ? path : resolve(worktree, path);
  } catch {
    return null;
  }
}
