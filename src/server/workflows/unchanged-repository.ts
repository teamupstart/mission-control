import { sourceRef } from "../diff.ts";
import { advertisedRemoteBranchSha } from "../git/remote-default.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { run } from "../util/exec.ts";
import { capturedHead, FULL_SHA } from "./commit-id.ts";
import type { WorkflowContextSnapshot } from "@shared/workflow.ts";
import { workflowHasUnpublishedChanges, workflowPublicationTree } from "@shared/workflow-publication.ts";

/** Positive local Git proof. Missing or unreadable facts never mean an unchanged repository. */
export interface UnchangedRepositoryProof {
  headOid: string;
  treeOid: string;
  baseOid: string;
  baseRef: string;
}

export function unchangedRepositoryMatchesEvidence(proof: UnchangedRepositoryProof, evidence: WorkflowContextSnapshot["evidence"]): boolean {
  const head = capturedHead(evidence);
  const matchesHead = head === proof.headOid || (evidence.headOid === undefined && !!head && proof.headOid.startsWith(head));
  return matchesHead && proof.treeOid === workflowPublicationTree(evidence) && !workflowHasUnpublishedChanges(evidence);
}

/** Checks the intended publication base, using the review diff's default-branch rule when unspecified.
 * Null means positively changed. Unavailable proof throws a bounded diagnostic for recovery.
 */
export async function readUnchangedRepository(root: string, headOid: string, baseBranch?: string): Promise<UnchangedRepositoryProof | null> {
  // A read only: `git status` must not take the index lock or refresh the index. This runs
  // while the Pull Request action's repository capture may be sealing the same checkout, and
  // that capture refuses ("The repository changed during both capture attempts") when the
  // checkout's git directory changes under it.
  const env = isolatedGitEnvironment({ GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" });
  const git = (args: string[]) => run("git", ["-C", root, ...args], { timeoutMs: 15_000, env });
  // Dirty work needs publication even when the default base cannot be resolved.
  const status = await git(["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"]);
  if (status.code !== 0) throw new Error("The checkout's staged, unstaged and untracked status could not be read.");
  if (status.stdout.trim()) return null;
  const baseRef = baseBranch ? `refs/remotes/origin/${baseBranch}` : await sourceRef(root);
  if (!baseRef) throw new Error("The repository's default base could not be resolved.");
  if (!FULL_SHA.test(headOid)) throw new Error("The checkout HEAD could not be verified.");
  // Use origin's advertised commit rather than trusting a tracking ref that may predate a rewrite.
  const advertised = baseBranch ? await advertisedRemoteBranchSha(root, baseBranch,
    (file, args, options) => run(file, args, { ...options, env })) : null;
  if (advertised && !advertised.ok) throw new Error(`The intended base could not be verified at origin. ${advertised.reason}`);
  const baseRevision = advertised?.value ?? baseRef;
  const base = await git(["rev-parse", "--verify", "--end-of-options", `${baseRevision}^{commit}`]);
  const baseOid = base.stdout.trim();
  if (base.code !== 0 || !FULL_SHA.test(baseOid) || (advertised && advertised.value !== baseOid)) {
    throw new Error(baseBranch ? "The intended base commit could not be verified." : "The default base commit could not be verified.");
  }
  // An empty diff is insufficient: even an empty commit ahead needs publication.
  const ancestor = await git(["merge-base", "--is-ancestor", headOid, baseOid]);
  if (ancestor.code === 1) return null;
  if (ancestor.code !== 0) throw new Error("The checkout ancestry relative to the publication base could not be verified.");
  const current = await git(["rev-parse", "--verify", "HEAD"]);
  if (current.code !== 0) throw new Error("The checkout HEAD could not be read.");
  if (current.stdout.trim() !== headOid) throw new Error("The checkout HEAD changed while reading publication proof.");
  const tree = await git(["rev-parse", "--verify", `${headOid}^{tree}`]);
  const treeOid = tree.stdout.trim();
  if (tree.code !== 0 || !FULL_SHA.test(treeOid)) throw new Error("The checkout content tree could not be read.");
  return { headOid, treeOid, baseOid, baseRef };
}
