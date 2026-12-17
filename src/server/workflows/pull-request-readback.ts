import type { PullRequestDraft } from "@shared/pull-request-writing.ts";
import { fetchIssueCommentPage, fetchPr, parsePrUrl, type PrSnapshot } from "../inspector/github.ts";
import type { PullRequestPublicationBase } from "../stacking/lineage.ts";
import { FULL_SHA } from "./commit-id.ts";

const attachment = /^!\[[^\]\r\n]+\]\(https:\/\/github\.com\/user-attachments\/assets\/[\w-]+\)$/;
const normalized = (text: string) => text.replaceAll("\r\n", "\n").trimEnd();

export interface PullRequestPublicationSource { branch: string; repository: string; head: string }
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

export function publicationSourceMatches(source: PullRequestPublicationSource, pr: PullRequestSourceBranch & {
  headSha: string | null;
}): boolean {
  return pr.headSha === source.head && publicationBranchMatches(source, pr);
}

export function publicationTreeMatches(pr: Pick<PrSnapshot, "headSha" | "headTreeOid">, reviewedTree: string | null | undefined): boolean {
  return typeof reviewedTree === "string" && FULL_SHA.test(pr.headSha) && pr.headTreeOid === reviewedTree;
}

export function publicationBaseMatches(base: PullRequestPublicationBase, actual: string | null | undefined,
  defaultBranch: string | null | undefined): boolean {
  const expected = base.kind === "default" ? defaultBranch : base.kind === "branch" ? base.name : null;
  return Boolean(expected) && actual === expected;
}

function matchesMarkdown(planned: string, published: string, withAttachments: boolean): boolean {
  const expected = normalized(planned);
  const actual = normalized(published);
  if (!withAttachments) return actual === expected;
  const prefix = expected + "\n";
  return actual.startsWith(prefix) && actual.slice(prefix.length).trim().split(/\n+/).every(line => attachment.test(line));
}

/** Read the draft back on the adopted head or a head that proves the same reviewed tree. */
export async function readPullRequestPublication(
  draft: PullRequestDraft, url: string, source: PullRequestPublicationSource, base: PullRequestPublicationBase,
  reviewedTree?: string | null,
): Promise<PullRequestReadbackResult> {
  const identity = parsePrUrl(url);
  if (!identity || `${identity.owner}/${identity.repo}`.toLowerCase() !== source.repository) {
    return { kind: "failed", detail: "GitHub could not confirm the reviewed repository of the pull request." };
  }
  const { owner, repo, number } = identity;
  const { checkout, candidate } = draft;
  const result = await fetchPr(checkout, owner, repo, number, candidate.comment !== undefined);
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
  if (pr.title !== candidate.title || !matchesMarkdown(candidate.body, pr.body, candidate.attachments === "body")) {
    return failed("The published title or body differs from the reviewed pull request draft.");
  }
  if (treePending) return unavailable;
  const verified = {
    kind: "verified",
    ...observation,
    observedAt,
    headTreeOid: pr.headTreeOid,
  } as const;
  if (candidate.comment === undefined) return verified;

  let page = pr.issueComments;
  for (let count = 0; count < 3 && page && !page.error; count++) {
    if (page.comments.some(comment => matchesMarkdown(candidate.comment!, comment.body, candidate.attachments === "comment"))) return verified;
    if (!page.pageInfo.hasNextPage) return failed("GitHub does not contain the reviewed pull request comment.");
    const after = page.pageInfo.endCursor;
    if (!after || count === 2) break;
    const next = await fetchIssueCommentPage(checkout, owner, repo, number, after);
    if (!next.ok || next.value?.publication?.headSha !== pr.headSha || next.value.publication.state !== pr.state) {
      return unavailable;
    }
    page = next.value;
  }
  if (page?.error) return unavailable;
  return failed("GitHub could not confirm the reviewed pull request comment within the read-back limit.");
}
