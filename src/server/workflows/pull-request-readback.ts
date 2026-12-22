import { fetchPr, parsePrUrl, type PrSnapshot } from "../inspector/github.ts";
import type { PullRequestPublicationBase } from "../stacking/lineage.ts";
import { FULL_SHA } from "./commit-id.ts";

export interface PullRequestPublicationSource { branch: string; repository: string; head: string | null }
interface PullRequestReadbackObservation { headOid: string; state: PrSnapshot["state"]; baseSha?: string }
export type PullRequestReadbackResult =
  | (PullRequestReadbackObservation & { kind: "verified"; observedAt: number; headTreeOid?: string })
  | { kind: "unavailable"; detail: string }
  | { kind: "failed"; detail: string; observation?: PullRequestReadbackObservation };
interface PullRequestSourceBranch { headRefName: string | null; headRepository?: string | null }

const unavailable: PullRequestReadbackResult = {
  kind: "unavailable",
  detail: "GitHub could not confirm the reviewed pull request content on the adopted head.",
};

export function publicationBranchMatches(source: Pick<PullRequestPublicationSource, "branch" | "repository">,
  pr: PullRequestSourceBranch): boolean {
  return pr.headRefName === source.branch && pr.headRepository?.toLowerCase() === source.repository;
}

export function publicationTreeMatches(pr: Pick<PrSnapshot, "headSha" | "headTreeOid">, reviewedTree: string | null | undefined): boolean {
  return typeof reviewedTree === "string" && FULL_SHA.test(pr.headSha) && pr.headTreeOid === reviewedTree;
}

export function publicationBaseMatches(base: PullRequestPublicationBase, actual: string | null | undefined,
  defaultBranch: string | null | undefined): boolean {
  const expected = base.kind === "default" ? defaultBranch : base.kind === "branch" ? base.name : null;
  return Boolean(expected) && actual === expected;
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
    ...(typeof pr.baseSha === "string" && FULL_SHA.test(pr.baseSha) ? { baseSha: pr.baseSha } : {}),
  };
  const failed = (detail: string) => ({ kind: "failed", detail, observation } as const);
  if (pr.state === "CLOSED") return failed("The reviewed pull request is closed.");
  const movedHead = source.head !== pr.headSha;
  const treePending = movedHead && pr.headTreeOid === undefined && typeof reviewedTree === "string"
    && FULL_SHA.test(pr.headSha);
  if (!publicationBranchMatches(source, pr) || (movedHead && !treePending && !publicationTreeMatches(pr, reviewedTree))) {
    return failed("GitHub could not confirm the reviewed repository, source branch, and head of the pull request.");
  }
  if (!publicationBaseMatches(base, pr.baseRefName, pr.defaultBranch)) {
    return failed("GitHub could not confirm the intended base of the reviewed pull request.");
  }
  if (treePending) return unavailable;
  if (reviewedTree && pr.headTreeOid && pr.headTreeOid !== reviewedTree) {
    return failed("The published pull request tree differs from the reviewed content.");
  }
  return { kind: "verified", ...observation, observedAt, headTreeOid: pr.headTreeOid };
}
