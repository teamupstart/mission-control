import { createHash, type Hash } from "node:crypto";
import { lstat, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { run } from "../util/exec.ts";
import { isolatedGitEnvironment } from "./worktree-tree.ts";
import { NativeWorktreeGit } from "../worktrees/git.ts";
import { worktreeRepositoryIdentity } from "../util/git.ts";

/** A checkout must be a registered, unlocked linked worktree of the recorded repository. */
export async function worktreeRegistrationBlocker(path: string, repoRoot: string): Promise<string | null> {
  const [checkout, repo] = [worktreeRepositoryIdentity(path), worktreeRepositoryIdentity(repoRoot)];
  if (!checkout || !repo || checkout.gitCommonDirectory !== repo.gitCommonDirectory) {
    return "checkout Git metadata or repository identity could not be verified";
  }
  const physical = await realpath(path).catch(() => null);
  const listed = await new NativeWorktreeGit().list(repo);
  if (!listed.ok) return "Git worktree registration could not be read";
  const registration = listed.value.find((entry) => entry.path === physical);
  if (!registration || !registration.head || registration.locked || registration.prunable ||
      registration.bare || physical === repo.mainCheckoutRoot) {
    return "checkout is not an unlocked, registered linked worktree";
  }
  return null;
}

function returnGit(path: string, execute: typeof run) {
  return (args: string[]) => execute("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", path, ...args], {
    timeoutMs: 30_000,
    env: isolatedGitEnvironment(),
  });
}

/** `head` is null for a checkout with no HEAD of its own, which a registered return refuses. */
export type ReadReturnActivity = () => Promise<{ head: string | null } | { blocker: string }>;

async function metadataExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function operationBlocker(git: ReturnType<typeof returnGit>, gitDir: string): Promise<string | null> {
  const markers = ["MERGE_HEAD", "rebase-apply", "rebase-merge", "sequencer", "BISECT_LOG"];
  if ((await Promise.all(markers.map((name) => metadataExists(join(gitDir, name))))).some(Boolean)) {
    return "a Git operation is in progress";
  }
  // Ask Git about these refs so the same check works with files and reftable storage.
  const states = await Promise.all(["CHERRY_PICK_HEAD", "REVERT_HEAD"].map((ref) =>
    git(["rev-parse", "--verify", "--quiet", ref])));
  if (states.some((state) => state.code === 0)) return "a Git operation is in progress";
  if (states.some((state) => state.code !== 1 || state.outcomeUnknown || state.overflowed || state.stderr)) {
    return "checkout Git operation state could not be verified";
  }
  return null;
}

/** Match Git's unforced linked-worktree removal check for submodule metadata. */
async function submoduleBlocker(path: string, gitDir: string, index: string[]): Promise<string | null> {
  const blocker = "checkout has initialized submodules or retained submodule metadata";
  if (await metadataExists(join(gitDir, "modules"))) return blocker;
  for (const entry of index) {
    if (!entry.startsWith("160000 ", 2)) continue;
    const tab = entry.indexOf("\t");
    const submodule = tab < 0 ? "" : entry.slice(tab + 1);
    if (!submodule || submodule.includes("\uFFFD")) return "checkout submodule paths could not be verified";
    if (await metadataExists(join(path, submodule, ".git"))) return blocker;
  }
  return null;
}

export interface IgnoredReturnInventory {
  roots: readonly string[];
  /** A digest of the ignored files under each root, so clearing one root leaves the rest comparable. */
  fileLists: ReadonlyMap<string, string>;
}

/** Whether `current` holds exactly what `expected` did, less the roots `deleted` names. */
export function ignoredInventoryUnchanged(
  expected: IgnoredReturnInventory, current: IgnoredReturnInventory, deleted?: ReadonlySet<string>,
): boolean {
  const roots = expected.roots.filter((root) => !deleted?.has(root));
  const lists = [...expected.fileLists].filter(([root]) => !deleted?.has(root));
  return current.roots.length === roots.length && current.roots.every((root, i) => root === roots[i]) &&
    current.fileLists.size === lists.length && lists.every(([root, digest]) => current.fileLists.get(root) === digest);
}

async function ignoredFileLists(path: string, roots: readonly string[], fileList: string): Promise<Map<string, string>> {
  const known = new Set(roots);
  const digests = new Map<string, Hash>();
  let owner = "";
  const add = (entry: string) => {
    if (!owner || (entry !== owner && !entry.startsWith(`${owner}/`))) {
      owner = entry.replace(/\/$/, "");
      // An entry under no root is filed under "", which is never deleted and so always compared.
      while (owner && !known.has(owner)) owner = owner.slice(0, Math.max(0, owner.lastIndexOf("/")));
    }
    let digest = digests.get(owner);
    if (!digest) digests.set(owner, digest = createHash("sha256"));
    digest.update(entry).update("\0");
  };
  const listed = fileList.split("\0").filter(Boolean);
  for (const entry of listed) add(entry);
  // Git still lists ignored nested repositories as directories without --directory.
  const pending = listed.filter((entry) => entry.endsWith("/")).map((entry) => entry.slice(0, -1));
  const root = pending.length ? await realpath(path) : path;
  const entries: string[] = [];
  const deadline = Date.now() + 30_000;
  for (const parent of pending) {
    if (Date.now() >= deadline || parent.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Error("Invalid ignored inventory directory");
    }
    const directory = join(root, parent);
    if (await realpath(directory) !== directory) throw new Error("Indirect ignored inventory directory");
    for await (const child of await opendir(directory)) {
      if (entries.length >= 250_000 || Date.now() >= deadline || child.name.includes("\uFFFD")) {
        throw new Error("Incomplete ignored inventory");
      }
      const entry = `${parent}/${child.name}`;
      entries.push(entry);
      if (child.isDirectory()) pending.push(entry);
    }
  }
  for (const entry of entries.sort()) add(entry);
  return new Map([...digests].map(([owned, digest]) => [owned, digest.digest("hex")]));
}

export interface ReturnBlockerOptions {
  fetch?: boolean;
  execute?: typeof run;
  strictIndex?: boolean;
  expectedBranch?: string | null;
  readActivity?: ReadReturnActivity;
  /**
   * `allow` for a native slot whose provider handles ignored files separately.
   */
  ignoredFiles?: "block" | "allow";
  /** Disposable retention preflight only. The deletion guard must still block ignored files. */
  captureIgnored?: (inventory: IgnoredReturnInventory) => string | null;
  /**
   * A commit some other evidence proves published, such as the recorded head of a merged pull
   * request whose branch was deleted. It stands in for reachability from `origin` only when it
   * is exactly this checkout's HEAD.
   */
  publishedHead?: string | null;
  /**
   * Explicit Inbox deletion may discard local files.
   * `preserved` means the caller already holds a verified archive of every uncommitted and
   * untracked file, so those no longer block. Unpublished commits then need a named branch, the
   * one ref that outlives the slot's reset; a detached HEAD would leave them unreachable.
   */
  localWork?: "block" | "preserved" | "discard";
}

/** Every uncertain read retains the checkout. */
export async function worktreeReturnBlocker(
  path: string,
  options: ReturnBlockerOptions = {},
): Promise<string | null> {
  const git = returnGit(path, options.execute ?? run);
  const allowLocal = options.localWork === "preserved" || options.localWork === "discard";
  try {
    const top = await git(["rev-parse", "--show-toplevel"]);
    if (top.code !== 0 || top.outcomeUnknown || top.overflowed ||
        await realpath(top.stdout.trim()) !== await realpath(path)) {
      return "checkout identity could not be verified";
    }
    if (options.fetch) {
      const fetched = await git(["fetch", "--atomic", "--prune", "--no-tags", "--no-recurse-submodules",
        "--refmap=", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
      if (fetched.code !== 0 || fetched.outcomeUnknown || fetched.overflowed) return "origin could not be refreshed";
    }
    const head = await git(["rev-parse", "--verify", "HEAD"]);
    const oid = head.stdout.trim();
    if (head.code !== 0 || head.outcomeUnknown || head.overflowed || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(oid)) {
      return "checkout HEAD could not be verified";
    }
    const commits = await git(["rev-list", "--count", oid, "--not", "--remotes=origin"]);
    if (commits.code !== 0 || commits.outcomeUnknown || commits.overflowed || !/^\d+$/.test(commits.stdout.trim())) {
      return "commits could not be compared against origin";
    }
    if (commits.stdout.trim() !== "0" && options.publishedHead !== oid) {
      if (!allowLocal) return "checkout has unpublished commits";
      const branch = await git(["symbolic-ref", "--quiet", "HEAD"]);
      if (branch.code !== 0 || branch.outcomeUnknown || branch.overflowed) {
        return "checkout has unpublished commits on a detached HEAD";
      }
    }

    // Publication can wait on Git. Sample activity after it and require the final status
    // to confirm the same commit. Check index flags after status, which can hide them.
    const activity = await options.readActivity?.();
    if (activity && "blocker" in activity) return activity.blocker;
    if (activity && activity.head !== oid) return "Git activity changed during cleanup";

    // Read cleanliness and HEAD together after the reachability walk. A clean status
    // alone cannot prove that the commit about to be reset is the one we verified.
    const status = await git(["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "-z",
      "--untracked-files=all", ...(options.ignoredFiles === "allow" ? [] : ["--ignored=matching"]),
      "--ignore-submodules=none"]);
    if (status.code !== 0 || status.outcomeUnknown || status.overflowed ||
        (options.captureIgnored && (status.stderr || !status.stdout.endsWith("\0")))) {
      return "working tree could not be read";
    }
    const records = status.stdout.split("\0").filter(Boolean);
    if (!allowLocal && records.some((record) =>
      !record.startsWith("# ") && !(options.captureIgnored && record.startsWith("! ")))) {
      return options.ignoredFiles === "allow" || options.captureIgnored
        ? "checkout has uncommitted or untracked work"
        : "checkout has uncommitted, untracked or ignored work";
    }
    if (!records.includes(`# branch.oid ${oid}`)) return "checkout HEAD changed during publication verification";
    // Git fallback has no lease. The durable task branch must match the branch in
    // this same final status, even when a replacement uses the exact same commit.
    if (options.expectedBranch !== undefined &&
        (!options.expectedBranch || options.expectedBranch === "(detached)" ||
          !records.includes(`# branch.head ${options.expectedBranch}`))) {
      return "checkout branch does not match the task's recorded branch";
    }
    const disposable = options.expectedBranch !== undefined;
    let index: string[] = [];
    if (options.strictIndex || disposable) {
      const listed = await git(["ls-files", "-v", "-z", ...(disposable ? ["--stage"] : [])]);
      index = listed.stdout.split("\0").filter(Boolean);
      if (listed.code !== 0 || listed.outcomeUnknown || listed.overflowed ||
          (options.strictIndex && index.some((entry) => /^[a-zS] /.test(entry)))) {
        return "checkout index has hidden changes or could not be verified";
      }
    }
    const directory = await git(["rev-parse", "--absolute-git-dir"]);
    const gitDir = directory.stdout.replace(/\r?\n$/, "");
    if (directory.code !== 0 || directory.outcomeUnknown || directory.overflowed ||
        !isAbsolute(gitDir) || !(await lstat(gitDir)).isDirectory()) {
      return "checkout Git metadata could not be verified";
    }
    const submodules = disposable ? await submoduleBlocker(path, gitDir, index) : null;
    const operation = submodules ?? await operationBlocker(git, gitDir);
    if (operation || !options.captureIgnored) return operation;
    const roots = records.filter((record) => record.startsWith("! ")).map((record) => record.slice(2).replace(/\/$/, ""));
    // Keep the collapsed roots for rename, but detect new descendants under an unchanged root.
    let fileList = "";
    if (roots.length > 0) {
      const listed = await git(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]);
      if (listed.code !== 0 || listed.outcomeUnknown || listed.overflowed || listed.stderr ||
          listed.stdout.includes("\uFFFD") || (listed.stdout && !listed.stdout.endsWith("\0"))) {
        return "ignored checkout inventory could not be verified";
      }
      fileList = listed.stdout;
    }
    const fileLists = await ignoredFileLists(path, roots, fileList).catch(() => null);
    return fileLists === null ? "ignored checkout inventory could not be verified"
      : options.captureIgnored({ roots, fileLists });
  } catch {
    return "checkout safety could not be verified";
  }
}
