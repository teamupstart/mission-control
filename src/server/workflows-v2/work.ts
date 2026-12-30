import type { Task } from "@shared/types.ts";
import { mergeBaseWithSource } from "../diff.ts";
import { isWorkingTreeDirty } from "../git/working-tree.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { hasSavedPlan } from "../plans/store.ts";
import { run } from "../util/exec.ts";
import { checkoutsOf } from "./checkouts.ts";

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
  for (const checkout of await checkoutsOf(cwd, task)) {
    if (await isWorkingTreeDirty(checkout.root)) return true;
    const head = await revision(checkout.root, ["rev-parse", "--verify", "HEAD"]);
    if (!head) continue;
    const parent = checkout.slot === "repo-01" ? task?.stackBaseBranch : null;
    const base = (parent && await revision(checkout.root, ["merge-base", head, `refs/remotes/origin/${parent}`]))
      || await mergeBaseWithSource(checkout.root, head).then((source) => (source.ok ? source.base : null));
    // Without a branch to compare with, a copy counts every file as new.
    if (base !== head) return true;
  }
  return false;
};

async function revision(cwd: string, args: string[]): Promise<string | null> {
  const result = await run("git", ["-C", cwd, ...args], { timeoutMs: 15_000, env: isolatedGitEnvironment() });
  return result.code === 0 && !result.outcomeUnknown ? result.stdout.trim() || null : null;
}
