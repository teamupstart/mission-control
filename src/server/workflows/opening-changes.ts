import type { OpeningChanges } from "@shared/pull-request-writing.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { run, runUnanswered } from "../util/exec.ts";
import { FULL_SHA } from "./commit-id.ts";

async function git(cwd: string, ...args: string[]) {
  const result = await run("git", ["--no-replace-objects", ...args], {
    cwd, timeoutMs: 10_000, maxBuffer: 4 * 1024 * 1024,
    env: isolatedGitEnvironment({ GIT_NO_LAZY_FETCH: "1", GIT_GRAFT_FILE: "/dev/null" }),
  });
  return runUnanswered(result) ? null : result;
}

// GitHub's tip can be newer than the last fetch. For the notice only, use the
// last fetched main in that case, or the local branch in a checkout without it.
// Pick one history up front so a negative ancestry result stays authoritative.
async function localMainTip(cwd: string, githubTip: string) {
  for (const ref of [githubTip, "refs/remotes/origin/main", "refs/heads/main"]) {
    const tip = await git(cwd, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
    if (tip?.code === 0 && FULL_SHA.test(tip.stdout.trim())) return tip.stdout.trim();
  }
}

/** Describe the latest merge of main on the publishing branch, even with edits on either side. */
async function describeOpeningMerge(cwd: string, reviewed: string, opening: string, main: string) {
  const merges = await git(cwd, "log", "--no-show-signature", "--format=%P", "--first-parent", "--merges",
    "--ancestry-path", `${reviewed}..${opening}`, "--");
  if (merges?.code !== 0 || !merges.stdout) return;
  const tip = await localMainTip(cwd, main);
  if (!tip) return;
  // Both branches can merge the same side commit. Only main's first parents
  // identify main tips that were not already part of the reviewed history.
  const history = await git(cwd, "rev-list", "--first-parent", `${reviewed}..${tip}`, "--");
  if (history?.code !== 0) return;
  const mainTips = new Set(history.stdout.split("\n"));
  for (const row of merges.stdout.split("\n")) {
    const [first, second, extra] = row.split(" ");
    if (!first || !second || extra || !FULL_SHA.test(first) || !FULL_SHA.test(second)) continue;
    if (mainTips.has(second)) return describeMerge(cwd, first, second);
  }
}

async function describeMerge(cwd: string, first: string, second: string) {
  const replay = await git(cwd, "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", first, second);
  if (!replay || (replay.code !== 0 && replay.code !== 1)) return;
  const [tree, ...paths] = replay.stdout.split("\0");
  if (!tree || !FULL_SHA.test(tree)) return;
  const conflicts = new Set(paths.filter(Boolean));
  if ((replay.code === 1) !== (conflicts.size > 0)) return;
  const diff = await git(cwd, "diff-tree", "-r", "--no-renames", "--name-only", "-z", first, tree);
  if (diff?.code !== 0) return;
  const changedFiles = diff.stdout.split("\0").filter(path => path && !conflicts.has(path)).length;
  return { changedFiles, conflicts: conflicts.size };
}

/**
 * Find the reviewed work in the opening commit's history. A clean review pins the
 * actual commit. For an uncommitted review, the publisher creates a sibling of the
 * private snapshot, with the same tree and sole parent. Never compare to live HEAD.
 */
export async function proveReviewedCommit(cwd: string, capturedHead: string | null, reviewedTree: string,
  opening: string, openingTree: string): Promise<string | null> {
  if (!capturedHead || ![capturedHead, reviewedTree, opening, openingTree].every(oid => FULL_SHA.test(oid))) return null;
  if (opening === capturedHead) return openingTree === reviewedTree ? capturedHead : null;
  const log = ["log", "--no-show-signature", "--format=%H %T %P"];
  const commits = await git(cwd, ...log, "--no-walk=unsorted", opening, capturedHead, "--");
  if (commits?.code !== 0) return null;
  const [tip, base] = commits.stdout.trim().split("\n");
  const [oid, tree] = tip?.split(" ") ?? [];
  const [head, headTree] = base?.split(" ") ?? [];
  if (oid !== opening || tree !== openingTree || head !== capturedHead || !headTree) return null;

  if (headTree === reviewedTree) {
    return (await git(cwd, "merge-base", "--is-ancestor", capturedHead, opening))?.code === 0 ? capturedHead : null;
  }
  const history = await git(cwd, ...log, "--ancestry-path", `${capturedHead}..${opening}`, "--");
  if (history?.code !== 0) return null;
  for (const line of history.stdout.split("\n")) {
    const [candidate, candidateTree, parent, otherParent] = line.trim().split(" ");
    if (candidate && FULL_SHA.test(candidate) && candidateTree === reviewedTree && parent === capturedHead && !otherParent) {
      return candidate;
    }
  }
  return null;
}

export async function openingChanges(cwd: string, reviewedCommitOid: string, opening: string, openingTree: string,
  main: string | null): Promise<OpeningChanges> {
  // Merge analysis only adds detail to the notice. Failure cannot veto a proven opening.
  const mainMerge = main && FULL_SHA.test(main)
    ? await describeOpeningMerge(cwd, reviewedCommitOid, opening, main).catch(() => undefined) : undefined;
  return { reviewedCommitOid, openingTreeOid: openingTree, ...(mainMerge && { mainMerge }) };
}
