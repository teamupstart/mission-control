import type { OpeningChanges } from "@shared/pull-request-writing.ts";
import { fetchPr, parsePrUrl, type PrSnapshot } from "../inspector/github.ts";
import type { PullRequestPublicationBase } from "../stacking/lineage.ts";
import { FULL_SHA } from "./commit-id.ts";

export interface PullRequestPublicationSource { repository: string; head: string | null }
interface PullRequestReadbackObservation { headOid: string; state: PrSnapshot["state"]; baseSha?: string; baseRefName?: string }
export type PullRequestReadbackResult =
  | (PullRequestReadbackObservation & { kind: "verified"; observedAt: number; headTreeOid?: string; openingChanges?: OpeningChanges; unreviewedHeadOid?: string })
  | { kind: "unavailable"; detail: string }
  | { kind: "failed"; detail: string; contentMismatch?: boolean; baseBranchMismatch?: string; observation?: PullRequestReadbackObservation };

const unavailable: PullRequestReadbackResult = {
  kind: "unavailable",
  detail: "GitHub could not confirm the reviewed pull request content on the adopted head.",
};

/**
 * Whether a pull request is opened from the reviewed repository.
 *
 * Its branch name is deliberately not part of the proof. A review can run on a detached checkout
 * or on a branch the agent later renames, and the repository, base and published content already
 * identify the work.
 */
export function publicationRepositoryMatches(repository: string, pr: { headRepository?: string | null }): boolean {
  return pr.headRepository?.toLowerCase() === repository.toLowerCase();
}

export function publicationTreeMatches(pr: Pick<PrSnapshot, "headSha" | "headTreeOid">, reviewedTree: string | null | undefined): boolean {
  return typeof reviewedTree === "string" && FULL_SHA.test(pr.headSha) && pr.headTreeOid === reviewedTree;
}

/** A missing branch is retryable. Only two known, different names establish a retarget. */
export function publicationBaseStatus(base: PullRequestPublicationBase, actual: string | null | undefined,
  defaultBranch: string | null | undefined): "unknown" | "match" | "mismatch" {
  const expected = base.kind === "default" ? defaultBranch : base.kind === "branch" ? base.name : null;
  if (!expected || !actual) return "unknown";
  return actual === expected ? "match" : "mismatch";
}

export function publicationBaseMatches(base: PullRequestPublicationBase, actual: string | null | undefined,
  defaultBranch: string | null | undefined): boolean {
  return publicationBaseStatus(base, actual, defaultBranch) === "match";
}

/** Confirm the adopted head or a replacement with the same reviewed tree. */
export async function readPullRequestPublication(
  checkout: string, url: string, source: PullRequestPublicationSource, base: PullRequestPublicationBase,
  reviewedTree?: string | null,
): Promise<PullRequestReadbackResult> {
  const identity = parsePrUrl(url);
  if (!identity || `${identity.owner}/${identity.repo}`.toLowerCase() !== source.repository) {
    return { kind: "failed", detail: "GitHub could not confirm the reviewed repository of the pull request." };
  }
  const { owner, repo, number } = identity;
  const result = await fetchPr(checkout, owner, repo, number);
  const observedAt = Date.now();
  const pr = result.value;
  if (!result.ok || !pr) return unavailable;
  const observation: PullRequestReadbackObservation = {
    headOid: pr.headSha,
    state: pr.state,
    baseRefName: pr.baseRefName,
    ...(typeof pr.baseSha === "string" && FULL_SHA.test(pr.baseSha) ? { baseSha: pr.baseSha } : {}),
  };
  const failed = (detail: string) => ({ kind: "failed", detail, observation } as const);
  if (pr.state === "CLOSED") return failed("The reviewed pull request is closed.");
  const movedHead = source.head !== pr.headSha;
  const treePending = movedHead && pr.headTreeOid === undefined && typeof reviewedTree === "string"
    && FULL_SHA.test(pr.headSha);
  if (!publicationRepositoryMatches(source.repository, pr) || (movedHead && !reviewedTree)) {
    return failed("GitHub could not confirm the reviewed repository and head of the pull request.");
  }
  const baseStatus = publicationBaseStatus(base, pr.baseRefName, pr.defaultBranch);
  if (baseStatus !== "match") {
    const failure = failed("GitHub could not confirm the intended base of the reviewed pull request.");
    return pr.state === "OPEN" && !movedHead && baseStatus === "mismatch"
      ? { ...failure, baseBranchMismatch: pr.baseRefName } : failure;
  }
  if (treePending) return unavailable;
  if (movedHead && !publicationTreeMatches(pr, reviewedTree)) {
    return { ...failed("GitHub could not confirm the reviewed repository and head of the pull request."), contentMismatch: true };
  }
  if (reviewedTree && pr.headTreeOid && pr.headTreeOid !== reviewedTree) {
    return { ...failed("The published pull request tree differs from the reviewed content."), contentMismatch: true };
  }
  return { kind: "verified", ...observation, observedAt, headTreeOid: pr.headTreeOid };
}
