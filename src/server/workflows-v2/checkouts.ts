import { basename } from "node:path";
import { taskRepoRefs } from "@shared/task-repos.ts";
import type { Task } from "@shared/types.ts";
import { repoRootOf } from "../diff.ts";

/** One repository of the bound work, as the session has it checked out. */
export interface Checkout {
  /** `repo-01` is the session's own, `repo-02` and up are the ones its task attaches. */
  slot: string;
  name: string;
  root: string;
}

/**
 * Every checkout a round copies. The session's own folder comes first. It is asked for again each
 * round, because a session can move, and a repository can be attached later.
 */
export async function checkoutsOf(cwd: string, task: Task | null): Promise<Checkout[]> {
  const main = await repoRootOf(cwd);
  if (!main) throw new Error(`${cwd} isn't in a Git repository`);
  const out: Checkout[] = [{ slot: "repo-01", name: basename(task?.repoRoot || main), root: main }];
  for (const ref of task ? taskRepoRefs(task) : []) {
    if (ref.role === "primary" || !ref.worktreePath) continue;
    out.push({
      slot: `repo-${String(ref.position + 1).padStart(2, "0")}`,
      name: basename(ref.repoRoot),
      root: ref.worktreePath,
    });
  }
  return out;
}
