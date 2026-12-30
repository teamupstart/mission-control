import type { Task } from "@shared/types.ts";
import { isWorkingTreeDirty } from "../git/working-tree.ts";
import { checkoutsOf } from "./checkouts.ts";
import type { CopyRepo } from "./store.ts";
import { branchOf, gitLine } from "./work.ts";

// What a finished run leaves in its checkouts: commits the judges never saw, commits that weren't
// pushed and files left uncommitted. It is written on the run and holds nothing up (plan 3.9).

export type Leftovers = (input: { cwd: string; task: Task | null; copies: readonly CopyRepo[] }) => Promise<string[]>;

export const leftovers: Leftovers = async ({ cwd, task, copies }) => {
  const notes: string[] = [];
  for (const { slot, name, root } of await checkoutsOf(cwd, task)) {
    const copy = copies.find((repo) => repo.slot === slot && repo.commit);
    const later = copy ? await commitsAfter(root, copy) : 0;
    if (later > 0) notes.push(`${name}: ${commits(later)} came after the last review and ${later === 1 ? "wasn't" : "weren't"} judged.`);
    const unpushed = await commitsNotPushed(root);
    if (unpushed > 0) notes.push(`${name}: ${commits(unpushed)} ${unpushed === 1 ? "isn't" : "aren't"} pushed.`);
    if (await isWorkingTreeDirty(root)) notes.push(`${name}: some files aren't committed.`);
  }
  return notes;
};

const commits = (count: number): string => (count === 1 ? "one commit" : `${count} commits`);
const count = async (root: string, range: string): Promise<number> => Number(await gitLine(root, ["rev-list", "--count", range]) ?? 0);

/** Committing what the judges read adds a commit and nothing new, so files are compared first. */
async function commitsAfter(root: string, copy: Pick<CopyRepo, "commit">): Promise<number> {
  const head = await gitLine(root, ["rev-parse", "--verify", "-q", `${copy.commit}^`]);
  if (!head) return 0;
  const files = async (from: string): Promise<string[]> => (await gitLine(root, ["diff", "--name-only", from, "HEAD"]))?.split("\n") ?? [];
  const committed = new Set(await files(head));
  // A file that only differs because it wasn't committed was judged, and is noted below.
  return (await files(copy.commit)).some((file) => committed.has(file)) ? count(root, `${head}..HEAD`) : 0;
}

/** Against the branch it was pushed to, or against everything the remote has when it never was. */
async function commitsNotPushed(root: string): Promise<number> {
  if (!await gitLine(root, ["remote"])) return 0;
  const branch = await branchOf(root);
  const pushed = branch && await gitLine(root, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${branch}`]);
  if (pushed) return count(root, `${pushed}..HEAD`);
  return Number(await gitLine(root, ["rev-list", "--count", "HEAD", "--not", "--remotes"]) ?? 0);
}
