import type { Task } from "@shared/types.ts";
import { mergeBaseWithSource } from "../diff.ts";
import { isWorkingTreeDirty } from "../git/working-tree.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { hasSavedPlan } from "../plans/store.ts";
import { run } from "../util/exec.ts";
import { checkoutsOf, type Checkout } from "./checkouts.ts";

// Whether a session that went quiet has made anything to review. A session that only answered a
// question hasn't, and no judge is asked about it.

export interface WorkInput {
  cwd: string;
  task: Task | null;
  sessionId: string;
  /** Something was attached with `submit_work`. */
  evidence: boolean;
}
export type HasWork = (input: WorkInput) => Promise<boolean>;

/** Changed files, committed or not, in any repository of the task; evidence; or a saved plan. */
export const hasWork: HasWork = async ({ cwd, task, sessionId, evidence }) => {
  if (evidence || hasSavedPlan(task?.id ?? null, sessionId)) return true;
  for (const checkout of await checkoutsOf(cwd, task)) if (await hasChanges(checkout, task)) return true;
  return false;
};

/** Whether this checkout holds anything its base doesn't have, committed or not. */
export async function hasChanges(checkout: Checkout, task: Task | null): Promise<boolean> {
  if (await isWorkingTreeDirty(checkout.root)) return true;
  const head = await headOf(checkout.root);
  if (!head) return false;
  const parent = checkout.slot === "repo-01" ? task?.stackBaseBranch : null;
  const base = (parent && await gitLine(checkout.root, ["merge-base", head, `refs/remotes/origin/${parent}`]))
    || await mergeBaseWithSource(checkout.root, head).then((source) => (source.ok ? source.base : null));
  // Without a branch to compare with, a copy counts every file as new.
  return base !== head;
}

export const headOf = (cwd: string): Promise<string | null> => gitLine(cwd, ["rev-parse", "--verify", "HEAD"]);
/** The branch a checkout is on now, or null when it is on none. */
export const branchOf = (cwd: string): Promise<string | null> => gitLine(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]);

/** What Git answers in one line, or null when it has no answer. */
export async function gitLine(cwd: string, args: string[]): Promise<string | null> {
  const result = await run("git", ["-C", cwd, ...args], { timeoutMs: 15_000, env: isolatedGitEnvironment() });
  return result.code === 0 && !result.outcomeUnknown ? result.stdout.trim() || null : null;
}
