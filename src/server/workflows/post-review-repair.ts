import { z } from "zod";
import type { OpeningChanges } from "@shared/pull-request-writing.ts";
import type { PrChecks } from "@shared/types.ts";
import { ghBin } from "../config.ts";
import type { ChecksState } from "@shared/shipping.ts";
import type { WorkflowCompletionPolicy } from "@shared/workflow.ts";
import {
  authenticatedLogin,
  cleanReviewExists,
  fetchPr,
  fetchReviewPage,
  fetchThreadPage,
  parsePrUrl,
  type ThreadSnapshot,
} from "../inspector/github.ts";
import {
  CLEAN_REVIEW_FINGERPRINT,
  isCleanReview,
  isOurs,
  parseMarker,
} from "../inspector/marker.ts";
import type { PullRequestPublicationBase } from "../stacking/lineage.ts";
import { githubRunner } from "../github/quota.ts";
import { openingChanges, proveReviewedCommit } from "./opening-changes.ts";
import { FULL_SHA } from "./commit-id.ts";
import { publicationBaseStatus, publicationRepositoryMatches } from "./pull-request-readback.ts";

const run = githubRunner("workflows");

const GH_TIMEOUT_MS = 30_000;
const ACTIVITY_PAGE_SIZE = 100;
const MAX_REPAIR_CHAIN_COMMITS = 30;
const MAX_CHECK_CONTEXT_PAGES = 10;
const MAX_WORKFLOW_RUN_LOOKUPS = 20;
const MAX_REVIEW_THREAD_PAGES = 10;
const MAX_CLEAN_REVIEW_PAGES = 10;
const REPOSITORY_NAME = /^[\w.-]+\/[\w.-]+$/;

/**
 * CheckRun conclusions that represent a real CI failure capable of attributing a follow-up
 * repair push. `CANCELLED` and `STALE` are deliberately excluded because pushing an
 * unexplained commit routinely cancels in-progress CI runs on the superseded head.
 */
const ATTRIBUTABLE_CI_FAIL_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);

const PR_SCOPED_CI_EVENTS = new Set([
  "pull_request",
  "pull_request_target",
  "pull_request_review",
  "pull_request_review_comment",
]);

const ZERO_OID = /^0+$/;
const REF_OID = /^[0-9a-f]{40}$/;

const RefUpdateSchema = z.object({
  id: z.number().int().positive(),
  ref: z.string(),
  before: z.string().regex(REF_OID),
  after: z.string().regex(REF_OID),
  timestamp: z.iso.datetime().optional(),
  pushed_at: z.iso.datetime().optional(),
  activity_type: z.string().optional(),
}).transform((row, ctx) => {
  const timestamp = row.timestamp ?? row.pushed_at;
  if (!timestamp || (row.timestamp && row.pushed_at && row.timestamp !== row.pushed_at)) {
    ctx.addIssue({ code: "custom", message: "Ambiguous branch activity time" });
    return z.NEVER;
  }
  const changedAt = Date.parse(timestamp);
  if (!Number.isFinite(changedAt)) {
    ctx.addIssue({ code: "custom", message: "Invalid branch activity time" });
    return z.NEVER;
  }
  return {
    id: row.id,
    ref: row.ref,
    before: row.before,
    after: row.after,
    changedAt,
    activityType: row.activity_type,
  };
});

export interface PostReviewRepairPushUpdate {
  id: number;
  ref: string;
  before: string;
  after: string;
  changedAt: number;
  activityType?: string;
}

export interface PostReviewRepairCiFailure {
  completedAt: number;
  startedAt: number;
  /** Source branch name (`checkSuite.branch.name`) that triggered this check run. */
  branchName?: string | null;
  /** Repository (`owner/repo`) that ran the check suite (`checkSuite.repository.nameWithOwner`). */
  repository?: string | null;
  /** Source repository (`owner/repo`) for branch-triggered push runs (`checkSuite.push.repository.nameWithOwner`). */
  pushRepository?: string | null;
  /** Workflow trigger event (`checkSuite.workflowRun.event`, e.g. `pull_request`, `push`). */
  event?: string | null;
  /** GitHub Actions workflow run database ID (`checkSuite.workflowRun.databaseId`). */
  workflowRunId?: number | null;
  /** Originating PR numbers verified from `GET /repos/{owner}/{repo}/actions/runs/{id}`. */
  workflowRunPullRequestNumbers?: readonly number[] | null;
  /** True when originating workflow-run PR verification could not be completed. */
  workflowRunUnverified?: boolean;
  /** Associated PR numbers (`checkSuite.matchingPullRequests.nodes[].number`, across OPEN/CLOSED/MERGED). */
  pullRequestNumbers?: readonly number[] | null;
  /** True when `matchingPullRequests` was truncated (`hasNextPage: true`). */
  pullRequestsTruncated?: boolean;
  /** Push transition (`checkSuite.push`) for branch-triggered CI runs. */
  pushBeforeSha?: string | null;
  pushAfterSha?: string | null;
}

export interface PostReviewRepairCommitEvidence {
  oid: string;
  treeOid: string | null;
  /** Real CI failures (excluding cancelled/stale runs) observed on this commit. */
  ciFailures: readonly PostReviewRepairCiFailure[];
  /** True when `statusCheckRollup.contexts` pagination failed or hit its cap. */
  ciFailuresTruncated?: boolean;
}

export interface PostReviewRepairRemoteThread {
  /** Exact GitHub review thread GraphQL ID. */
  threadId: string;
  /** Exact 40-character commit SHA that originated the thread's root comment. */
  headSha: string;
  /** Inspector finding fingerprint from the root comment marker. */
  fingerprint: string;
  /** Originating GitHub review comment GraphQL ID, when available. */
  rootCommentId?: string | null;
  /** Originating GitHub review comment permalink URL, when available. */
  rootCommentUrl?: string | null;
  /** Whether GitHub currently reports the thread as resolved. */
  isResolved: boolean;
  /** Root comment posting timestamp (epoch ms), when known. */
  postedAt: number | null;
}

export interface PostReviewRepairInspectorTrigger {
  /** Full 40-character commit SHA the Inspector finding applies to. */
  headSha: string;
  /** Exact finding fingerprint bound to `headSha`. */
  fingerprint: string;
  /** Exact GitHub review thread ID when matched to a remote review thread. */
  threadId?: string | null;
  /** Originating GitHub review comment GraphQL ID, when known. */
  commentId?: string | null;
  /** Originating GitHub review comment permalink URL, when known. */
  commentUrl?: string | null;
  /** When the finding was posted on GitHub. */
  postedAt: number;
  /**
   * Latest timestamp at which Mission Control observed this exact finding/comment open on GitHub
   * while no prior resolution was recorded (must fall at or after the end of `pushAt`'s 1-second
   * timestamp window). Never inferred from a clean review timestamp, late reconciliation
   * `updatedAt`, a first-observed resolution, or a bare post-push `isResolved === false` readback.
   * Because GitHub's `PullRequestReviewThread` API exposes only current `isResolved` state with
   * no resolve/unresolve event history, an unobserved external resolve-then-reopen between polls
   * cannot be distinguished from an open thread at the next poll.
   */
  openUntil: number | null;
  /**
   * Earliest observed or confirmed resolution timestamp for this exact finding/thread (monotonic
   * across any later reopen or reconciliation). Any `resolvedAt` before the end of `pushAt`'s
   * 1-second timestamp window rejects attribution; a post-push observation never manufactures
   * attribution on its own.
   */
  resolvedAt: number | null;
  /**
   * True when the local Inspector ledger row for this exact posting is still open with no recorded
   * resolution, so the Inspector worker can still record a post-push open-thread observation on its
   * next poll.
   */
  awaitingOpenObservation?: boolean;
}

export interface PostReviewRepairRemoteInspectorStatus {
  /** True only when the fresh GitHub review-thread read succeeded without errors or truncation. */
  threadsVerified: boolean;
  /** Count of unresolved own Inspector threads in the fresh GitHub read, or null when unverified. */
  openThreadCount: number | null;
  /** True when the fresh GitHub read confirms an Inspector clean review on the exact head SHA. */
  cleanReviewOnHead: boolean;
}

export interface PostReviewRepairRemoteEvidence {
  observedAt: number;
  pr: {
    key: string;
    state: "OPEN" | "CLOSED" | "MERGED";
    headSha: string;
    headTreeOid: string | null;
    headRefName: string;
    headRepository: string | null;
    baseRefName: string;
    /** Base branch commit OID (`baseRefOid`) observed on GitHub, when available. */
    baseSha?: string | null;
    defaultBranch: string;
    createdAt: number | null;
    checks: ChecksState;
  };
  /** True when the base ref moved or its commit changed or became unreadable between the two PR reads. */
  baseShaChangedDuringRead?: boolean;
  /** Branch ref updates ordered newest-first, matching GitHub's `/activity?direction=desc`. */
  refUpdates: readonly PostReviewRepairPushUpdate[];
  /** True when the activity page hit its limit and older updates may have been omitted. */
  refUpdatesTruncated?: boolean;
  /** Per-commit tree and CI failure evidence keyed by full 40-character SHA. */
  commits: ReadonlyMap<string, PostReviewRepairCommitEvidence>;
  /** Commit-bound Inspector findings observed directly on GitHub reviews. */
  remoteInspectorTriggers?: readonly PostReviewRepairInspectorTrigger[];
  /** Commit-bound GitHub Inspector clean-review timestamps keyed by full 40-character SHA. */
  remoteCleanReviewTimes?: ReadonlyMap<string, readonly number[]>;
  /**
   * Fresh GitHub review threads bound to exact `(threadId, headSha, fingerprint)`, or null
   * when thread state could not be completely verified from GitHub.
   */
  remoteThreads?: readonly PostReviewRepairRemoteThread[] | null;
  /** Fresh GitHub Inspector cleanliness summary on the current PR head. */
  remoteInspectorStatus?: PostReviewRepairRemoteInspectorStatus | null;
}

export interface PostReviewRepairProofInput extends Omit<PostReviewRepairRemoteEvidence, "remoteInspectorTriggers"> {
  expectedPrKey: string;
  expectedRepository: string | null;
  expectedHeadSha: string;
  expectedBase: PullRequestPublicationBase | null;
  expectedBaseRefName: string | null;
  expectedBaseSha?: string | null;
  expectedPublishedTreeOid: string | null;
  reviewedTreeOid: string;
  actionDeliveredAt: number;
  minimumObservedAt: number;
  inspectorTriggers: readonly PostReviewRepairInspectorTrigger[];
}

export type PostReviewRepairRejectionReason =
  | "stale_or_missing_proof"
  | "wrong_pr"
  | "pr_not_open"
  | "head_changed"
  | "base_changed"
  | "unproven_initial_match"
  | "unexplained_edit";

export type PostReviewRepairVerdict =
  | {
      kind: "accepted";
      initialPushHeadSha: string;
      openingChanges?: OpeningChanges;
      repairChain: readonly { from: string; to: string; trigger: "ci" | "inspector" }[];
      headSha: string;
      headTreeOid: string;
      baseRefName: string;
      baseSha: string | null;
      ciChecks: PrChecks | "none";
      inspectorStatus: PostReviewRepairRemoteInspectorStatus;
      remoteThreads: readonly PostReviewRepairRemoteThread[] | null;
      observedAt: number;
    }
  | {
      kind: "rejected";
      reason: PostReviewRepairRejectionReason;
      /** Present only for a known different branch, never for missing or moving base evidence. */
      baseBranchMismatch?: string;
      detail: string;
    };

/**
 * Whether downstream workflow stages can consume a repair pushed after review.
 *
 * `restart_workflow` asks for every repair to be reviewed again, so it never may.
 */
export function publishesPostReviewRepairs(policy: WorkflowCompletionPolicy): boolean {
  return policy.kind === "none" || policy.onFindings === "inspector_only";
}

/**
 * Why this verdict does not let the action publish, or null when it does.
 *
 * This applies when downstream work consumes the new head. Without an Inspector gate
 * only a CI repair qualifies. A final PR action stops at the original publication instead.
 */
export function postReviewRepairRefusal(policy: WorkflowCompletionPolicy, verdict: PostReviewRepairVerdict): string | null {
  if (verdict.kind === "rejected") return verdict.detail;
  const finding = policy.kind === "none" ? verdict.repairChain.find((push) => push.trigger === "inspector") : undefined;
  return finding
    ? `Push ${finding.to.slice(0, 12)} after ${finding.from.slice(0, 12)} answers an Inspector finding, not a failed CI check, and this workflow has no Inspector stage to confirm it.`
    : null;
}

function reject(reason: PostReviewRepairRejectionReason, detail: string): Extract<PostReviewRepairVerdict, { kind: "rejected" }> {
  return { kind: "rejected", reason, detail };
}

function parseInstant(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Extract real CI failure completion times and source-ref linkage from GraphQL `statusCheckRollup.contexts.nodes`. */
export function extractAttributableCiFailures(rollup: unknown): PostReviewRepairCiFailure[] {
  if (!rollup || typeof rollup !== "object") return [];
  const contexts = (rollup as { contexts?: { nodes?: unknown } | null }).contexts;
  if (!Array.isArray(contexts?.nodes)) return [];
  const failures: PostReviewRepairCiFailure[] = [];
  for (const node of contexts.nodes) {
    if (!node || typeof node !== "object") continue;
    const entry = node as Record<string, unknown>;
    if (typeof entry.status === "string") {
      const done = entry.status.toUpperCase() === "COMPLETED";
      const conclusion = typeof entry.conclusion === "string" ? entry.conclusion.toUpperCase() : "";
      if (done && ATTRIBUTABLE_CI_FAIL_CONCLUSIONS.has(conclusion)) {
        const startedAt = parseInstant(entry.startedAt);
        const completedAt = parseInstant(entry.completedAt);
        if (startedAt !== null && completedAt !== null) {
          const suite = entry.checkSuite as {
            branch?: { name?: unknown } | null;
            repository?: { nameWithOwner?: unknown } | null;
            workflowRun?: { databaseId?: unknown; event?: unknown } | null;
            matchingPullRequests?: {
              pageInfo?: { hasNextPage?: unknown } | null;
              nodes?: unknown;
            } | null;
            push?: {
              previousSha?: unknown;
              nextSha?: unknown;
              repository?: { nameWithOwner?: unknown } | null;
            } | null;
          } | null | undefined;
          const branchName = typeof suite?.branch?.name === "string" && suite.branch.name
            ? suite.branch.name
            : null;
          const suiteRepo = typeof suite?.repository?.nameWithOwner === "string" && suite.repository.nameWithOwner
            ? suite.repository.nameWithOwner.toLowerCase()
            : null;
          const pushRepo = typeof suite?.push?.repository?.nameWithOwner === "string" && suite.push.repository.nameWithOwner
            ? suite.push.repository.nameWithOwner.toLowerCase()
            : null;
          const event = typeof suite?.workflowRun?.event === "string" && suite.workflowRun.event
            ? suite.workflowRun.event.toLowerCase()
            : null;
          const workflowRunId = typeof suite?.workflowRun?.databaseId === "number"
            && Number.isSafeInteger(suite.workflowRun.databaseId)
            && suite.workflowRun.databaseId > 0
            ? suite.workflowRun.databaseId
            : null;
          const rawPrNodes = suite?.matchingPullRequests?.nodes;
          const pullRequestNumbers = Array.isArray(rawPrNodes)
            ? rawPrNodes
              .map((prNode) => (prNode && typeof prNode === "object" ? (prNode as { number?: unknown }).number : null))
              .filter((num): num is number => typeof num === "number" && Number.isSafeInteger(num) && num > 0)
            : null;
          const pullRequestsTruncated = suite?.matchingPullRequests?.pageInfo?.hasNextPage === true;
          const pushBeforeSha = typeof suite?.push?.previousSha === "string" && suite.push.previousSha
            ? suite.push.previousSha
            : null;
          const pushAfterSha = typeof suite?.push?.nextSha === "string" && suite.push.nextSha
            ? suite.push.nextSha
            : null;
          failures.push({
            completedAt,
            startedAt,
            branchName,
            ...(suiteRepo !== null ? { repository: suiteRepo } : {}),
            ...(pushRepo !== null ? { pushRepository: pushRepo } : {}),
            ...(event !== null ? { event } : {}),
            ...(workflowRunId !== null ? { workflowRunId } : {}),
            ...(pullRequestNumbers !== null ? { pullRequestNumbers } : {}),
            ...(pullRequestsTruncated ? { pullRequestsTruncated: true } : {}),
            ...(pushBeforeSha !== null ? { pushBeforeSha } : {}),
            ...(pushAfterSha !== null ? { pushAfterSha } : {}),
          });
        }
      }
    }
  }
  return failures;
}

export function remoteThreadStateKey(headSha: string, fingerprint: string): string {
  return `${headSha}:${fingerprint}`;
}

/**
 * Map own Inspector review comments (by GraphQL node id and URL) to their exact commit SHA
 * from GitHub PR reviews, so review threads can be bound to the exact superseded commit.
 */
export function extractRemoteCommentCommits(
  viewerLogin: string | null,
  reviews: unknown,
): Map<string, string> {
  const commentCommits = new Map<string, string>();
  if (!viewerLogin || !Array.isArray(reviews)) return commentCommits;
  for (const item of reviews) {
    if (!item || typeof item !== "object") continue;
    const review = item as Record<string, unknown>;
    const headSha = (review.commit as { oid?: unknown } | null | undefined)?.oid;
    if (typeof headSha !== "string" || !FULL_SHA.test(headSha)) continue;
    const author = (review.author as { login?: unknown } | null | undefined)?.login;
    if (typeof author !== "string" || author !== viewerLogin) continue;
    const commentsConn = review.comments as {
      pageInfo?: { hasNextPage?: unknown } | null;
      nodes?: unknown;
    } | null | undefined;
    if (commentsConn?.pageInfo?.hasNextPage === true || !Array.isArray(commentsConn?.nodes)) continue;
    for (const node of commentsConn.nodes) {
      if (!node || typeof node !== "object") continue;
      const entry = node as Record<string, unknown>;
      const commentAuthor = (entry.author as { login?: unknown } | null | undefined)?.login;
      const commentBody = typeof entry.body === "string" ? entry.body : "";
      if (typeof commentAuthor !== "string" || !isOurs({ author: commentAuthor, body: commentBody }, viewerLogin)) {
        continue;
      }
      if (typeof entry.id === "string" && entry.id) commentCommits.set(entry.id, headSha);
      if (typeof entry.url === "string" && entry.url) commentCommits.set(entry.url, headSha);
    }
  }
  return commentCommits;
}

/**
 * Extract fresh GitHub review threads for our own Inspector findings, bound to exact
 * `(threadId, headSha, fingerprint)` using the originating commit SHA of each thread's root
 * comment. Threads whose originating commit cannot be proven are omitted (fail closed).
 */
export function extractRemoteThreads(
  viewerLogin: string | null,
  threads: readonly ThreadSnapshot[],
  commentCommits: ReadonlyMap<string, string>,
): PostReviewRepairRemoteThread[] {
  const out: PostReviewRepairRemoteThread[] = [];
  if (!viewerLogin) return out;
  for (const thread of threads) {
    const first = thread.comments[0];
    if (!first || !isOurs(first, viewerLogin)) continue;
    const fp = parseMarker(first.body)?.fingerprint;
    if (!fp || fp === CLEAN_REVIEW_FINGERPRINT) continue;
    const headSha = (first.id ? commentCommits.get(first.id) : undefined)
      ?? (first.url ? commentCommits.get(first.url) : undefined);
    if (!headSha || !FULL_SHA.test(headSha)) continue;
    out.push({
      threadId: thread.id,
      headSha,
      fingerprint: fp,
      rootCommentId: first.id ?? null,
      rootCommentUrl: first.url ?? null,
      isResolved: thread.isResolved,
      postedAt: parseInstant(first.createdAt),
    });
  }
  return out;
}

export function extractRemoteCleanReviewTimes(
  viewerLogin: string | null,
  reviews: unknown,
): Map<string, number[]> {
  const cleanTimesByHead = new Map<string, number[]>();
  if (!viewerLogin || !Array.isArray(reviews)) return cleanTimesByHead;
  for (const item of reviews) {
    if (!item || typeof item !== "object") continue;
    const review = item as Record<string, unknown>;
    const headSha = (review.commit as { oid?: unknown } | null | undefined)?.oid;
    if (typeof headSha !== "string" || !FULL_SHA.test(headSha)) continue;
    const postedAt = parseInstant(review.submittedAt) ?? parseInstant(review.createdAt);
    if (postedAt === null) continue;
    const author = (review.author as { login?: unknown } | null | undefined)?.login;
    if (typeof author !== "string" || author !== viewerLogin) continue;
    const body = typeof review.body === "string" ? review.body : "";
    if (isCleanReview({ author, body, headSha }, viewerLogin, headSha)) {
      const times = cleanTimesByHead.get(headSha) ?? [];
      times.push(postedAt);
      cleanTimesByHead.set(headSha, times);
    }
  }
  return cleanTimesByHead;
}

/**
 * Extract one commit-bound Inspector finding trigger per exact `(headSha, fingerprint)` from
 * GitHub pull request reviews. Fails closed when `viewerLogin` is unknown, when a review lacks
 * a full commit SHA or valid submission time, when inline comments are truncated, or when a
 * review has no inline finding fingerprints. Clean reviews never supply `openUntil` or
 * `resolvedAt`: GitHub reviews alone cannot prove a thread's open interval without resolve/reopen
 * history, so `openUntil` and `resolvedAt` stay `null` until reconciled with open-interval proof.
 */
export function extractRemoteInspectorTriggers(
  viewerLogin: string | null,
  reviews: unknown,
): PostReviewRepairInspectorTrigger[] {
  if (!viewerLogin || !Array.isArray(reviews)) return [];
  const triggers: PostReviewRepairInspectorTrigger[] = [];

  for (const item of reviews) {
    if (!item || typeof item !== "object") continue;
    const review = item as Record<string, unknown>;
    const headSha = (review.commit as { oid?: unknown } | null | undefined)?.oid;
    if (typeof headSha !== "string" || !FULL_SHA.test(headSha)) continue;
    const postedAt = parseInstant(review.submittedAt) ?? parseInstant(review.createdAt);
    if (postedAt === null) continue;
    const author = (review.author as { login?: unknown } | null | undefined)?.login;
    if (typeof author !== "string" || author !== viewerLogin) continue;
    const body = typeof review.body === "string" ? review.body : "";

    if (isCleanReview({ author, body, headSha }, viewerLogin, headSha)) continue;

    const commentsConn = review.comments as {
      pageInfo?: { hasNextPage?: unknown } | null;
      nodes?: unknown;
    } | null | undefined;
    const commentNodes = commentsConn?.nodes;
    const commentsTruncated = commentsConn?.pageInfo?.hasNextPage === true;
    if (commentsTruncated) continue;
    const seenFingerprints = new Set<string>();
    if (Array.isArray(commentNodes)) {
      for (const node of commentNodes) {
        if (!node || typeof node !== "object") continue;
        const entry = node as Record<string, unknown>;
        const commentAuthor = (entry.author as { login?: unknown } | null | undefined)?.login;
        const commentBody = typeof entry.body === "string" ? entry.body : "";
        if (typeof commentAuthor !== "string") continue;
        if (!isOurs({ author: commentAuthor, body: commentBody }, viewerLogin)) continue;
        const fp = parseMarker(commentBody)?.fingerprint;
        if (!fp || fp === CLEAN_REVIEW_FINGERPRINT || seenFingerprints.has(fp)) continue;
        seenFingerprints.add(fp);
        triggers.push({
          headSha,
          fingerprint: fp,
          threadId: null,
          commentId: typeof entry.id === "string" && entry.id ? entry.id : null,
          commentUrl: typeof entry.url === "string" && entry.url ? entry.url : null,
          postedAt,
          openUntil: null,
          resolvedAt: null,
        });
      }
    }
  }

  return triggers;
}

function walkContiguousPushChain(
  updates: readonly PostReviewRepairPushUpdate[],
  expectedRef: string,
  expectedHeadSha: string,
  deliverySec: number,
  prCreatedAt: number,
  isNewPr: boolean,
  truncated: boolean,
):
  | { ok: true; chain: PostReviewRepairPushUpdate[] }
  | { ok: false; reason: "stale_or_missing_proof" | "unproven_initial_match"; detail: string } {
  const reversed: PostReviewRepairPushUpdate[] = [];
  const seen = new Set<number>();
  let expectedAfter = expectedHeadSha;
  let newestTime = Infinity;
  let reachedOrigin = false;

  for (let idx = 0; idx < updates.length; idx++) {
    const update = updates[idx]!;
    if (update.ref !== expectedRef) continue;
    if (update.after !== expectedAfter) {
      if (reversed.length === 0) {
        return {
          ok: false,
          reason: "stale_or_missing_proof",
          detail: "Branch push history has not caught up with the observed pull request head yet.",
        };
      }
      return {
        ok: false,
        reason: "unproven_initial_match",
        detail: "Branch push history is discontinuous before the initial review boundary.",
      };
    }
    if (update.changedAt > newestTime || seen.has(update.id) || ZERO_OID.test(update.after)) {
      return {
        ok: false,
        reason: "unproven_initial_match",
        detail: "Branch push history is non-monotonic or ambiguous.",
      };
    }
    if (update.activityType === "branch_deletion") {
      return {
        ok: false,
        reason: "unproven_initial_match",
        detail: "Branch deletion interrupted the pull request push history.",
      };
    }
    seen.add(update.id);
    reversed.push(update);
    newestTime = update.changedAt;

    if (ZERO_OID.test(update.before)) {
      // For an existing PR, branch creation at or after the publication boundary means the branch
      // was deleted and recreated, omitting any earlier unreviewed push. For a newly opened PR,
      // branch creation strictly after PR creation likewise means recreation, and creation at or
      // after delivery must have no earlier post-delivery activity (or truncation hiding it).
      const recreatedAfterBoundary = isNewPr
        ? update.changedAt > prCreatedAt
        : update.changedAt >= deliverySec;
      if (recreatedAfterBoundary) {
        return {
          ok: false,
          reason: "unproven_initial_match",
          detail: "Branch creation after the pull request or publication boundary cannot prove the initial push.",
        };
      }
      if (update.changedAt >= deliverySec) {
        let sawEarlierBeforeDelivery = false;
        let priorTime = newestTime;
        for (let j = idx + 1; j < updates.length; j++) {
          const earlier = updates[j]!;
          if (earlier.ref !== expectedRef) continue;
          if (earlier.changedAt > priorTime || seen.has(earlier.id)) {
            return {
              ok: false,
              reason: "unproven_initial_match",
              detail: "Branch push history is non-monotonic or ambiguous.",
            };
          }
          if (earlier.changedAt >= deliverySec) {
            return {
              ok: false,
              reason: "unproven_initial_match",
              detail: "Branch recreation after publication delivery leaves the first pull request push unproven.",
            };
          }
          priorTime = earlier.changedAt;
          sawEarlierBeforeDelivery = true;
        }
        if (truncated && !sawEarlierBeforeDelivery) {
          return {
            ok: false,
            reason: "unproven_initial_match",
            detail: "Branch push history was truncated before the initial review boundary.",
          };
        }
      }
      reachedOrigin = true;
      break;
    }
    expectedAfter = update.before;
    // Always walk back across deliverySec so every push after publication delivery is captured,
    // including any non-matching push made before a newly opened PR was created.
    if (update.changedAt < deliverySec) {
      reachedOrigin = true;
      break;
    }
  }

  if (reversed.length === 0) {
    return {
      ok: false,
      reason: "stale_or_missing_proof",
      detail: "No branch push history was found for the observed pull request head yet.",
    };
  }
  if (!reachedOrigin) {
    return {
      ok: false,
      reason: "unproven_initial_match",
      detail: truncated
        ? "Branch push history was truncated before the initial review boundary."
        : "Branch push history did not reach the initial review boundary.",
    };
  }
  return { ok: true, chain: reversed.reverse() };
}

function selectInitialPushIndex(
  chain: readonly PostReviewRepairPushUpdate[],
  prCreatedAt: number,
  actionDeliveredAt: number,
): number {
  const deliveryFloor = Math.floor(actionDeliveredAt / 1_000) * 1_000;
  const deliveryCeil = Math.ceil(actionDeliveredAt / 1_000) * 1_000;
  const isNewPr = prCreatedAt >= deliveryFloor;

  // GitHub branch activity timestamps have 1-second resolution (truncated down). When
  // actionDeliveredAt falls mid-second, any push in [deliveryFloor, deliveryCeil) cannot be
  // provably ordered before vs. after publication delivery, so fail closed.
  if (deliveryCeil > deliveryFloor
    && chain.some((update) => update.changedAt >= deliveryFloor && update.changedAt < deliveryCeil)) {
    return -1;
  }

  const firstAtOrAfter = chain.findIndex((update) => update.changedAt >= deliveryCeil);
  if (firstAtOrAfter < 0) return -1;
  if (isNewPr) {
    // For a newly opened PR, the first publication push must exist at or before PR creation AND
    // must still be current when the PR opens (any follow-up push must occur strictly after the
    // PR creation second so the PR provably opened on the reviewed tree).
    if (chain[firstAtOrAfter]!.changedAt > prCreatedAt) return -1;
    const prCreatedCeil = Math.floor(prCreatedAt / 1_000) * 1_000 + 1_000;
    const nextPush = chain[firstAtOrAfter + 1];
    if (nextPush && nextPush.changedAt < prCreatedCeil) return -1;
  }
  return firstAtOrAfter;
}

type PublicationProofInput = Omit<PostReviewRepairProofInput, "inspectorTriggers" | "expectedPublishedTreeOid">;

function verifyPublicationTarget(input: PublicationProofInput) {
  if (!Number.isFinite(input.observedAt) || input.observedAt < input.minimumObservedAt) {
    return reject("stale_or_missing_proof", "Post-review repair proof is older than the current gate observation.");
  }
  const { pr } = input;
  if (pr.key.toLowerCase() !== input.expectedPrKey.toLowerCase()) {
    return reject("wrong_pr", `Proof belongs to ${pr.key}, not the pinned pull request ${input.expectedPrKey}.`);
  }
  if (pr.state !== "OPEN") {
    return reject("pr_not_open", `Pull request ${pr.key} is ${pr.state}, not OPEN.`);
  }
  if (!input.expectedRepository) {
    return reject("stale_or_missing_proof", "Pull request source repository could not be verified for the reviewed publication.");
  }
  if (!publicationRepositoryMatches(input.expectedRepository, pr)) {
    return reject("wrong_pr", "Pull request repository does not match the reviewed publication.");
  }
  if (!FULL_SHA.test(pr.headSha) || pr.headSha !== input.expectedHeadSha) {
    return reject("head_changed", "Pull request head changed during post-review repair verification.");
  }
  if (input.baseShaChangedDuringRead) {
    return reject("base_changed", "Pull request base changed during post-review repair verification.");
  }
  if (!pr.baseRefName) {
    return reject("base_changed", "Pull request base branch could not be verified from GitHub.");
  }
  if (pr.baseSha !== undefined && (!pr.baseSha || !FULL_SHA.test(pr.baseSha))) {
    return reject("base_changed", "Pull request base commit could not be verified from GitHub.");
  }
  const baseStatus = input.expectedBase && publicationBaseStatus(input.expectedBase, pr.baseRefName, pr.defaultBranch);
  if (baseStatus && baseStatus !== "match") {
    const failure = reject("base_changed", "Pull request base branch no longer matches the reviewed base.");
    return baseStatus === "mismatch" ? { ...failure, baseBranchMismatch: pr.baseRefName } : failure;
  }
  if (input.expectedBaseRefName !== null && pr.baseRefName !== input.expectedBaseRefName) {
    return { ...reject("base_changed", "Pull request base branch changed during verification."), baseBranchMismatch: pr.baseRefName };
  }
  if (input.expectedBaseSha && pr.baseSha !== input.expectedBaseSha) {
    return reject("base_changed", "Pull request base commit does not match the reviewed base.");
  }
  return null;
}

/** Establish publication independently of whether any subsequent change was reviewed. */
function identifyInitialPublication(input: PublicationProofInput) {
  const error = verifyPublicationTarget(input);
  if (error) return error;
  const { pr } = input;
  if (pr.createdAt === null || !Number.isFinite(pr.createdAt)) {
    return reject("stale_or_missing_proof", "Pull request creation time could not be verified.");
  }

  const deliverySec = Math.floor(input.actionDeliveredAt / 1_000) * 1_000;
  const isNewPr = pr.createdAt >= deliverySec;
  const walked = walkContiguousPushChain(
    input.refUpdates,
    `refs/heads/${pr.headRefName}`,
    input.expectedHeadSha,
    deliverySec,
    pr.createdAt,
    isNewPr,
    Boolean(input.refUpdatesTruncated),
  );
  if (!walked.ok) {
    return reject(walked.reason, walked.detail);
  }
  const { chain } = walked;
  const startIdx = selectInitialPushIndex(chain, pr.createdAt, input.actionDeliveredAt);
  if (startIdx < 0) {
    return reject("unproven_initial_match", "Could not identify the initial pull request push for this review.");
  }

  const initialHeadSha = chain[startIdx]!.after;
  const initialCommit = input.commits.get(initialHeadSha);
  if (!initialCommit?.treeOid || initialCommit.oid !== initialHeadSha) {
    return reject("stale_or_missing_proof", "The initial pull request commit tree was unavailable during verification.");
  }
  return { kind: "published" as const, chain, startIdx, initialHeadSha, initialTreeOid: initialCommit.treeOid,
    baseSha: pr.baseSha ?? null, observedAt: input.observedAt };
}

function openingMismatch() {
  return reject("unproven_initial_match", "The first pull request push did not match the original Persona-reviewed tree.");
}

/** Only final Inspector-only publications can carry changes from before the first push. */
export async function verifyInitialPublication(input: PublicationProofInput,
  review?: { checkout: string; head: string | null }) {
  const initial = identifyInitialPublication(input);
  if (initial.kind === "rejected") return initial;
  if (initial.initialHeadSha === input.pr.headSha && input.pr.headTreeOid && initial.initialTreeOid !== input.pr.headTreeOid) {
    return reject("stale_or_missing_proof", "GitHub reported conflicting trees for the opening commit.");
  }
  const unchanged = initial.initialTreeOid === input.reviewedTreeOid;
  if (!review) return unchanged ? { ...initial, openingChanges: undefined } : openingMismatch();
  const reviewed = await proveReviewedCommit(review.checkout, review.head, input.reviewedTreeOid,
    initial.initialHeadSha, initial.initialTreeOid);
  if (!reviewed) return openingMismatch();
  const changes = unchanged ? undefined : await openingChanges(review.checkout, reviewed, initial.initialHeadSha,
    initial.initialTreeOid, input.pr.baseRefName === "main" ? initial.baseSha : null);
  return { ...initial, openingChanges: changes };
}

/**
 * A completed final action already proved the opening. The gate still needs fresh
 * proof of the current head, base, checks and review threads on that same PR.
 */
export function verifyInspectorHead(input: Omit<PostReviewRepairProofInput, "inspectorTriggers">,
  openingHeadSha: string, changes?: OpeningChanges): PostReviewRepairVerdict {
  const error = verifyPublicationTarget(input);
  if (error) return error;
  const { pr } = input;
  if (!pr.baseSha || !pr.headTreeOid || !FULL_SHA.test(pr.headTreeOid)) {
    return reject("stale_or_missing_proof", "The current pull request base or tree is unavailable.");
  }
  if (input.expectedPublishedTreeOid && pr.headTreeOid !== input.expectedPublishedTreeOid) {
    return reject("head_changed", "Pull request head tree does not match the captured continuation tree.");
  }
  if (pr.headSha === openingHeadSha && pr.headTreeOid !== (changes?.openingTreeOid ?? input.reviewedTreeOid)) {
    return reject("head_changed", "The opening commit no longer matches its verified tree.");
  }
  return verifiedHead(input, openingHeadSha, pr.headTreeOid, [], changes);
}

/** A downstream consumer without a verified final publication still needs attribution. */
export function verifyPostReviewRepairProof(input: PostReviewRepairProofInput): PostReviewRepairVerdict {
  const initial = identifyInitialPublication(input);
  if (initial.kind === "rejected") return initial;
  if (initial.initialTreeOid !== input.reviewedTreeOid) return openingMismatch();
  const { chain, startIdx, initialHeadSha } = initial;
  const { pr } = input;
  const headTreeOid = pr.headTreeOid ?? input.commits.get(pr.headSha)?.treeOid ?? null;
  if (!headTreeOid || !FULL_SHA.test(headTreeOid)) {
    return reject("stale_or_missing_proof", "Pull request head tree could not be verified from GitHub.");
  }
  if (input.expectedPublishedTreeOid !== null && headTreeOid !== input.expectedPublishedTreeOid) {
    return reject("head_changed", "Pull request head tree does not match the captured continuation tree.");
  }

  const remoteThreadsById = new Map<string, PostReviewRepairRemoteThread>();
  const remoteThreadsByCommentId = new Map<string, PostReviewRepairRemoteThread>();
  const remoteThreadsByCommentUrl = new Map<string, PostReviewRepairRemoteThread>();
  const remoteThreadsByKey = new Map<string, PostReviewRepairRemoteThread[]>();
  if (input.remoteThreads) {
    for (const thread of input.remoteThreads) {
      remoteThreadsById.set(thread.threadId, thread);
      if (thread.rootCommentId) remoteThreadsByCommentId.set(thread.rootCommentId, thread);
      if (thread.rootCommentUrl) remoteThreadsByCommentUrl.set(thread.rootCommentUrl, thread);
      const key = remoteThreadStateKey(thread.headSha, thread.fingerprint);
      const list = remoteThreadsByKey.get(key) ?? [];
      list.push(thread);
      remoteThreadsByKey.set(key, list);
    }
  }
  const expectedPrNumberMatch = /^([^#]+)#(\d+)$/.exec(input.expectedPrKey);
  const expectedPrRepo = expectedPrNumberMatch ? expectedPrNumberMatch[1]!.toLowerCase() : null;
  const expectedPrNumber = expectedPrNumberMatch ? Number(expectedPrNumberMatch[2]) : null;
  const expectedSourceRepo = (input.expectedRepository ?? pr.headRepository)?.toLowerCase() ?? null;
  const repairChain: { from: string; to: string; trigger: "ci" | "inspector" }[] = [];
  for (let i = startIdx + 1; i < chain.length; i++) {
    const prevUpdate = chain[i - 1]!;
    const prevPushAt = prevUpdate.changedAt;
    const prevPushCeil = Math.floor(prevPushAt / 1_000) * 1_000 + 1_000;
    const prevHead = prevUpdate.after;
    const nextHead = chain[i]!.after;
    const pushAt = chain[i]!.changedAt;
    const pushCeil = Math.floor(pushAt / 1_000) * 1_000 + 1_000;
    const prevCommit = input.commits.get(prevHead);
    // Bind CI failures to the superseded head's publication interval (started at or after
    // prevPushCeil, strictly past the superseded push's 1-second truncated timestamp, and
    // completed strictly before pushAt) AND to the pinned PR (for PR-scoped checks) or the
    // exact source repository, branch, and ref update (for branch-triggered CI).
    let hasUnverifiedCiAttribution = false;
    const hasCiFailure = prevCommit?.ciFailures.some((failure) => {
      if (!(failure.completedAt > prevPushAt)
        || !(failure.completedAt < pushAt)
        || failure.startedAt < prevPushCeil) {
        return false;
      }
      const uniquePrNumbers = Array.isArray(failure.pullRequestNumbers)
        ? [...new Set(failure.pullRequestNumbers)]
        : null;
      const uniqueWorkflowRunPrNumbers = Array.isArray(failure.workflowRunPullRequestNumbers)
        ? [...new Set(failure.workflowRunPullRequestNumbers)]
        : null;
      const suiteRepo = failure.repository?.toLowerCase() ?? null;
      const pushRepo = failure.pushRepository?.toLowerCase() ?? null;
      const failureEvent = failure.event?.toLowerCase() ?? null;
      const matchesExactBranchPush = (): boolean => {
        if (failure.branchName !== pr.headRefName) return false;
        if (!pushRepo || !expectedSourceRepo || pushRepo !== expectedSourceRepo) return false;
        if (failure.pushAfterSha !== prevHead) return false;
        return ZERO_OID.test(prevUpdate.before)
          ? (failure.pushBeforeSha == null || ZERO_OID.test(failure.pushBeforeSha))
          : failure.pushBeforeSha === prevUpdate.before;
      };
      const matchesUnambiguousPr = (): boolean => {
        if (failure.pullRequestsTruncated) return false;
        if (expectedPrNumber === null || !uniquePrNumbers || uniquePrNumbers.length !== 1) return false;
        if (uniquePrNumbers[0] !== expectedPrNumber) return false;
        if (!suiteRepo || !expectedPrRepo || suiteRepo !== expectedPrRepo) return false;
        return true;
      };
      const matchesOriginatingWorkflowRunPr = (): boolean => {
        if (!matchesUnambiguousPr()) return false;
        if (failure.workflowRunUnverified) {
          hasUnverifiedCiAttribution = true;
          return false;
        }
        if (expectedPrNumber === null || !uniqueWorkflowRunPrNumbers || uniqueWorkflowRunPrNumbers.length !== 1) {
          return false;
        }
        return uniqueWorkflowRunPrNumbers[0] === expectedPrNumber;
      };
      // Select the attribution proof rule by workflow event first so neither a push check with a
      // matching PR list nor an ambiguous multi-PR pull_request check can bypass its own rule.
      if (failureEvent === "push") {
        return matchesExactBranchPush();
      }
      if (failureEvent !== null && PR_SCOPED_CI_EVENTS.has(failureEvent)) {
        return matchesOriginatingWorkflowRunPr();
      }
      if (failureEvent !== null) {
        return false;
      }
      // Non-Actions check run (no workflowRun.event): if push linkage is present, prove the exact
      // ref update; otherwise require an unambiguous single-PR association.
      if (failure.pushAfterSha != null || failure.pushBeforeSha != null || failure.pushRepository != null) {
        return matchesExactBranchPush();
      }
      return matchesUnambiguousPr();
    }) ?? false;
    const cleanTimes = input.remoteCleanReviewTimes?.get(prevHead);
    let hasInspectorFinding = false;
    let hasPendingInspectorObservation = false;
    if (input.remoteThreads !== null) {
      for (const trigger of input.inspectorTriggers) {
        if (!FULL_SHA.test(trigger.headSha) || trigger.headSha !== prevHead || !trigger.fingerprint) {
          continue;
        }
        if (!(trigger.postedAt < pushAt)) continue;
        // A clean review on prevHead before the end of pushAt's 1-second window rules out
        // attribution; a clean review posted after pushAt never manufactures an attribution witness.
        if (cleanTimes?.some((cleanAt) => cleanAt >= trigger.postedAt && cleanAt < pushCeil)) {
          continue;
        }
        // Any known resolution before the end of pushAt's 1-second window (including sub-second
        // resolutions within the same truncated second as pushAt) rules out attribution.
        if (trigger.resolvedAt !== null && trigger.resolvedAt < pushCeil) {
          continue;
        }
        let matchedThread: PostReviewRepairRemoteThread | null = null;
        if (input.remoteThreads !== undefined) {
          const keyThreads = remoteThreadsByKey.get(remoteThreadStateKey(prevHead, trigger.fingerprint));
          matchedThread = trigger.threadId
            ? remoteThreadsById.get(trigger.threadId) ?? null
            : trigger.commentId
              ? remoteThreadsByCommentId.get(trigger.commentId) ?? null
              : trigger.commentUrl
                ? remoteThreadsByCommentUrl.get(trigger.commentUrl) ?? null
                : (keyThreads?.length === 1 ? keyThreads[0]! : null);
          if (!matchedThread || matchedThread.headSha !== prevHead || matchedThread.fingerprint !== trigger.fingerprint) {
            continue;
          }
          if (trigger.commentId && matchedThread.rootCommentId && trigger.commentId !== matchedThread.rootCommentId) {
            continue;
          }
          if (trigger.commentUrl && matchedThread.rootCommentUrl && trigger.commentUrl !== matchedThread.rootCommentUrl) {
            continue;
          }
        }
        // Require an observed post-push open witness (`openUntil >= pushCeil`) with no earlier
        // observed resolution or clean review before the push's 1-second timestamp window ends.
        // `resolvedAt` (`firstResolvedAt`) acts strictly as a disqualifying bound and never
        // manufactures push attribution on its own: a thread already resolved externally before
        // Mission Control observes it after a push has no post-push open witness, so the gate
        // still reconciles the finding as resolved while holding the push unless independent
        // attribution is available. Because GitHub's PullRequestReviewThread API exposes only
        // current `isResolved` state without resolve/unresolve event history, an unobserved
        // resolve-then-reopen between polls cannot be distinguished from an open thread at the
        // later poll.
        if (trigger.openUntil !== null && trigger.openUntil >= pushCeil) {
          hasInspectorFinding = true;
          break;
        }
        // If GitHub still reports the exact matching thread open and the local Inspector ledger
        // row is still open with no recorded resolution, the gate may have polled before the
        // Inspector worker recorded its post-push open-thread observation. Hold as
        // `stale_or_missing_proof` rather than classifying the push as definitively unexplained.
        if (trigger.awaitingOpenObservation
          && trigger.resolvedAt === null
          && matchedThread !== null
          && !matchedThread.isResolved) {
          hasPendingInspectorObservation = true;
        }
      }
    }
    if (!hasCiFailure && !hasInspectorFinding) {
      if (!prevCommit || prevCommit.ciFailuresTruncated) {
        return reject(
          "stale_or_missing_proof",
          `GitHub CI check contexts for commit ${prevHead.slice(0, 12)} were incomplete while verifying push ${nextHead.slice(0, 12)}.`,
        );
      }
      if (hasUnverifiedCiAttribution) {
        return reject(
          "stale_or_missing_proof",
          `GitHub workflow run pull request identity for commit ${prevHead.slice(0, 12)} could not be verified for push ${nextHead.slice(0, 12)}.`,
        );
      }
      if (input.remoteThreads === null) {
        return reject(
          "stale_or_missing_proof",
          `Fresh GitHub Inspector thread state was incomplete while verifying push ${nextHead.slice(0, 12)} after ${prevHead.slice(0, 12)}.`,
        );
      }
      if (hasPendingInspectorObservation) {
        return reject(
          "stale_or_missing_proof",
          `Awaiting GitHub Inspector open-thread observation before attributing push ${nextHead.slice(0, 12)} after ${prevHead.slice(0, 12)}.`,
        );
      }
      return reject(
        "unexplained_edit",
        `Push ${nextHead.slice(0, 12)} after ${prevHead.slice(0, 12)} is not attributable to a GitHub CI failure or Inspector finding.`,
      );
    }
    repairChain.push({ from: prevHead, to: nextHead, trigger: hasCiFailure ? "ci" : "inspector" });
  }

  if (repairChain.length === 0 && headTreeOid !== input.reviewedTreeOid) {
    return reject("unproven_initial_match", "Published head differs from the reviewed tree without any subsequent repair push.");
  }

  return verifiedHead(input, initialHeadSha, headTreeOid, repairChain);
}

function verifiedHead(input: PublicationProofInput, initialHeadSha: string, headTreeOid: string,
  repairChain: Extract<PostReviewRepairVerdict, { kind: "accepted" }>["repairChain"], changes?: OpeningChanges): PostReviewRepairVerdict {
  const { pr } = input;
  const inspectorStatus: PostReviewRepairRemoteInspectorStatus = input.remoteInspectorStatus ?? {
    threadsVerified: false,
    openThreadCount: null,
    cleanReviewOnHead: false,
  };
  return {
    kind: "accepted",
    initialPushHeadSha: initialHeadSha,
    ...(changes && { openingChanges: changes }),
    repairChain,
    headSha: pr.headSha,
    headTreeOid,
    baseRefName: pr.baseRefName,
    baseSha: pr.baseSha ?? null,
    ciChecks: pr.checks,
    inspectorStatus,
    remoteThreads: input.remoteThreads ?? null,
    observedAt: input.observedAt,
  };
}

async function readBranchRefActivity(
  cwd: string | null,
  repository: string,
  ref: string,
): Promise<{ updates: PostReviewRepairPushUpdate[]; truncated: boolean } | null> {
  const query = new URLSearchParams({ ref, direction: "desc", per_page: String(ACTIVITY_PAGE_SIZE) });
  const res = await run(
    ghBin(),
    ["api", "--hostname", "github.com", "-H", "Cache-Control: no-cache", `repos/${repository}/activity?${query}`],
    { cwd: cwd ?? undefined, timeoutMs: GH_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
  );
  if (res.code !== 0 || res.overflowed || res.outcomeUnknown) return null;
  try {
    const parsed = z.array(RefUpdateSchema).max(ACTIVITY_PAGE_SIZE).safeParse(JSON.parse(res.stdout));
    if (!parsed.success) return null;
    return { updates: parsed.data, truncated: parsed.data.length >= ACTIVITY_PAGE_SIZE };
  } catch {
    return null;
  }
}

const CHECK_CONTEXT_FIELDS = `
  pageInfo { hasNextPage endCursor }
  nodes {
    __typename
    ... on CheckRun { name status conclusion startedAt completedAt checkSuite { branch { name } repository { nameWithOwner } workflowRun { databaseId event } matchingPullRequests(first:10,states:[OPEN,CLOSED,MERGED]) { pageInfo { hasNextPage } nodes { number } } push { previousSha nextSha repository { nameWithOwner } } } }
  }
`;

const CHECK_CONTEXT_PAGE_QUERY = `query($owner:String!,$name:String!,$sha:GitObjectID!,$after:String!){
  repository(owner:$owner,name:$name){
    object(oid:$sha){
      ... on Commit {
        oid
        statusCheckRollup {
          contexts(first:100,after:$after){
            ${CHECK_CONTEXT_FIELDS}
          }
        }
      }
    }
  }
}`;

interface RollupPageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

function readRollupPageInfo(rollup: unknown): RollupPageInfo {
  if (!rollup || typeof rollup !== "object") return { hasNextPage: false, endCursor: null };
  const pageInfo = (rollup as { contexts?: { pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } | null } | null })
    .contexts?.pageInfo;
  return {
    hasNextPage: pageInfo?.hasNextPage === true,
    endCursor: typeof pageInfo?.endCursor === "string" && pageInfo.endCursor ? pageInfo.endCursor : null,
  };
}

async function readCommitCheckContextPage(
  cwd: string | null,
  owner: string,
  repo: string,
  sha: string,
  after: string,
): Promise<{ failures: PostReviewRepairCiFailure[]; pageInfo: RollupPageInfo } | null> {
  const res = await run(
    ghBin(),
    [
      "api",
      "graphql",
      "-H",
      "Cache-Control: no-cache",
      "-f",
      `query=${CHECK_CONTEXT_PAGE_QUERY}`,
      "-F",
      `owner=${owner}`,
      "-F",
      `name=${repo}`,
      "-F",
      `sha=${sha}`,
      "-F",
      `after=${after}`,
    ],
    { cwd: cwd ?? undefined, timeoutMs: GH_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
  );
  if (res.code !== 0 || res.overflowed || res.outcomeUnknown) return null;
  try {
    const json = JSON.parse(res.stdout) as {
      data?: {
        repository?: {
          object?: {
            oid?: unknown;
            statusCheckRollup?: unknown;
          } | null;
        } | null;
      };
      errors?: { message?: string }[];
    };
    if (json.errors?.length) return null;
    const node = json.data?.repository?.object;
    if (!node || node.oid !== sha) return null;
    return {
      failures: extractAttributableCiFailures(node.statusCheckRollup),
      pageInfo: readRollupPageInfo(node.statusCheckRollup),
    };
  } catch {
    return null;
  }
}

const WorkflowRunSchema = z.object({
  id: z.number().int().positive(),
  event: z.string(),
  head_sha: z.string().regex(FULL_SHA),
  repository: z.object({ full_name: z.string() }).optional(),
  pull_requests: z.array(z.object({ number: z.number().int().positive() })).optional(),
});

async function readWorkflowRunPullRequests(
  cwd: string | null,
  repository: string,
  runId: number,
  expectedHeadSha: string,
  expectedEvent: string,
): Promise<number[] | null> {
  if (!REPOSITORY_NAME.test(repository) || !Number.isSafeInteger(runId) || runId <= 0) return null;
  const res = await run(
    ghBin(),
    ["api", "--hostname", "github.com", "-H", "Cache-Control: no-cache", `repos/${repository}/actions/runs/${runId}`],
    { cwd: cwd ?? undefined, timeoutMs: GH_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
  );
  if (res.code !== 0 || res.overflowed || res.outcomeUnknown) return null;
  try {
    const parsed = WorkflowRunSchema.safeParse(JSON.parse(res.stdout));
    if (!parsed.success) return null;
    const runData = parsed.data;
    if (runData.id !== runId || runData.head_sha !== expectedHeadSha) return null;
    if (runData.event.toLowerCase() !== expectedEvent.toLowerCase()) return null;
    if (runData.repository && runData.repository.full_name.toLowerCase() !== repository.toLowerCase()) return null;
    return [...new Set((runData.pull_requests ?? []).map((prItem) => prItem.number))];
  } catch {
    return null;
  }
}

async function readCommitEvidenceBatch(
  cwd: string | null,
  owner: string,
  repo: string,
  number: number,
  shas: readonly string[],
): Promise<{
  commits: Map<string, PostReviewRepairCommitEvidence>;
  viewerLogin: string | null;
  remoteInspectorTriggers: PostReviewRepairInspectorTrigger[];
  remoteCleanReviewTimes: Map<string, number[]>;
  commentCommits: Map<string, string>;
} | null> {
  const unique = [...new Set(shas.filter((sha) => FULL_SHA.test(sha)))];
  if (unique.length === 0) {
    return {
      commits: new Map(),
      viewerLogin: null,
      remoteInspectorTriggers: [],
      remoteCleanReviewTimes: new Map(),
      commentCommits: new Map(),
    };
  }
  if (unique.length > MAX_REPAIR_CHAIN_COMMITS) return null;

  const varDecls = unique.map((_, index) => `$sha${index}:GitObjectID!`).join(",");
  const fields = unique.map((_, index) => `c${index}: object(oid:$sha${index}){
    ... on Commit {
      oid
      tree { oid }
      statusCheckRollup {
        state
        contexts(first:100){
          ${CHECK_CONTEXT_FIELDS}
        }
      }
    }
  }`).join("\n");
  const query = `query($owner:String!,$name:String!,$number:Int!,${varDecls}){
    viewer { login }
    repository(owner:$owner,name:$name){
      pullRequest(number:$number){
        reviews(last:100){
          nodes {
            body
            submittedAt
            createdAt
            author { login }
            commit { oid }
            comments(first:100){
              pageInfo { hasNextPage }
              nodes { id url body author { login } }
            }
          }
        }
      }
      ${fields}
    }
  }`;
  const args = [
    "api",
    "graphql",
    "-H",
    "Cache-Control: no-cache",
    "-f",
    `query=${query}`,
    "-F",
    `owner=${owner}`,
    "-F",
    `name=${repo}`,
    "-F",
    `number=${number}`,
    ...unique.flatMap((sha, index) => ["-F", `sha${index}=${sha}`]),
  ];
  const res = await run(ghBin(), args, { cwd: cwd ?? undefined, timeoutMs: GH_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
  if (res.code !== 0 || res.overflowed || res.outcomeUnknown) return null;
  try {
    const json = JSON.parse(res.stdout) as {
      data?: {
        viewer?: { login?: unknown } | null;
        repository?: Record<string, unknown> | null;
      };
      errors?: { message?: string }[];
    };
    if (json.errors?.length || !json.data?.repository) return null;
    const commits = new Map<string, PostReviewRepairCommitEvidence>();
    const pendingPages: Array<{ sha: string; pageInfo: RollupPageInfo; failures: PostReviewRepairCiFailure[] }> = [];
    for (let index = 0; index < unique.length; index++) {
      const expected = unique[index]!;
      const node = json.data.repository[`c${index}`] as {
        oid?: unknown;
        tree?: { oid?: unknown } | null;
        statusCheckRollup?: unknown;
      } | null | undefined;
      if (!node || node.oid !== expected) continue;
      const treeOid = typeof node.tree?.oid === "string" && FULL_SHA.test(node.tree.oid)
        ? node.tree.oid
        : null;
      const failures = extractAttributableCiFailures(node.statusCheckRollup);
      const pageInfo = readRollupPageInfo(node.statusCheckRollup);
      commits.set(expected, {
        oid: expected,
        treeOid,
        ciFailures: failures,
      });
      if (pageInfo.hasNextPage) {
        pendingPages.push({ sha: expected, pageInfo, failures });
      }
    }
    for (const pending of pendingPages) {
      let pageInfo = pending.pageInfo;
      let truncated = false;
      const cursors = new Set<string>();
      for (let page = 0; page < MAX_CHECK_CONTEXT_PAGES && pageInfo.hasNextPage; page++) {
        if (!pageInfo.endCursor || cursors.has(pageInfo.endCursor)) {
          truncated = true;
          break;
        }
        cursors.add(pageInfo.endCursor);
        const next = await readCommitCheckContextPage(cwd, owner, repo, pending.sha, pageInfo.endCursor);
        if (!next) {
          truncated = true;
          break;
        }
        pending.failures.push(...next.failures);
        pageInfo = next.pageInfo;
      }
      if (pageInfo.hasNextPage) truncated = true;
      if (truncated) {
        const entry = commits.get(pending.sha);
        if (entry) commits.set(pending.sha, { ...entry, ciFailuresTruncated: true });
      }
    }
    const viewerLogin = typeof json.data.viewer?.login === "string" && json.data.viewer.login
      ? json.data.viewer.login
      : null;
    const reviewNodes = (
      (json.data.repository.pullRequest as { reviews?: { nodes?: unknown } | null } | null | undefined)
        ?.reviews?.nodes
    );
    const remoteInspectorTriggers = extractRemoteInspectorTriggers(viewerLogin, reviewNodes);
    const remoteCleanReviewTimes = extractRemoteCleanReviewTimes(viewerLogin, reviewNodes);
    const commentCommits = extractRemoteCommentCommits(viewerLogin, reviewNodes);
    return { commits, viewerLogin, remoteInspectorTriggers, remoteCleanReviewTimes, commentCommits };
  } catch {
    return null;
  }
}

export interface ReadPostReviewRepairEvidenceInput {
  /** A final publication needs only the tree originally pushed, never later checks or comments. */
  initialOnly?: boolean;
  /** A verified publication receipt already covers the opening and its history. */
  currentOnly?: boolean;
  cwd: string | null;
  prUrl: string;
  expectedHeadSha: string;
  actionDeliveredAt: number;
}

function toRemotePr(key: string, snapshot: NonNullable<Awaited<ReturnType<typeof fetchPr>>["value"]>): PostReviewRepairRemoteEvidence["pr"] {
  return {
    key,
    state: snapshot.state,
    headSha: snapshot.headSha,
    headTreeOid: snapshot.headTreeOid ?? null,
    headRefName: snapshot.headRefName,
    headRepository: snapshot.headRepository ?? null,
    baseRefName: snapshot.baseRefName ?? "",
    baseSha: snapshot.baseSha ?? null,
    defaultBranch: snapshot.defaultBranch ?? "",
    createdAt: snapshot.createdAt,
    checks: snapshot.checks,
  };
}

async function readAllReviewThreads(
  cwd: string | null,
  owner: string,
  repo: string,
  number: number,
  snapshot: NonNullable<Awaited<ReturnType<typeof fetchPr>>["value"]>,
): Promise<{ threads: ThreadSnapshot[]; paginated: boolean } | null> {
  if (snapshot.threadError) return null;
  const allThreads = [...snapshot.threads];
  let pageInfo = snapshot.threadsPageInfo;
  let paginated = false;
  const cursors = new Set<string>();
  for (let page = 0; page < MAX_REVIEW_THREAD_PAGES && pageInfo?.hasNextPage; page++) {
    if (!pageInfo.endCursor || cursors.has(pageInfo.endCursor)) return null;
    cursors.add(pageInfo.endCursor);
    const next = await fetchThreadPage(cwd, owner, repo, number, pageInfo.endCursor);
    if (!next.ok || !next.value || next.value.error) return null;
    paginated = true;
    allThreads.push(...next.value.threads);
    pageInfo = next.value.pageInfo;
  }
  if (pageInfo?.hasNextPage) return null;
  return { threads: allThreads, paginated };
}

function sameRemotePrIdentity(
  first: PostReviewRepairRemoteEvidence["pr"],
  second: PostReviewRepairRemoteEvidence["pr"],
): { changed: boolean; baseShaChanged: boolean } {
  const baseShaChanged = second.baseRefName !== first.baseRefName || !first.baseSha || !FULL_SHA.test(first.baseSha)
    || !second.baseSha || !FULL_SHA.test(second.baseSha)
    || second.baseSha !== first.baseSha;
  const changed = second.state !== "OPEN"
    || second.headSha !== first.headSha
    || second.headRefName !== first.headRefName
    || (second.headRepository?.toLowerCase() ?? null) !== (first.headRepository?.toLowerCase() ?? null)
    || baseShaChanged
    || second.defaultBranch !== first.defaultBranch
    || (first.headTreeOid !== null && second.headTreeOid !== null && second.headTreeOid !== first.headTreeOid);
  return { changed, baseShaChanged };
}

async function hydrateOriginatingWorkflowRunPrs(
  cwd: string | null,
  prRepo: string,
  prNumber: number,
  supersededShas: readonly string[],
  commits: Map<string, PostReviewRepairCommitEvidence>,
): Promise<void> {
  const cache = new Map<string, number[] | null>();
  let lookups = 0;
  for (const sha of supersededShas) {
    const commit = commits.get(sha);
    if (!commit || commit.ciFailures.length === 0) continue;
    let updated = false;
    const nextFailures: PostReviewRepairCiFailure[] = [];
    for (const failure of commit.ciFailures) {
      const event = failure.event?.toLowerCase() ?? null;
      const suiteRepo = failure.repository?.toLowerCase() ?? null;
      const uniquePrs = Array.isArray(failure.pullRequestNumbers)
        ? [...new Set(failure.pullRequestNumbers)]
        : null;
      if (
        event !== null
        && PR_SCOPED_CI_EVENTS.has(event)
        && failure.workflowRunId != null
        && !failure.pullRequestsTruncated
        && suiteRepo === prRepo.toLowerCase()
        && uniquePrs?.length === 1
        && uniquePrs[0] === prNumber
      ) {
        const key = `${suiteRepo}#${failure.workflowRunId}:${sha}:${event}`;
        let prNumbers: number[] | null;
        if (cache.has(key)) {
          prNumbers = cache.get(key) ?? null;
        } else if (lookups < MAX_WORKFLOW_RUN_LOOKUPS) {
          lookups++;
          prNumbers = await readWorkflowRunPullRequests(cwd, suiteRepo, failure.workflowRunId, sha, event);
          cache.set(key, prNumbers);
        } else {
          prNumbers = null;
        }
        updated = true;
        nextFailures.push(
          prNumbers !== null
            ? { ...failure, workflowRunPullRequestNumbers: prNumbers }
            : { ...failure, workflowRunUnverified: true },
        );
      } else {
        nextFailures.push(failure);
      }
    }
    if (updated) {
      commits.set(sha, { ...commit, ciFailures: nextFailures });
    }
  }
}

function sameInspectorFirstPageThreads(
  before: readonly ThreadSnapshot[],
  after: readonly ThreadSnapshot[],
  login: string,
): boolean {
  const summarize = (threads: readonly ThreadSnapshot[]) => {
    const out: string[] = [];
    for (const thread of threads) {
      const first = thread.comments[0];
      if (!first || !isOurs(first, login)) continue;
      out.push(`${thread.id}|${first.url ?? ""}|${thread.isResolved ? "1" : "0"}`);
    }
    out.sort();
    return out;
  };
  const a = summarize(before);
  const b = summarize(after);
  if (a.length !== b.length) return false;
  return a.every((entry, idx) => entry === b[idx]);
}

function sameRefUpdates(
  before: readonly PostReviewRepairPushUpdate[],
  after: readonly PostReviewRepairPushUpdate[],
): boolean {
  if (before.length !== after.length) return false;
  return before.every((u, idx) => {
    const v = after[idx]!;
    return u.id === v.id
      && u.ref === v.ref
      && u.before === v.before
      && u.after === v.after
      && u.changedAt === v.changedAt
      && u.activityType === v.activityType;
  });
}

/**
 * Read the opening tree, the current Inspector head, or the full attribution chain.
 * Confirm PR identity after async reads. Unavailable evidence stays retryable.
 */
export async function readPostReviewRepairEvidence(
  input: ReadPostReviewRepairEvidenceInput,
): Promise<PostReviewRepairRemoteEvidence | null> {
  const parsed = parsePrUrl(input.prUrl);
  if (!parsed) return null;
  const { owner, repo, number } = parsed;
  const prResult = await fetchPr(input.cwd, owner, repo, number);
  const initialObservedAt = Date.now();
  if (!prResult.ok || !prResult.value) return null;
  const snapshot = prResult.value;
  const pr = toRemotePr(parsed.key, snapshot);
  if (snapshot.state !== "OPEN" || snapshot.headSha !== input.expectedHeadSha || !snapshot.headRefName || !snapshot.headRepository) {
    return { observedAt: initialObservedAt, pr, refUpdates: [], commits: new Map() };
  }

  const activity = input.currentOnly ? null : await readBranchRefActivity(input.cwd, snapshot.headRepository, `refs/heads/${snapshot.headRefName}`);
  if (!input.currentOnly && !activity) return null;
  let shas = [snapshot.headSha];
  if (activity) {
    const deliverySec = Math.floor(input.actionDeliveredAt / 1_000) * 1_000;
    const isNewPr = snapshot.createdAt !== null && snapshot.createdAt >= deliverySec;
    const walked = walkContiguousPushChain(
      activity.updates,
      `refs/heads/${snapshot.headRefName}`,
      input.expectedHeadSha,
      deliverySec,
      snapshot.createdAt ?? deliverySec,
      isNewPr,
      activity.truncated,
    );
    if (!walked.ok) {
      return {
        observedAt: initialObservedAt,
        pr,
        refUpdates: activity.updates,
        refUpdatesTruncated: activity.truncated,
        commits: new Map(),
      };
    }
    if (input.initialOnly) {
      const index = selectInitialPushIndex(walked.chain, snapshot.createdAt ?? deliverySec, input.actionDeliveredAt);
      const sha = walked.chain[index]?.after;
      const commits = new Map<string, PostReviewRepairCommitEvidence>();
      if (sha) {
        const result = await run(ghBin(), ["api", "--hostname", "github.com", `repos/${owner}/${repo}/git/commits/${sha}`],
          { cwd: input.cwd ?? undefined, timeoutMs: GH_TIMEOUT_MS });
        if (result.code !== 0 || result.overflowed || result.outcomeUnknown) return null;
        try {
          const commit = z.object({ sha: z.literal(sha), tree: z.object({ sha: z.string().regex(FULL_SHA) }) })
            .parse(JSON.parse(result.stdout));
          commits.set(sha, { oid: sha, treeOid: commit.tree.sha, ciFailures: [] });
        } catch { return null; }
      }
      const confirmation = await fetchPr(input.cwd, owner, repo, number);
      if (!confirmation.ok || !confirmation.value) return null;
      const confirmed = toRemotePr(parsed.key, confirmation.value);
      if (sameRemotePrIdentity(pr, confirmed).changed) return null;
      return { observedAt: Date.now(), pr: confirmed, refUpdates: activity.updates, refUpdatesTruncated: activity.truncated, commits };
    }
    shas = walked.chain.map((update) => update.after);
  }
  const batch = await readCommitEvidenceBatch(input.cwd, owner, repo, number, shas);
  if (!batch) return null;
  await hydrateOriginatingWorkflowRunPrs(input.cwd, `${owner}/${repo}`, number, shas.slice(0, -1), batch.commits);

  // Confirm live PR state, head, base, and CI checks after the activity and commit reads finish.
  const freshResult = await fetchPr(input.cwd, owner, repo, number);
  let observedAt = Date.now();
  if (!freshResult.ok || !freshResult.value) return null;
  let freshPr = toRemotePr(parsed.key, freshResult.value);
  const firstDrift = sameRemotePrIdentity(pr, freshPr);
  if (firstDrift.changed) {
    return {
      observedAt,
      pr: freshPr,
      ...(firstDrift.baseShaChanged ? { baseShaChangedDuringRead: true } : {}),
      refUpdates: [],
      commits: new Map(),
    };
  }
  const threadReadObservedAt = observedAt;
  const threadRead = batch.viewerLogin !== null
    ? await readAllReviewThreads(input.cwd, owner, repo, number, freshResult.value)
    : null;
  let reviewPages = 0;
  let cleanReviewOnHead = false;
  if (batch.viewerLogin !== null) {
    const cleanCheck = await cleanReviewExists(
      {
        cwd: input.cwd,
        owner,
        repo,
        number,
        snapshot: freshResult.value,
        login: batch.viewerLogin,
        headSha: freshPr.headSha,
      },
      async (before) => {
        if (reviewPages >= MAX_CLEAN_REVIEW_PAGES) {
          return { ok: false, error: "review history pagination limit reached" };
        }
        reviewPages++;
        return fetchReviewPage(input.cwd, owner, repo, number, before);
      },
    );
    cleanReviewOnHead = cleanCheck.ok && cleanCheck.value === true;
  }
  if (threadRead?.paginated || reviewPages > 0) {
    // Re-confirm live PR identity, checks, and page-1 Inspector threads after any
    // thread or review pagination await. Keep `observedAt` no later than the thread
    // snapshot so a pre-pagination thread count can never be stamped as newer than a reopen.
    const postPagination = await fetchPr(input.cwd, owner, repo, number);
    if (!postPagination.ok || !postPagination.value) return null;
    const latestPr = toRemotePr(parsed.key, postPagination.value);
    const secondDrift = sameRemotePrIdentity(pr, latestPr);
    if (secondDrift.changed) {
      return {
        observedAt: Date.now(),
        pr: latestPr,
        ...(secondDrift.baseShaChanged ? { baseShaChangedDuringRead: true } : {}),
        refUpdates: [],
        commits: new Map(),
      };
    }
    if (batch.viewerLogin !== null
      && !sameInspectorFirstPageThreads(freshResult.value.threads, postPagination.value.threads, batch.viewerLogin)) {
      return null;
    }
    freshPr = latestPr;
    observedAt = threadReadObservedAt;
  }
  // Confirm branch ref activity did not advance and revert to the same tip during verification.
  if (activity) {
    const confirmActivity = await readBranchRefActivity(input.cwd, snapshot.headRepository, `refs/heads/${snapshot.headRefName}`);
    if (!confirmActivity || confirmActivity.truncated !== activity.truncated || !sameRefUpdates(activity.updates, confirmActivity.updates)) {
      return null;
    }
  }
  const threadsVerified = threadRead !== null && batch.viewerLogin !== null;
  const allThreads = threadRead?.threads ?? [];
  const remoteThreads = threadsVerified
    ? extractRemoteThreads(batch.viewerLogin, allThreads, batch.commentCommits)
    : null;
  const threadByCommentId = new Map<string, PostReviewRepairRemoteThread>();
  const threadByCommentUrl = new Map<string, PostReviewRepairRemoteThread>();
  const threadIdsByKey = new Map<string, string[]>();
  if (remoteThreads) {
    for (const thread of remoteThreads) {
      if (thread.rootCommentId) threadByCommentId.set(thread.rootCommentId, thread);
      if (thread.rootCommentUrl) threadByCommentUrl.set(thread.rootCommentUrl, thread);
      const key = remoteThreadStateKey(thread.headSha, thread.fingerprint);
      const list = threadIdsByKey.get(key) ?? [];
      list.push(thread.threadId);
      threadIdsByKey.set(key, list);
    }
  }
  const remoteInspectorTriggers = batch.remoteInspectorTriggers.map((trigger) => {
    const byComment = (trigger.commentId ? threadByCommentId.get(trigger.commentId) : undefined)
      ?? (trigger.commentUrl ? threadByCommentUrl.get(trigger.commentUrl) : undefined);
    const ids = threadIdsByKey.get(remoteThreadStateKey(trigger.headSha, trigger.fingerprint));
    const fallbackThreadId = !trigger.commentId && !trigger.commentUrl && ids?.length === 1 ? ids[0]! : null;
    return {
      ...trigger,
      threadId: byComment?.threadId ?? fallbackThreadId,
      commentId: trigger.commentId ?? byComment?.rootCommentId ?? null,
      commentUrl: trigger.commentUrl ?? byComment?.rootCommentUrl ?? null,
    };
  });
  let openThreadCount: number | null = null;
  if (threadsVerified && batch.viewerLogin) {
    openThreadCount = 0;
    for (const thread of allThreads) {
      const first = thread.comments[0];
      if (!first || !isOurs(first, batch.viewerLogin)) continue;
      if (!thread.isResolved) openThreadCount++;
    }
  }
  return {
    observedAt,
    pr: freshPr,
    refUpdates: activity?.updates ?? [],
    refUpdatesTruncated: activity?.truncated,
    commits: batch.commits,
    remoteInspectorTriggers,
    remoteCleanReviewTimes: batch.remoteCleanReviewTimes,
    remoteThreads,
    remoteInspectorStatus: {
      threadsVerified,
      openThreadCount,
      cleanReviewOnHead,
    },
  };
}

export interface RemoteInspectorThreadResolution {
  fingerprint: string;
  rootCommentUrl: string | null;
  isResolved: boolean;
}

/**
 * Read fresh GitHub review-thread resolution state for our own Inspector postings on an
 * open pull request head, failing closed on head mismatch, closed state, read error, or
 * truncated thread pages.
 */
export async function readFreshInspectorThreadResolutions(input: {
  cwd: string | null;
  prUrl: string;
  expectedPrKey: string;
  expectedHeadSha: string;
}): Promise<{ threads: RemoteInspectorThreadResolution[]; openThreadCount: number } | null> {
  const parsed = parsePrUrl(input.prUrl);
  if (!parsed || parsed.key.toLowerCase() !== input.expectedPrKey.toLowerCase()) return null;
  const [prResult, login] = await Promise.all([
    fetchPr(input.cwd, parsed.owner, parsed.repo, parsed.number),
    authenticatedLogin(input.cwd),
  ]);
  if (!prResult.ok || !prResult.value || !login) return null;
  const snapshot = prResult.value;
  if (snapshot.state !== "OPEN" || snapshot.headSha !== input.expectedHeadSha) {
    return null;
  }
  const threadRead = await readAllReviewThreads(input.cwd, parsed.owner, parsed.repo, parsed.number, snapshot);
  if (!threadRead) return null;
  const threads: RemoteInspectorThreadResolution[] = [];
  let openThreadCount = 0;
  for (const thread of threadRead.threads) {
    const first = thread.comments[0];
    if (!first || !isOurs(first, login)) continue;
    const fp = parseMarker(first.body)?.fingerprint;
    if (!fp || fp === CLEAN_REVIEW_FINGERPRINT) continue;
    if (!thread.isResolved) openThreadCount++;
    threads.push({
      fingerprint: fp,
      rootCommentUrl: first.url ?? null,
      isResolved: thread.isResolved,
    });
  }
  return { threads, openThreadCount };
}
