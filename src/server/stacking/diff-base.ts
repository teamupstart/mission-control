import { realpathSync } from "node:fs";
import type { Session, Task } from "@shared/types.ts";
import { expectedStackBase, parentMergedOffDefault, STACK_DEPTH_LIMITS } from "@shared/stacking.ts";
import { getInspectorPrForTarget, latestStackedPr } from "../db.ts";
import { parsePrUrl, type PrRefs } from "../inspector/github.ts";
import type { GitHubTransient } from "../github/quota.ts";
import { run } from "../util/exec.ts";
import { FULL_SHA } from "../workflows/commit-id.ts";
import { defaultStackGitHub, prInRepositories, type StackGitHub } from "./github.ts";

/** The verified base a stacked task's review diff is taken against. */
export interface StackDiffBase {
  /** The branch, as GitHub names it (no `origin/` prefix). */
  branch: string;
  /** Its tip, fetched at the repository root and checked against `ls-remote`. */
  sha: string;
  /**
   * Where the child's work diverged from that tip: the merge base of the child checkout's
   * HEAD and `sha`, computed at the repository root from explicit commit ids. The review diff
   * is taken from here, the way GitHub diffs a pull request against its base.
   */
  mergeBase: string;
  /** The task's main checkout, where every git question about the stack is asked. */
  repoRoot: string;
  /** The child checkout's HEAD and branch, read from `git worktree list` at the root. */
  head: string;
  headBranch: string | null;
}

/** What this needs from the Registry. */
export interface StackDiffRegistry {
  taskForSession(sessionId: string, cwd: string | null): Task | undefined;
  workEpisodeForSession(sessionId: string): { episodeId: string } | null;
}

/** A refresh that could not be made. The diff fails with this rather than using a stale ref. */
export class StackDiffBaseError extends Error {
  constructor(message: string, readonly transient?: GitHubTransient) { super(message); }
}

/** One git command, always `-C <repository root>`. Injectable so a test can see every call. */
export type RepoGit = (repoRoot: string, args: readonly string[]) => Promise<{ ok: boolean; stdout: string }>;

const defaultRepoGit: RepoGit = async (repoRoot, args) => {
  const result = await run("git", ["-C", repoRoot, ...args], { timeoutMs: 15_000 });
  return { ok: result.code === 0 && !result.outcomeUnknown && !result.overflowed, stdout: result.stdout };
};

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * The HEAD commit of one linked worktree, read from the REPOSITORY ROOT.
 *
 * `git worktree list --porcelain` reports every worktree's HEAD from the main checkout's own
 * administrative files, so the daemon learns where the child is without running git inside
 * the child's checkout - the boundary stacking keeps (see `docs/plans/pr-stacking/plan.md`,
 * non-goals). Null when the checkout is not one of this repository's worktrees.
 */
async function worktreeHead(
  repoRoot: string,
  checkout: string,
  git: RepoGit,
): Promise<{ head: string; branch: string | null } | null> {
  const listed = await git(repoRoot, ["worktree", "list", "--porcelain"]);
  if (!listed.ok) return null;
  const wanted = canonical(checkout);
  // Porcelain output is one blank-line-separated record per worktree.
  for (const record of listed.stdout.split("\n\n")) {
    const lines = record.split("\n");
    const path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length).trim();
    if (!path || canonical(path) !== wanted) continue;
    const head = lines.find((line) => line.startsWith("HEAD "))?.slice("HEAD ".length).trim() ?? "";
    const branch = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length).trim() ?? null;
    return FULL_SHA.test(head) ? { head, branch: branch?.replace(/^refs\/heads\//, "") ?? null } : null;
  }
  return null;
}

/**
 * Evidence only. A squash can remove every earlier merge from the default branch's
 * history. Prove each merge against the next PR's head, then start the next comparison
 * from that PR's own merge commit. Never infer a link from a branch name or a cached verdict.
 */
async function carriedReviewBase(
  root: string, parentTaskId: string, url: string, current: PrRefs, github: StackGitHub,
): Promise<{ branch: string; sha: string }> {
  const fail = (reason: string, transient?: GitHubTransient): never => {
    throw new StackDiffBaseError(`stacked base could not be refreshed: ${url}: ${reason}`, transient);
  };
  // Local git config only. An absent or mismatched identity cannot be retried as a GitHub outage.
  const primary = await github.primaryRepository(root);
  const pr = parsePrUrl(url);
  if (!primary || !pr || !prInRepositories(url, [primary])) return fail("cannot verify the stack's primary repository");
  let currentNumber = pr.number;
  const repository = `${primary.owner}/${primary.repo}`.toLowerCase();
  const seen = new Set<number>();
  const prove = async (merge: string, head: string) => {
    const result = await github.isAncestor(root, primary.owner, primary.repo, merge, head);
    if (!result.ok || result.value !== true) fail(result.error ?? `cannot confirm ${merge} in ${head}`, result.transient);
  };
  while (true) {
    seen.add(currentNumber);
    const merge = current.mergeCommitSha;
    if (!merge || !FULL_SHA.test(merge) || !current.baseRefName || current.mergedAt == null || !Number.isFinite(current.mergedAt)) {
      return fail("missing merge commit, base or merge time");
    }
    if (current.baseRefName === current.defaultBranch) {
      const sha = current.defaultBranchSha;
      if (!sha || !FULL_SHA.test(sha)) return fail("missing default branch tip");
      await prove(merge, sha);
      return { branch: current.defaultBranch, sha };
    }

    const stack = getInspectorPrForTarget(repository, currentNumber)?.stack;
    const target = stack && parsePrUrl(stack.parentPrUrl);
    if (!stack || !target || (seen.size === 1 && stack.taskId !== parentTaskId) || !prInRepositories(stack.parentPrUrl, [primary])) {
      return fail("missing or mismatched stack lineage");
    }
    if (seen.has(target.number) || seen.size >= STACK_DEPTH_LIMITS.max) return fail("cyclic or overlong stack");
    const next = await github.prRefs(root, stack.parentPrUrl);
    if (!next.ok || !next.value) return fail(next.error ?? `cannot read ${stack.parentPrUrl}`, next.transient);
    const carrier = next.value;
    if (carrier.headRepository?.toLowerCase() !== repository || carrier.headRefName !== current.baseRefName
        || carrier.defaultBranch !== current.defaultBranch || !FULL_SHA.test(carrier.headSha)) {
      return fail(`cannot verify the receiving branch of ${stack.parentPrUrl}`);
    }
    if (carrier.state !== "OPEN" && (carrier.state !== "MERGED" || carrier.mergedAt == null
        || current.mergedAt > carrier.mergedAt)) {
      return fail(`${stack.parentPrUrl} was closed or its merge order is unconfirmed`);
    }
    await prove(merge, carrier.headSha);
    if (carrier.state === "OPEN") return { branch: carrier.headRefName, sha: carrier.headSha };
    current = carrier;
    currentNumber = target.number;
    url = stack.parentPrUrl;
  }
}

/**
 * The base a stacked task's review diff must use, refreshed and verified, or null for a task
 * that was not cut on a parent (whose diff keeps the default-branch rule).
 *
 * The base is the adopted pull request's CURRENT base, read from GitHub for this review, when
 * one exists - the branch the pull request will actually be reviewed and merged against - and
 * the expected base from the parent's current state before a pull request exists. A merged
 * (into default) or closed parent selects the default branch. A merge into another stack
 * branch needs a proven path to a live base, even if that branch has since disappeared.
 * The base keeps moving while the child is reviewed, so it is fetched at the repository root on
 * every call and its tip checked against what origin advertises.
 *
 * Every git command here runs at the repository root with explicit commit ids: the fetch
 * writes only `refs/remotes/origin/<branch>`, the child's HEAD comes from `worktree list`,
 * and the merge base is computed from the two ids. Nothing runs inside the child's worktree.
 *
 * Primary repository only: a run reviewing one of the task's secondary repositories is never
 * stacked. Throws `StackDiffBaseError` when the refresh, the head read or the merge base
 * fails.
 */
export async function resolveStackDiffBase(
  registry: StackDiffRegistry,
  session: Pick<Session, "id" | "cwd">,
  repoRoot: string | null,
  github: StackGitHub = defaultStackGitHub,
  checkout: string | null = session.cwd,
  git: RepoGit = defaultRepoGit,
): Promise<StackDiffBase | null> {
  const task = registry.taskForSession(session.id, session.cwd);
  if (!task?.stackParentTaskId || !task.stackBaseBranch) return null;
  if (repoRoot && repoRoot !== task.repoRoot) return null;
  const parsed = task.stackPrUrl ? parsePrUrl(task.stackPrUrl) : null;
  const episode = registry.workEpisodeForSession(session.id)?.episodeId ?? null;
  const row = parsed ? latestStackedPr(task.id, parsed.owner, parsed.repo, episode) : null;
  // The pull request's base AS IT STANDS NOW, read from GitHub for this review. The ledger's
  // `base_ref_name` is only what the last Inspector poll saw, and a child adopted moments ago
  // has none yet: falling back to the dispatch-time branch then would judge the diff against a
  // base the pull request may never have had, or no longer has.
  let branch: string;
  let defaultBranch: string | null;
  let provenTip: string | null = null;
  if (row) {
    const current = await github.prRefs(task.repoRoot, row.url);
    if (!current.ok || !current.value?.baseRefName) {
      throw new StackDiffBaseError(
        `stacked base could not be refreshed: could not read the current base of ${row.url}: ${current.error ?? "GitHub reported none"}`, current.transient,
      );
    }
    branch = current.value.baseRefName;
    defaultBranch = current.value.defaultBranch || null;
  } else if (!task.stackPrUrl) {
    // A branch-only stack has no PR state to consult yet. Preserve its recorded base,
    // subject to the same fresh remote verification below as every other selected branch.
    branch = task.stackBaseBranch;
    defaultBranch = null;
  } else {
    // Read fresh parent facts even before the dependency watcher catches up. A carried
    // merge can establish a comparison without authorizing a PR base correction.
    const parent = await github.prRefs(task.repoRoot, task.stackPrUrl);
    const refs = parent.ok ? parent.value : null;
    if (refs && parentMergedOffDefault(refs)) {
      const carried = await carriedReviewBase(task.repoRoot, task.stackParentTaskId, task.stackPrUrl, refs, github);
      branch = carried.branch;
      provenTip = carried.sha;
      // A missing open carrier does not establish that its work reached default.
      defaultBranch = null;
    } else {
      defaultBranch = refs?.defaultBranch || null;
      const expected = refs && expectedStackBase(refs, defaultBranch);
      if (!expected || (refs?.state === "MERGED" && !refs.baseRefName)) {
        throw new StackDiffBaseError(
          `stacked base could not be refreshed: could not resolve the base from parent ${task.stackPrUrl}: ${parent.error ?? "GitHub reported no parent state or base"}`, parent.transient,
        );
      }
      branch = expected;
    }
  }
  let tip = await github.branchSha(task.repoRoot, branch);
  // A positively absent base cannot be refreshed by resubmission. Recover against the
  // current default, but still require its verified tip. Other fetch failures stay errors.
  if (!tip.ok && tip.code === "branch_missing" && defaultBranch && branch !== defaultBranch) {
    branch = defaultBranch;
    tip = await github.branchSha(task.repoRoot, branch);
  }
  if (!tip.ok) {
    throw new StackDiffBaseError(`stacked base could not be refreshed: ${branch}: ${tip.reason}`, tip.transient);
  }
  if (provenTip && tip.value !== provenTip) {
    throw new StackDiffBaseError(`stacked base could not be refreshed: ${branch} differs from the verified GitHub tip`);
  }
  const child = checkout ? await worktreeHead(task.repoRoot, checkout, git) : null;
  if (!child) {
    throw new StackDiffBaseError(`stacked base could not be refreshed: ${checkout ?? "the checkout"} is not a worktree of ${task.repoRoot}`);
  }
  const mergeBase = await git(task.repoRoot, ["merge-base", "--all", child.head, tip.value]);
  const base = mergeBase.stdout.trim();
  if (!mergeBase.ok || !FULL_SHA.test(base)) {
    throw new StackDiffBaseError(`stacked base could not be refreshed: ${branch} (${tip.value.slice(0, 12)}) has no unique merge base with ${child.head.slice(0, 12)}`);
  }
  return { branch, sha: tip.value, mergeBase: base, repoRoot: task.repoRoot, head: child.head, headBranch: child.branch };
}
