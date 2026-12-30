import { basename } from "node:path";
import type { Session, Task } from "@shared/types.ts";
import { approvedPath } from "@shared/repository-policy.ts";
import { mergeBaseWithSource } from "../diff.ts";
import { materializeSnapshotDiff } from "../git/ensemble-snapshot.ts";
import { captureWorktreeTree, isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { StackDiffBaseError, resolveStackDiffBase, type StackDiffRegistry } from "../stacking/diff-base.ts";
import { run } from "../util/exec.ts";
import { checkoutsOf, type Checkout } from "./checkouts.ts";
import { splitPatch } from "./diff-text.ts";
import type { V2Files } from "./files.ts";
import type { Copy, CopyRepo } from "./store.ts";

// The copy judges review (plan section 3.3): everything in each checkout except ignored files,
// committed or not, as one commit that a ref keeps. The branch, the index and the files are never
// touched, so what the session does during a round changes nothing judges are given.

export const V2_COPY_REF_PREFIX = "refs/mission-control/workflows-v2";

/** The most of one repository's diff that is stored. The complete file list is always kept. */
const MAX_DIFF_BYTES = 8 * 1_024 * 1_024;
/** Git's name for a tree with nothing in it, so a copy without a base compares against nothing. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const OBJECT_ID = /^[0-9a-f]{40,64}$/;

const IDENTITY = {
  GIT_AUTHOR_NAME: "Mission Control",
  GIT_AUTHOR_EMAIL: "mission-control@localhost",
  GIT_COMMITTER_NAME: "Mission Control",
  GIT_COMMITTER_EMAIL: "mission-control@localhost",
};

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const result = await run("git", ["-C", cwd, ...args], { timeoutMs: 60_000, env: isolatedGitEnvironment(env) });
  if (result.code !== 0 || result.outcomeUnknown) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  return result.stdout.trim();
}

export interface CopyInput {
  runId: string;
  round: number;
  after: string | null;
  session: Pick<Session, "id" | "cwd">;
  cwd: string;
  task: Task | null;
  /** The tries are used up. Give the judges whatever there is, and say what is missing. */
  lastResort?: boolean;
}

export type TakeCopy = (input: CopyInput) => Promise<Copy>;

export function createCopies(deps: {
  registry: StackDiffRegistry;
  files: V2Files;
  now?: () => number;
  /** Injectable, because it asks GitHub. */
  stackBase?: typeof resolveStackDiffBase;
}): TakeCopy {
  const now = deps.now ?? Date.now;
  return async (input) => {
    const takenAt = now();
    const checkouts = await checkoutsOf(input.cwd, input.task).catch((error: unknown) => {
      if (input.lastResort) return null;
      throw error;
    });
    const repos: CopyRepo[] = [];
    for (const checkout of checkouts ?? []) {
      repos.push(await (input.lastResort ? copyWhatIsThere(checkout, input, takenAt) : copyOne(checkout, input, takenAt)));
    }
    if (!checkouts) repos.push(nothing({ slot: "repo-01", name: basename(input.cwd) || input.cwd, root: input.cwd }));
    return { after: input.after, takenAt, repos };
  };

  /** Never fails: the files as they are, else the last commit, else only a note. */
  async function copyWhatIsThere(checkout: Checkout, input: CopyInput, at: number): Promise<CopyRepo> {
    try {
      return await copyOne(checkout, input, at);
    } catch {
      try {
        const head = await git(checkout.root, ["rev-parse", "--verify", "HEAD"]);
        await git(checkout.root, ["update-ref", `${V2_COPY_REF_PREFIX}/${head}`, head]);
        const repo = await describe(checkout, input, head, head);
        return { ...repo, note: [LAST_COMMIT_NOTE, repo.note].filter(Boolean).join(" ") };
      } catch {
        return nothing(checkout);
      }
    }
  }

  async function copyOne(checkout: Checkout, input: CopyInput, at: number): Promise<CopyRepo> {
    const { root } = checkout;
    const { treeOid, headOid } = await captureWorktreeTree(root, { objectStorage: "repository" });
    const date = `@${Math.floor(at / 1_000)} +0000`;
    const commit = await git(root, [
      "commit-tree", treeOid, ...(headOid ? ["-p", headOid] : []), "-m", `Mission Control review copy, round ${input.round}`,
    ], { ...IDENTITY, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
    if (!OBJECT_ID.test(commit)) throw new Error("git commit-tree returned no commit");
    await git(root, ["update-ref", `${V2_COPY_REF_PREFIX}/${commit}`, commit]);
    return describe(checkout, input, commit, headOid);
  }

  /** What a commit changes, as a copy records it. `head` is the branch's own commit under it. */
  async function describe(checkout: Checkout, input: CopyInput, commit: string, head: string | null): Promise<CopyRepo> {
    const { root } = checkout;
    const { base, note } = head
      ? await baseOf(checkout, head, input)
      : { base: null, note: "Nothing is committed here yet, so every file counts as new." };
    const diff = await materializeSnapshotDiff({
      repoPath: root, baseSha: base ?? EMPTY_TREE, snapshotSha: commit, maxPatchBytes: MAX_DIFF_BYTES,
    });
    // A secret that isn't ignored is in the copy, but its content never leaves the repository.
    const shown = splitPatch(diff.patch, diff.files).files.filter((file) => approvedPath(file.path));
    const text = shown.map((file) => file.text).join("");
    return {
      slot: checkout.slot,
      name: checkout.name,
      root,
      commit,
      base,
      note,
      files: diff.files.map((file) => ({
        path: file.path,
        ...(file.oldPath ? { oldPath: file.oldPath } : {}),
        status: file.oldPath ? `renamed from ${file.oldPath}` : "changed",
        insertions: file.binary ? null : file.insertions,
        deletions: file.binary ? null : file.deletions,
      })),
      insertions: diff.insertions,
      deletions: diff.deletions,
      diffSha: text ? deps.files.write(Buffer.from(text)) : null,
      omittedBytes: diff.omittedBytes,
    };
  }

  /** Where this checkout's work starts, and what to say when that isn't certain. */
  async function baseOf(checkout: Checkout, head: string, input: CopyInput): Promise<{ base: string | null; note: string | null }> {
    let note: string | null = null;
    const parentBranch = checkout.slot === "repo-01" ? input.task?.stackBaseBranch ?? null : null;
    if (input.task && parentBranch) {
      try {
        const stacked = await (deps.stackBase ?? resolveStackDiffBase)(
          deps.registry, input.session, null, undefined, checkout.root,
        );
        if (stacked) return { base: stacked.mergeBase, note: null };
      } catch (error) {
        if (!(error instanceof StackDiffBaseError)) throw error;
        const known = await git(checkout.root, ["merge-base", head, `refs/remotes/origin/${parentBranch}`]).catch(() => null);
        if (known) {
          return { base: known, note: `GitHub couldn't confirm the parent branch, so this is compared with ${parentBranch}, the last one known.` };
        }
        note = "The parent branch couldn't be read, so this is compared with the default branch and may include the parent task's work.";
      }
    }
    const source = await mergeBaseWithSource(checkout.root, head);
    if (source.ok) return { base: source.base, note };
    return { base: null, note: "No branch to compare with was found, so every file counts as new." };
  }
}

export const LAST_COMMIT_NOTE = "The files couldn't be copied, so this is the last commit. Anything not committed was not reviewed.";
export const NO_COPY_NOTE = "This repository couldn't be read, so the judges had only the summary and the evidence.";

const nothing = (checkout: Checkout): CopyRepo => ({
  ...checkout, commit: "", base: null, note: NO_COPY_NOTE, files: [], insertions: 0, deletions: 0, diffSha: null, omittedBytes: 0,
});

/** The current text of one file in a copy, or null when it isn't text, isn't there or is too long. */
export async function copiedFile(repo: Pick<CopyRepo, "root" | "commit">, path: string, maxBytes: number): Promise<string | null> {
  if (!approvedPath(path)) return null;
  const result = await run("git", ["-C", repo.root, "show", `${repo.commit}:${path}`], {
    timeoutMs: 15_000, maxBuffer: maxBytes + 1, env: isolatedGitEnvironment(),
  });
  if (result.code !== 0 || result.outcomeUnknown || result.overflowed) return null;
  if (Buffer.byteLength(result.stdout) > maxBytes || result.stdout.includes("\0")) return null;
  return result.stdout;
}

/** Drop the refs of copies nobody keeps any more. Git removes their objects in its own time. */
export async function dropCopies(repos: ReadonlyArray<Pick<CopyRepo, "root" | "commit">>): Promise<void> {
  for (const { root, commit } of repos) {
    if (!commit) continue;
    await git(root, ["update-ref", "-d", `${V2_COPY_REF_PREFIX}/${commit}`]).catch(() => undefined);
  }
}
