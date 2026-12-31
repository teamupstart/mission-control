import { realpathSync } from "node:fs";
import { basename, isAbsolute, relative } from "node:path";
import { taskRepoRefs, type TaskRepoRef } from "@shared/task-repos.ts";
import type { Task } from "@shared/types.ts";
import { repoRootOf } from "../diff.ts";
import { resolveRepoPath } from "../repos.ts";
import type { RoundContext } from "./members/member.ts";
import type { CopyRepo } from "./store.ts";

/** One repository of the bound work, as the session has it checked out. */
export interface Checkout {
  /** `repo-01` is the session's own, `repo-02` and up are the ones its task attaches. */
  slot: string;
  name: string;
  root: string;
}

const slotOf = (ref: TaskRepoRef): string => `repo-${String(ref.position + 1).padStart(2, "0")}`;

/** The repository a slot stands for, or null when the task has none there. */
export function repoRootOfSlot(task: Task | null, slot: string): string | null {
  return (task ? taskRepoRefs(task) : []).find((ref) => slotOf(ref) === slot)?.repoRoot ?? null;
}

/** The slot of one of the task's repositories, or null when it isn't one of them. */
export function slotOfRepoRoot(task: Task | null, repoRoot: string): string | null {
  const ref = (task ? taskRepoRefs(task) : []).find((item) => item.repoRoot === repoRoot);
  return ref ? slotOf(ref) : null;
}

/**
 * Every checkout a round copies. The session's own folder comes first. It is asked for again each
 * round, because a session can move, and a repository can be attached later.
 */
export async function checkoutsOf(cwd: string, task: Task | null): Promise<Checkout[]> {
  const main = await repoRootOf(cwd);
  if (!main) throw new Error(`${cwd} isn't in a Git repository`);
  const out: Checkout[] = [{ slot: "repo-01", name: basename(task?.repoRoot || main), root: main }];
  for (const ref of attached(task)) {
    if (ref.worktreePath) out.push({ slot: slotOf(ref), name: basename(ref.repoRoot), root: ref.worktreePath });
  }
  return out;
}

const attached = (task: Task | null): TaskRepoRef[] => (task ? taskRepoRefs(task) : []).filter((ref) => ref.role !== "primary");

/** Where a Command runs, and the repository your trust and your Commands are set for. */
export interface CommandCheckout {
  copy: CopyRepo;
  /** The session's folder in it, which decides which of the repository's Commands applies. */
  cwd: string;
  /** The main checkout. Null when Git couldn't say. */
  repoRoot: string | null;
}

/**
 * The checkouts a Command of this round runs in: every changed one. One that couldn't be read
 * counts as changed, and a round in which nothing changed uses the session's own.
 */
export async function commandCheckoutsOf(round: RoundContext): Promise<CommandCheckout[]> {
  const repos = round.round.copies.at(-1)?.repos ?? [];
  const changed = repos.filter((repo) => repo.files.length > 0 || !repo.commit);
  const out: CommandCheckout[] = [];
  for (const copy of changed.length > 0 ? changed : repos.slice(0, 1)) {
    const ref = attached(round.task).find((item) => slotOf(item) === copy.slot);
    const own = round.session?.cwd ?? round.binding.sessionCwd;
    const known = ref ? ref.repoRoot : round.session?.repoRoot ?? round.task?.repoRoot;
    out.push({
      copy,
      cwd: !ref && inside(own, copy.root) ? own : copy.root,
      repoRoot: known || (await resolveRepoPath(copy.root))?.repoRoot || null,
    });
  }
  return out;
}

function inside(path: string, root: string): boolean {
  try {
    const from = relative(realpathSync(root), realpathSync(path));
    return from !== ".." && !from.startsWith("../") && !isAbsolute(from);
  } catch {
    return false;
  }
}
