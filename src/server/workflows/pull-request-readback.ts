import type { PullRequestDraft } from "@shared/pull-request-writing.ts";
import { fetchIssueCommentPage, fetchPr, parsePrUrl } from "../inspector/github.ts";
import type { PullRequestPublicationBase } from "../stacking/lineage.ts";

const attachment = /^!\[[^\]\r\n]+\]\(https:\/\/github\.com\/user-attachments\/assets\/[\w-]+\)$/;
const normalized = (text: string) => text.replaceAll("\r\n", "\n").trimEnd();

export interface PullRequestPublicationSource { branch: string; repository: string; head: string }

export function publicationSourceMatches(source: PullRequestPublicationSource, pr: {
  headSha: string | null;
  headRefName: string | null;
  headRepository?: string | null;
}): boolean {
  return pr.headSha === source.head && pr.headRefName === source.branch && pr.headRepository?.toLowerCase() === source.repository;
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

/** Compare the reviewed content to the adopted PR on the checked head. */
export async function pullRequestReadbackProblem(
  draft: PullRequestDraft, url: string, source: PullRequestPublicationSource, base: PullRequestPublicationBase,
  read = fetchPr, readComments = fetchIssueCommentPage,
): Promise<string | null> {
  const identity = parsePrUrl(url);
  const unavailable = "GitHub could not confirm the reviewed pull request content on the adopted head.";
  if (!identity || `${identity.owner}/${identity.repo}`.toLowerCase() !== source.repository) return unavailable;
  const { owner, repo, number } = identity;
  const { checkout, candidate } = draft;
  const result = await read(checkout, owner, repo, number, candidate.comment !== undefined);
  const pr = result.value;
  if (!result.ok || !pr || pr.state === "CLOSED") return unavailable;
  if (!publicationSourceMatches(source, pr)) {
    return "GitHub could not confirm the reviewed repository, source branch, and head of the pull request.";
  }
  if (!publicationBaseMatches(base, pr.baseRefName, pr.defaultBranch)) {
    return "GitHub could not confirm the intended base of the reviewed pull request.";
  }
  if (pr.title !== candidate.title || !matchesMarkdown(candidate.body, pr.body, candidate.attachments === "body")) {
    return "The published title or body differs from the reviewed pull request draft.";
  }
  if (candidate.comment === undefined) return null;

  let page = pr.issueComments;
  for (let count = 0; count < 3 && page && !page.error; count++) {
    if (page.comments.some(comment => matchesMarkdown(candidate.comment!, comment.body, candidate.attachments === "comment"))) return null;
    if (!page.pageInfo.hasNextPage) return "GitHub does not contain the reviewed pull request comment.";
    const after = page.pageInfo.endCursor;
    if (!after || count === 2) break;
    const next = await readComments(checkout, owner, repo, number, after);
    if (!next.ok) break;
    page = next.value;
  }
  return "GitHub could not confirm the reviewed pull request comment within the read-back limit.";
}
