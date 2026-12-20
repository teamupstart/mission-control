import { run } from "../util/exec.ts";
import { readUnpushedCommits } from "./unpushed.ts";
import { isolatedGitEnvironment } from "./worktree-tree.ts";

function readGit(root: string, args: string[]) {
  const env = isolatedGitEnvironment({ GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" });
  return run("git", ["-C", root, ...args], { timeoutMs: 15_000, env });
}

export async function isWorkingTreeDirty(root: string): Promise<boolean> {
  const status = await readGit(root, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"]);
  if (status.outcomeUnknown || status.code !== 0) throw new Error("The checkout's staged, unstaged and untracked status could not be read.");
  return !!status.stdout.trim();
}

/** Local observations only. A newly created task branch often has no upstream until its first push. */
export async function checkoutPublishable(root: string | null): Promise<boolean | null> {
  if (!root) return null;
  const dirty = await isWorkingTreeDirty(root).catch(() => null);
  if (dirty) return true;
  const commits = await readUnpushedCommits(root);
  if (commits.state === "ahead") return true;
  if (commits.state === "pushed") return dirty;
  if (commits.why === "no_upstream") {
    const refs = await readGit(root, ["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes"]);
    if (refs.code !== 0 || refs.outcomeUnknown || !refs.stdout.trim()) return null;
    const local = await readGit(root, ["rev-list", "-1", "HEAD", "--not", "--remotes"]);
    if (local.code === 0 && !local.outcomeUnknown) return local.stdout.trim() ? true : dirty;
  }
  return null;
}
