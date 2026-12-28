import { run } from "../util/exec.ts";
import { FULL_SHA } from "../workflows/commit-id.ts";
import { isolatedGitEnvironment } from "./worktree-tree.ts";

const GIT_TIMEOUT_MS = 30_000;
const MAX_NAMES = 9;

/** How much of a task id its branch name carries. */
export function taskShortId(taskId: string): string {
  return taskId.slice(0, 6);
}

const PREFIX = "harness/";

/** Whether Mission Control named this branch, for any task. */
export function isStartingBranchName(branch: string): boolean {
  return branch.startsWith(PREFIX);
}

/** The branch a task starts on, the same name in every repository it attaches. */
export function taskBranchName(slug: string, shortId: string): string {
  return `${PREFIX}${slug}-${shortId}`;
}

/**
 * Whether `branch` is one Mission Control created for this task to start on.
 *
 * Read from the name rather than from the task row: a task handed to a running agent owns no
 * checkout record, and a title edited after the start changes the slug but not the id.
 */
export function isTaskStartingBranch(branch: string | null, taskId: string): branch is string {
  if (!branch || !isStartingBranchName(branch)) return false;
  const id = `-${taskShortId(taskId)}`;
  const at = branch.lastIndexOf(id);
  return at > 0 && /^(?:-[2-9])?$/.test(branch.slice(at + id.length));
}

/**
 * Put a detached checkout on its task's own branch, at the commit it already stands on.
 *
 * A name already taken, by an earlier attempt whose commits were kept, gets a numbered one. Null
 * means the checkout is still detached: work can be reviewed and published from there, so a
 * failure here is logged and never costs the task its launch.
 *
 * Hooks are off because nothing is being checked out, and a repository's own `post-checkout`
 * could change the tree the caller has just verified.
 */
export async function startTaskBranch(checkout: string, slug: string, shortId: string): Promise<string | null> {
  const opts = { env: isolatedGitEnvironment(), timeoutMs: GIT_TIMEOUT_MS };
  const base = taskBranchName(slug, shortId);
  let failure = "every name for it is taken";
  for (let n = 1; n <= MAX_NAMES; n++) {
    const branch = n === 1 ? base : `${base}-${n}`;
    const created = await run("git", ["-C", checkout, "-c", "core.hooksPath=/dev/null",
      "switch", "--quiet", "--no-track", "-c", branch], opts);
    if (created.code === 0) return branch;
    // A killed command may still have moved HEAD, so ask Git rather than assume either way.
    const head = await run("git", ["-C", checkout, "symbolic-ref", "--quiet", "--short", "HEAD"], opts);
    if (head.code === 0 && head.stdout.trim() === branch) return branch;
    failure = created.stderr.trim() || `exit ${created.code}`;
    const taken = await run("git", ["-C", checkout, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], opts);
    if (taken.code !== 0) break;
  }
  console.warn(`[mission-control] could not start ${checkout} on branch ${base}: ${failure} - it stays detached`);
  return null;
}

/**
 * Delete a task's starting branch if nothing was ever committed to it.
 *
 * Only this exact direct ref, only while it still names the provisioning base, and only if Git
 * lists no checkout using it. A branch holding commits is somebody's work and is left alone.
 */
export async function deleteUnusedTaskBranch(repoRoot: string, branch: string, baseSha: string | null): Promise<void> {
  if (!isStartingBranchName(branch) || !baseSha || !FULL_SHA.test(baseSha)) return;
  const ref = `refs/heads/${branch}`;
  const opts = { env: isolatedGitEnvironment(), timeoutMs: GIT_TIMEOUT_MS };
  const observed = await run("git", ["-C", repoRoot, "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(symref)%00%(worktreepath)", ref], opts);
  if (observed.code !== 0 || observed.outcomeUnknown || observed.overflowed || observed.stderr ||
      observed.stdout !== `${ref}\0${baseSha}\0\0\n`) return;
  // Compare under Git's ref lock: a tip observed above is not authority to delete a
  // commit which arrived after that observation. Never follow a substituted symref.
  // As with `git branch -D`, the worktree check is a snapshot, not a checkout lock.
  const deleted = await run("git", ["-C", repoRoot, "update-ref", "--no-deref", "-d", ref, baseSha], opts);
  if (deleted.code !== 0 || deleted.outcomeUnknown || deleted.overflowed) {
    console.warn(`[dispatch] could not delete unused task branch ${branch}: ${deleted.stderr.trim() || `exit ${deleted.code}`}`);
  }
}
