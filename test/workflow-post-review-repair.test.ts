// Option 2 post-review attributable CI/Inspector repair gates (PR #2369 regression and negative cases).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import {
  WorkflowInspectorGateStateSchema,
  SETTLED,
  getWorkflowPolicy,
  setWorkflowPolicy,
  waitFor,
  waitingActionAttemptId,
  harness,
  runToAction,
  observeCleanInspectorReview,
} from "./helpers/session-action-harness.ts";
import { SessionActionCompletedOutputSchema } from "../src/shared/protocol.ts";
import { duplicatePublicationProof } from "../src/server/workflows/duplicate-publication.ts";
import {
  extractAttributableCiFailures,
  extractRemoteCommentCommits,
  extractRemoteInspectorTriggers,
  extractRemoteThreads,
  postReviewRepairRefusal,
  publishesPostReviewRepairs,
  readFreshInspectorThreadResolutions,
  readPostReviewRepairEvidence,
  verifyPostReviewRepairProof,
  type PostReviewRepairCommitEvidence,
  type PostReviewRepairProofInput,
  type PostReviewRepairPushUpdate,
  type PostReviewRepairRemoteInspectorStatus,
  type PostReviewRepairRemoteThread,
} from "../src/server/workflows/post-review-repair.ts";
import { BODY_ONLY_FINDINGS_MARKER, CLEAN_REVIEW_FINGERPRINT, formatMarker, reviewHeader } from "../src/server/inspector/marker.ts";
import { acceptedInspectorRepair } from "../src/server/workflows/inspector-repair-proof.ts";

// Synthetic 40-char SHAs mirroring the PR #2369 commit prefixes (historical context only).
const R21_HEAD = "0000000000000000000000000000000000000021";
const A96_HEAD = "a96cfc88b0000000000000000000000000000000";
const FIX1_HEAD = "3a528221a0000000000000000000000000000000";
const FIX2_HEAD = "acdddb04e0000000000000000000000000000000";
const FIX3_HEAD = "b157850f60000000000000000000000000000000";
const INSP_FIX_HEAD = "c0ffee1230000000000000000000000000000000";
const EXTRA_EDIT_HEAD = "deadbeef00000000000000000000000000000000";
const ZERO_SHA = "0".repeat(40);

const TREE_R21 = "11".repeat(20);
const CLEAN_REMOTE_INSPECTOR_STATUS: PostReviewRepairRemoteInspectorStatus = {
  threadsVerified: true,
  openThreadCount: 0,
  cleanReviewOnHead: true,
};
const TREE_R22 = "22".repeat(20);
const TREE_FIX1 = "31".repeat(20);
const TREE_FIX2 = "32".repeat(20);
const TREE_FIX3 = "33".repeat(20);
const TREE_INSP_FIX = "44".repeat(20);
const TREE_EXTRA = "55".repeat(20);

const PR_KEY = "teamupstart/mission-control#2369";
const BRANCH = "feature";
const REF = `refs/heads/${BRANCH}`;

function pr2369ProofInput(overrides: Partial<PostReviewRepairProofInput> = {}): PostReviewRepairProofInput {
  const deliveryAt = 1_700_000_100_000;
  const refUpdates: PostReviewRepairPushUpdate[] = [
    { id: 4, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
    { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
    { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: deliveryAt + 30_000, activityType: "push" },
    { id: 1, ref: REF, before: R21_HEAD, after: A96_HEAD, changedAt: deliveryAt + 5_000, activityType: "push" },
    { id: 0, ref: REF, before: ZERO_SHA, after: R21_HEAD, changedAt: deliveryAt - 60_000, activityType: "branch_creation" },
  ];
  const commits = new Map<string, PostReviewRepairCommitEvidence>([
    [R21_HEAD, { oid: R21_HEAD, treeOid: TREE_R21, ciFailures: [] }],
    [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: BRANCH, event: "pull_request", repository: "teamupstart/mission-control", pullRequestNumbers: [2369], workflowRunPullRequestNumbers: [2369] }] }],
    [FIX1_HEAD, { oid: FIX1_HEAD, treeOid: TREE_FIX1, ciFailures: [{ startedAt: deliveryAt + 40_000, completedAt: deliveryAt + 50_000, branchName: BRANCH, event: "pull_request", repository: "teamupstart/mission-control", pullRequestNumbers: [2369], workflowRunPullRequestNumbers: [2369] }] }],
    [FIX2_HEAD, { oid: FIX2_HEAD, treeOid: TREE_FIX2, ciFailures: [{ startedAt: deliveryAt + 70_000, completedAt: deliveryAt + 80_000, branchName: BRANCH, event: "pull_request", repository: "teamupstart/mission-control", pullRequestNumbers: [2369], workflowRunPullRequestNumbers: [2369] }] }],
    [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
  ]);
  return {
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX3_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX3,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryAt,
    minimumObservedAt: deliveryAt + 100_000,
    observedAt: deliveryAt + 105_000,
    pr: {
      key: PR_KEY,
      state: "OPEN",
      headSha: FIX3_HEAD,
      headTreeOid: TREE_FIX3,
      headRefName: BRANCH,
      headRepository: "teamupstart/mission-control",
      baseRefName: "main",
      defaultBranch: "main",
      createdAt: deliveryAt - 60_000,
      checks: "passing",
    },
    refUpdates,
    commits,
    inspectorTriggers: [],
    ...overrides,
  };
}

// ---- pure proof verification unit tests ---------------------------------------------------------

test("verifyPostReviewRepairProof accepts the PR #2369 attributable CI repair chain", () => {
  const verdict = verifyPostReviewRepairProof(pr2369ProofInput());
  assert.equal(verdict.kind, "accepted");
  assert.equal(verdict.initialPushHeadSha, A96_HEAD);
  assert.equal(verdict.headSha, FIX3_HEAD);
  assert.equal(verdict.headTreeOid, TREE_FIX3);
  assert.equal(verdict.baseRefName, "main");
  assert.equal(verdict.ciChecks, "passing");
  assert.deepEqual(verdict.repairChain, [
    { from: A96_HEAD, to: FIX1_HEAD, trigger: "ci" },
    { from: FIX1_HEAD, to: FIX2_HEAD, trigger: "ci" },
    { from: FIX2_HEAD, to: FIX3_HEAD, trigger: "ci" },
  ]);
});

test("verifyPostReviewRepairProof accepts a newly opened PR whose initial push matched the reviewed tree", () => {
  const deliveryAt = 1_700_000_100_000;
  const base = pr2369ProofInput();
  const verdict = verifyPostReviewRepairProof({
    ...base,
    pr: { ...base.pr, createdAt: deliveryAt + 6_000 },
    refUpdates: [
      { id: 4, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
      { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
      { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: deliveryAt + 30_000, activityType: "push" },
      { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: deliveryAt + 5_000, activityType: "branch_creation" },
    ],
  });
  assert.equal(verdict.kind, "accepted");
  assert.equal(verdict.initialPushHeadSha, A96_HEAD);
  assert.equal(verdict.repairChain.length, 3);
});

test("verifyPostReviewRepairProof selects the earliest push when GitHub timestamps tie at PR creation", () => {
  const deliveryAt = 1_700_000_100_000;
  const creationTime = deliveryAt + 6_000;
  const base = pr2369ProofInput();

  // Tied creation second: non-matching first push followed by matching second push must be rejected.
  const commitsWithExtra = new Map(base.commits);
  commitsWithExtra.set(EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] });
  const nonMatchingFirst = verifyPostReviewRepairProof({
    ...base,
    pr: { ...base.pr, createdAt: creationTime },
    commits: commitsWithExtra,
    refUpdates: [
      { id: 5, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
      { id: 4, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
      { id: 3, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: deliveryAt + 30_000, activityType: "push" },
      { id: 2, ref: REF, before: EXTRA_EDIT_HEAD, after: A96_HEAD, changedAt: creationTime, activityType: "push" },
      { id: 1, ref: REF, before: ZERO_SHA, after: EXTRA_EDIT_HEAD, changedAt: creationTime, activityType: "branch_creation" },
    ],
  });
  assert.equal(nonMatchingFirst.kind, "rejected");
  assert.equal(nonMatchingFirst.reason, "unproven_initial_match");

  // Newly opened PR: if BOTH the reviewed push (A96_HEAD) and a subsequent fix push (FIX1_HEAD)
  // occurred before (or in the same second as) PR creation, we cannot prove the PR ever carried
  // the Persona-reviewed tree and must reject as unproven_initial_match.
  for (const secondPushAt of [creationTime, deliveryAt + 15_000]) {
    const prCreated = secondPushAt === creationTime ? creationTime : deliveryAt + 20_000;
    const commitsBothBeforeOpen = new Map(base.commits);
    commitsBothBeforeOpen.set(A96_HEAD, {
      oid: A96_HEAD,
      treeOid: TREE_R22,
      ciFailures: [{
        startedAt: deliveryAt + 7_000,
        completedAt: deliveryAt + 12_000,
        branchName: BRANCH,
        repository: "teamupstart/mission-control",
        event: "push",
        pushBeforeSha: ZERO_SHA,
        pushAfterSha: A96_HEAD,
      }],
    });
    const openedOnFix = verifyPostReviewRepairProof({
      ...base,
      pr: { ...base.pr, createdAt: prCreated },
      commits: commitsBothBeforeOpen,
      refUpdates: [
        { id: 4, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
        { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
        { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: secondPushAt, activityType: "push" },
        { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: creationTime, activityType: "branch_creation" },
      ],
    });
    assert.equal(openedOnFix.kind, "rejected");
    assert.equal(openedOnFix.reason, "unproven_initial_match");
  }

  // Tied creation second: matching first push followed by a push after creationTime with only a
  // historical CI failure (predating A96_HEAD's push) proves A96_HEAD was selected as the initial
  // push (rejects as unexplained_edit, not unproven_initial_match) and excludes historical failures.
  const commitsHistoricalFailure = new Map(base.commits);
  commitsHistoricalFailure.set(A96_HEAD, {
    oid: A96_HEAD,
    treeOid: TREE_R22,
    ciFailures: [
      { startedAt: creationTime - 2_000, completedAt: creationTime - 1_000, branchName: BRANCH, repository: "teamupstart/mission-control", pullRequestNumbers: [2369] },
      { startedAt: creationTime, completedAt: creationTime, branchName: BRANCH, repository: "teamupstart/mission-control", pullRequestNumbers: [2369] },
    ],
  });
  const tiedHistoricalFailure = verifyPostReviewRepairProof({
    ...base,
    pr: { ...base.pr, createdAt: creationTime },
    commits: commitsHistoricalFailure,
    refUpdates: [
      { id: 4, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
      { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
      { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: creationTime + 2_000, activityType: "push" },
      { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: creationTime, activityType: "branch_creation" },
    ],
  });
  assert.equal(tiedHistoricalFailure.kind, "rejected");
  assert.equal(tiedHistoricalFailure.reason, "unexplained_edit");

  // Tied creation second: a CI check whose startedAt equals or falls within the same truncated
  // second as the superseded push cannot be ordered after that push and must be rejected.
  for (const ambiguousStart of [creationTime, creationTime + 500]) {
    const commitsAmbiguousStart = new Map(base.commits);
    commitsAmbiguousStart.set(A96_HEAD, {
      oid: A96_HEAD,
      treeOid: TREE_R22,
      ciFailures: [{ startedAt: ambiguousStart, completedAt: creationTime + 1_000, branchName: BRANCH, repository: "teamupstart/mission-control", pullRequestNumbers: [2369] }],
    });
    const equalStartRejected = verifyPostReviewRepairProof({
      ...base,
      pr: { ...base.pr, createdAt: creationTime },
      commits: commitsAmbiguousStart,
      refUpdates: [
        { id: 4, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
        { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
        { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: creationTime + 2_000, activityType: "push" },
        { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: creationTime, activityType: "branch_creation" },
      ],
    });
    assert.equal(equalStartRejected.kind, "rejected");
    assert.equal(equalStartRejected.reason, "unexplained_edit");
  }

  // Tied creation second: matching first push followed by an attributable repair whose CI check
  // started strictly after the superseded push's 1-second timestamp window preserves the first
  // push as the reviewed head.
  const commitsTiedRepair = new Map(base.commits);
  commitsTiedRepair.set(A96_HEAD, {
    oid: A96_HEAD,
    treeOid: TREE_R22,
    ciFailures: [{ startedAt: creationTime + 1_000, completedAt: creationTime + 1_500, branchName: BRANCH, repository: "teamupstart/mission-control", pullRequestNumbers: [2369] }],
  });
  const matchingFirst = verifyPostReviewRepairProof({
    ...base,
    pr: { ...base.pr, createdAt: creationTime },
    commits: commitsTiedRepair,
    refUpdates: [
      { id: 4, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
      { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
      { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: creationTime + 2_000, activityType: "push" },
      { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: creationTime, activityType: "branch_creation" },
    ],
  });
  assert.equal(matchingFirst.kind, "accepted");
  assert.equal(matchingFirst.initialPushHeadSha, A96_HEAD);
  assert.deepEqual(matchingFirst.repairChain[0], { from: A96_HEAD, to: FIX1_HEAD, trigger: "ci" });
  assert.equal(matchingFirst.repairChain.length, 3);

  // Newly opened PR: an earlier non-matching push after delivery followed by a later matching push
  // before PR creation must still be rejected as unproven_initial_match.
  const earlierUnreviewedBeforeCreate = verifyPostReviewRepairProof({
    ...base,
    pr: { ...base.pr, createdAt: deliveryAt + 20_000 },
    commits: commitsWithExtra,
    refUpdates: [
      { id: 5, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
      { id: 4, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
      { id: 3, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: deliveryAt + 30_000, activityType: "push" },
      { id: 2, ref: REF, before: EXTRA_EDIT_HEAD, after: A96_HEAD, changedAt: deliveryAt + 15_000, activityType: "push" },
      { id: 1, ref: REF, before: ZERO_SHA, after: EXTRA_EDIT_HEAD, changedAt: deliveryAt + 5_000, activityType: "branch_creation" },
    ],
  });
  assert.equal(earlierUnreviewedBeforeCreate.kind, "rejected");
  assert.equal(earlierUnreviewedBeforeCreate.reason, "unproven_initial_match");

  // Newly opened PR: an unreviewed push after delivery followed by branch deletion and recreation
  // at the reviewed head before PR creation must be rejected as unproven_initial_match.
  const recreatedBeforeCreate = verifyPostReviewRepairProof({
    ...base,
    pr: { ...base.pr, createdAt: deliveryAt + 20_000 },
    commits: commitsWithExtra,
    refUpdates: [
      { id: 6, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
      { id: 5, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
      { id: 4, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: deliveryAt + 30_000, activityType: "push" },
      { id: 3, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: deliveryAt + 15_000, activityType: "branch_creation" },
      { id: 2, ref: REF, before: EXTRA_EDIT_HEAD, after: ZERO_SHA, changedAt: deliveryAt + 10_000, activityType: "branch_deletion" },
      { id: 1, ref: REF, before: ZERO_SHA, after: EXTRA_EDIT_HEAD, changedAt: deliveryAt + 5_000, activityType: "branch_creation" },
    ],
  });
  assert.equal(recreatedBeforeCreate.kind, "rejected");
  assert.equal(recreatedBeforeCreate.reason, "unproven_initial_match");

  // Newly opened PR: branch creation at or after delivery with truncated activity cannot rule out
  // an earlier post-delivery push and deletion, so it fails closed.
  const truncatedNewBranch = verifyPostReviewRepairProof({
    ...base,
    pr: { ...base.pr, createdAt: deliveryAt + 20_000 },
    refUpdatesTruncated: true,
    refUpdates: [
      { id: 4, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
      { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
      { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: deliveryAt + 30_000, activityType: "push" },
      { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: deliveryAt + 15_000, activityType: "branch_creation" },
    ],
  });
  assert.equal(truncatedNewBranch.kind, "rejected");
  assert.equal(truncatedNewBranch.reason, "unproven_initial_match");

  // Standing branch head matching the reviewed tree BEFORE publication delivery cannot excuse a
  // non-matching first push AFTER publication delivery, even if the standing head had a CI failure.
  const standingBeforeDelivery = verifyPostReviewRepairProof({
    ...base,
    refUpdates: [
      { id: 3, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
      { id: 2, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
      { id: 1, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: deliveryAt + 30_000, activityType: "push" },
      { id: 0, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: deliveryAt - 60_000, activityType: "branch_creation" },
    ],
  });
  assert.equal(standingBeforeDelivery.kind, "rejected");
  assert.equal(standingBeforeDelivery.reason, "unproven_initial_match");

  // Sub-second publication delivery boundary: when actionDeliveredAt falls mid-second, a matching
  // push timestamped at the start of that second could have preceded delivery, so it fails closed.
  const midSecondDelivery = deliveryAt + 500;
  const ambiguousDeliverySecond = verifyPostReviewRepairProof({
    ...base,
    actionDeliveredAt: midSecondDelivery,
    refUpdates: [
      { id: 4, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
      { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
      { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: deliveryAt + 30_000, activityType: "push" },
      { id: 1, ref: REF, before: R21_HEAD, after: A96_HEAD, changedAt: deliveryAt, activityType: "push" },
      { id: 0, ref: REF, before: ZERO_SHA, after: R21_HEAD, changedAt: deliveryAt - 60_000, activityType: "branch_creation" },
    ],
  });
  assert.equal(ambiguousDeliverySecond.kind, "rejected");
  assert.equal(ambiguousDeliverySecond.reason, "unproven_initial_match");

  // A matching push at the next whole second strictly after mid-second delivery is unambiguous.
  const unambiguousNextSecond = verifyPostReviewRepairProof({
    ...base,
    actionDeliveredAt: midSecondDelivery,
    refUpdates: [
      { id: 4, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
      { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
      { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: deliveryAt + 30_000, activityType: "push" },
      { id: 1, ref: REF, before: R21_HEAD, after: A96_HEAD, changedAt: deliveryAt + 1_000, activityType: "push" },
      { id: 0, ref: REF, before: ZERO_SHA, after: R21_HEAD, changedAt: deliveryAt - 60_000, activityType: "branch_creation" },
    ],
  });
  assert.equal(unambiguousNextSecond.kind, "accepted");
  assert.equal(unambiguousNextSecond.initialPushHeadSha, A96_HEAD);
});

test("verifyPostReviewRepairProof enforces strict Inspector posting, open-interval, resolution, and clean-review boundaries", () => {
  const base = pr2369ProofInput();
  const deliveryAt = base.actionDeliveredAt;
  const pushAt = deliveryAt + 90_000;
  const noCiOnFix2 = new Map(base.commits);
  noCiOnFix2.set(FIX2_HEAD, { oid: FIX2_HEAD, treeOid: TREE_FIX2, ciFailures: [] });

  // Posted timestamp tied with push timestamp cannot prove the finding preceded the push.
  const tiedPosted = verifyPostReviewRepairProof({
    ...base,
    commits: noCiOnFix2,
    inspectorTriggers: [{ headSha: FIX2_HEAD, fingerprint: "fp-2", postedAt: pushAt, openUntil: pushAt + 5_000, resolvedAt: null }],
  });
  assert.equal(tiedPosted.kind, "rejected");
  assert.equal(tiedPosted.reason, "unexplained_edit");

  // Resolution strictly before the push or within the push's 1-second truncated timestamp window
  // (e.g., +200ms inside [pushAt, pushAt + 1000)) cannot be ordered after the push and must hold.
  // Supply an otherwise qualifying openUntil when varying resolvedAt so the cutoff is isolated.
  for (const resolvedBeforeCutoff of [pushAt - 5_000, pushAt - 1, pushAt, pushAt + 200, pushAt + 999]) {
    const resolvedInWindow = verifyPostReviewRepairProof({
      ...base,
      commits: noCiOnFix2,
      inspectorTriggers: [{ headSha: FIX2_HEAD, fingerprint: "fp-2", postedAt: pushAt - 10_000, openUntil: pushAt + 5_000, resolvedAt: resolvedBeforeCutoff }],
    });
    assert.equal(resolvedInWindow.kind, "rejected");
    assert.equal(resolvedInWindow.reason, "unexplained_edit");
  }
  for (const withinPushSecond of [pushAt, pushAt + 200, pushAt + 999]) {
    const openInWindow = verifyPostReviewRepairProof({
      ...base,
      commits: noCiOnFix2,
      inspectorTriggers: [{ headSha: FIX2_HEAD, fingerprint: "fp-2", postedAt: pushAt - 10_000, openUntil: withinPushSecond, resolvedAt: null }],
    });
    assert.equal(openInWindow.kind, "rejected");
    assert.equal(openInWindow.reason, "unexplained_edit");
  }

  // A first-observed resolution timestamp alone (without an observed post-push open witness)
  // cannot establish push attribution even when the timestamp falls after pushAt and GitHub
  // reports the thread resolved, because the thread may have been resolved before the push.
  const resolutionOnlyAfterPush = verifyPostReviewRepairProof({
    ...base,
    commits: noCiOnFix2,
    inspectorTriggers: [{ headSha: FIX2_HEAD, fingerprint: "fp-2", threadId: "t-fix2", postedAt: pushAt - 10_000, openUntil: null, resolvedAt: pushAt + 5_000 }],
    remoteThreads: [{ threadId: "t-fix2", headSha: FIX2_HEAD, fingerprint: "fp-2", isResolved: true, postedAt: pushAt - 10_000 }],
  });
  assert.equal(resolutionOnlyAfterPush.kind, "rejected");
  assert.equal(resolutionOnlyAfterPush.reason, "unexplained_edit");

  const resolvedTimestampWhileStillOpen = verifyPostReviewRepairProof({
    ...base,
    commits: noCiOnFix2,
    inspectorTriggers: [{ headSha: FIX2_HEAD, fingerprint: "fp-2", threadId: "t-fix2", postedAt: pushAt - 10_000, openUntil: null, resolvedAt: pushAt + 5_000 }],
    remoteThreads: [{ threadId: "t-fix2", headSha: FIX2_HEAD, fingerprint: "fp-2", isResolved: false, postedAt: pushAt - 10_000 }],
  });
  assert.equal(resolvedTimestampWhileStillOpen.kind, "rejected");
  assert.equal(resolvedTimestampWhileStillOpen.reason, "unexplained_edit");

  // Posted strictly before and proven open strictly after (with no earlier resolution) attributes the push.
  const strictBounds = verifyPostReviewRepairProof({
    ...base,
    commits: noCiOnFix2,
    inspectorTriggers: [{ headSha: FIX2_HEAD, fingerprint: "fp-2", postedAt: pushAt - 1_000, openUntil: pushAt + 1_000, resolvedAt: pushAt + 1_000 }],
  });
  assert.equal(strictBounds.kind, "accepted");
  assert.deepEqual(strictBounds.repairChain.at(-1), { from: FIX2_HEAD, to: FIX3_HEAD, trigger: "inspector" });

  // A GitHub clean review on FIX2_HEAD before pushAt overrides an open-interval trigger on FIX2_HEAD.
  const cappedByCleanReview = verifyPostReviewRepairProof({
    ...base,
    commits: noCiOnFix2,
    inspectorTriggers: [{ headSha: FIX2_HEAD, fingerprint: "fp-2", threadId: "t-fix2", postedAt: pushAt - 20_000, openUntil: pushAt + 5_000, resolvedAt: null }],
    remoteCleanReviewTimes: new Map([[FIX2_HEAD, [pushAt - 5_000]]]),
    remoteThreads: [{ threadId: "t-fix2", headSha: FIX2_HEAD, fingerprint: "fp-2", isResolved: false, postedAt: pushAt - 20_000 }],
  });
  assert.equal(cappedByCleanReview.kind, "rejected");
  assert.equal(cappedByCleanReview.reason, "unexplained_edit");

  // A GitHub clean review posted AFTER pushAt never supplies open-interval proof when openUntil is null.
  const cleanReviewAfterPushCannotValidate = verifyPostReviewRepairProof({
    ...base,
    commits: noCiOnFix2,
    inspectorTriggers: [{ headSha: FIX2_HEAD, fingerprint: "fp-2", threadId: "t-fix2", postedAt: pushAt - 20_000, openUntil: null, resolvedAt: null }],
    remoteCleanReviewTimes: new Map([[FIX2_HEAD, [pushAt + 10_000]]]),
    remoteThreads: [{ threadId: "t-fix2", headSha: FIX2_HEAD, fingerprint: "fp-2", isResolved: true, postedAt: pushAt - 20_000 }],
  });
  assert.equal(cleanReviewAfterPushCannotValidate.kind, "rejected");
  assert.equal(cleanReviewAfterPushCannotValidate.reason, "unexplained_edit");

  // A bare readback `isResolved: false` on GitHub without open-interval proof cannot rule out
  // resolve-before-push + reopen-after-push, so it must fail closed.
  const bareOpenAtReadback = verifyPostReviewRepairProof({
    ...base,
    commits: noCiOnFix2,
    inspectorTriggers: [{ headSha: FIX2_HEAD, fingerprint: "fp-2", threadId: "t-fix2", postedAt: pushAt - 20_000, openUntil: null, resolvedAt: null }],
    remoteThreads: [{ threadId: "t-fix2", headSha: FIX2_HEAD, fingerprint: "fp-2", isResolved: false, postedAt: pushAt - 20_000 }],
  });
  assert.equal(bareOpenAtReadback.kind, "rejected");
  assert.equal(bareOpenAtReadback.reason, "unexplained_edit");

  // When the local ledger row is still open with no recorded resolution (awaitingOpenObservation)
  // and GitHub confirms that exact thread is still open, hold as stale_or_missing_proof rather
  // than unexplained_edit so the gate waits for the Inspector worker's open-thread observation.
  const pendingOpenObservation = verifyPostReviewRepairProof({
    ...base,
    commits: noCiOnFix2,
    inspectorTriggers: [{
      headSha: FIX2_HEAD,
      fingerprint: "fp-2",
      threadId: "t-fix2",
      postedAt: pushAt - 20_000,
      openUntil: null,
      resolvedAt: null,
      awaitingOpenObservation: true,
    }],
    remoteThreads: [{ threadId: "t-fix2", headSha: FIX2_HEAD, fingerprint: "fp-2", isResolved: false, postedAt: pushAt - 20_000 }],
  });
  assert.equal(pendingOpenObservation.kind, "rejected");
  assert.equal(pendingOpenObservation.reason, "stale_or_missing_proof");

  // Resolution before push followed by reopen (monotonic resolvedAt <= pushAt) must reject even if
  // GitHub readback sees isResolved: false and a later timestamp is supplied.
  const resolvedBeforePushThenReopened = verifyPostReviewRepairProof({
    ...base,
    commits: noCiOnFix2,
    inspectorTriggers: [{ headSha: FIX2_HEAD, fingerprint: "fp-2", threadId: "t-fix2", postedAt: pushAt - 20_000, openUntil: pushAt + 10_000, resolvedAt: pushAt - 5_000 }],
    remoteThreads: [{ threadId: "t-fix2", headSha: FIX2_HEAD, fingerprint: "fp-2", isResolved: false, postedAt: pushAt - 20_000 }],
  });
  assert.equal(resolvedBeforePushThenReopened.kind, "rejected");
  assert.equal(resolvedBeforePushThenReopened.reason, "unexplained_edit");

  // Thread-bound explicit open-interval proof on the exact superseded head accepts.
  const openIntervalProven = verifyPostReviewRepairProof({
    ...base,
    commits: noCiOnFix2,
    inspectorTriggers: [{ headSha: FIX2_HEAD, fingerprint: "fp-2", threadId: "t-fix2", postedAt: pushAt - 20_000, openUntil: pushAt + 5_000, resolvedAt: null }],
    remoteThreads: [{ threadId: "t-fix2", headSha: FIX2_HEAD, fingerprint: "fp-2", isResolved: false, postedAt: pushAt - 20_000 }],
  });
  assert.equal(openIntervalProven.kind, "accepted");
  assert.deepEqual(openIntervalProven.repairChain.at(-1), { from: FIX2_HEAD, to: FIX3_HEAD, trigger: "inspector" });

  // A later open thread with the SAME fingerprint on a later head (FIX3_HEAD) cannot validate
  // a resolved older thread on the superseded head (FIX2_HEAD).
  const marker1 = formatMarker({ id: "c-fix2", fingerprint: "fp-2", round: 1 });
  const marker2 = formatMarker({ id: "c-fix3", fingerprint: "fp-2", round: 2 });
  const commentCommits = extractRemoteCommentCommits("Jordan7265", [
    {
      author: { login: "Jordan7265" },
      commit: { oid: FIX2_HEAD },
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: [{ id: "node-fix2", url: "https://github.com/o/r/pull/1#r1", body: `${marker1}\nOld`, author: { login: "Jordan7265" } }],
      },
    },
    {
      author: { login: "Jordan7265" },
      commit: { oid: FIX3_HEAD },
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: [{ id: "node-fix3", url: "https://github.com/o/r/pull/1#r2", body: `${marker2}\nNew`, author: { login: "Jordan7265" } }],
      },
    },
  ]);
  const commitScopedThreads = extractRemoteThreads("Jordan7265", [
    {
      id: "t-old", isResolved: true, path: "src/a.ts",
      comments: [{ id: "node-fix2", url: "https://github.com/o/r/pull/1#r1", databaseId: 1, body: `${marker1}\nOld`, author: "Jordan7265", createdAt: "2026-04-12T10:01:00Z" }],
    },
    {
      id: "t-new", isResolved: false, path: "src/a.ts",
      comments: [{ id: "node-fix3", url: "https://github.com/o/r/pull/1#r2", databaseId: 2, body: `${marker2}\nNew`, author: "Jordan7265", createdAt: "2026-04-12T10:04:00Z" }],
    },
  ], commentCommits);
  assert.deepEqual(commitScopedThreads.map((t) => ({ id: t.threadId, headSha: t.headSha, fp: t.fingerprint, isResolved: t.isResolved })), [
    { id: "t-old", headSha: FIX2_HEAD, fp: "fp-2", isResolved: true },
    { id: "t-new", headSha: FIX3_HEAD, fp: "fp-2", isResolved: false },
  ]);
  const laterSameFingerprintCannotValidateOlder = verifyPostReviewRepairProof({
    ...base,
    commits: noCiOnFix2,
    inspectorTriggers: [{ headSha: FIX2_HEAD, fingerprint: "fp-2", threadId: "t-new", postedAt: pushAt - 20_000, openUntil: pushAt + 5_000, resolvedAt: null }],
    remoteThreads: commitScopedThreads,
  });
  assert.equal(laterSameFingerprintCannotValidateOlder.kind, "rejected");
  assert.equal(laterSameFingerprintCannotValidateOlder.reason, "unexplained_edit");

  // If GitHub thread state is unavailable (null), Inspector attribution fails closed as stale_or_missing_proof.
  const missingThreadState = verifyPostReviewRepairProof({
    ...base,
    commits: noCiOnFix2,
    inspectorTriggers: [{ headSha: FIX2_HEAD, fingerprint: "fp-2", postedAt: pushAt - 20_000, openUntil: pushAt + 5_000, resolvedAt: null }],
    remoteThreads: null,
  });
  assert.equal(missingThreadState.kind, "rejected");
  assert.equal(missingThreadState.reason, "stale_or_missing_proof");
});

test("verifyPostReviewRepairProof accepts a follow-up Inspector repair after CI fixes", () => {
  const base = pr2369ProofInput();
  const deliveryAt = base.actionDeliveredAt;
  const commits = new Map(base.commits);
  commits.set(INSP_FIX_HEAD, { oid: INSP_FIX_HEAD, treeOid: TREE_INSP_FIX, ciFailures: [] });
  const verdict = verifyPostReviewRepairProof({
    ...base,
    expectedHeadSha: INSP_FIX_HEAD,
    expectedPublishedTreeOid: TREE_INSP_FIX,
    pr: { ...base.pr, headSha: INSP_FIX_HEAD, headTreeOid: TREE_INSP_FIX, checks: "passing" },
    refUpdates: [
      { id: 5, ref: REF, before: FIX3_HEAD, after: INSP_FIX_HEAD, changedAt: deliveryAt + 140_000, activityType: "push" },
      ...base.refUpdates,
    ],
    commits,
    inspectorTriggers: [
      { headSha: FIX3_HEAD, fingerprint: "fp-fix3", postedAt: deliveryAt + 110_000, openUntil: deliveryAt + 150_000, resolvedAt: deliveryAt + 150_000 },
    ],
  });
  assert.equal(verdict.kind, "accepted");
  assert.deepEqual(verdict.repairChain.at(-1), { from: FIX3_HEAD, to: INSP_FIX_HEAD, trigger: "inspector" });

  // One open Inspector finding bound to FIX3_HEAD must NOT attribute a second push on INSP_FIX_HEAD.
  commits.set(EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] });
  const extraAfterOpenFinding = verifyPostReviewRepairProof({
    ...base,
    expectedHeadSha: EXTRA_EDIT_HEAD,
    expectedPublishedTreeOid: TREE_EXTRA,
    pr: { ...base.pr, headSha: EXTRA_EDIT_HEAD, headTreeOid: TREE_EXTRA, checks: "passing" },
    refUpdates: [
      { id: 6, ref: REF, before: INSP_FIX_HEAD, after: EXTRA_EDIT_HEAD, changedAt: deliveryAt + 145_000, activityType: "push" },
      { id: 5, ref: REF, before: FIX3_HEAD, after: INSP_FIX_HEAD, changedAt: deliveryAt + 140_000, activityType: "push" },
      ...base.refUpdates,
    ],
    commits,
    inspectorTriggers: [
      { headSha: FIX3_HEAD, fingerprint: "fp-fix3", postedAt: deliveryAt + 110_000, openUntil: deliveryAt + 150_000, resolvedAt: null },
    ],
  });
  assert.equal(extraAfterOpenFinding.kind, "rejected");
  assert.equal(extraAfterOpenFinding.reason, "unexplained_edit");
});

test("verifyPostReviewRepairProof rejects unproven initial match, unexplained edits, and stale/mismatched PR facts", () => {
  const base = pr2369ProofInput();
  const deliveryAt = base.actionDeliveredAt;

  // 1. First push never matched the Persona-reviewed tree (pushed FIX3 directly).
  const directPush = verifyPostReviewRepairProof({
    ...base,
    refUpdates: [
      { id: 1, ref: REF, before: R21_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 5_000, activityType: "push" },
      { id: 0, ref: REF, before: ZERO_SHA, after: R21_HEAD, changedAt: deliveryAt - 60_000, activityType: "branch_creation" },
    ],
  });
  assert.equal(directPush.kind, "rejected");
  assert.equal(directPush.reason, "unproven_initial_match");

  // 2. Non-matching commit pushed first, then matching commit later.
  const commitsWithExtra = new Map(base.commits);
  commitsWithExtra.set(EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] });
  const wrongFirstPush = verifyPostReviewRepairProof({
    ...base,
    commits: commitsWithExtra,
    refUpdates: [
      ...base.refUpdates.slice(0, 3),
      { id: 10, ref: REF, before: EXTRA_EDIT_HEAD, after: A96_HEAD, changedAt: deliveryAt + 10_000, activityType: "push" },
      { id: 9, ref: REF, before: R21_HEAD, after: EXTRA_EDIT_HEAD, changedAt: deliveryAt + 2_000, activityType: "push" },
      { id: 0, ref: REF, before: ZERO_SHA, after: R21_HEAD, changedAt: deliveryAt - 60_000, activityType: "branch_creation" },
    ],
  });
  assert.equal(wrongFirstPush.kind, "rejected");
  assert.equal(wrongFirstPush.reason, "unproven_initial_match");

  // 2b. Existing PR whose branch was deleted and recreated after publication began cannot prove the first push.
  const recreatedExistingPr = verifyPostReviewRepairProof({
    ...base,
    refUpdates: [
      { id: 4, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
      { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
      { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: deliveryAt + 30_000, activityType: "push" },
      { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: deliveryAt + 10_000, activityType: "branch_creation" },
    ],
  });
  assert.equal(recreatedExistingPr.kind, "rejected");
  assert.equal(recreatedExistingPr.reason, "unproven_initial_match");

  // 2c. Newly opened PR whose branch was recreated after PR creation cannot prove the first push.
  const recreatedNewPr = verifyPostReviewRepairProof({
    ...base,
    pr: { ...base.pr, createdAt: deliveryAt + 6_000 },
    refUpdates: [
      { id: 4, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: deliveryAt + 90_000, activityType: "push" },
      { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: deliveryAt + 60_000, activityType: "push" },
      { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: deliveryAt + 30_000, activityType: "push" },
      { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: deliveryAt + 10_000, activityType: "branch_creation" },
    ],
  });
  assert.equal(recreatedNewPr.kind, "rejected");
  assert.equal(recreatedNewPr.reason, "unproven_initial_match");

  // 3. Discontinuous push history.
  const gap = verifyPostReviewRepairProof({
    ...base,
    refUpdates: [base.refUpdates[0]!, base.refUpdates[3]!],
  });
  assert.equal(gap.kind, "rejected");
  assert.equal(gap.reason, "unproven_initial_match");

  // 4. Truncated push history before reaching the review boundary.
  const truncated = verifyPostReviewRepairProof({
    ...base,
    refUpdates: base.refUpdates.slice(0, 3),
    refUpdatesTruncated: true,
  });
  assert.equal(truncated.kind, "rejected");
  assert.equal(truncated.reason, "unproven_initial_match");

  // 5. Unexplained edit: FIX2 had no CI failure and no Inspector finding before FIX3 was pushed.
  const noFailureOnFix2 = new Map(base.commits);
  noFailureOnFix2.set(FIX2_HEAD, { oid: FIX2_HEAD, treeOid: TREE_FIX2, ciFailures: [] });
  const unexplained = verifyPostReviewRepairProof({ ...base, commits: noFailureOnFix2 });
  assert.equal(unexplained.kind, "rejected");
  assert.equal(unexplained.reason, "unexplained_edit");

  // 6. Retroactive or same-second CI failure cannot excuse a push whose ordering is unproven.
  for (const completedAt of [deliveryAt + 95_000, deliveryAt + 90_500, deliveryAt + 90_000]) {
    const lateFailure = new Map(base.commits);
    lateFailure.set(FIX2_HEAD, { oid: FIX2_HEAD, treeOid: TREE_FIX2, ciFailures: [{ startedAt: deliveryAt + 70_000, completedAt, branchName: BRANCH, repository: "teamupstart/mission-control", pullRequestNumbers: [2369] }] });
    const retroactive = verifyPostReviewRepairProof({ ...base, commits: lateFailure });
    assert.equal(retroactive.kind, "rejected", `expected rejection for CI failure at ${completedAt}`);
    assert.equal(retroactive.reason, "unexplained_edit");
  }

  // 6b. Historical CI failure on the same commit SHA that completed before or at the superseded
  // head's publication push cannot attribute a later repair push.
  for (const completedAt of [deliveryAt - 10_000, deliveryAt + 4_000, deliveryAt + 5_000]) {
    const historicalFailure = new Map(base.commits);
    historicalFailure.set(A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: completedAt - 1_000, completedAt, branchName: BRANCH, repository: "teamupstart/mission-control", pullRequestNumbers: [2369] }] });
    const staleCi = verifyPostReviewRepairProof({ ...base, commits: historicalFailure });
    assert.equal(staleCi.kind, "rejected", `expected rejection for historical CI failure at ${completedAt}`);
    assert.equal(staleCi.reason, "unexplained_edit");
  }

  // 6c. In-window CI failure on the same SHA from a different PR (even on the SAME branch), a
  // different branch, missing PR association on a PR-scoped check, wrong repo/ref-update on a
  // branch-triggered push check, or started before the superseded push cannot attribute an edit
  // on the pinned PR. (Missing timestamps are rejected at GitHub extraction time.)
  for (const foreignFailure of [
    // Same branch and head, conflicting PR number (#9999 instead of #2369):
    { startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: BRANCH, repository: "teamupstart/mission-control", event: "pull_request", pullRequestNumbers: [9999] },
    // PR-scoped check with no matching PR association:
    { startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: BRANCH, repository: "teamupstart/mission-control", event: "pull_request", pullRequestNumbers: [] },
    // Branch-triggered push check with pinned PR in matchingPullRequests still requires exact
    // source repository, branch, and ref update transition:
    { startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: BRANCH, repository: "teamupstart/mission-control", pushRepository: "teamupstart/mission-control", event: "push", pullRequestNumbers: [2369], pushBeforeSha: ZERO_SHA, pushAfterSha: A96_HEAD },
    { startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: BRANCH, repository: "teamupstart/mission-control", pushRepository: "fork/mission-control", event: "push", pullRequestNumbers: [2369], pushBeforeSha: R21_HEAD, pushAfterSha: A96_HEAD },
    // PR-scoped check whose matchingPullRequests includes both the pinned PR and another PR (or is
    // truncated, or has wrong repository) is ambiguous and cannot attribute the push:
    { startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: BRANCH, repository: "teamupstart/mission-control", event: "pull_request", pullRequestNumbers: [2369, 2370] },
    { startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: BRANCH, repository: "teamupstart/mission-control", event: "pull_request", pullRequestNumbers: [2369], pullRequestsTruncated: true },
    { startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: BRANCH, repository: "fork/mission-control", event: "pull_request", pullRequestNumbers: [2369] },
    // Unrelated workflow event cannot attribute even when matchingPullRequests includes the pinned PR:
    { startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: BRANCH, repository: "teamupstart/mission-control", event: "workflow_dispatch", pullRequestNumbers: [2369] },
    // Branch-triggered push check with missing pushRepository (even if checkSuite.repository matches),
    // wrong pushRepository, wrong branch, or wrong ref update transition must fail closed:
    { startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: BRANCH, repository: "teamupstart/mission-control", event: "push", pushBeforeSha: R21_HEAD, pushAfterSha: A96_HEAD },
    { startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: BRANCH, repository: "teamupstart/mission-control", pushRepository: "fork/mission-control", event: "push", pushBeforeSha: R21_HEAD, pushAfterSha: A96_HEAD },
    { startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: BRANCH, repository: "teamupstart/mission-control", pushRepository: "teamupstart/mission-control", event: "push", pushBeforeSha: ZERO_SHA, pushAfterSha: A96_HEAD },
    { startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: "other-branch", repository: "teamupstart/mission-control", pushRepository: "teamupstart/mission-control", event: "push", pushBeforeSha: R21_HEAD, pushAfterSha: A96_HEAD },
    { startedAt: deliveryAt + 10_000, completedAt: deliveryAt + 20_000, branchName: null },
    { completedAt: deliveryAt + 20_000, startedAt: deliveryAt + 4_000, branchName: BRANCH, repository: "teamupstart/mission-control", pullRequestNumbers: [2369] },
  ]) {
    const foreignCommits = new Map(base.commits);
    foreignCommits.set(A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [foreignFailure] });
    const foreignCi = verifyPostReviewRepairProof({ ...base, commits: foreignCommits });
    assert.equal(foreignCi.kind, "rejected");
    assert.equal(foreignCi.reason, "unexplained_edit");
  }

  // 6d. Branch-triggered push CI failure that proves source repository, branch, and exact
  // before -> after ref update DOES attribute the push (whether or not matchingPullRequests lists
  // the pinned PR), and an unambiguous single-PR pull_request failure also attributes it.
  for (const validFailure of [
    {
      startedAt: deliveryAt + 10_000,
      completedAt: deliveryAt + 20_000,
      branchName: BRANCH,
      repository: "teamupstart/mission-control",
      pushRepository: "teamupstart/mission-control",
      event: "push",
      pullRequestNumbers: [2369],
      pushBeforeSha: R21_HEAD,
      pushAfterSha: A96_HEAD,
    },
    {
      startedAt: deliveryAt + 10_000,
      completedAt: deliveryAt + 20_000,
      branchName: BRANCH,
      repository: "teamupstart/mission-control",
      event: "pull_request",
      pullRequestNumbers: [2369],
      workflowRunPullRequestNumbers: [2369],
    },
  ]) {
    const validCommits = new Map(base.commits);
    validCommits.set(A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [validFailure] });
    const validAccepted = verifyPostReviewRepairProof({ ...base, commits: validCommits });
    assert.equal(validAccepted.kind, "accepted");
    assert.equal(validAccepted.repairChain[0]?.trigger, "ci");
  }

  // 7. An open Inspector finding on a different head (or malformed SHA) cannot excuse FIX2 -> FIX3.
  const wrongHeadFinding = verifyPostReviewRepairProof({
    ...base,
    commits: noFailureOnFix2,
    inspectorTriggers: [
      { headSha: A96_HEAD, fingerprint: "fp-a96", postedAt: deliveryAt + 10_000, openUntil: deliveryAt + 100_000, resolvedAt: null },
      { headSha: "not-a-sha", fingerprint: "fp-bad", postedAt: deliveryAt + 10_000, openUntil: deliveryAt + 100_000, resolvedAt: null },
    ],
  });
  assert.equal(wrongHeadFinding.kind, "rejected");
  assert.equal(wrongHeadFinding.reason, "unexplained_edit");

  // 8b. Missing initial commit or unavailable initial commit tree returns stale_or_missing_proof
  // rather than unproven_initial_match so transient read outages preserve verified provenance.
  const commitsWithoutInitial = new Map(base.commits);
  commitsWithoutInitial.delete(A96_HEAD);
  const missingInitial = verifyPostReviewRepairProof({ ...base, commits: commitsWithoutInitial });
  assert.equal(missingInitial.kind, "rejected");
  assert.equal(missingInitial.reason, "stale_or_missing_proof");

  const commitsNullInitialTree = new Map(base.commits);
  commitsNullInitialTree.set(A96_HEAD, { ...base.commits.get(A96_HEAD)!, treeOid: null });
  const nullInitialTree = verifyPostReviewRepairProof({ ...base, commits: commitsNullInitialTree });
  assert.equal(nullInitialTree.kind, "rejected");
  assert.equal(nullInitialTree.reason, "stale_or_missing_proof");

  // 8. Changed head.
  const changedHead = verifyPostReviewRepairProof({
    ...base,
    pr: { ...base.pr, headSha: EXTRA_EDIT_HEAD, headTreeOid: TREE_EXTRA },
  });
  assert.equal(changedHead.kind, "rejected");
  assert.equal(changedHead.reason, "head_changed");

  // 9. Changed base (branch name or base commit OID).
  const changedBase = verifyPostReviewRepairProof({
    ...base,
    pr: { ...base.pr, baseRefName: "release" },
  });
  assert.equal(changedBase.kind, "rejected");
  assert.equal(changedBase.reason, "base_changed");
  assert.equal(changedBase.baseBranchMismatch, "release");

  const changedBaseSha = verifyPostReviewRepairProof({
    ...base,
    expectedBaseSha: "99".repeat(20),
    pr: { ...base.pr, baseSha: "88".repeat(20) },
  });
  assert.equal(changedBaseSha.kind, "rejected");
  assert.equal(changedBaseSha.reason, "base_changed");
  assert.equal(changedBaseSha.baseBranchMismatch, undefined);

  const baseShaMovedMidRead = verifyPostReviewRepairProof({
    ...base,
    baseShaChangedDuringRead: true,
    pr: { ...base.pr, baseSha: "88".repeat(20) },
  });
  assert.equal(baseShaMovedMidRead.kind, "rejected");
  assert.equal(baseShaMovedMidRead.reason, "base_changed");

  // 10. Wrong PR / closed PR / stale observation.
  const wrongPr = verifyPostReviewRepairProof({ ...base, pr: { ...base.pr, key: "teamupstart/mission-control#9999" } });
  assert.equal(wrongPr.kind, "rejected");
  assert.equal(wrongPr.reason, "wrong_pr");

  const closedPr = verifyPostReviewRepairProof({ ...base, pr: { ...base.pr, state: "CLOSED" } });
  assert.equal(closedPr.kind, "rejected");
  assert.equal(closedPr.reason, "pr_not_open");

  const stale = verifyPostReviewRepairProof({ ...base, observedAt: base.minimumObservedAt - 1 });
  assert.equal(stale.kind, "rejected");
  assert.equal(stale.reason, "stale_or_missing_proof");
});

test("extractAttributableCiFailures includes real failures with PR, repo, event, and push linkage and ignores cancelled or stale check runs", () => {
  const failures = extractAttributableCiFailures({
    contexts: {
      nodes: [
        {
          __typename: "CheckRun",
          name: "unit",
          status: "COMPLETED",
          conclusion: "FAILURE",
          startedAt: "2026-04-12T10:00:40Z",
          completedAt: "2026-04-12T10:01:00Z",
          checkSuite: {
            branch: { name: "feature" },
            repository: { nameWithOwner: "TeamUpstart/mission-control" },
            workflowRun: { event: "pull_request" },
            matchingPullRequests: { pageInfo: { hasNextPage: false }, nodes: [{ number: 2369 }] },
          },
        },
        {
          __typename: "CheckRun",
          name: "e2e",
          status: "COMPLETED",
          conclusion: "TIMED_OUT",
          startedAt: "2026-04-12T10:01:30Z",
          completedAt: "2026-04-12T10:02:00Z",
          checkSuite: {
            branch: { name: "other-branch" },
            workflowRun: { event: "push" },
            push: { previousSha: R21_HEAD, nextSha: A96_HEAD, repository: { nameWithOwner: "teamupstart/mission-control" } },
          },
        },
        {
          __typename: "CheckRun",
          name: "missing-start",
          status: "COMPLETED",
          conclusion: "FAILURE",
          completedAt: "2026-04-12T10:02:30Z",
          checkSuite: {
            branch: { name: "feature" },
            repository: { nameWithOwner: "teamupstart/mission-control" },
            workflowRun: { event: "pull_request" },
            matchingPullRequests: { pageInfo: { hasNextPage: false }, nodes: [{ number: 2369 }] },
          },
        },
        { __typename: "CheckRun", name: "cancelled-by-push", status: "COMPLETED", conclusion: "CANCELLED", startedAt: "2026-04-12T10:02:40Z", completedAt: "2026-04-12T10:03:00Z", checkSuite: { branch: { name: "feature" } } },
        { __typename: "CheckRun", name: "stale-run", status: "COMPLETED", conclusion: "STALE", startedAt: "2026-04-12T10:03:40Z", completedAt: "2026-04-12T10:04:00Z", checkSuite: { branch: { name: "feature" } } },
        { __typename: "CheckRun", name: "passing", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-04-12T10:04:40Z", completedAt: "2026-04-12T10:05:00Z", checkSuite: { branch: { name: "feature" } } },
        { __typename: "StatusContext", context: "ci/build", state: "ERROR", createdAt: "2026-04-12T10:06:00Z" },
      ],
    },
  });
  assert.deepEqual(failures, [
    {
      completedAt: Date.parse("2026-04-12T10:01:00Z"),
      startedAt: Date.parse("2026-04-12T10:00:40Z"),
      branchName: "feature",
      repository: "teamupstart/mission-control",
      event: "pull_request",
      pullRequestNumbers: [2369],
    },
    {
      completedAt: Date.parse("2026-04-12T10:02:00Z"),
      startedAt: Date.parse("2026-04-12T10:01:30Z"),
      branchName: "other-branch",
      pushRepository: "teamupstart/mission-control",
      event: "push",
      pushBeforeSha: R21_HEAD,
      pushAfterSha: A96_HEAD,
    },
  ]);
});

test("extractRemoteInspectorTriggers extracts fingerprinted commit-bound findings and rejects body-only, truncated, clean, or foreign reviews", () => {
  const inlineMarker = formatMarker({ id: "c-1", fingerprint: "fp-1", round: 1 });
  const inlineMarker2 = formatMarker({ id: "c-3", fingerprint: "fp-2", round: 2 });
  const cleanMarker = formatMarker({ id: "c-2", fingerprint: CLEAN_REVIEW_FINGERPRINT, round: 3 });
  const triggers = extractRemoteInspectorTriggers("Jordan7265", [
    {
      body: `${reviewHeader(1)}\n\nFound one issue.`,
      submittedAt: "2026-04-12T10:01:00Z",
      author: { login: "Jordan7265" },
      commit: { oid: FIX1_HEAD },
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: [{ id: "comment-1", url: "https://github.com/o/r/pull/1#r1", body: `${inlineMarker}\nFix this`, author: { login: "Jordan7265" } }],
      },
    },
    {
      // Inline finding on FIX2_HEAD later capped by a clean review on FIX2_HEAD.
      body: `${reviewHeader(2)}\n\nFound one issue on FIX2.`,
      submittedAt: "2026-04-12T10:02:00Z",
      author: { login: "Jordan7265" },
      commit: { oid: FIX2_HEAD },
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: [{ id: "comment-2", url: "https://github.com/o/r/pull/1#r2", body: `${inlineMarker2}\nFix this on FIX2`, author: { login: "Jordan7265" } }],
      },
    },
    {
      // Body-only finding review has no inline fingerprints and fails closed.
      body: `${reviewHeader(2)}\n\nSummary\n\n---\n\n${BODY_ONLY_FINDINGS_MARKER}`,
      submittedAt: "2026-04-12T10:02:10Z",
      author: { login: "Jordan7265" },
      commit: { oid: FIX3_HEAD },
      comments: { nodes: [] },
    },
    {
      // Truncated inline comment list cannot prove every finding fingerprint and fails closed.
      body: `${reviewHeader(2)}\n\nTruncated inline comments.`,
      submittedAt: "2026-04-12T10:02:20Z",
      author: { login: "Jordan7265" },
      commit: { oid: FIX3_HEAD },
      comments: {
        pageInfo: { hasNextPage: true },
        nodes: [{ body: `${inlineMarker}\nTruncated`, author: { login: "Jordan7265" } }],
      },
    },
    {
      // Clean review on FIX2_HEAD caps resolvedAt for FIX2_HEAD's earlier finding.
      body: `${cleanMarker}\n${reviewHeader(3)}\n\nNo further issues found.`,
      submittedAt: "2026-04-12T10:03:00Z",
      author: { login: "Jordan7265" },
      commit: { oid: FIX2_HEAD },
      comments: { nodes: [] },
    },
    {
      // Foreign author with forged marker is ignored.
      body: `${reviewHeader(1)}\n\nForged`,
      submittedAt: "2026-04-12T10:01:30Z",
      author: { login: "someone-else" },
      commit: { oid: FIX3_HEAD },
      comments: { nodes: [{ body: `${inlineMarker}\nForged`, author: { login: "someone-else" } }] },
    },
  ]);
  assert.deepEqual(triggers, [
    { headSha: FIX1_HEAD, fingerprint: "fp-1", threadId: null, commentId: "comment-1", commentUrl: "https://github.com/o/r/pull/1#r1", postedAt: Date.parse("2026-04-12T10:01:00Z"), openUntil: null, resolvedAt: null },
    { headSha: FIX2_HEAD, fingerprint: "fp-2", threadId: null, commentId: "comment-2", commentUrl: "https://github.com/o/r/pull/1#r2", postedAt: Date.parse("2026-04-12T10:02:00Z"), openUntil: null, resolvedAt: null },
  ]);
  assert.deepEqual(extractRemoteInspectorTriggers(null, [{ commit: { oid: FIX1_HEAD } }]), []);
});

// ---- real GitHub reader integration test via scripted fake gh -----------------------------------

test("readPostReviewRepairEvidence reads PR, ref activity, and commit check rollups via gh", async (t) => {
  const dir = tempDir("post-review-gh-");
  const fakeGh = join(dir, "gh");
  const modeFile = join(dir, "mode.txt");
  const prReadCountFile = join(dir, "pr-reads.txt");
  const deliveryIso = "2026-04-12T10:00:00Z";
  const deliveryMs = Date.parse(deliveryIso);

  const prPayload = {
    data: {
      repository: {
        pullRequest: {
          state: "OPEN",
          headRefOid: FIX3_HEAD,
          headRefName: BRANCH,
          headRepository: { nameWithOwner: "teamupstart/mission-control" },
          isDraft: false,
          title: "PR #2369",
          body: "Body",
          createdAt: "2026-04-12T09:00:00Z",
          mergeable: "MERGEABLE",
          reviewDecision: null,
          baseRefName: "main",
          baseRefOid: "99".repeat(20),
          mergeCommit: null,
          mergedAt: null,
          repository: { defaultBranchRef: { name: "main" } },
          commits: {
            nodes: [{
              commit: {
                oid: FIX3_HEAD,
                tree: { oid: TREE_FIX3 },
                statusCheckRollup: { state: "SUCCESS", contexts: { pageInfo: { hasNextPage: false }, nodes: [] } },
              },
            }],
          },
          reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          reviews: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
        },
      },
    },
  };
  const activityPayload = [
    { id: 104, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, timestamp: "2026-04-12T10:04:00Z", activity_type: "push" },
    { id: 103, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, timestamp: "2026-04-12T10:03:00Z", activity_type: "push" },
    { id: 102, ref: REF, before: A96_HEAD, after: FIX1_HEAD, timestamp: "2026-04-12T10:02:00Z", activity_type: "push" },
    { id: 101, ref: REF, before: R21_HEAD, after: A96_HEAD, timestamp: "2026-04-12T10:00:30Z", activity_type: "push" },
    { id: 100, ref: REF, before: ZERO_SHA, after: R21_HEAD, timestamp: "2026-04-12T09:00:00Z", activity_type: "branch_creation" },
  ];
  const commitsBySha: Record<string, { oid: string; tree: { oid: string }; conclusion: string; startedAt: string; completedAt: string }> = {
    [R21_HEAD]: { oid: R21_HEAD, tree: { oid: TREE_R21 }, conclusion: "SUCCESS", startedAt: "2026-04-12T09:01:00Z", completedAt: "2026-04-12T09:05:00Z" },
    [A96_HEAD]: { oid: A96_HEAD, tree: { oid: TREE_R22 }, conclusion: "FAILURE", startedAt: "2026-04-12T10:00:40Z", completedAt: "2026-04-12T10:01:00Z" },
    [FIX1_HEAD]: { oid: FIX1_HEAD, tree: { oid: TREE_FIX1 }, conclusion: "FAILURE", startedAt: "2026-04-12T10:02:10Z", completedAt: "2026-04-12T10:02:30Z" },
    [FIX2_HEAD]: { oid: FIX2_HEAD, tree: { oid: TREE_FIX2 }, conclusion: "FAILURE", startedAt: "2026-04-12T10:03:10Z", completedAt: "2026-04-12T10:03:30Z" },
    [FIX3_HEAD]: { oid: FIX3_HEAD, tree: { oid: TREE_FIX3 }, conclusion: "SUCCESS", startedAt: "2026-04-12T10:04:10Z", completedAt: "2026-04-12T10:04:30Z" },
  };

  writeFileSync(fakeGh, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const mode = fs.existsSync(${JSON.stringify(modeFile)}) ? fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim() : "ok";
if (mode === "error") process.exit(1);
if (args.includes("repos/teamupstart/mission-control/git/commits/${A96_HEAD}")) {
  process.stdout.write(JSON.stringify({ sha: "${A96_HEAD}", tree: { sha: "${TREE_R22}" } }));
  process.exit(0);
}
const activityArg = args.find((a) => a.includes("/activity?"));
if (activityArg) {
  process.stdout.write(${JSON.stringify(JSON.stringify(activityPayload))});
  process.exit(0);
}
const workflowRunArg = args.find((a) => /\\/actions\\/runs\\/(\\d+)$/.test(a));
if (workflowRunArg) {
  const runId = Number(/\\/actions\\/runs\\/(\\d+)$/.exec(workflowRunArg)[1]);
  const map = ${JSON.stringify(commitsBySha)};
  const byRunId = { 1001: map[${JSON.stringify(A96_HEAD)}], 1002: map[${JSON.stringify(FIX1_HEAD)}], 1003: map[${JSON.stringify(FIX2_HEAD)}], 1004: map[${JSON.stringify(FIX3_HEAD)}] };
  const entry = byRunId[runId];
  if (!entry) process.exit(1);
  if (mode === "workflow-run-error" && runId === 1001) process.exit(1);
  const prNums = mode === "workflow-run-other-pr" && runId === 1001 ? [9999] : [2369];
  process.stdout.write(JSON.stringify({
    id: runId,
    event: "pull_request",
    head_sha: entry.oid,
    repository: { full_name: "teamupstart/mission-control" },
    pull_requests: prNums.map((n) => ({ number: n })),
  }));
  process.exit(0);
}
const queryArg = args.find((a) => a.startsWith("query=")) || "";
if (queryArg.includes("object(oid:$sha0)")) {
  const map = ${JSON.stringify(commitsBySha)};
  const runIdForSha = { [${JSON.stringify(A96_HEAD)}]: 1001, [${JSON.stringify(FIX1_HEAD)}]: 1002, [${JSON.stringify(FIX2_HEAD)}]: 1003, [${JSON.stringify(FIX3_HEAD)}]: 1004 };
  const repo = {};
  for (const arg of args) {
    const m = /^sha(\\d+)=(.+)$/.exec(arg);
    if (!m) continue;
    const entry = map[m[2]];
    if (!entry) continue;
    const conclusion = mode === "cancelled" && m[2] === ${JSON.stringify(A96_HEAD)} ? "CANCELLED" : entry.conclusion;
    const branchName = mode === "other-branch-ci" && m[2] === ${JSON.stringify(A96_HEAD)} ? "other-branch" : ${JSON.stringify(BRANCH)};
    const startedAt = mode === "missing-started-at" && m[2] === ${JSON.stringify(A96_HEAD)} ? null : entry.startedAt;
    const isOtherPr = mode === "other-pr-ci" && m[2] === ${JSON.stringify(A96_HEAD)};
    const isOtherBranch = mode === "other-branch-ci" && m[2] === ${JSON.stringify(A96_HEAD)};
    const checkSuite = isOtherBranch
      ? {
          branch: { name: branchName },
          repository: { nameWithOwner: "teamupstart/mission-control" },
          workflowRun: { databaseId: runIdForSha[entry.oid], event: "push" },
          push: { previousSha: ${JSON.stringify(R21_HEAD)}, nextSha: entry.oid, repository: { nameWithOwner: "teamupstart/mission-control" } },
        }
      : {
          branch: { name: branchName },
          repository: { nameWithOwner: "teamupstart/mission-control" },
          workflowRun: { databaseId: runIdForSha[entry.oid], event: "pull_request" },
          matchingPullRequests: { pageInfo: { hasNextPage: false }, nodes: [{ number: isOtherPr ? 9999 : 2369 }] },
        };
    repo["c" + m[1]] = {
      oid: entry.oid,
      tree: entry.tree,
      statusCheckRollup: {
        state: conclusion === "SUCCESS" ? "SUCCESS" : "FAILURE",
        contexts: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion, ...(startedAt ? { startedAt } : {}), completedAt: entry.completedAt, checkSuite }],
        },
      },
    };
  }
  const isInspectorMode = mode === "inspector"
    || mode === "inspector-resolved"
    || mode === "inspector-threads-truncated"
    || mode === "inspector-thread-error";
  const reviews = isInspectorMode
    ? [{
        body: ${JSON.stringify(`${reviewHeader(1)}\n\nPlease fix this.`)},
        submittedAt: "2026-04-12T10:01:00Z",
        author: { login: "Jordan7265" },
        commit: { oid: ${JSON.stringify(A96_HEAD)} },
        comments: {
          pageInfo: { hasNextPage: false },
          nodes: [{
            id: "comment-r1",
            url: "https://github.com/teamupstart/mission-control/pull/2369#discussion_r1",
            body: ${JSON.stringify(`${formatMarker({ id: "gh-r1", fingerprint: "fp-r1", round: 1 })}\nFix this`)},
            author: { login: "Jordan7265" },
          }],
        },
      }]
    : [];
  repo.pullRequest = { reviews: { nodes: reviews } };
  process.stdout.write(JSON.stringify({ data: { viewer: { login: "Jordan7265" }, repository: repo } }));
  process.exit(0);
}
if (queryArg.includes("pullRequest(number:$number)")) {
  const prevCount = fs.existsSync(${JSON.stringify(prReadCountFile)})
    ? Number(fs.readFileSync(${JSON.stringify(prReadCountFile)}, "utf8").trim() || "0")
    : 0;
  const count = prevCount + 1;
  fs.writeFileSync(${JSON.stringify(prReadCountFile)}, String(count));
  if (count >= 2 && mode === "confirmation-unavailable") process.exit(1);
  const payload = JSON.parse(${JSON.stringify(JSON.stringify(prPayload))});
  if (mode === "inspector" || mode === "inspector-resolved" || mode === "inspector-threads-truncated" || mode === "inspector-thread-error") {
    const validThread = {
      id: "thread-r1",
      isResolved: mode === "inspector-resolved",
      path: "src/a.ts",
      comments: {
        nodes: [{
          id: "comment-r1",
          url: "https://github.com/teamupstart/mission-control/pull/2369#discussion_r1",
          databaseId: 1,
          body: ${JSON.stringify(`${formatMarker({ id: "gh-r1", fingerprint: "fp-r1", round: 1 })}\nFix this`)},
          createdAt: "2026-04-12T10:01:00Z",
          updatedAt: "2026-04-12T10:01:00Z",
          author: { __typename: "User", login: "Jordan7265" },
        }],
      },
    };
    const malformedThread = {
      id: "thread-malformed",
      isResolved: false,
      path: "src/b.ts",
      comments: { nodes: [] },
    };
    payload.data.repository.pullRequest.reviewThreads = {
      pageInfo: mode === "inspector-threads-truncated"
        ? { hasNextPage: true, endCursor: "cursor-next" }
        : { hasNextPage: false, endCursor: null },
      nodes: mode === "inspector-thread-error" ? [validThread, malformedThread] : [validThread],
    };
  }
  if (count >= 2 && mode === "retarget-mid-read") {
    payload.data.repository.pullRequest.baseRefName = "release";
  }
  if (count >= 2 && mode === "base-oid-moved-mid-read") {
    payload.data.repository.pullRequest.baseRefOid = "88".repeat(20);
  }
  if (count >= 2 && mode === "ci-rerun-mid-read") {
    payload.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.state = "PENDING";
  }
  process.stdout.write(JSON.stringify(payload));
  process.exit(0);
}
process.exit(1);
`);
  chmodSync(fakeGh, 0o755);
  const previousGh = process.env.MISSION_GH_BIN;
  process.env.MISSION_GH_BIN = fakeGh;
  t.after(() => {
    if (previousGh === undefined) delete process.env.MISSION_GH_BIN;
    else process.env.MISSION_GH_BIN = previousGh;
  });

  writeFileSync(modeFile, "ok");
  const evidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX3_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(evidence, "expected fresh GitHub repair evidence");
  const verdict = verifyPostReviewRepairProof({
    ...evidence,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX3_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX3,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: [],
  });
  assert.equal(verdict.kind, "accepted");
  assert.equal(verdict.initialPushHeadSha, A96_HEAD);
  assert.equal(verdict.ciChecks, "passing");

  // Cancelled check run on initial push does NOT attribute the follow-up push.
  writeFileSync(modeFile, "cancelled");
  const cancelledEvidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX3_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(cancelledEvidence);
  const cancelledVerdict = verifyPostReviewRepairProof({
    ...cancelledEvidence,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX3_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX3,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: [],
  });
  assert.equal(cancelledVerdict.kind, "rejected");
  assert.equal(cancelledVerdict.reason, "unexplained_edit");

  // In-window CI failure on the same SHA from another branch/PR does NOT attribute the push.
  writeFileSync(modeFile, "other-branch-ci");
  const otherBranchEvidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX3_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(otherBranchEvidence);
  const otherBranchVerdict = verifyPostReviewRepairProof({
    ...otherBranchEvidence,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX3_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX3,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: [],
  });
  assert.equal(otherBranchVerdict.kind, "rejected");
  assert.equal(otherBranchVerdict.reason, "unexplained_edit");

  // Same branch and head, but check suite belongs to a DIFFERENT PR (#9999) -> rejected.
  writeFileSync(modeFile, "other-pr-ci");
  const otherPrEvidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX3_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(otherPrEvidence);
  assert.deepEqual(otherPrEvidence.commits.get(A96_HEAD)?.ciFailures[0]?.pullRequestNumbers, [9999]);
  const otherPrVerdict = verifyPostReviewRepairProof({
    ...otherPrEvidence,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX3_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX3,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: [],
  });
  assert.equal(otherPrVerdict.kind, "rejected");
  assert.equal(otherPrVerdict.reason, "unexplained_edit");

  // Originating workflow-run lookup attributing the run to a different PR rejects as unexplained_edit,
  // and a failed workflow-run lookup holds as stale_or_missing_proof.
  writeFileSync(modeFile, "workflow-run-other-pr");
  const workflowRunOtherPrEvidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX3_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(workflowRunOtherPrEvidence);
  assert.deepEqual(workflowRunOtherPrEvidence.commits.get(A96_HEAD)?.ciFailures[0]?.workflowRunPullRequestNumbers, [9999]);
  const workflowRunOtherPrVerdict = verifyPostReviewRepairProof({
    ...workflowRunOtherPrEvidence,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX3_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX3,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: [],
  });
  assert.equal(workflowRunOtherPrVerdict.kind, "rejected");
  assert.equal(workflowRunOtherPrVerdict.reason, "unexplained_edit");

  writeFileSync(modeFile, "workflow-run-error");
  const workflowRunErrorEvidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX3_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(workflowRunErrorEvidence);
  assert.equal(workflowRunErrorEvidence.commits.get(A96_HEAD)?.ciFailures[0]?.workflowRunUnverified, true);
  const workflowRunErrorVerdict = verifyPostReviewRepairProof({
    ...workflowRunErrorEvidence,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX3_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX3,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: [],
  });
  assert.equal(workflowRunErrorVerdict.kind, "rejected");
  assert.equal(workflowRunErrorVerdict.reason, "stale_or_missing_proof");

  // In-window CI failure on the same branch/SHA without startedAt cannot prove the check ran for
  // the superseded push and must be rejected as unexplained_edit.
  writeFileSync(modeFile, "missing-started-at");
  const missingStartedEvidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX3_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(missingStartedEvidence);
  assert.deepEqual(missingStartedEvidence.commits.get(A96_HEAD)?.ciFailures, []);
  const missingStartedVerdict = verifyPostReviewRepairProof({
    ...missingStartedEvidence,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX3_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX3,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: [],
  });
  assert.equal(missingStartedVerdict.kind, "rejected");
  assert.equal(missingStartedVerdict.reason, "unexplained_edit");

  // Remote Inspector review on A96_HEAD binds threadId/headSha/fingerprint, but bare readback
  // `isResolved: false` without explicit open-interval proof fails closed; supplying explicit
  // open-interval proof on that exact thread accepts A96_HEAD -> FIX1_HEAD without CI failure.
  writeFileSync(modeFile, "inspector");
  const inspectorEvidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX3_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(inspectorEvidence);
  assert.equal(inspectorEvidence.remoteInspectorTriggers?.length, 1);
  assert.equal(inspectorEvidence.remoteInspectorTriggers?.[0]?.headSha, A96_HEAD);
  assert.equal(inspectorEvidence.remoteInspectorTriggers?.[0]?.fingerprint, "fp-r1");
  assert.equal(inspectorEvidence.remoteInspectorTriggers?.[0]?.threadId, "thread-r1");
  assert.equal(inspectorEvidence.remoteInspectorTriggers?.[0]?.openUntil, null);
  assert.equal(inspectorEvidence.remoteThreads?.length, 1);
  assert.equal(inspectorEvidence.remoteThreads?.[0]?.threadId, "thread-r1");
  assert.equal(inspectorEvidence.remoteThreads?.[0]?.isResolved, false);
  assert.equal(inspectorEvidence.remoteInspectorStatus?.threadsVerified, true);
  assert.equal(inspectorEvidence.remoteInspectorStatus?.openThreadCount, 1);
  const commitsWithoutA96Ci = new Map(inspectorEvidence.commits);
  commitsWithoutA96Ci.set(A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [] });
  const bareOpenVerdict = verifyPostReviewRepairProof({
    ...inspectorEvidence,
    commits: commitsWithoutA96Ci,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX3_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX3,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: inspectorEvidence.remoteInspectorTriggers ?? [],
  });
  assert.equal(bareOpenVerdict.kind, "rejected");
  assert.equal(bareOpenVerdict.reason, "unexplained_edit");

  const inspectorVerdict = verifyPostReviewRepairProof({
    ...inspectorEvidence,
    commits: commitsWithoutA96Ci,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX3_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX3,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: [{
      headSha: A96_HEAD,
      fingerprint: "fp-r1",
      threadId: "thread-r1",
      postedAt: Date.parse("2026-04-12T10:01:00Z"),
      openUntil: Date.parse("2026-04-12T10:02:30Z"),
      resolvedAt: null,
    }],
  });
  assert.equal(inspectorVerdict.kind, "accepted");
  assert.equal(inspectorVerdict.repairChain[0]?.trigger, "inspector");

  // If GitHub reports that review thread is already resolved (without open-interval proof), reject.
  writeFileSync(modeFile, "inspector-resolved");
  const resolvedInspectorEvidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX3_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(resolvedInspectorEvidence);
  assert.equal(resolvedInspectorEvidence.remoteInspectorTriggers?.length, 1);
  assert.equal(resolvedInspectorEvidence.remoteInspectorTriggers?.[0]?.openUntil, null);
  assert.equal(resolvedInspectorEvidence.remoteThreads?.[0]?.isResolved, true);
  assert.equal(resolvedInspectorEvidence.remoteInspectorStatus?.threadsVerified, true);
  assert.equal(resolvedInspectorEvidence.remoteInspectorStatus?.openThreadCount, 0);
  const resolvedCommitsWithoutA96Ci = new Map(resolvedInspectorEvidence.commits);
  resolvedCommitsWithoutA96Ci.set(A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [] });
  const resolvedInspectorVerdict = verifyPostReviewRepairProof({
    ...resolvedInspectorEvidence,
    commits: resolvedCommitsWithoutA96Ci,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX3_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX3,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: resolvedInspectorEvidence.remoteInspectorTriggers ?? [],
  });
  assert.equal(resolvedInspectorVerdict.kind, "rejected");
  assert.equal(resolvedInspectorVerdict.reason, "unexplained_edit");

  // Incomplete GitHub thread reads (truncated page or thread-specific read error) must withhold
  // thread proof even when the matching open thread appears on the page, and reject attribution.
  for (const incompleteMode of ["inspector-threads-truncated", "inspector-thread-error"] as const) {
    writeFileSync(modeFile, incompleteMode);
    const incompleteEvidence = await readPostReviewRepairEvidence({
      cwd: dir,
      prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
      expectedHeadSha: FIX3_HEAD,
      actionDeliveredAt: deliveryMs,
    });
    assert.ok(incompleteEvidence, `expected PR metadata to remain available in ${incompleteMode}`);
    assert.equal(incompleteEvidence.remoteThreads, null, `${incompleteMode} must withhold remoteThreads`);
    assert.equal(incompleteEvidence.remoteInspectorStatus?.threadsVerified, false);
    assert.equal(incompleteEvidence.remoteInspectorStatus?.openThreadCount, null);
    const commitsNoCi = new Map(incompleteEvidence.commits);
    commitsNoCi.set(A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [] });
    const incompleteVerdict = verifyPostReviewRepairProof({
      ...incompleteEvidence,
      commits: commitsNoCi,
      expectedPrKey: PR_KEY,
      expectedRepository: "teamupstart/mission-control",
      expectedHeadSha: FIX3_HEAD,
      expectedBase: { kind: "default" },
      expectedBaseRefName: "main",
      expectedPublishedTreeOid: TREE_FIX3,
      reviewedTreeOid: TREE_R22,
      actionDeliveredAt: deliveryMs,
      minimumObservedAt: deliveryMs,
      inspectorTriggers: [{
        headSha: A96_HEAD,
        fingerprint: "fp-r1",
        threadId: "thread-r1",
        postedAt: Date.parse("2026-04-12T10:01:00Z"),
        openUntil: Date.parse("2026-04-12T10:02:30Z"),
        resolvedAt: null,
      }],
    });
    assert.equal(incompleteVerdict.kind, "rejected");
    assert.equal(incompleteVerdict.reason, "stale_or_missing_proof");
  }

  await t.test("initial publication requires the same PR identity after reading the opening commit", async () => {
    const readOpening = (mode: string) => {
      writeFileSync(prReadCountFile, "0");
      writeFileSync(modeFile, mode);
      return readPostReviewRepairEvidence({
        cwd: dir, prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
        expectedHeadSha: FIX3_HEAD, actionDeliveredAt: deliveryMs, initialOnly: true,
      });
    };
    const stable = await readOpening("ok");
    assert.equal(stable?.commits.get(A96_HEAD)?.treeOid, TREE_R22);
    assert.equal(stable?.commits.size, 1);
    for (const mode of ["retarget-mid-read", "base-oid-moved-mid-read", "confirmation-unavailable"]) {
      assert.equal(await readOpening(mode), null, mode);
    }
  });

  // Mid-read base commit movement (only baseRefOid changes while PR, head, and baseRefName stay
  // fixed) is caught across the two PR reads and rejected as base_changed.
  writeFileSync(prReadCountFile, "0");
  writeFileSync(modeFile, "base-oid-moved-mid-read");
  const baseMovedEvidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX3_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(baseMovedEvidence);
  assert.equal(baseMovedEvidence.pr.baseRefName, "main");
  assert.equal(baseMovedEvidence.pr.baseSha, "88".repeat(20));
  assert.equal(baseMovedEvidence.baseShaChangedDuringRead, true);
  const baseMovedVerdict = verifyPostReviewRepairProof({
    ...baseMovedEvidence,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX3_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX3,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: [],
  });
  assert.equal(baseMovedVerdict.kind, "rejected");
  assert.equal(baseMovedVerdict.reason, "base_changed");

  // Mid-read PR retargeting is caught by the post-batch fresh PR read.
  writeFileSync(prReadCountFile, "0");
  writeFileSync(modeFile, "retarget-mid-read");
  const retargetedEvidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX3_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(retargetedEvidence);
  assert.equal(retargetedEvidence.pr.baseRefName, "release");
  const retargetedVerdict = verifyPostReviewRepairProof({
    ...retargetedEvidence,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX3_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX3,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: [],
  });
  assert.equal(retargetedVerdict.kind, "rejected");
  assert.equal(retargetedVerdict.reason, "base_changed");
  assert.equal(retargetedVerdict.baseBranchMismatch, undefined);

  // Mid-read CI rerun starting is caught by the post-batch fresh PR read (never reports stale passing).
  writeFileSync(prReadCountFile, "0");
  writeFileSync(modeFile, "ci-rerun-mid-read");
  const rerunEvidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX3_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(rerunEvidence);
  assert.equal(rerunEvidence.pr.checks, "pending");

  // GitHub API failure fails closed (null).
  writeFileSync(modeFile, "error");
  const failed = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX3_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.equal(failed, null);
});

// ---- full WorkflowManager runtime regression tests ----------------------------------------------

test("PR #2369 regression: pre-handback CI fixes keep Inspector findings on inspector_only and complete after repair without another full Persona round", async (t) => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: "pull-request-writing", enabled: true }));
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: "pull-request-writing", enabled: false }); });

  const number = 2369;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  const BASE_SHA = "99".repeat(20);
  const candidate = {
    title: "fix(workflow): preserve Persona pass on attributable post-review repairs",
    body: "## Summary\n\nExercises PR #2369 end-to-end through publication and final review.",
  };

  // Real git checkout with actual commits for round 22 (a96), 3 pre-handback CI repairs, and
  // the follow-up Inspector repair so publication readback, production readPostReviewRepairEvidence,
  // and the final Inspector gate all verify real commit/tree OIDs end-to-end.
  const checkout = tempDir("pr2369-e2e-checkout-");
  const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"];
  git("init", "--quiet", `--initial-branch=${BRANCH}`);
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  writeFileSync(join(checkout, "app.ts"), "export const stage = 'round-22';\n");
  git("add", "app.ts");
  git(...author, "commit", "--quiet", "-m", "Round 22 reviewed tree (a96)");
  const a96Head = git("rev-parse", "HEAD");
  const a96Tree = git("rev-parse", "HEAD^{tree}");

  const policyBefore = getWorkflowPolicy();
  setWorkflowPolicy({ repoAllowlist: [...policyBefore.repoAllowlist, checkout] });
  t.after(() => { setWorkflowPolicy(policyBefore); });

  const ghDir = tempDir("pr2369-e2e-gh-");
  const fakeGh = join(ghDir, "gh");
  const stateFile = join(ghDir, "gh-state.json");
  const callsFile = join(ghDir, "gh-calls.log");
  writeFileSync(callsFile, "");

  writeFileSync(fakeGh, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, args.join(" ") + "\\n");
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));

if (args[0] === "api" && args[1] === "user") {
  process.stdout.write("Jordan7265\\n");
  process.exit(0);
}
if (args[0] === "api" && args.some((a) => a.startsWith("repos/owner/repo/activity?"))) {
  process.stdout.write(JSON.stringify(st.activity));
  process.exit(0);
}
const commitArg = args.find(a => a.startsWith("repos/owner/repo/git/commits/"));
if (commitArg) {
  const sha = commitArg.split("/").at(-1);
  process.stdout.write(JSON.stringify({ sha, tree: { sha: st.commits[sha].treeOid } }));
  process.exit(0);
}
const runArg = args.find((a) => /^repos\\/owner\\/repo\\/actions\\/runs\\/(\\d+)$/.test(a));
if (args[0] === "api" && runArg) {
  const runId = Number(/\\/actions\\/runs\\/(\\d+)$/.exec(runArg)[1]);
  const info = st.workflowRuns && st.workflowRuns[String(runId)];
  if (!info) process.exit(1);
  process.stdout.write(JSON.stringify(info));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  const queryArg = args.find((a) => a.startsWith("query=")) || "";
  if (queryArg.includes("c0: object(oid:")) {
    const repoObj = {
      pullRequest: { reviews: { nodes: st.batchReviews } },
    };
    for (let i = 0; i < args.length; i++) {
      const m = /^sha(\\d+)=(.+)$/.exec(args[i]);
      if (m) {
        const idx = m[1];
        const sha = m[2];
        const info = st.commits[sha];
        if (info) {
          repoObj["c" + idx] = {
            oid: sha,
            tree: { oid: info.treeOid },
            statusCheckRollup: {
              state: info.rollupState,
              contexts: { pageInfo: { hasNextPage: false }, nodes: info.contexts },
            },
          };
        }
      }
    }
    process.stdout.write(JSON.stringify({ data: { viewer: { login: "Jordan7265" }, repository: repoObj } }));
    process.exit(0);
  }
  const headInfo = st.commits[st.headSha];
  process.stdout.write(JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          state: "OPEN",
          headRefOid: st.headSha,
          headRefName: ${JSON.stringify(BRANCH)},
          headRepository: { nameWithOwner: "owner/repo" },
          isDraft: false,
          title: ${JSON.stringify(candidate.title)},
          body: ${JSON.stringify(candidate.body)},
          createdAt: st.createdAt,
          mergeable: "MERGEABLE",
          reviewDecision: null,
          baseRefName: "main",
          baseRefOid: ${JSON.stringify(BASE_SHA)},
          mergeCommit: null,
          mergedAt: null,
          repository: { defaultBranchRef: { name: "main" } },
          commits: {
            nodes: [{
              commit: {
                oid: st.headSha,
                tree: { oid: headInfo.treeOid },
                statusCheckRollup: {
                  state: st.checksState,
                  contexts: { pageInfo: { hasNextPage: false }, nodes: headInfo.contexts },
                },
              },
            }],
          },
          reviewThreads: { nodes: st.reviewThreads, pageInfo: { hasNextPage: false, endCursor: null } },
          reviews: { nodes: st.prReviews, pageInfo: { hasPreviousPage: false, startCursor: null } },
          comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
        },
      },
    },
  }));
  process.exit(0);
}
process.exit(1);
`);
  chmodSync(fakeGh, 0o755);
  const previousGh = process.env.MISSION_GH_BIN;
  process.env.MISSION_GH_BIN = fakeGh;
  t.after(() => {
    if (previousGh === undefined) delete process.env.MISSION_GH_BIN;
    else process.env.MISSION_GH_BIN = previousGh;
  });

  // Note: NO readPostReviewRepairEvidence override - exercises the real production reader end-to-end!
  const h = await harness("pr-2369-regression", {
    checkout,
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    realLedger: true,
    resumptionPolicy: "auto",
    repositoryHeadOid: a96Head,
  });

  try {
    h.contentTree.oid = a96Tree;
    const session = h.registry.getSession(h.sessionId)!;
    const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: session.id });
    assert.ok(bound.ok);

    // Round 1 (representing round 22): Personas pass on a96 with a96Tree.
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action delivery");
    const prDelivery = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!;
    const deliveryTime = prDelivery.deliveredAt!;
    const parentSubmission = h.store.listSubmissions(runId)[0]!;
    assert.equal(h.store.listAttemptsForRun(runId).filter((a) => a.nodeId === "upstream").length, 1);

    // Before handback: push a96, then 3 attributable CI fix commits (fix1, fix2, fix3).
    writeFileSync(join(checkout, "app.ts"), "export const stage = 'ci-fix-1';\n");
    git("add", "app.ts");
    git(...author, "commit", "--quiet", "-m", "CI fix 1 (3a528221a)");
    const fix1Head = git("rev-parse", "HEAD");
    const fix1Tree = git("rev-parse", "HEAD^{tree}");

    writeFileSync(join(checkout, "app.ts"), "export const stage = 'ci-fix-2';\n");
    git("add", "app.ts");
    git(...author, "commit", "--quiet", "-m", "CI fix 2 (acdddb04e)");
    const fix2Head = git("rev-parse", "HEAD");
    const fix2Tree = git("rev-parse", "HEAD^{tree}");

    writeFileSync(join(checkout, "app.ts"), "export const stage = 'ci-fix-3';\n");
    git("add", "app.ts");
    git(...author, "commit", "--quiet", "-m", "CI fix 3 (b157850f6)");
    const fix3Head = git("rev-parse", "HEAD");
    const fix3Tree = git("rev-parse", "HEAD^{tree}");

    const tPrCreated = deliveryTime + 6_000;
    const tFindings = deliveryTime + 105_000;
    const marker1 = formatMarker({ id: "thread-1", fingerprint: "fp-thread-1", round: 1 });
    const marker2 = formatMarker({ id: "thread-2", fingerprint: "fp-thread-2", round: 1 });
    const url1 = `${url}#discussion_r1`;
    const url2 = `${url}#discussion_r2`;
    const ciFailRun = (runId: number, startedMs: number, completedMs: number) => ({
      __typename: "CheckRun",
      name: "ci",
      status: "COMPLETED",
      conclusion: "FAILURE",
      startedAt: new Date(startedMs).toISOString(),
      completedAt: new Date(completedMs).toISOString(),
      checkSuite: {
        branch: { name: BRANCH },
        repository: { nameWithOwner: "owner/repo" },
        workflowRun: { databaseId: runId, event: "pull_request" },
        matchingPullRequests: { pageInfo: { hasNextPage: false }, nodes: [{ number }] },
      },
    });
    const ciPassRun = (runId: number, startedMs: number, completedMs: number) => ({
      __typename: "CheckRun",
      name: "ci",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      startedAt: new Date(startedMs).toISOString(),
      completedAt: new Date(completedMs).toISOString(),
      checkSuite: {
        branch: { name: BRANCH },
        repository: { nameWithOwner: "owner/repo" },
        workflowRun: { databaseId: runId, event: "pull_request" },
        matchingPullRequests: { pageInfo: { hasNextPage: false }, nodes: [{ number }] },
      },
    });

    const writeGhState = (opts: {
      headSha: string;
      checksState: "SUCCESS" | "FAILURE";
      inspFix?: { head: string; tree: string; cleanAt: number };
      includeFindings: boolean;
      threadsResolved: boolean;
    }) => {
      const commits: Record<string, { treeOid: string; rollupState: string; contexts: unknown[] }> = {
        [a96Head]: { treeOid: a96Tree, rollupState: "FAILURE", contexts: [ciFailRun(2001, deliveryTime + 10_000, deliveryTime + 20_000)] },
        [fix1Head]: { treeOid: fix1Tree, rollupState: "FAILURE", contexts: [ciFailRun(2002, deliveryTime + 40_000, deliveryTime + 50_000)] },
        [fix2Head]: { treeOid: fix2Tree, rollupState: "FAILURE", contexts: [ciFailRun(2003, deliveryTime + 70_000, deliveryTime + 80_000)] },
        [fix3Head]: { treeOid: fix3Tree, rollupState: "SUCCESS", contexts: [ciPassRun(2004, deliveryTime + 95_000, deliveryTime + 100_000)] },
      };
      const workflowRuns: Record<string, unknown> = {
        "2001": { id: 2001, event: "pull_request", head_sha: a96Head, repository: { full_name: "owner/repo" }, pull_requests: [{ number }] },
        "2002": { id: 2002, event: "pull_request", head_sha: fix1Head, repository: { full_name: "owner/repo" }, pull_requests: [{ number }] },
        "2003": { id: 2003, event: "pull_request", head_sha: fix2Head, repository: { full_name: "owner/repo" }, pull_requests: [{ number }] },
        "2004": { id: 2004, event: "pull_request", head_sha: fix3Head, repository: { full_name: "owner/repo" }, pull_requests: [{ number }] },
      };
      const activity = [
        ...(opts.inspFix ? [{
          id: 5, ref: REF, before: fix3Head, after: opts.inspFix.head,
          timestamp: new Date(deliveryTime + 120_000).toISOString(), activity_type: "push",
        }] : []),
        { id: 4, ref: REF, before: fix2Head, after: fix3Head, timestamp: new Date(deliveryTime + 90_000).toISOString(), activity_type: "push" },
        { id: 3, ref: REF, before: fix1Head, after: fix2Head, timestamp: new Date(deliveryTime + 60_000).toISOString(), activity_type: "push" },
        { id: 2, ref: REF, before: a96Head, after: fix1Head, timestamp: new Date(deliveryTime + 30_000).toISOString(), activity_type: "push" },
        { id: 1, ref: REF, before: ZERO_SHA, after: a96Head, timestamp: new Date(deliveryTime + 5_000).toISOString(), activity_type: "branch_creation" },
      ];
      if (opts.inspFix) {
        commits[opts.inspFix.head] = {
          treeOid: opts.inspFix.tree,
          rollupState: opts.checksState,
          contexts: [opts.checksState === "SUCCESS"
            ? ciPassRun(2005, deliveryTime + 125_000, deliveryTime + 135_000)
            : ciFailRun(2005, deliveryTime + 125_000, deliveryTime + 135_000)],
        };
        workflowRuns["2005"] = {
          id: 2005, event: "pull_request", head_sha: opts.inspFix.head,
          repository: { full_name: "owner/repo" }, pull_requests: [{ number }],
        };
      }
      const findingReview = {
        body: `${reviewHeader(1)}\n\nFound two issues.`,
        submittedAt: new Date(tFindings).toISOString(),
        createdAt: new Date(tFindings).toISOString(),
        author: { login: "Jordan7265" },
        commit: { oid: fix3Head },
        comments: {
          pageInfo: { hasNextPage: false },
          nodes: [
            { id: "c-r1", url: url1, body: `${marker1}\nFix issue one.`, author: { login: "Jordan7265" } },
            { id: "c-r2", url: url2, body: `${marker2}\nFix issue two.`, author: { login: "Jordan7265" } },
          ],
        },
      };
      const cleanReview = opts.inspFix ? {
        body: `${formatMarker({ id: "clean-r2", fingerprint: CLEAN_REVIEW_FINGERPRINT, round: 2 })}\n${reviewHeader(2)}\n\nLooks good.`,
        submittedAt: new Date(opts.inspFix.cleanAt).toISOString(),
        createdAt: new Date(opts.inspFix.cleanAt).toISOString(),
        author: { login: "Jordan7265" },
        commit: { oid: opts.inspFix.head },
        comments: { pageInfo: { hasNextPage: false }, nodes: [] },
      } : null;
      const reviewThreads = opts.includeFindings ? [
        {
          id: "gh-thread-1", isResolved: opts.threadsResolved, path: "src/a.ts",
          comments: {
            nodes: [{
              id: "c-r1", url: url1, databaseId: 101,
              body: `${marker1}\nFix issue one.`, author: { __typename: "User", login: "Jordan7265" },
              createdAt: new Date(tFindings).toISOString(),
              updatedAt: new Date(tFindings).toISOString(),
            }],
          },
        },
        {
          id: "gh-thread-2", isResolved: opts.threadsResolved, path: "src/b.ts",
          comments: {
            nodes: [{
              id: "c-r2", url: url2, databaseId: 102,
              body: `${marker2}\nFix issue two.`, author: { __typename: "User", login: "Jordan7265" },
              createdAt: new Date(tFindings).toISOString(),
              updatedAt: new Date(tFindings).toISOString(),
            }],
          },
        },
      ] : [];
      writeFileSync(stateFile, JSON.stringify({
        headSha: opts.headSha,
        checksState: opts.checksState,
        createdAt: new Date(tPrCreated).toISOString(),
        activity,
        commits,
        workflowRuns,
        batchReviews: [
          ...(opts.includeFindings ? [findingReview] : []),
          ...(cleanReview ? [cleanReview] : []),
        ],
        prReviews: [
          ...(opts.includeFindings ? [findingReview] : []),
          ...(cleanReview ? [cleanReview] : []),
        ],
        reviewThreads,
      }));
    };

    writeGhState({
      headSha: fix3Head,
      checksState: "SUCCESS",
      includeFindings: false,
      threadsResolved: false,
    });

    // Publication hands off the moved head fix3 with pinned base BASE_SHA via real readback retry
    // and real production readPostReviewRepairEvidence!
    await observeCleanInspectorReview(h, number, a96Head, deliveryTime, false);
    updateInspectorPr(key, {
      observedHeadSha: a96Head, observedState: "OPEN", observedAt: deliveryTime, baseRefName: "main",
    }, deliveryTime);
    h.head.sha = fix3Head;
    h.contentTree.oid = fix3Tree;
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "Inspector gate never entered after moved-head publication");

    const pubVerifiedEvent = h.store.listEvents(runId).find((e) => e.kind === "pull_request_adoption_verified");
    assert.ok(pubVerifiedEvent, "publication handoff must pin the original publication");
    assert.equal((pubVerifiedEvent.payload as { headSha?: string; baseSha?: string }).headSha, a96Head);
    assert.equal((pubVerifiedEvent.payload as { headSha?: string; baseSha?: string }).baseSha, BASE_SHA);

    // Inspector reviewed fix3 and left 2 unresolved posted findings on GitHub.
    writeGhState({
      headSha: fix3Head,
      checksState: "SUCCESS",
      includeFindings: true,
      threadsResolved: false,
    });
    upsertInspectorComment({
      id: "thread-1", prKey: key, fingerprint: "fp-thread-1",
      path: "src/a.ts", line: 10, title: "First Inspector thread",
      body: "Fix issue one.", severity: "major", round: 1, status: "open",
      replies: 0, answeredCommentId: null, createdAt: tFindings, updatedAt: tFindings,
      githubUrl: url1, postedAt: tFindings,
    });
    upsertInspectorComment({
      id: "thread-2", prKey: key, fingerprint: "fp-thread-2",
      path: "src/b.ts", line: 20, title: "Second Inspector thread",
      body: "Fix issue two.", severity: "major", round: 1, status: "open",
      replies: 0, answeredCommentId: null, createdAt: tFindings, updatedAt: tFindings,
      githubUrl: url2, postedAt: tFindings,
    });
    const obsFindings = Date.now();
    await observeCleanInspectorReview(h, number, fix3Head, obsFindings, false);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_SHA }, obsFindings);
    h.registry.inspectionUpdated(key, fix3Head, "OPEN", obsFindings);
    await waitFor(
      () => h.store.getRun(runId)?.status === "waiting_for_new_head",
      "unresolved Inspector threads must stay on inspector_only (waiting_for_new_head), not restart_workflow",
    );

    const findingGate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
    assert.equal(findingGate.waitReason, "findings");
    assert.equal(findingGate.reviewedContent, undefined, "attributable CI repairs must not trigger reviewedContent hold");
    assert.equal(findingGate.postReviewRepair?.reviewedSubmissionId, parentSubmission.id);
    assert.equal(findingGate.postReviewRepair?.reviewedTreeOid, a96Tree);
    assert.equal(findingGate.postReviewRepair?.initialPushHeadSha, a96Head);
    assert.equal(findingGate.postReviewRepair?.verifiedHeadSha, fix3Head);
    assert.equal(findingGate.postReviewRepair?.verifiedBaseSha, BASE_SHA);
    assert.deepEqual(findingGate.findingFingerprints, ["fp-thread-1", "fp-thread-2"]);

    await waitFor(
      () => h.store.listDeliveries(runId).some((d) => d.kind === "inspector_feedback" && d.state === "delivered"),
      "Inspector feedback was not delivered",
    );
    const feedbackPacket = h.store.listDeliveries(runId).find((d) => d.kind === "inspector_feedback")!;
    assert.ok(feedbackPacket.payload.includes("Changes after " + a96Head.slice(0, 12) + " through " + fix3Head.slice(0, 12) + " are unreviewed by Personas."));
    assert.match(feedbackPacket.payload, /First Inspector thread/);
    assert.match(feedbackPacket.payload, /Second Inspector thread/);
    assert.match(feedbackPacket.payload, /permits bypassing Personas/);
    assert.doesNotMatch(feedbackPacket.payload, /fresh full workflow review/);

    // Agent repairs both Inspector threads and pushes inspFix.
    writeFileSync(join(checkout, "app.ts"), "export const stage = 'inspector-fix';\n");
    git("add", "app.ts");
    git(...author, "commit", "--quiet", "-m", "Address both Inspector threads");
    const inspFixHead = git("rev-parse", "HEAD");
    const inspFixTree = git("rev-parse", "HEAD^{tree}");
    h.head.sha = inspFixHead;
    h.contentTree.oid = inspFixTree;

    const tRepaired = deliveryTime + 130_000;
    // First, failing CI on inspFix must hold completion even after Inspector resolves both threads
    // and posts a Live clean review.
    writeGhState({
      headSha: inspFixHead,
      checksState: "FAILURE",
      inspFix: { head: inspFixHead, tree: inspFixTree, cleanAt: tRepaired },
      includeFindings: true,
      threadsResolved: true,
    });
    upsertInspectorComment({
      id: "thread-1", prKey: key, fingerprint: "fp-thread-1",
      path: "src/a.ts", line: 10, title: "First Inspector thread",
      body: "Fixed.", severity: "major", round: 2, status: "resolved",
      replies: 1, answeredCommentId: null, createdAt: tFindings, updatedAt: tRepaired,
      githubUrl: url1, postedAt: tFindings, firstResolvedAt: tRepaired, openVerifiedUntil: tRepaired,
      witnessCommentUrl: url1,
    });
    upsertInspectorComment({
      id: "thread-2", prKey: key, fingerprint: "fp-thread-2",
      path: "src/b.ts", line: 20, title: "Second Inspector thread",
      body: "Fixed.", severity: "major", round: 2, status: "resolved",
      replies: 1, answeredCommentId: null, createdAt: tFindings, updatedAt: tRepaired,
      githubUrl: url2, postedAt: tFindings, firstResolvedAt: tRepaired, openVerifiedUntil: tRepaired,
      witnessCommentUrl: url2,
    });
    const obsRepaired = Date.now();
    await observeCleanInspectorReview(h, number, inspFixHead, obsRepaired, true);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_SHA }, obsRepaired);
    h.registry.inspectionUpdated(key, inspFixHead, "OPEN", obsRepaired);
    await waitFor(
      () => h.store.getRun(runId)?.currentPhase === "inspector_awaiting_fresh_observation",
      "failing CI on repaired head must hold completion",
    );
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");

    // Once fresh green CI and clean Inspector proof arrive on inspFix with the same pinned base,
    // the run completes without starting another Persona round.
    writeGhState({
      headSha: inspFixHead,
      checksState: "SUCCESS",
      inspFix: { head: inspFixHead, tree: inspFixTree, cleanAt: tRepaired },
      includeFindings: true,
      threadsResolved: true,
    });
    const obsGreen = Math.max(Date.now(), obsRepaired + 1);
    updateInspectorPr(key, { observedAt: obsGreen, baseRefName: "main", reviewedBaseSha: BASE_SHA }, obsGreen);
    h.registry.inspectionUpdated(key, inspFixHead, "OPEN", obsGreen);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "run did not complete after green CI and clean Inspector");

    // Verify real production reader invoked GitHub activity + batch commit/review + PR GraphQL queries.
    const ghLog = readFileSync(callsFile, "utf8");
    assert.match(ghLog, /repos\/owner\/repo\/activity\?/);
    assert.match(ghLog, /c0: object\(oid:/);

    // Verify no second full Persona round ran, and provenance retains only the original reviewed tree.
    assert.equal(h.store.listAttemptsForRun(runId).filter((a) => a.nodeId === "upstream").length, 1, "must not trigger another full Persona round (round 23)");
    const submissions = h.store.listSubmissions(runId);
    assert.equal(submissions.filter((s) => s.mode === "inspector_only").length, 1);
    const finalRun = h.store.getRun(runId)!;
    const finalGate = WorkflowInspectorGateStateSchema.parse(finalRun.gateState);
    assert.equal(finalGate.localReview, undefined);
    assert.equal(finalGate.postReviewRepair?.reviewedSubmissionId, parentSubmission.id);
    assert.equal(finalGate.postReviewRepair?.reviewedTreeOid, a96Tree);
    assert.equal(finalGate.postReviewRepair?.initialPushHeadSha, a96Head);
    assert.equal(finalGate.postReviewRepair?.verifiedBaseSha, BASE_SHA);
    assert.equal(finalGate.postReviewRepair?.verifiedHeadSha, inspFixHead);
    assert.equal(finalGate.postReviewRepair?.ciChecks, "passing");

    const publishedContinuation = submissions.find((s) => s.parentSubmissionId === parentSubmission.id)!;
    const repairProof = acceptedInspectorRepair({
      run: finalRun,
      gate: finalGate,
      policy: h.store.getWorkflowVersionById(finalRun.workflowVersionId)?.completionPolicy,
      submissions,
      publishedSubmissionId: publishedContinuation.id,
    });
    assert.ok(repairProof, "acceptedInspectorRepair must recognize the completed post-review repair");
    assert.equal(repairProof.headSha, inspFixHead);
  } finally {
    await h.stop();
  }
});

test("post-entry attributable CI repair advances from waiting_for_inspector without head_mismatch or another Persona round",
  () => postEntryCiRepair(false));

test("post-entry attributable CI repair releases a too-large block and waits for Inspector on the new head",
  () => postEntryCiRepair(true));

async function postEntryCiRepair(tooLarge: boolean) {
  const { updateInspectorPr } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2370;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;

  const h = await harness(tooLarge ? "too-large-ci-repair" : "post-entry-ci-repair", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: expectedHeadSha,
          headTreeOid: TREE_FIX1,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          defaultBranch: "main",
          createdAt: baseAt + 5_000,
          checks: "passing",
        },
        refUpdates: [
          { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: baseAt + 40_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 4_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 15_000, completedAt: baseAt + 25_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX1_HEAD, { oid: FIX1_HEAD, treeOid: TREE_FIX1, ciFailures: [] }],
        ]),
        remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX1_HEAD, TREE_FIX1);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    // First PR push matches reviewed tree a96cfc88b and enters gate.
    h.head.sha = A96_HEAD;
    h.runActionTurn();
    h.adoptPr({ atHead: A96_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    // Inspector has not finished on a96cfc88b; CI fails and agent pushes FIX1_HEAD.
    const tFirst = deliveryTime + 10_000;
    await observeCleanInspectorReview(h, number, A96_HEAD, tFirst, false);
    updateInspectorPr(key, {
      headSha: null, lastAttemptSha: null, cleanReviewHeadSha: null,
      observedHeadSha: A96_HEAD, observedState: "OPEN", observedAt: tFirst + 1, baseRefName: "main",
    }, tFirst + 1);
    h.registry.inspectionUpdated(key, A96_HEAD, "OPEN", tFirst + 1);
    await waitFor(() => h.store.getRun(runId)?.currentPhase === "inspector_review", "gate did not pin a96");

    const tFix = deliveryTime + 50_000;
    if (tooLarge) {
      updateInspectorPr(key, { lastAttemptSha: A96_HEAD, lastFailKind: "too-large", failCount: 3,
        lastError: "This change is too large for the Inspector.", observedAt: tFirst + 2 }, tFirst + 2);
      h.registry.inspectionUpdated(key, A96_HEAD, "OPEN", tFirst + 2);
      await waitFor(() => h.store.getRun(runId)?.currentPhase === "inspector_review_too_large", "missing size block");
      // GitHub reports the repair before Inspector has reviewed it or cleared the old error.
      updateInspectorPr(key, { observedHeadSha: FIX1_HEAD, observedAt: tFix - 1 }, tFix - 1);
      h.registry.inspectionUpdated(key, FIX1_HEAD, "OPEN", tFix - 1);
      await h.manager.settleBackgroundWork();
      const pending = h.store.getRun(runId)!;
      assert.equal(pending.status, "waiting_for_inspector");
      assert.equal(pending.currentPhase, "inspector_review");
      assert.equal(WorkflowInspectorGateStateSchema.parse(pending.gateState).targetHeadSha, FIX1_HEAD);
      assert.equal(h.store.latestSubmission(runId)?.mode, "inspector_only");
      assert.equal(h.store.latestSubmission(runId)?.prHeadSha, FIX1_HEAD);
      assert.equal((await h.manager.waiveInspector(runId, "old-head", key, A96_HEAD)).ok, false);
      updateInspectorPr(key, { lastFailKind: null, lastError: null, failCount: 0 }, tFix);
    }
    await observeCleanInspectorReview(h, number, FIX1_HEAD, tFix);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "post-entry CI repair did not complete");
    assert.equal(h.store.listAttemptsForRun(runId).filter((a) => a.nodeId === "upstream").length, 1);
    const gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
    assert.equal(gate.postReviewRepair?.initialPushHeadSha, A96_HEAD);
    assert.equal(gate.postReviewRepair?.verifiedHeadSha, FIX1_HEAD);
    assert.equal(gate.postReviewRepair?.ciChecks, "passing");
  } finally {
    await h.stop();
  }
}

for (const scenario of [
  "unproven initial match",
  "unexplained edit",
  "missing proof",
  "stale proof",
  "failing CI",
  "pending CI",
  "no CI checks",
  "changed base",
  "changed head",
  "outstanding Inspector finding",
  "restart_workflow policy",
] as const) {
  test(`Option 2 negative runtime case holds properly: ${scenario}`, async () => {
    const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
    const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
    setInspectorConfig({ enabled: true });

    const number = 2380 + scenario.length;
    const key = `owner/repo#${number}`;
    const url = `https://github.com/owner/repo/pull/${number}`;
    let deliveryTime = 0;

    const h = await harness(`negative-${scenario.replaceAll(" ", "-")}`, {
      pullRequest: true,
      inspector: true,
      inspectorFindingsPolicy: scenario === "restart_workflow policy" ? "restart_workflow" : "inspector_only",
      resumptionPolicy: "auto",
      probeEvidence: true,
      repositoryHeadOid: A96_HEAD,
      readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
        if (scenario === "missing proof") return null;
        const baseAt = deliveryTime || actionDeliveredAt;
        const updates: PostReviewRepairPushUpdate[] = scenario === "unproven initial match"
          ? [{ id: 1, ref: REF, before: ZERO_SHA, after: FIX3_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" }]
          : [
              { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
              { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
            ];
        const commits = new Map<string, PostReviewRepairCommitEvidence>([
          [A96_HEAD, {
            oid: A96_HEAD,
            treeOid: TREE_R22,
            ciFailures: scenario === "unexplained edit" ? [] : [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }],
          }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
        ]);
        return {
          observedAt: scenario === "stale proof" ? baseAt - 10_000 : Date.now(),
          pr: {
            key,
            state: "OPEN",
            headSha: scenario === "changed head" ? EXTRA_EDIT_HEAD : expectedHeadSha,
            headTreeOid: scenario === "changed head" ? TREE_EXTRA : TREE_FIX3,
            headRefName: BRANCH,
            headRepository: "owner/repo",
            baseRefName: scenario === "changed base" ? "release" : "main",
            defaultBranch: "main",
            createdAt: baseAt + 6_000,
            checks: scenario === "failing CI"
              ? "failing"
              : scenario === "pending CI"
                ? "pending"
                : scenario === "no CI checks"
                  ? "none"
                  : "passing",
          },
          refUpdates: updates,
          commits,
        };
      },
    });

    try {
      h.contentTree.oid = TREE_R22;
      h.commitTrees.set(A96_HEAD, TREE_R22);
      h.commitTrees.set(FIX3_HEAD, TREE_FIX3);

      const runId = await runToAction(h);
      await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
      deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

      h.head.sha = FIX3_HEAD;
      h.contentTree.oid = TREE_FIX3;
      h.runActionTurn();
      h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
      await h.manager.sweepSessionActions(SETTLED());
      await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

      const now = deliveryTime + 60_000;
      if (scenario === "outstanding Inspector finding") {
        upsertInspectorComment({
          id: `open-${number}`, prKey: key, fingerprint: `fp-open-${number}`,
          path: "src/x.ts", line: 4, title: "Still open", body: "Fix this.", severity: "major",
          round: 1, status: "open", replies: 0, answeredCommentId: null,
          createdAt: now, updatedAt: now, githubUrl: `${url}#discussion_r9`, postedAt: now,
        });
        await observeCleanInspectorReview(h, number, FIX3_HEAD, now, false);
        updateInspectorPr(key, { baseRefName: "main" }, now);
        h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", now);
        await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "open finding did not stay actionable");
        assert.notEqual(h.store.getRun(runId)?.status, "completed");
        return;
      }

      await observeCleanInspectorReview(h, number, FIX3_HEAD, now);
      updateInspectorPr(key, { baseRefName: "main" }, now);
      h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", now);
      await h.settle();

      const run = h.store.getRun(runId)!;
      assert.notEqual(run.status, "completed", `${scenario} must never complete the gate`);

      const mustHoldReviewedTree = [
        "unproven initial match",
        "unexplained edit",
        "missing proof",
        "stale proof",
        "restart_workflow policy",
      ].includes(scenario);
      if (mustHoldReviewedTree) {
        assert.equal(run.status, "waiting_for_session");
        assert.equal(run.currentPhase, "inspector_reviewed_tree_changed");
        const gate = WorkflowInspectorGateStateSchema.parse(run.gateState);
        assert.equal(gate.waitReason, "reviewed_tree_changed");
        assert.ok(gate.reviewedContent, `${scenario} must retain reviewedContent hold`);
        assert.equal(gate.postReviewRepair, undefined);
      } else {
        assert.equal(run.status, "waiting_for_inspector");
        assert.equal(run.currentPhase, "inspector_awaiting_fresh_observation");
      }
    } finally {
      await h.stop();
    }
  });
}

test("unexplained edit pushed after a clean Inspector repair reverts to reviewed_tree_changed hold", async () => {
  const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2399;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;
  let extraPushed = false;

  const h = await harness("unexplained-after-inspector-repair", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      const updates: PostReviewRepairPushUpdate[] = [
        ...(extraPushed ? [
          { id: 4, ref: REF, before: INSP_FIX_HEAD, after: EXTRA_EDIT_HEAD, changedAt: baseAt + 160_000, activityType: "push" },
          { id: 3, ref: REF, before: FIX3_HEAD, after: INSP_FIX_HEAD, changedAt: baseAt + 120_000, activityType: "push" },
        ] : []),
        { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
        { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
      ];
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: expectedHeadSha,
          headTreeOid: extraPushed ? TREE_EXTRA : TREE_FIX3,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: "passing",
        },
        refUpdates: updates,
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
          [INSP_FIX_HEAD, { oid: INSP_FIX_HEAD, treeOid: TREE_INSP_FIX, ciFailures: [] }],
          [EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] }],
        ]),
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);
    h.commitTrees.set(EXTRA_EDIT_HEAD, TREE_EXTRA);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    const tFindings = deliveryTime + 60_000;
    upsertInspectorComment({
      id: "t-extra", prKey: key, fingerprint: "fp-extra",
      path: "src/a.ts", line: 1, title: "Fix once", body: "Fix this.", severity: "major",
      round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFindings, updatedAt: tFindings, githubUrl: `${url}#discussion_r10`, postedAt: tFindings,
    });
    await observeCleanInspectorReview(h, number, FIX3_HEAD, tFindings, false);
    updateInspectorPr(key, { baseRefName: "main" }, tFindings);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tFindings);
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "did not wait for repair head");

    // Inspector resolved the finding on INSP_FIX_HEAD at +130s, then an unexplained edit was pushed at +160s!
    extraPushed = true;
    const tResolved = deliveryTime + 130_000;
    upsertInspectorComment({
      id: "t-extra", prKey: key, fingerprint: "fp-extra",
      path: "src/a.ts", line: 1, title: "Fix once", body: "Resolved.", severity: "major",
      round: 2, status: "resolved", replies: 1, answeredCommentId: null,
      createdAt: tFindings, updatedAt: tResolved, githubUrl: `${url}#discussion_r10`, postedAt: tFindings,
      openVerifiedUntil: tResolved,
    });
    await observeCleanInspectorReview(h, number, EXTRA_EDIT_HEAD, deliveryTime + 170_000);
    await waitFor(() => h.store.getRun(runId)?.currentPhase === "inspector_reviewed_tree_changed",
      "unexplained edit after resolved Inspector finding must revert to reviewed_tree_changed");
    const gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
    assert.equal(gate.waitReason, "reviewed_tree_changed");
    assert.ok(gate.reviewedContent);
    assert.equal(gate.postReviewRepair, undefined);
  } finally {
    await h.stop();
  }
});

test("pre-handback attributable CI repairs with clean Inspector and green CI complete directly without claiming Persona review on later edits", async () => {
  const { updateInspectorPr } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2401;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;

  const h = await harness("pre-handback-clean-direct", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: expectedHeadSha,
          headTreeOid: TREE_FIX3,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: "passing",
        },
        refUpdates: [
          { id: 4, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: baseAt + 90_000, activityType: "push" },
          { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: baseAt + 60_000, activityType: "push" },
          { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX1_HEAD, { oid: FIX1_HEAD, treeOid: TREE_FIX1, ciFailures: [{ startedAt: baseAt + 40_000, completedAt: baseAt + 50_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX2_HEAD, { oid: FIX2_HEAD, treeOid: TREE_FIX2, ciFailures: [{ startedAt: baseAt + 70_000, completedAt: baseAt + 80_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
        ]),
        remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;
    const parentSubmission = h.store.listSubmissions(runId)[0]!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    const now = deliveryTime + 110_000;
    await observeCleanInspectorReview(h, number, FIX3_HEAD, now);
    updateInspectorPr(key, { baseRefName: "main" }, now);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", now);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "attributable pre-handback CI repairs did not complete");

    assert.equal(h.store.listAttemptsForRun(runId).filter((a) => a.nodeId === "upstream").length, 1);
    const gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
    assert.equal(gate.localReview, undefined);
    assert.equal(gate.reviewedContent, undefined);
    assert.equal(gate.postReviewRepair?.reviewedSubmissionId, parentSubmission.id);
    assert.equal(gate.postReviewRepair?.reviewedTreeOid, TREE_R22);
    assert.equal(gate.postReviewRepair?.initialPushHeadSha, A96_HEAD);
    assert.equal(gate.postReviewRepair?.publishedTreeOid, TREE_FIX3);
    assert.equal(gate.postReviewRepair?.verifiedHeadSha, FIX3_HEAD);
    assert.equal(gate.postReviewRepair?.ciChecks, "passing");

    // Verify acceptedInspectorRepair accepts a matching passing proof and independently rejects
    // failing CI and a mismatched verifiedHeadSha.
    const submissions = h.store.listSubmissions(runId);
    const published = submissions.find((s) => s.parentSubmissionId === parentSubmission.id)!;
    const fakeRepairSubmission = {
      ...published,
      id: "repair-sub",
      round: 2,
      mode: "inspector_only" as const,
      triggerKey: `inspector-head:${runId}:${INSP_FIX_HEAD}`,
      prHeadSha: INSP_FIX_HEAD,
      context: {
        bypassReason: "Published GitHub Inspector-only findings policy",
        failedHeadSha: FIX3_HEAD,
        newHeadSha: INSP_FIX_HEAD,
        priorFindingFingerprints: [],
      },
    };
    const policy = h.store.getWorkflowVersionById(h.store.getRun(runId)!.workflowVersionId)?.completionPolicy;
    const repairArgs = {
      run: { id: runId, status: "completed" as const, currentPhase: "complete", inspectorHeadSha: INSP_FIX_HEAD },
      policy,
      submissions: [...submissions, fakeRepairSubmission],
      publishedSubmissionId: published.id,
    };
    assert.notEqual(acceptedInspectorRepair({
      ...repairArgs,
      gate: {
        ...gate,
        targetHeadSha: INSP_FIX_HEAD,
        observedHeadSha: INSP_FIX_HEAD,
        postReviewRepair: { ...gate.postReviewRepair!, verifiedHeadSha: INSP_FIX_HEAD, ciChecks: "passing" },
      },
    }), null);
    assert.equal(acceptedInspectorRepair({
      ...repairArgs,
      gate: {
        ...gate,
        targetHeadSha: INSP_FIX_HEAD,
        observedHeadSha: INSP_FIX_HEAD,
        postReviewRepair: { ...gate.postReviewRepair!, verifiedHeadSha: INSP_FIX_HEAD, ciChecks: "failing" },
      },
    }), null);
    assert.equal(acceptedInspectorRepair({
      ...repairArgs,
      gate: {
        ...gate,
        targetHeadSha: INSP_FIX_HEAD,
        observedHeadSha: INSP_FIX_HEAD,
        postReviewRepair: { ...gate.postReviewRepair!, verifiedHeadSha: FIX3_HEAD, ciChecks: "passing" },
      },
    }), null);
  } finally {
    await h.stop();
  }
});

test("one open posted Inspector comment on a head cannot attribute a second unexplained push on a later head", async () => {
  const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2401;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;
  let extraPushed = false;

  const h = await harness("open-comment-single-head-only", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: extraPushed ? EXTRA_EDIT_HEAD : FIX1_HEAD,
          headTreeOid: extraPushed ? TREE_EXTRA : TREE_FIX1,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: "passing",
        },
        refUpdates: [
          ...(extraPushed
            ? [{ id: 3, ref: REF, before: FIX1_HEAD, after: EXTRA_EDIT_HEAD, changedAt: baseAt + 50_000, activityType: "push" }]
            : []),
          { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [] }],
          [FIX1_HEAD, { oid: FIX1_HEAD, treeOid: TREE_FIX1, ciFailures: [] }],
          [EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] }],
        ]),
        // Fresh thread-bound open-interval proof for A96_HEAD's original finding proves
        // A96_HEAD -> FIX1_HEAD is attributable, while FIX1_HEAD has no CI failure or finding.
        remoteThreads: [{
          threadId: "thread-open-on-a96",
          headSha: A96_HEAD,
          fingerprint: "fp-open-on-a96",
          isResolved: false,
          postedAt: baseAt + 15_000,
        }],
        remoteInspectorStatus: { threadsVerified: true, openThreadCount: 1, cleanReviewOnHead: false },
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX1_HEAD, TREE_FIX1);
    h.commitTrees.set(EXTRA_EDIT_HEAD, TREE_EXTRA);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    // Inspector reviewed A96_HEAD (round 1) and left an open posted finding before handback.
    const tFinding = deliveryTime + 15_000;
    h.adoptPr({ atHead: A96_HEAD, key, url, number });
    await observeCleanInspectorReview(h, number, A96_HEAD, tFinding, false);
    updateInspectorPr(key, { round: 1, baseRefName: "main" }, tFinding);
    upsertInspectorComment({
      id: "open-on-a96", prKey: key, fingerprint: "fp-open-on-a96",
      path: "src/a.ts", line: 10, title: "Finding on A96", body: "Fix this on A96.",
      severity: "major", round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFinding, updatedAt: tFinding, githubUrl: `${url}#discussion_r100`, postedAt: tFinding,
      openVerifiedUntil: deliveryTime + 40_000, witnessCommentUrl: `${url}#discussion_r100`,
    });

    // Step 1: Author hands back on FIX1_HEAD (attributable to A96_HEAD's open Inspector finding).
    // Assert the gate actually accepts FIX1_HEAD before testing the second unexplained push.
    h.head.sha = FIX1_HEAD;
    h.contentTree.oid = TREE_FIX1;
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    const tObserveFix1 = deliveryTime + 40_000;
    updateInspectorPr(key, {
      observedHeadSha: FIX1_HEAD,
      observedState: "OPEN",
      observedAt: tObserveFix1,
      baseRefName: "main",
    }, tObserveFix1);
    h.registry.inspectionUpdated(key, FIX1_HEAD, "OPEN", tObserveFix1);
    await waitFor(
      () => WorkflowInspectorGateStateSchema.safeParse(h.store.getRun(runId)?.gateState).data?.postReviewRepair?.verifiedHeadSha === FIX1_HEAD,
      "first attributable Inspector repair push (A96_HEAD -> FIX1_HEAD) was not accepted",
    );
    const fix1Gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
    assert.equal(fix1Gate.targetHeadSha, FIX1_HEAD);
    assert.equal(fix1Gate.reviewedContent, undefined);
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");

    // Step 2: Author pushes an unexplained second edit EXTRA_EDIT_HEAD while A96_HEAD's finding is
    // still open, with no CI failure or finding on FIX1_HEAD. The definitive unexplained_edit
    // rejection drops prior repair provenance and enters reviewed_tree_changed for full review.
    extraPushed = true;
    const tObserveExtra = deliveryTime + 60_000;
    updateInspectorPr(key, {
      observedHeadSha: EXTRA_EDIT_HEAD,
      observedState: "OPEN",
      observedAt: tObserveExtra,
      baseRefName: "main",
    }, tObserveExtra);
    h.registry.inspectionUpdated(key, EXTRA_EDIT_HEAD, "OPEN", tObserveExtra);
    await waitFor(
      () => h.store.getRun(runId)?.currentPhase === "inspector_reviewed_tree_changed",
      "second unexplained push EXTRA_EDIT_HEAD did not hold as reviewed_tree_changed",
    );

    const run = h.store.getRun(runId)!;
    assert.equal(run.status, "waiting_for_session");
    assert.equal(run.currentPhase, "inspector_reviewed_tree_changed");
    const gate = WorkflowInspectorGateStateSchema.parse(run.gateState);
    assert.equal(gate.waitReason, "reviewed_tree_changed");
    assert.equal(gate.targetHeadSha, EXTRA_EDIT_HEAD);
    assert.equal(gate.observedHeadSha, EXTRA_EDIT_HEAD);
    assert.equal(gate.postReviewRepair, undefined);
    assert.equal(gate.reviewedContent?.treeOid, TREE_R22);

    // A follow-up poll on the same moved head must stay in reviewed_tree_changed rather than
    // reverting to head_mismatch.
    const tObserveExtraAgain = deliveryTime + 65_000;
    updateInspectorPr(key, {
      observedHeadSha: EXTRA_EDIT_HEAD,
      observedState: "OPEN",
      observedAt: tObserveExtraAgain,
      baseRefName: "main",
    }, tObserveExtraAgain);
    h.registry.inspectionUpdated(key, EXTRA_EDIT_HEAD, "OPEN", tObserveExtraAgain);
    await waitFor(
      () => WorkflowInspectorGateStateSchema.safeParse(h.store.getRun(runId)?.gateState).data?.lastObservedAt === tObserveExtraAgain,
      "follow-up poll on moved head was not observed",
    );
    const recheckedRun = h.store.getRun(runId)!;
    assert.equal(recheckedRun.status, "waiting_for_session");
    assert.equal(recheckedRun.currentPhase, "inspector_reviewed_tree_changed");
    assert.equal(WorkflowInspectorGateStateSchema.parse(recheckedRun.gateState).waitReason, "reviewed_tree_changed");
  } finally {
    await h.stop();
  }
});

test("an older open Inspector finding cannot attribute an unexplained push after Inspector reviews an intermediate head", async () => {
  const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2403;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;

  const h = await harness("older-open-comment-after-intermediate-review", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: expectedHeadSha,
          headTreeOid: TREE_EXTRA,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: "passing",
        },
        refUpdates: [
          { id: 3, ref: REF, before: FIX1_HEAD, after: EXTRA_EDIT_HEAD, changedAt: baseAt + 55_000, activityType: "push" },
          { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          // FIX1_HEAD has NO CI failure and NO Inspector finding of its own.
          [FIX1_HEAD, { oid: FIX1_HEAD, treeOid: TREE_FIX1, ciFailures: [] }],
          [EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] }],
        ]),
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(EXTRA_EDIT_HEAD, TREE_EXTRA);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    // Round 1 posted an open finding on A96_HEAD. Inspector then reviewed FIX1_HEAD in round 2
    // without posting a new finding for FIX1_HEAD while round 1's comment remained open.
    const tRound1 = deliveryTime + 15_000;
    const tRound2 = deliveryTime + 40_000;
    h.adoptPr({ atHead: A96_HEAD, key, url, number });
    await observeCleanInspectorReview(h, number, FIX1_HEAD, tRound2, false);
    updateInspectorPr(key, {
      headSha: FIX1_HEAD,
      round: 2,
      lastReviewedAt: tRound2,
      cleanReviewHeadSha: null,
      baseRefName: "main",
    }, tRound2);
    upsertInspectorComment({
      id: "round1-still-open", prKey: key, fingerprint: "fp-round1-still-open",
      path: "src/a.ts", line: 10, title: "Round 1 finding on A96", body: "Fix this.",
      severity: "major", round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tRound1, updatedAt: tRound1, githubUrl: `${url}#discussion_r102`, postedAt: tRound1,
    });

    h.head.sha = EXTRA_EDIT_HEAD;
    h.contentTree.oid = TREE_EXTRA;
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    const tObserve = deliveryTime + 70_000;
    updateInspectorPr(key, {
      observedHeadSha: EXTRA_EDIT_HEAD,
      observedState: "OPEN",
      observedAt: tObserve,
      baseRefName: "main",
    }, tObserve);
    h.registry.inspectionUpdated(key, EXTRA_EDIT_HEAD, "OPEN", tObserve);
    await h.settle();

    const run = h.store.getRun(runId)!;
    assert.equal(run.status, "waiting_for_session");
    assert.equal(run.currentPhase, "inspector_reviewed_tree_changed");
    const gate = WorkflowInspectorGateStateSchema.parse(run.gateState);
    assert.equal(gate.waitReason, "reviewed_tree_changed");
    assert.ok(gate.reviewedContent);
    assert.equal(gate.postReviewRepair, undefined);
  } finally {
    await h.stop();
  }
});

test("publication adoption retries missing opening proof and accepts later pushes without attribution", async (t) => {
  const { getInspectorPr } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const checkout = tempDir("post-review-adopt-");
  const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"];
  git("init", "--quiet", "--initial-branch=feature");
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  writeFileSync(join(checkout, "app.ts"), "export const v = 1;\n");
  git("add", "app.ts");
  git(...author, "commit", "--quiet", "-m", "Reviewed commit");
  const reviewedHead = git("rev-parse", "HEAD");
  const reviewedTree = git("rev-parse", "HEAD^{tree}");

  const policyBefore = getWorkflowPolicy();
  setWorkflowPolicy({ repoAllowlist: [...policyBefore.repoAllowlist, checkout] });
  t.after(() => { setWorkflowPolicy(policyBefore); });

  const ghDir = tempDir("post-review-adopt-gh-");
  const fakeGh = join(ghDir, "gh");
  const prFile = join(ghDir, "pr.json");
  const number = 2410;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  writeFileSync(fakeGh, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "pr" && args[1] === "list") {
  process.stdout.write(JSON.stringify([{ url: ${JSON.stringify(url)}, state: "OPEN" }]));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  process.stdout.write(fs.readFileSync(${JSON.stringify(prFile)}, "utf8"));
  process.exit(0);
}
process.exit(1);
`);
  chmodSync(fakeGh, 0o755);
  const previousGh = process.env.MISSION_GH_BIN;
  process.env.MISSION_GH_BIN = fakeGh;
  t.after(() => {
    if (previousGh === undefined) delete process.env.MISSION_GH_BIN;
    else process.env.MISSION_GH_BIN = previousGh;
  });

  let openingAvailable = false;
  let deliveryTime = 0;
  let repairedHead = "";
  let repairedTree = "";

  const h = await harness("adopt-moved-head-post-review", {
    checkout,
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    realLedger: true,
    repositoryHeadOid: reviewedHead,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      if (!openingAvailable) return null;
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: expectedHeadSha,
          headTreeOid: repairedTree,
          headRefName: "feature",
          headRepository: "owner/repo",
          baseRefName: "main",
          baseSha: "99".repeat(20),
          defaultBranch: "main",
          createdAt: baseAt + 5_000,
          checks: "passing",
        },
        refUpdates: [
          { id: 2, ref: "refs/heads/feature", before: reviewedHead, after: repairedHead, changedAt: baseAt + 25_000, activityType: "push" },
          { id: 1, ref: "refs/heads/feature", before: ZERO_SHA, after: reviewedHead, changedAt: baseAt + 4_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [reviewedHead, { oid: reviewedHead, treeOid: reviewedTree, ciFailures: [] }],
          [repairedHead, { oid: repairedHead, treeOid: repairedTree, ciFailures: [] }],
        ]),
      };
    },
  });
  t.after(() => h.stop());

  h.contentTree.oid = reviewedTree;
  const runId = await runToAction(h);
  await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
  deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;
  const attemptId = waitingActionAttemptId(h, runId);

  // Move the real checkout to a repaired commit after review and publish PR at repairedHead.
  writeFileSync(join(checkout, "app.ts"), "export const v = 2;\n");
  git("add", "app.ts");
  git(...author, "commit", "--quiet", "-m", "CI repair commit");
  repairedHead = git("rev-parse", "HEAD");
  repairedTree = git("rev-parse", "HEAD^{tree}");
  h.head.sha = repairedHead;
  h.contentTree.oid = repairedTree;

  writeFileSync(prFile, JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          state: "OPEN",
          headRefOid: repairedHead,
          headRefName: "feature",
          headRepository: { nameWithOwner: "owner/repo" },
          isDraft: false,
          title: "Repaired PR",
          body: "Body",
          createdAt: new Date(deliveryTime + 5_000).toISOString(),
          mergeable: "MERGEABLE",
          reviewDecision: null,
          baseRefName: "main",
          baseRefOid: "99".repeat(20),
          mergeCommit: null,
          mergedAt: null,
          repository: { defaultBranchRef: { name: "main" } },
          commits: {
            nodes: [{
              commit: {
                oid: repairedHead,
                tree: { oid: repairedTree },
                statusCheckRollup: { state: "SUCCESS", contexts: { pageInfo: { hasNextPage: false }, nodes: [] } },
              },
            }],
          },
          reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          reviews: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
        },
      },
    },
  }));

  h.runActionTurn();
  h.registry.reconcilePrs(new Map(), new Set());
  await h.manager.sweepSessionActions(SETTLED());
  assert.equal(getInspectorPr(key), null);
  assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");

  // The original tree is not available yet.
  assert.equal(h.manager.retry(runId, { requestId: "recheck-missing", nodeAttemptId: attemptId }, SETTLED()).ok, true);
  await h.settle();
  assert.equal(getInspectorPr(key), null);
  assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
  assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");

  // Only the opening proof becomes available. No failed CI check justifies the push.
  openingAvailable = true;
  assert.equal(h.manager.retry(runId, { requestId: "recheck-opening", nodeAttemptId: attemptId }, SETTLED()).ok, true);
  await waitFor(() => getInspectorPr(key) !== null, "moved-head PR was not adopted");
  assert.equal(getInspectorPr(key)?.observedHeadSha, repairedHead);
  await waitFor(() => h.store.getRun(runId)?.gateState != null, "PR action did not advance to Inspector gate");
});

test("a downstream stage may consume a proven repair if review does not restart, and without Inspector only a CI repair", () => {
  const inspectorOnly = { kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait" } as const;
  const none = { kind: "none" } as const;
  assert.equal(publishesPostReviewRepairs(none), true);
  assert.equal(publishesPostReviewRepairs(inspectorOnly), true);
  assert.equal(publishesPostReviewRepairs({ ...inspectorOnly, onFindings: "restart_workflow" }), false);

  const ci = verifyPostReviewRepairProof(pr2369ProofInput());
  assert.ok(ci.kind === "accepted");
  assert.equal(postReviewRepairRefusal(none, ci), null);
  const mixed = { ...ci, repairChain: [...ci.repairChain, { from: FIX3_HEAD, to: INSP_FIX_HEAD, trigger: "inspector" as const }] };
  assert.equal(postReviewRepairRefusal(inspectorOnly, mixed), null);
  assert.match(postReviewRepairRefusal(none, mixed) ?? "", /^Push c0ffee123000 after b157850f6000 answers an Inspector finding/);
  for (const policy of [none, inspectorOnly]) {
    assert.equal(postReviewRepairRefusal(policy, { kind: "rejected", reason: "unexplained_edit", detail: "Unexplained." }), "Unexplained.");
  }
});

test("a repair pushed to a pull request published from another branch is still attributable", () => {
  const base = pr2369ProofInput();
  const ref = "refs/heads/fix/published";
  const verdict = verifyPostReviewRepairProof({ ...base,
    pr: { ...base.pr, headRefName: "fix/published" },
    refUpdates: base.refUpdates.map((update) => ({ ...update, ref })),
  });
  assert.equal(verdict.kind, "accepted", JSON.stringify(verdict));
  // Pushes to some other branch still prove nothing about this pull request.
  assert.equal(verifyPostReviewRepairProof({ ...base, pr: { ...base.pr, headRefName: "fix/published" } }).kind, "rejected");
});

test("late PR discovery retains opening changes across reverts, main merges and review fixes, rejects wrong identity or tree and retries missing proof", async (t) => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { updateInspectorPr } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const flagWas = applyFeatureFlagIntent({ kind: "flag", id: "pull-request-writing", enabled: true });
  assert.ok(flagWas);
  t.after(() => { applyFeatureFlagIntent({ kind: "flag", id: "pull-request-writing", enabled: false }); });

  const validBaseSha = "bb".repeat(20);
  for (const scenario of ["opening-reverted", "opening-edit", "merge-main", "review-fix", "ok", "wrong-pr", "wrong-repo", "missing-live-base", "stale-proof", "after-ci-failure", "post-green", "wrong-opening", "restart-policy"] as const) {
    const allowAttribution = scenario === "ok" || scenario === "after-ci-failure";
    const noPolicy = scenario === "after-ci-failure" || scenario === "post-green";
    const checkout = tempDir(`post-review-readback-${scenario}-`);
    const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
    const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"];
    git("init", "--quiet", "--initial-branch=feature");
    git("remote", "add", "origin", "https://github.com/owner/repo.git");
    writeFileSync(join(checkout, "app.ts"), "export const v = 1;\n");
    git("add", "app.ts");
    git(...author, "commit", "--quiet", "-m", "Reviewed commit");
    const reviewedHead = git("rev-parse", "HEAD");
    const reviewedTree = git("rev-parse", "HEAD^{tree}");

    const policyBefore = getWorkflowPolicy();
    setWorkflowPolicy({ repoAllowlist: [...policyBefore.repoAllowlist, checkout] });
    const previousGh = process.env.MISSION_GH_BIN;
    try {
      const ghDir = tempDir("post-review-readback-gh-");
      const fakeGh = join(ghDir, "gh");
      const prFile = join(ghDir, "pr.json");
      const callsFile = join(ghDir, "calls.txt");
      writeFileSync(callsFile, "");
      const numberByScenario = { "opening-reverted": 3220, "opening-edit": 3219, "merge-main": 2420, "review-fix": 2473, "wrong-pr": 2471, "wrong-repo": 2472, ok: 2421, "missing-live-base": 2422, "stale-proof": 2423,
        "after-ci-failure": 2424, "post-green": 2425, "restart-policy": 2426, "wrong-opening": 2427 };
      const number = numberByScenario[scenario];
      const key = `owner/repo#${number}`;
      writeFileSync(fakeGh, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, args.join(" ") + "\\n");
if (args[0] === "api" && args[1] === "graphql") {
  process.stdout.write(fs.readFileSync(${JSON.stringify(prFile)}, "utf8"));
  process.exit(0);
}
process.exit(1);
`);
      chmodSync(fakeGh, 0o755);
      process.env.MISSION_GH_BIN = fakeGh;

      let deliveryTime = 0;
      let openingHead = reviewedHead;
      let openingTree = reviewedTree;
      let repairedHead = "";
      let repairedTree = "";
      const candidate = { title: "fix(workflow): verify moved publication readback", body: "## Summary\n\nCovers moved head readback." };

      const h = await harness(`readback-moved-head-${scenario}`, {
      checkout,
      pullRequest: true,
      inspector: !noPolicy,
      inspectorFindingsPolicy: scenario === "restart-policy" ? "restart_workflow" : "inspector_only",
      realLedger: true,
      repositoryHeadOid: reviewedHead,
      readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
        if (scenario === "stale-proof") return null;
        const baseAt = deliveryTime || actionDeliveredAt;
        return {
          observedAt: Date.now(),
          remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
          pr: {
            key: scenario === "wrong-pr" ? "owner/repo#99" : key,
            state: "OPEN",
            headSha: expectedHeadSha,
            headTreeOid: repairedTree,
            headRefName: "feature",
            headRepository: scenario === "wrong-repo" ? "other/fork" : "owner/repo",
            baseRefName: "main",
            baseSha: scenario === "missing-live-base" ? "" : validBaseSha,
            defaultBranch: "main",
            createdAt: baseAt + 5_000,
            checks: "passing",
          },
          refUpdates: [
            ...(openingHead === repairedHead ? [] : [
              { id: 2, ref: REF, before: openingHead, after: repairedHead, changedAt: baseAt + 25_000, activityType: "push" as const },
            ]),
            { id: 1, ref: REF, before: ZERO_SHA, after: openingHead, changedAt: baseAt + 4_000, activityType: "branch_creation" },
          ],
          commits: new Map([
            [openingHead, { oid: openingHead, treeOid: scenario === "wrong-opening" ? repairedTree : openingTree, ciFailures: allowAttribution ? [{ startedAt: baseAt + 10_000, completedAt: baseAt + 15_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] : [] }],
            [repairedHead, { oid: repairedHead, treeOid: repairedTree, ciFailures: [] }],
          ]),
        };
      },
      });
      try {
      h.contentTree.oid = reviewedTree;
    const session = h.registry.getSession(h.sessionId)!;
    const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: session.id });
    assert.ok(bound.ok);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    // Move the checkout and live PR to repairedHead while the adopted ledger row still expects reviewedHead.
    if (scenario === "merge-main") {
      git("checkout", "-q", "-b", "main");
      writeFileSync(join(checkout, "main.ts"), "export const base = 1;");
      git("add", "main.ts");
      git(...author, "commit", "-qm", "Advance main");
      git("checkout", "-q", "feature");
      git(...author, "merge", "--quiet", "--no-ff", "main", "-m", "Merge main");
    } else {
      writeFileSync(join(checkout, "app.ts"), "export const v = 2;\n");
      git("add", "app.ts");
      git(...author, "commit", "--quiet", "-m", "Address review feedback");
    }
    if (scenario === "opening-edit" || scenario === "opening-reverted") {
      openingHead = git("rev-parse", "HEAD");
      openingTree = git("rev-parse", "HEAD^{tree}");
      if (scenario === "opening-reverted") git(...author, "revert", "--no-edit", "HEAD");
    }
    repairedHead = git("rev-parse", "HEAD");
    repairedTree = git("rev-parse", "HEAD^{tree}");
    h.head.sha = repairedHead;
    h.contentTree.oid = repairedTree;

    const adoptedAt = deliveryTime;
    await observeCleanInspectorReview(h, number, reviewedHead, adoptedAt, false);
    updateInspectorPr(key, {
      observedHeadSha: reviewedHead,
      observedState: "OPEN",
      observedAt: adoptedAt,
      baseRefName: "main",
    }, adoptedAt);

    writeFileSync(prFile, JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            state: "OPEN",
            headRefOid: repairedHead,
            headRefName: "feature",
            headRepository: { nameWithOwner: "owner/repo" },
            baseRefName: "main",
            ...(scenario === "missing-live-base" ? {} : { baseRefOid: validBaseSha }),
            repository: { defaultBranchRef: { name: "main" } },
            title: candidate.title,
            body: candidate.body,
            commits: {
              nodes: [{
                commit: { oid: repairedHead, tree: { oid: repairedTree } },
              }],
            },
            comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        },
      },
    }));

    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await h.settle();

    // The final action needs no second read accepting the updated head.
    const graphqlCalls = readFileSync(callsFile, "utf8").split("\n").filter((line) => line.includes("api graphql"));
    assert.equal(graphqlCalls.length, 1);
    const run = h.store.getRun(runId)!;
    if (scenario === "wrong-opening" || scenario === "wrong-pr" || scenario === "wrong-repo") {
      if (scenario === "wrong-opening") assert.match(JSON.stringify(run.gateState), /first pull request push did not match/);
      assert.equal(run.status, "blocked");
      assert.equal((run.gateState as { code?: string })?.code, "capture_failed");
      assert.equal(h.store.listSubmissions(runId).length, 1);
    } else if (scenario === "stale-proof" || scenario === "missing-live-base") {
      assert.equal(run.status, "waiting_for_action");
      assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");
      assert.equal(h.store.listSubmissions(runId).length, 1);
    } else {
      const delivery = h.store.listDeliveries(runId).find(d => d.state === "delivered")!;
      const attempt = h.store.getAttempt(delivery.nodeAttemptId!)!;
      assert.equal(attempt.state, "completed", JSON.stringify(run.gateState));
      const completed = SessionActionCompletedOutputSchema.parse(attempt.output);
      assert.ok(completed.expectation?.kind === "pull_request");
      assert.equal(completed.expectation.expectedHeadOid, openingHead);
      assert.equal(completed.expectation.acceptedContentTreeOid, reviewedTree);
      if (openingHead !== reviewedHead) {
        assert.deepEqual(completed.expectation.openingChanges, { reviewedCommitOid: reviewedHead, openingTreeOid: openingTree });
      }
      if (openingHead !== repairedHead) assert.equal(completed.expectation.unreviewedHeadOid, repairedHead);
      assert.equal(h.store.listEvents(runId).some(e => e.kind === "pull_request_repair_verified"), false);
      if (noPolicy) {
        assert.equal(run.status, "completed");
      } else {
        assert.notEqual(run.status, "completed");
        assert.ok(h.store.listEvents(runId).some(e => e.kind === "inspector_gate_entered"));
        if (scenario !== "restart-policy") {
          const at = deliveryTime + 60_000;
          await observeCleanInspectorReview(h, number, repairedHead, at);
          await waitFor(() => h.store.getRun(runId)?.status === "completed", scenario + " did not clear after Inspector reviewed the current head");
          const gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
          assert.equal(gate.postReviewRepair?.initialPushHeadSha, openingHead);
          assert.deepEqual(gate.postReviewRepair?.openingChanges, completed.expectation.openingChanges);
          assert.equal(gate.postReviewRepair?.verifiedHeadSha, repairedHead);
          assert.equal(gate.postReviewRepair?.reviewedTreeOid, reviewedTree);
        }
      }
    }
      } finally {
        await h.stop();
      }
    } finally {
      if (previousGh === undefined) delete process.env.MISSION_GH_BIN;
      else process.env.MISSION_GH_BIN = previousGh;
      setWorkflowPolicy(policyBefore);
    }
  }
});

test("an open posted Inspector comment from an earlier head cannot attribute an unexplained push after Persona review", async () => {
  const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2402;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;

  const h = await harness("open-comment-prior-head-only", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: expectedHeadSha,
          headTreeOid: TREE_EXTRA,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          defaultBranch: "main",
          createdAt: baseAt - 60_000,
          checks: "passing",
        },
        refUpdates: [
          { id: 2, ref: REF, before: A96_HEAD, after: EXTRA_EDIT_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: R21_HEAD, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "push" },
          { id: 0, ref: REF, before: ZERO_SHA, after: R21_HEAD, changedAt: baseAt - 60_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [R21_HEAD, { oid: R21_HEAD, treeOid: TREE_R21, ciFailures: [] }],
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [] }],
          [EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] }],
        ]),
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(EXTRA_EDIT_HEAD, TREE_EXTRA);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    // Pre-existing open Inspector finding was posted on R21_HEAD (before round 22's A96_HEAD).
    const tOldFinding = deliveryTime - 30_000;
    h.adoptPr({ atHead: R21_HEAD, key, url, number });
    await observeCleanInspectorReview(h, number, R21_HEAD, tOldFinding, false);
    updateInspectorPr(key, { round: 1, baseRefName: "main" }, tOldFinding);
    upsertInspectorComment({
      id: "open-on-r21", prKey: key, fingerprint: "fp-open-on-r21",
      path: "src/old.ts", line: 3, title: "Old finding on R21", body: "From round 21.",
      severity: "major", round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tOldFinding, updatedAt: tOldFinding, githubUrl: `${url}#discussion_r101`, postedAt: tOldFinding,
    });

    // Author pushes A96_HEAD (matching Persona review) and then unexplained EXTRA_EDIT_HEAD.
    h.head.sha = EXTRA_EDIT_HEAD;
    h.contentTree.oid = TREE_EXTRA;
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    const tObserve = deliveryTime + 60_000;
    updateInspectorPr(key, {
      observedHeadSha: EXTRA_EDIT_HEAD,
      observedState: "OPEN",
      observedAt: tObserve,
      baseRefName: "main",
    }, tObserve);
    h.registry.inspectionUpdated(key, EXTRA_EDIT_HEAD, "OPEN", tObserve);
    await h.settle();

    const run = h.store.getRun(runId)!;
    assert.equal(run.status, "waiting_for_session");
    assert.equal(run.currentPhase, "inspector_reviewed_tree_changed");
    const gate = WorkflowInspectorGateStateSchema.parse(run.gateState);
    assert.equal(gate.waitReason, "reviewed_tree_changed");
    assert.ok(gate.reviewedContent);
    assert.equal(gate.postReviewRepair, undefined);
  } finally {
    await h.stop();
  }
});

test("publication claim accepts completed post-review repair tree and rejects mismatched durable verified head", async () => {
  const { openDb, updateInspectorPr } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  for (const mismatchVerifiedHead of [false, true]) {
    const number = mismatchVerifiedHead ? 2431 : 2430;
    const key = `owner/repo#${number}`;
    const url = `https://github.com/owner/repo/pull/${number}`;
    let deliveryTime = 0;

    const h = await harness(`claim-post-review-${mismatchVerifiedHead ? "mismatch" : "valid"}`, {
      pullRequest: true,
      inspector: true,
      inspectorFindingsPolicy: "inspector_only",
      resumptionPolicy: "auto",
      probeEvidence: true,
      evidenceReadinessPolicy: "criterion_mapped_v1",
      repositoryHeadOid: A96_HEAD,
      readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
        const baseAt = deliveryTime || actionDeliveredAt;
        return {
          observedAt: Date.now(),
          pr: {
            key,
            state: "OPEN",
            headSha: expectedHeadSha,
            headTreeOid: TREE_FIX3,
            headRefName: BRANCH,
            headRepository: "owner/repo",
            baseRefName: "main",
            defaultBranch: "main",
            createdAt: baseAt + 6_000,
            checks: "passing",
          },
          refUpdates: [
            { id: 4, ref: REF, before: FIX2_HEAD, after: FIX3_HEAD, changedAt: baseAt + 90_000, activityType: "push" },
            { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: baseAt + 60_000, activityType: "push" },
            { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
            { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
          ],
          commits: new Map([
            [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
            [FIX1_HEAD, { oid: FIX1_HEAD, treeOid: TREE_FIX1, ciFailures: [{ startedAt: baseAt + 40_000, completedAt: baseAt + 50_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
            [FIX2_HEAD, { oid: FIX2_HEAD, treeOid: TREE_FIX2, ciFailures: [{ startedAt: baseAt + 70_000, completedAt: baseAt + 80_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
            [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
          ]),
          remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
        };
      },
    });

    try {
      h.contentTree.oid = TREE_R22;
      h.commitTrees.set(A96_HEAD, TREE_R22);
      h.commitTrees.set(FIX3_HEAD, TREE_FIX3);

      const runId = await runToAction(h, true);
      await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
      deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

      h.head.sha = FIX3_HEAD;
      h.contentTree.oid = TREE_FIX3;
      h.runActionTurn();
      h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
      await h.manager.sweepSessionActions(SETTLED());
      await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

      const now = deliveryTime + 110_000;
      await observeCleanInspectorReview(h, number, FIX3_HEAD, now);
      updateInspectorPr(key, { baseRefName: "main" }, now);
      h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", now);
      await waitFor(() => h.store.getRun(runId)?.status === "completed", "post-review repair did not complete");

      if (mismatchVerifiedHead) {
        const storedGate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
        const tampered = {
          ...storedGate,
          postReviewRepair: { ...storedGate.postReviewRepair!, verifiedHeadSha: FIX2_HEAD },
        };
        openDb().prepare("UPDATE workflow_runs SET gate_state_json = ? WHERE id = ?")
          .run(JSON.stringify(tampered), runId);
      }

      h.runActionTurn();
      const { logicalKey, generation } = h.registry.getSession(h.sessionId)!.workCycle!;
      const result = await h.manager.claimCompletion(h.sessionId, {
        completionKind: "prompted",
        marker: "d".repeat(64),
        summary: "Author finished post-review CI follow-through",
        evidenceFingerprint: "post-review-follow-through",
        expectedWorkCycle: { logicalKey, generation },
        expectedIntent: {
          objective: "Publish the reviewed plan",
          objectiveVersion: 1,
          promptRevision: 1,
          episodeKey: "intent:1:1",
        },
      });
      assert.equal(result.claimed, true);
      if (!mismatchVerifiedHead) {
        assert.equal(result.runId, runId);
        assert.equal(result.state, "already_claimed");
      } else {
        assert.notEqual(result.runId, runId);
      }
    } finally {
      await h.stop();
    }
  }
});

test("duplicatePublicationProof accepts an unmodified prior run and withholds proof when postReviewRepair is present", async (t) => {
  const { openDb, updateInspectorPr } = await import("../src/server/db.ts");
  const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { enabled } = getInspectorConfig();
  setInspectorConfig({ enabled: true });
  t.after(() => setInspectorConfig({ enabled }));

  const number = 2435;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  const h = await harness("duplicate-proof-post-review-guard", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    trackCiFailures: () => true,
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
  });
  t.after(() => h.stop());

  h.contentTree.oid = TREE_R22;
  h.commitTrees.set(A96_HEAD, TREE_R22);

  const runId = await runToAction(h, true);
  await waitFor(() => h.store.listDeliveries(runId).some((d) => d.kind === "session_action" && d.state === "delivered"), "no PR action");
  const packet = h.store.listDeliveries(runId).find((d) => d.kind === "session_action")!;
  h.reportPrompt(packet.payload);
  h.runActionTurn();
  h.adoptPr({ atHead: A96_HEAD, key, url, number });
  await h.manager.sweepSessionActions(SETTLED());
  await waitFor(() => h.store.listEvents(runId).some((e) => e.kind === "inspector_gate_entered"), "gate not entered");
  h.runActionTurn();
  const cleanAt = Date.now();
  await observeCleanInspectorReview(h, number, A96_HEAD, cleanAt);
  updateInspectorPr(key, { baseRefName: "main" }, cleanAt);
  h.registry.inspectionUpdated(key, A96_HEAD, "OPEN", cleanAt);
  await waitFor(() => h.store.getRun(runId)?.status === "completed", "prior publication did not complete");

  // First post-publication handoff settles on the completed prior run.
  h.runActionTurn();
  const firstCycle = h.registry.getSession(h.sessionId)!.workCycle!;
  const firstClaim = await h.manager.claimCompletion(h.sessionId, {
    completionKind: "prompted",
    marker: "d".repeat(64),
    summary: "Author waiting for CI",
    evidenceFingerprint: "prior-handoff",
    expectedWorkCycle: { logicalKey: firstCycle.logicalKey, generation: firstCycle.generation },
    expectedIntent: {
      objective: "Publish the reviewed plan",
      objectiveVersion: 1,
      promptRevision: 1,
      episodeKey: "intent:1:1",
    },
  });
  assert.equal(firstClaim.claimed, true);
  assert.equal(firstClaim.runId, runId);

  // Ensure the duplicate run starts strictly after the prior claim timestamp so
  // `ci.startedAt <= prior.claimedAt < ci.finishedAt <= dupRun.startedAt < ci.mergedAt`.
  await new Promise((resolve) => setTimeout(resolve, 10));

  // Simulate the historical daemon missing the accepted publication on the next
  // claim. Keep the proof itself available for the recovery checks below.
  const missing = t.mock.method(h.store, "acceptedPublication", () => null);
  h.runActionTurn();
  const dupCycle = h.registry.getSession(h.sessionId)!.workCycle!;
  const dupClaim = await h.manager.claimCompletion(h.sessionId, {
    completionKind: "prompted",
    marker: "e".repeat(64),
    summary: "Duplicate wrapup",
    evidenceFingerprint: "dup-wrapup",
    expectedWorkCycle: { logicalKey: dupCycle.logicalKey, generation: dupCycle.generation },
    expectedIntent: {
      objective: "Publish the reviewed plan",
      objectiveVersion: 1,
      promptRevision: 1,
      episodeKey: "intent:1:1",
    },
  });
  missing.mock.restore();
  assert.equal(dupClaim.claimed, true);
  assert.notEqual(dupClaim.runId, runId);
  const dupRunId = dupClaim.runId;
  const binding = h.store.getBinding(h.store.getRun(runId)!.bindingId)!;
  await waitFor(() => h.store.listDeliveries(dupRunId).some((d) => d.kind === "session_action" && d.state === "delivered"), "no dup PR action");
  h.runActionTurn();
  await h.manager.sweepSessionActions(SETTLED());
  await waitFor(() => h.store.listEvents(dupRunId).some((e) => e.kind === "inspector_gate_entered"), "dup gate not entered");

  const dupRun = h.store.getRun(dupRunId)!;
  const handoffClaim = h.store.listEvents(runId).findLast((e) => e.kind === "workflow_completion_claimed");
  assert.ok(handoffClaim);
  const ci = {
    headSha: A96_HEAD,
    branch: BRANCH,
    startedAt: handoffClaim.timestamp - 1_000,
    finishedAt: dupRun.startedAt,
    mergedAt: dupRun.startedAt + 10_000,
  };

  // Control: unmodified prior run yields duplicate publication proof.
  assert.ok(
    duplicatePublicationProof(h.store, dupRun, binding, h.sessionId, key, ci),
    "expected unmodified prior run to yield duplicate publication proof",
  );

  // Adding postReviewRepair provenance to the prior run withholds duplicate publication proof.
  const priorGate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
  const withPostReview = {
    ...priorGate,
    postReviewRepair: {
      reviewedSubmissionId: h.store.listSubmissions(runId)[0]!.id,
      reviewedHeadSha: A96_HEAD,
      reviewedTreeOid: TREE_R22,
      initialPushHeadSha: A96_HEAD,
      publishedTreeOid: TREE_R22,
      verifiedHeadSha: A96_HEAD,
      verifiedBaseRef: "main",
      verifiedAt: cleanAt,
      ciChecks: "passing" as const,
    },
  };
  openDb().prepare("UPDATE workflow_runs SET gate_state_json = ? WHERE id = ?")
    .run(JSON.stringify(withPostReview), runId);

  assert.equal(
    duplicatePublicationProof(h.store, dupRun, binding, h.sessionId, key, ci),
    null,
    "repaired run carrying postReviewRepair must not supply duplicate publication proof",
  );
});

test("unexplained edit pushed after gate verifies an intermediate repair head remains held even with green CI and clean Inspector", async () => {
  const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2440;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;
  let currentRemoteHead = FIX3_HEAD;
  let currentRemoteTree = TREE_FIX3;
  let currentChecks: "passing" | "pending" = "passing";
  let extraPushed = false;

  const h = await harness("intermediate-verified-head-then-unexplained-push", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      const updates: PostReviewRepairPushUpdate[] = [
        ...(extraPushed
          ? [{ id: 4, ref: REF, before: INSP_FIX_HEAD, after: EXTRA_EDIT_HEAD, changedAt: baseAt + 160_000, activityType: "push" }]
          : []),
        ...(currentRemoteHead !== FIX3_HEAD
          ? [{ id: 3, ref: REF, before: FIX3_HEAD, after: INSP_FIX_HEAD, changedAt: baseAt + 120_000, activityType: "push" }]
          : []),
        { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
        { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
      ];
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: expectedHeadSha,
          headTreeOid: currentRemoteTree,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: currentChecks,
        },
        refUpdates: updates,
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
          [INSP_FIX_HEAD, { oid: INSP_FIX_HEAD, treeOid: TREE_INSP_FIX, ciFailures: [] }],
          [EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] }],
        ]),
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);
    h.commitTrees.set(INSP_FIX_HEAD, TREE_INSP_FIX);
    h.commitTrees.set(EXTRA_EDIT_HEAD, TREE_EXTRA);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    // Step 1: Inspector posts finding on FIX3_HEAD; gate waits for a repair head.
    const tFindings = deliveryTime + 60_000;
    upsertInspectorComment({
      id: "t-mid", prKey: key, fingerprint: "fp-mid",
      path: "src/a.ts", line: 1, title: "Fix once", body: "Fix this.", severity: "major",
      round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFindings, updatedAt: tFindings, githubUrl: `${url}#discussion_r200`, postedAt: tFindings,
    });
    await observeCleanInspectorReview(h, number, FIX3_HEAD, tFindings, false);
    updateInspectorPr(key, { baseRefName: "main" }, tFindings);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tFindings);
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "did not wait for repair head");

    // Step 2: Author pushes attributable INSP_FIX_HEAD. Inspector is clean, but CI is pending so completion holds.
    currentRemoteHead = INSP_FIX_HEAD;
    currentRemoteTree = TREE_INSP_FIX;
    currentChecks = "pending";
    const tInspClean = deliveryTime + 130_000;
    upsertInspectorComment({
      id: "t-mid", prKey: key, fingerprint: "fp-mid",
      path: "src/a.ts", line: 1, title: "Fix once", body: "Resolved.", severity: "major",
      round: 2, status: "resolved", replies: 1, answeredCommentId: null,
      createdAt: tFindings, updatedAt: tInspClean, githubUrl: `${url}#discussion_r200`, postedAt: tFindings,
      openVerifiedUntil: tInspClean,
    });
    await observeCleanInspectorReview(h, number, INSP_FIX_HEAD, tInspClean);
    updateInspectorPr(key, { baseRefName: "main" }, tInspClean);
    h.registry.inspectionUpdated(key, INSP_FIX_HEAD, "OPEN", tInspClean);
    await waitFor(
      () => WorkflowInspectorGateStateSchema.safeParse(h.store.getRun(runId)?.gateState).data?.postReviewRepair?.verifiedHeadSha === INSP_FIX_HEAD,
      "gate did not verify intermediate INSP_FIX_HEAD",
    );
    const midRun = h.store.getRun(runId)!;
    assert.equal(midRun.status, "waiting_for_inspector");
    assert.equal(midRun.currentPhase, "inspector_awaiting_fresh_observation");
    const midGate = WorkflowInspectorGateStateSchema.parse(midRun.gateState);
    assert.equal(midGate.targetHeadSha, INSP_FIX_HEAD);
    assert.equal(midGate.postReviewRepair?.verifiedHeadSha, INSP_FIX_HEAD);
    assert.equal(midGate.postReviewRepair?.ciChecks, "pending");

    // Step 3: Author pushes unexplained EXTRA_EDIT_HEAD with green CI and clean Inspector.
    // Definitive unexplained_edit drops prior repair provenance and enters reviewed_tree_changed.
    extraPushed = true;
    currentRemoteHead = EXTRA_EDIT_HEAD;
    currentRemoteTree = TREE_EXTRA;
    currentChecks = "passing";
    const tExtraClean = deliveryTime + 170_000;
    await observeCleanInspectorReview(h, number, EXTRA_EDIT_HEAD, tExtraClean);
    updateInspectorPr(key, { baseRefName: "main" }, tExtraClean);
    h.registry.inspectionUpdated(key, EXTRA_EDIT_HEAD, "OPEN", tExtraClean);
    await waitFor(
      () => h.store.getRun(runId)?.currentPhase === "inspector_reviewed_tree_changed",
      "unexplained push after verified intermediate head did not hold as reviewed_tree_changed",
    );

    const finalRun = h.store.getRun(runId)!;
    assert.notEqual(finalRun.status, "completed");
    assert.equal(finalRun.status, "waiting_for_session");
    assert.equal(finalRun.currentPhase, "inspector_reviewed_tree_changed");
    const finalGate = WorkflowInspectorGateStateSchema.parse(finalRun.gateState);
    assert.equal(finalGate.waitReason, "reviewed_tree_changed");
    assert.equal(finalGate.targetHeadSha, EXTRA_EDIT_HEAD);
    assert.equal(finalGate.observedHeadSha, EXTRA_EDIT_HEAD);
    assert.equal(finalGate.postReviewRepair, undefined);
    assert.equal(finalGate.reviewedContent?.treeOid, TREE_R22);
  } finally {
    await h.stop();
  }
});

test("historical inspector_findings event cannot attribute an unexplained push after resolution once the ledger advances", async () => {
  const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2441;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;
  let currentRemoteHead = FIX3_HEAD;
  let currentRemoteTree = TREE_FIX3;
  let resolvedAtTime: number | null = null;

  const h = await harness("resolved-historical-event-cannot-attribute", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      const updates: PostReviewRepairPushUpdate[] = [
        ...(currentRemoteHead === EXTRA_EDIT_HEAD
          ? [{ id: 3, ref: REF, before: FIX3_HEAD, after: EXTRA_EDIT_HEAD, changedAt: baseAt + 125_000, activityType: "push" }]
          : []),
        { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
        { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
      ];
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: expectedHeadSha,
          headTreeOid: currentRemoteTree,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: "passing",
        },
        refUpdates: updates,
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
          [EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] }],
        ]),
        ...(resolvedAtTime !== null
          ? { remoteCleanReviewTimes: new Map([[FIX3_HEAD, [resolvedAtTime]]]) }
          : {}),
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);
    h.commitTrees.set(EXTRA_EDIT_HEAD, TREE_EXTRA);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    // Inspector posts finding on FIX3_HEAD -> emits historical inspector_findings event.
    const tFindings = deliveryTime + 60_000;
    upsertInspectorComment({
      id: "t-resolved-early", prKey: key, fingerprint: "fp-resolved-early",
      path: "src/a.ts", line: 5, title: "Resolved before push", body: "Fix or resolve.", severity: "major",
      round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFindings, updatedAt: tFindings, githubUrl: `${url}#discussion_r201`, postedAt: tFindings,
    });
    await observeCleanInspectorReview(h, number, FIX3_HEAD, tFindings, false);
    updateInspectorPr(key, { baseRefName: "main" }, tFindings);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tFindings);
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "did not wait for repair head");
    assert.ok(h.store.listEvents(runId).some((e) => e.kind === "inspector_findings"));

    // Finding is resolved on FIX3_HEAD at +115s BEFORE the unexplained push at +125s,
    // and Inspector then advances the ledger to EXTRA_EDIT_HEAD at +140s.
    resolvedAtTime = deliveryTime + 115_000;
    upsertInspectorComment({
      id: "t-resolved-early", prKey: key, fingerprint: "fp-resolved-early",
      path: "src/a.ts", line: 5, title: "Resolved before push", body: "Resolved on FIX3.", severity: "major",
      round: 1, status: "resolved", replies: 1, answeredCommentId: null,
      createdAt: tFindings, updatedAt: resolvedAtTime, githubUrl: `${url}#discussion_r201`, postedAt: tFindings,
    });

    currentRemoteHead = EXTRA_EDIT_HEAD;
    currentRemoteTree = TREE_EXTRA;
    const tExtraClean = deliveryTime + 140_000;
    await observeCleanInspectorReview(h, number, EXTRA_EDIT_HEAD, tExtraClean);
    updateInspectorPr(key, { baseRefName: "main" }, tExtraClean);
    h.registry.inspectionUpdated(key, EXTRA_EDIT_HEAD, "OPEN", tExtraClean);
    await waitFor(
      () => h.store.getRun(runId)?.currentPhase === "inspector_reviewed_tree_changed",
      "unexplained push after resolved finding did not revert to reviewed_tree_changed",
    );

    const run = h.store.getRun(runId)!;
    assert.notEqual(run.status, "completed");
    assert.equal(run.status, "waiting_for_session");
    assert.equal(run.currentPhase, "inspector_reviewed_tree_changed");
    const gate = WorkflowInspectorGateStateSchema.parse(run.gateState);
    assert.equal(gate.waitReason, "reviewed_tree_changed");
    assert.equal(gate.postReviewRepair, undefined);
  } finally {
    await h.stop();
  }
});

test("attributable post-review repair with green CI and zero open findings waits until Live clean review is confirmed on the repaired head", async () => {
  const { updateInspectorPr } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2442;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;

  const h = await harness("live-clean-review-required-on-repaired-head", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: expectedHeadSha,
          headTreeOid: TREE_FIX3,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: "passing",
        },
        refUpdates: [
          { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
        ]),
        remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    // 1. Live review finished on FIX3_HEAD with zero open findings and green CI, but cleanReviewHeadSha is null.
    const t1 = deliveryTime + 60_000;
    await observeCleanInspectorReview(h, number, FIX3_HEAD, t1, false);
    updateInspectorPr(key, { baseRefName: "main" }, t1);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", t1);
    await waitFor(() => h.store.getRun(runId)?.currentPhase === "inspector_clean_review", "did not wait for Live clean review");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");
    assert.equal(WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState).waitReason, "clean_review_pending");

    // 2. Clean review belonging to the superseded head (A96_HEAD) must still hold completion.
    const t2 = deliveryTime + 70_000;
    updateInspectorPr(key, { cleanReviewHeadSha: A96_HEAD, observedAt: t2, baseRefName: "main" }, t2);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", t2);
    await h.settle();
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");
    assert.equal(h.store.getRun(runId)?.currentPhase, "inspector_clean_review");
    assert.equal(WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState).waitReason, "clean_review_pending");

    // 3. Confirming the Live clean review on FIX3_HEAD completes the gate.
    const t3 = deliveryTime + 80_000;
    updateInspectorPr(key, { cleanReviewHeadSha: FIX3_HEAD, observedAt: t3, baseRefName: "main" }, t3);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", t3);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "did not complete after Live clean review confirmation");
    assert.equal(h.store.getRun(runId)?.currentPhase, "complete");
  } finally {
    await h.stop();
  }
});

for (const withOtherOpenFinding of [false, true] as const) {
  test(
    withOtherOpenFinding
      ? "local resolution of a historical Inspector finding holds an unexplained push without remote clean review even when another finding remains open"
      : "local resolution of a historical Inspector finding holds an unexplained push without remote clean review",
    async () => {
      const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
      const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
      setInspectorConfig({ enabled: true });

      const number = withOtherOpenFinding ? 2444 : 2443;
      const key = `owner/repo#${number}`;
      const url = `https://github.com/owner/repo/pull/${number}`;
      let deliveryTime = 0;
      let currentRemoteHead = FIX3_HEAD;
      let currentRemoteTree = TREE_FIX3;

      const h = await harness(`isolated-local-resolution-${number}`, {
        pullRequest: true,
        inspector: true,
        inspectorFindingsPolicy: "inspector_only",
        resumptionPolicy: "auto",
        probeEvidence: true,
        repositoryHeadOid: A96_HEAD,
        readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
          const baseAt = deliveryTime || actionDeliveredAt;
          const updates: PostReviewRepairPushUpdate[] = [
            ...(currentRemoteHead === EXTRA_EDIT_HEAD
              ? [{ id: 3, ref: REF, before: FIX3_HEAD, after: EXTRA_EDIT_HEAD, changedAt: baseAt + 125_000, activityType: "push" }]
              : []),
            { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
            { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
          ];
          // Deliberately supply NO remoteCleanReviewTimes and NO CI failure on FIX3_HEAD, while
          // also returning a GitHub remote trigger carrying the same fingerprint with resolvedAt: null
          // (plus an un-fingerprinted remote trigger in the second variant). Only manager-level
          // per-fingerprint reconciliation against local resolution (and rejecting un-fingerprinted
          // remote triggers) can hold FIX3_HEAD -> EXTRA_EDIT_HEAD.
          return {
            observedAt: Date.now(),
            pr: {
              key,
              state: "OPEN",
              headSha: expectedHeadSha,
              headTreeOid: currentRemoteTree,
              headRefName: BRANCH,
              headRepository: "owner/repo",
              baseRefName: "main",
              defaultBranch: "main",
              createdAt: baseAt + 6_000,
              checks: "passing",
            },
            refUpdates: updates,
            commits: new Map([
              [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
              [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
              [EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] }],
            ]),
            remoteInspectorTriggers: [
              {
                headSha: FIX3_HEAD,
                fingerprint: `fp-local-resolved-${number}`,
                threadId: `thread-local-resolved-${number}`,
                postedAt: baseAt + 60_000,
                openUntil: null,
                resolvedAt: null,
              },
              ...(withOtherOpenFinding
                ? [{ headSha: FIX3_HEAD, fingerprint: "", postedAt: baseAt + 60_000, openUntil: null, resolvedAt: null }]
                : []),
            ],
          };
        },
      });

      try {
        h.contentTree.oid = TREE_R22;
        h.commitTrees.set(A96_HEAD, TREE_R22);
        h.commitTrees.set(FIX3_HEAD, TREE_FIX3);
        h.commitTrees.set(EXTRA_EDIT_HEAD, TREE_EXTRA);

        const runId = await runToAction(h);
        await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
        deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

        h.head.sha = FIX3_HEAD;
        h.contentTree.oid = TREE_FIX3;
        h.runActionTurn();
        h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
        await h.manager.sweepSessionActions(SETTLED());
        await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

        // Inspector posts finding on FIX3_HEAD -> emits historical inspector_findings event.
        const tFindings = deliveryTime + 60_000;
        upsertInspectorComment({
          id: `t-local-resolved-${number}`, prKey: key, fingerprint: `fp-local-resolved-${number}`,
          path: "src/a.ts", line: 5, title: "Resolved locally before push", body: "Fix or resolve.", severity: "major",
          round: 1, status: "open", replies: 0, answeredCommentId: null,
          createdAt: tFindings, updatedAt: tFindings, githubUrl: `${url}#discussion_r210`, postedAt: tFindings,
        });
        await observeCleanInspectorReview(h, number, FIX3_HEAD, tFindings, false);
        updateInspectorPr(key, { baseRefName: "main" }, tFindings);
        h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tFindings);
        await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "did not wait for repair head");
        assert.ok(h.store.listEvents(runId).some((e) => e.kind === "inspector_findings"));

        // Resolve FIX3_HEAD's finding locally BEFORE the unexplained push at +125s.
        const resolvedAtTime = deliveryTime + 115_000;
        upsertInspectorComment({
          id: `t-local-resolved-${number}`, prKey: key, fingerprint: `fp-local-resolved-${number}`,
          path: "src/a.ts", line: 5, title: "Resolved locally before push", body: "Resolved on FIX3.", severity: "major",
          round: 1, status: "resolved", replies: 1, answeredCommentId: null,
          createdAt: tFindings, updatedAt: resolvedAtTime, githubUrl: `${url}#discussion_r210`, postedAt: tFindings,
        });

        // In the second variant, an unrelated open finding on another head remains open on the PR.
        if (withOtherOpenFinding) {
          const tExtraFinding = deliveryTime + 135_000;
          upsertInspectorComment({
            id: `t-other-open-${number}`, prKey: key, fingerprint: `fp-other-open-${number}`,
            path: "src/b.ts", line: 9, title: "Finding on EXTRA_EDIT_HEAD", body: "Still open.", severity: "major",
            round: 2, status: "open", replies: 0, answeredCommentId: null,
            createdAt: tExtraFinding, updatedAt: tExtraFinding, githubUrl: `${url}#discussion_r211`, postedAt: tExtraFinding,
          });
        }

        currentRemoteHead = EXTRA_EDIT_HEAD;
        currentRemoteTree = TREE_EXTRA;
        const tExtraObserve = deliveryTime + 140_000;
        await observeCleanInspectorReview(h, number, EXTRA_EDIT_HEAD, tExtraObserve, !withOtherOpenFinding);
        updateInspectorPr(key, { round: 2, baseRefName: "main" }, tExtraObserve);
        h.registry.inspectionUpdated(key, EXTRA_EDIT_HEAD, "OPEN", tExtraObserve);
        await waitFor(
          () => h.store.getRun(runId)?.status === "waiting_for_session",
          "gate did not retain fresh-review hold after local resolution",
        );

        const run = h.store.getRun(runId)!;
        assert.notEqual(run.status, "completed");
        assert.equal(run.status, "waiting_for_session");
        const gate = WorkflowInspectorGateStateSchema.parse(run.gateState);
        assert.ok(gate.reviewedContent, "fresh-review obligation must be recorded");
        assert.equal(gate.postReviewRepair, undefined, "unexplained push must not retain postReviewRepair");
        if (!withOtherOpenFinding) {
          assert.equal(run.currentPhase, "inspector_reviewed_tree_changed");
          assert.equal(gate.waitReason, "reviewed_tree_changed");
        }
      } finally {
        await h.stop();
      }
    },
  );
}

test("post-entry attributable moved head advances at the last permitted repair round and holds at inspector_round_limit beyond it", async () => {
  const { updateInspectorPr } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2445;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;
  let currentRemoteHead = FIX1_HEAD;
  let currentRemoteTree = TREE_FIX1;
  let currentChecks: "passing" | "pending" = "pending";
  let fix2Pushed = false;

  const h = await harness("post-entry-moved-head-round-limit", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    maxRepairRounds: 1,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      const updates: PostReviewRepairPushUpdate[] = [
        ...(fix2Pushed
          ? [{ id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: baseAt + 80_000, activityType: "push" }]
          : []),
        { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: baseAt + 40_000, activityType: "push" },
        { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 4_000, activityType: "branch_creation" },
      ];
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: currentRemoteHead,
          headTreeOid: currentRemoteTree,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          defaultBranch: "main",
          createdAt: baseAt + 5_000,
          checks: currentChecks,
        },
        refUpdates: updates,
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 15_000, completedAt: baseAt + 25_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX1_HEAD, { oid: FIX1_HEAD, treeOid: TREE_FIX1, ciFailures: fix2Pushed ? [{ startedAt: baseAt + 55_000, completedAt: baseAt + 65_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] : [] }],
          [FIX2_HEAD, { oid: FIX2_HEAD, treeOid: TREE_FIX2, ciFailures: [] }],
        ]),
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX1_HEAD, TREE_FIX1);
    h.commitTrees.set(FIX2_HEAD, TREE_FIX2);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    // First PR push matches reviewed tree A96_HEAD and enters gate at round 1 (maxRepairRounds = 1).
    h.head.sha = A96_HEAD;
    h.runActionTurn();
    h.adoptPr({ atHead: A96_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    const tFirst = deliveryTime + 10_000;
    await observeCleanInspectorReview(h, number, A96_HEAD, tFirst, false);
    updateInspectorPr(key, {
      headSha: null, lastAttemptSha: null, cleanReviewHeadSha: null,
      observedHeadSha: A96_HEAD, observedState: "OPEN", observedAt: tFirst + 1, baseRefName: "main",
    }, tFirst + 1);
    h.registry.inspectionUpdated(key, A96_HEAD, "OPEN", tFirst + 1);
    await waitFor(() => h.store.getRun(runId)?.currentPhase === "inspector_review", "gate did not pin A96");

    const submissionsBeforeFix1 = h.store.listSubmissions(runId).length;
    assert.equal(h.store.latestSubmission(runId)?.round, 1);

    // 1. At the last permitted round (submission.round === maxRepairRounds === 1), an attributable
    //    CI repair advances to FIX1_HEAD and creates an inspector_only submission (round 2).
    const tFix1 = deliveryTime + 50_000;
    await observeCleanInspectorReview(h, number, FIX1_HEAD, tFix1);
    await waitFor(
      () => WorkflowInspectorGateStateSchema.safeParse(h.store.getRun(runId)?.gateState).data?.targetHeadSha === FIX1_HEAD,
      "gate did not advance to FIX1_HEAD at the last permitted round",
    );
    const submissionsAfterFix1 = h.store.listSubmissions(runId);
    assert.equal(submissionsAfterFix1.length, submissionsBeforeFix1 + 1);
    assert.equal(submissionsAfterFix1.at(-1)?.mode, "inspector_only");
    assert.equal(submissionsAfterFix1.at(-1)?.round, 2);
    const midRun = h.store.getRun(runId)!;
    assert.equal(midRun.status, "waiting_for_inspector");
    const midGate = WorkflowInspectorGateStateSchema.parse(midRun.gateState);
    assert.equal(midGate.postReviewRepair?.verifiedHeadSha, FIX1_HEAD);

    // 2. Immediately beyond the limit (submission.round === 2 > maxRepairRounds === 1), another
    //    valid attributable CI repair must hold at round_limit without creating a submission or completing.
    fix2Pushed = true;
    currentRemoteHead = FIX2_HEAD;
    currentRemoteTree = TREE_FIX2;
    currentChecks = "passing";
    const tFix2 = deliveryTime + 90_000;
    await observeCleanInspectorReview(h, number, FIX2_HEAD, tFix2);
    await waitFor(
      () => h.store.getRun(runId)?.status === "blocked",
      "over-limit attributable moved head did not block at inspector_round_limit",
    );

    const finalRun = h.store.getRun(runId)!;
    assert.notEqual(finalRun.status, "completed");
    assert.equal(finalRun.status, "blocked");
    assert.equal(finalRun.currentPhase, "round_limit");
    assert.equal(h.store.listSubmissions(runId).length, submissionsAfterFix1.length, "must not create a new submission beyond maxRepairRounds");
    const limitEvent = h.store.listEvents(runId).find((e) => e.kind === "inspector_round_limit");
    assert.ok(limitEvent, "expected inspector_round_limit event");
    assert.equal((limitEvent.payload as { maxRepairRounds?: number }).maxRepairRounds, 1);
    const finalGate = WorkflowInspectorGateStateSchema.parse(finalRun.gateState);
    assert.equal(finalGate.targetHeadSha, FIX1_HEAD);
  } finally {
    await h.stop();
  }
});

test("previously verified post-review repair holds when fresh proof disappears and completes once green proof returns", async () => {
  const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2446;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;
  let currentRemoteHead = FIX3_HEAD;
  let currentRemoteTree = TREE_FIX3;
  let currentChecks: "passing" | "pending" = "passing";
  let returnMissingProof = false;

  const h = await harness("verified-repair-refresh-missing-proof", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
      if (returnMissingProof) return null;
      const baseAt = deliveryTime || actionDeliveredAt;
      const updates: PostReviewRepairPushUpdate[] = [
        ...(currentRemoteHead === INSP_FIX_HEAD
          ? [{ id: 3, ref: REF, before: FIX3_HEAD, after: INSP_FIX_HEAD, changedAt: baseAt + 120_000, activityType: "push" }]
          : []),
        { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
        { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
      ];
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: currentRemoteHead,
          headTreeOid: currentRemoteTree,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: currentChecks,
        },
        refUpdates: updates,
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
          [INSP_FIX_HEAD, { oid: INSP_FIX_HEAD, treeOid: TREE_INSP_FIX, ciFailures: [] }],
        ]),
        remoteInspectorStatus: currentRemoteHead === INSP_FIX_HEAD
          ? CLEAN_REMOTE_INSPECTOR_STATUS
          : { threadsVerified: true, openThreadCount: 1, cleanReviewOnHead: false },
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);
    h.commitTrees.set(INSP_FIX_HEAD, TREE_INSP_FIX);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    // Step 1: Inspector posts finding on FIX3_HEAD; gate waits for a repair head.
    const tFindings = deliveryTime + 60_000;
    upsertInspectorComment({
      id: "t-refresh", prKey: key, fingerprint: "fp-refresh",
      path: "src/a.ts", line: 1, title: "Fix once", body: "Fix this.", severity: "major",
      round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFindings, updatedAt: tFindings, githubUrl: `${url}#discussion_r250`, postedAt: tFindings,
    });
    await observeCleanInspectorReview(h, number, FIX3_HEAD, tFindings, false);
    updateInspectorPr(key, { baseRefName: "main" }, tFindings);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tFindings);
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "did not wait for repair head");

    // Step 2: Author pushes attributable INSP_FIX_HEAD; Inspector is clean, CI is pending so gate
    // records postReviewRepair on INSP_FIX_HEAD and waits.
    currentRemoteHead = INSP_FIX_HEAD;
    currentRemoteTree = TREE_INSP_FIX;
    currentChecks = "pending";
    const tInspClean = deliveryTime + 130_000;
    upsertInspectorComment({
      id: "t-refresh", prKey: key, fingerprint: "fp-refresh",
      path: "src/a.ts", line: 1, title: "Fix once", body: "Resolved.", severity: "major",
      round: 2, status: "resolved", replies: 1, answeredCommentId: null,
      createdAt: tFindings, updatedAt: tInspClean, githubUrl: `${url}#discussion_r250`, postedAt: tFindings,
      openVerifiedUntil: tInspClean,
    });
    await observeCleanInspectorReview(h, number, INSP_FIX_HEAD, tInspClean);
    updateInspectorPr(key, { baseRefName: "main" }, tInspClean);
    h.registry.inspectionUpdated(key, INSP_FIX_HEAD, "OPEN", tInspClean);
    await waitFor(
      () => WorkflowInspectorGateStateSchema.safeParse(h.store.getRun(runId)?.gateState).data?.postReviewRepair?.verifiedHeadSha === INSP_FIX_HEAD,
      "gate did not record postReviewRepair on INSP_FIX_HEAD",
    );
    const unverifiedBeforeMissing = h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length;

    // Step 3: Keep INSP_FIX_HEAD with Inspector clean, but make the fresh proof read return null.
    // The gate must wait for fresh proof rather than completing from previously recorded provenance.
    returnMissingProof = true;
    const tMissing = deliveryTime + 150_000;
    updateInspectorPr(key, { observedAt: tMissing, baseRefName: "main" }, tMissing);
    h.registry.inspectionUpdated(key, INSP_FIX_HEAD, "OPEN", tMissing);
    await waitFor(
      () => h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length > unverifiedBeforeMissing,
      "gate did not record missing fresh proof on previously verified repair head",
    );
    const missingRun = h.store.getRun(runId)!;
    assert.notEqual(missingRun.status, "completed");
    assert.equal(missingRun.status, "waiting_for_inspector");
    assert.equal(missingRun.currentPhase, "inspector_awaiting_fresh_observation");
    const lastUnverified = h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").at(-1);
    assert.match(String((lastUnverified?.payload as { error?: unknown } | undefined)?.error ?? ""), /Fresh proof/);

    // Step 4: Restore matching green proof on INSP_FIX_HEAD -> completes without another Persona round.
    returnMissingProof = false;
    currentChecks = "passing";
    const tRestored = deliveryTime + 170_000;
    updateInspectorPr(key, { observedAt: tRestored, baseRefName: "main" }, tRestored);
    h.registry.inspectionUpdated(key, INSP_FIX_HEAD, "OPEN", tRestored);
    await waitFor(
      () => h.store.getRun(runId)?.status === "completed",
      "gate did not complete after matching green proof returned",
    );
    const finalRun = h.store.getRun(runId)!;
    assert.equal(finalRun.currentPhase, "complete");
    assert.equal(h.store.listAttemptsForRun(runId).filter((a) => a.nodeId === "upstream").length, 1);
    const finalGate = WorkflowInspectorGateStateSchema.parse(finalRun.gateState);
    assert.equal(finalGate.postReviewRepair?.verifiedHeadSha, INSP_FIX_HEAD);
    assert.equal(finalGate.postReviewRepair?.ciChecks, "passing");
  } finally {
    await h.stop();
  }
});

test("reconciled GitHub Inspector finding attributes a repair push without CI failures or local findings events and completes once clean", async () => {
  const { adoptInspectorPr, updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2447;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;
  let remoteThreadState: "open" | "resolved" = "resolved";
  let currentChecks: "passing" | "pending" = "pending";

  const h = await harness("reconciled-github-inspector-finding", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: FIX1_HEAD,
          headTreeOid: TREE_FIX1,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: currentChecks,
        },
        refUpdates: [
          { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        // Deliberately NO CI failure on A96_HEAD: only the reconciled GitHub Inspector finding can attribute FIX1_HEAD.
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [] }],
          [FIX1_HEAD, { oid: FIX1_HEAD, treeOid: TREE_FIX1, ciFailures: [] }],
        ]),
        remoteInspectorTriggers: [{
          headSha: A96_HEAD,
          fingerprint: "fp-remote-attr",
          threadId: "thread-remote-attr",
          postedAt: baseAt + 15_000,
          openUntil: null,
          resolvedAt: null,
        }],
        remoteThreads: [{
          threadId: "thread-remote-attr",
          headSha: A96_HEAD,
          fingerprint: "fp-remote-attr",
          isResolved: remoteThreadState === "resolved",
          postedAt: baseAt + 15_000,
        }] satisfies PostReviewRepairRemoteThread[],
        remoteInspectorStatus: {
          threadsVerified: true,
          openThreadCount: remoteThreadState === "open" ? 1 : 0,
          cleanReviewOnHead: remoteThreadState === "resolved",
        },
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX1_HEAD, TREE_FIX1);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    // Pre-handback: Inspector posted a round-1 finding on A96_HEAD, author pushed FIX1_HEAD before
    // handback, and the ledger has already moved past round 1 so neither pr.round nor any
    // inspector_findings event can independently attribute A96_HEAD -> FIX1_HEAD.
    const tFinding = deliveryTime + 15_000;
    h.head.sha = FIX1_HEAD;
    h.contentTree.oid = TREE_FIX1;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX1_HEAD, key, url, number });
    upsertInspectorComment({
      id: "t-remote-attr", prKey: key, fingerprint: "fp-remote-attr",
      path: "src/a.ts", line: 10, title: "Remote finding on A96", body: "Fix on A96.",
      severity: "major", round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFinding, updatedAt: tFinding, githubUrl: `${url}#discussion_r300`, postedAt: tFinding,
      openVerifiedUntil: deliveryTime + 40_000, witnessCommentUrl: `${url}#discussion_r300`,
    });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");
    assert.equal(h.store.listEvents(runId).filter((e) => e.kind === "inspector_findings").length, 0);

    // 1. While the local row is still "open" but GitHub reports the thread already "resolved",
    //    attribution must fail closed as reviewed_tree_changed.
    const tStaleOpen = deliveryTime + 35_000;
    adoptInspectorPr({
      key, url, owner: "owner", repo: "repo", number,
      repoRoot: h.repository.root, cwd: h.repository.root, sessionId: h.sessionId, source: "hook", state: "open",
      headSha: null, reviewPosture: "live", round: 2, lastReviewedAt: tFinding, lastError: null,
      failCount: 0, lastFailKind: null, nextAttemptAt: null, lastAttemptSha: null,
      mergedAt: null, mergeBlock: null, observedHeadSha: FIX1_HEAD, observedState: "OPEN", observedAt: tStaleOpen,
      headRefName: BRANCH, baseRefName: "main", title: "Publish", adoptedAt: tFinding, updatedAt: tStaleOpen,
    });
    h.registry.inspectionUpdated(key, FIX1_HEAD, "OPEN", tStaleOpen);
    await waitFor(
      () => h.store.getRun(runId)?.currentPhase === "inspector_reviewed_tree_changed",
      "stale local open row with resolved GitHub thread did not hold",
    );
    assert.equal(WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState).postReviewRepair, undefined);

    // 2. When GitHub confirms the thread is still "open" (and no CI failure or local findings event exists),
    //    reconciliation accepts FIX1_HEAD as an attributable repair while waiting for Inspector + green CI.
    remoteThreadState = "open";
    const tOpenProven = deliveryTime + 40_000;
    updateInspectorPr(key, {
      headSha: null,
      round: 2,
      cleanReviewHeadSha: null,
      observedHeadSha: FIX1_HEAD,
      observedState: "OPEN",
      observedAt: tOpenProven,
      baseRefName: "main",
    }, tOpenProven);
    h.registry.inspectionUpdated(key, FIX1_HEAD, "OPEN", tOpenProven);
    await waitFor(
      () => WorkflowInspectorGateStateSchema.safeParse(h.store.getRun(runId)?.gateState).data?.postReviewRepair?.verifiedHeadSha === FIX1_HEAD,
      "reconciled open GitHub Inspector finding did not advance gate to FIX1_HEAD",
    );
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");
    assert.equal(h.store.listEvents(runId).filter((e) => e.kind === "inspector_findings").length, 0);

    // 3. Inspector resolves the finding after the push (at +50s > +30s), confirms Live clean review
    //    on FIX1_HEAD, and CI goes green -> gate completes without another Persona round.
    remoteThreadState = "resolved";
    currentChecks = "passing";
    const tClean = deliveryTime + 50_000;
    upsertInspectorComment({
      id: "t-remote-attr", prKey: key, fingerprint: "fp-remote-attr",
      path: "src/a.ts", line: 10, title: "Remote finding on A96", body: "Resolved on FIX1.",
      severity: "major", round: 1, status: "resolved", replies: 1, answeredCommentId: null,
      createdAt: tFinding, updatedAt: tClean, githubUrl: `${url}#discussion_r300`, postedAt: tFinding,
      openVerifiedUntil: tClean,
    });
    await observeCleanInspectorReview(h, number, FIX1_HEAD, tClean);
    updateInspectorPr(key, { round: 2, baseRefName: "main" }, tClean);
    h.registry.inspectionUpdated(key, FIX1_HEAD, "OPEN", tClean);
    await waitFor(
      () => h.store.getRun(runId)?.status === "completed",
      "reconciled GitHub Inspector repair did not complete once clean with green CI",
    );

    const finalRun = h.store.getRun(runId)!;
    assert.equal(finalRun.currentPhase, "complete");
    assert.equal(h.store.listAttemptsForRun(runId).filter((a) => a.nodeId === "upstream").length, 1);
    assert.equal(h.store.listEvents(runId).filter((e) => e.kind === "inspector_findings").length, 0);
    const finalGate = WorkflowInspectorGateStateSchema.parse(finalRun.gateState);
    assert.equal(finalGate.postReviewRepair?.initialPushHeadSha, A96_HEAD);
    assert.equal(finalGate.postReviewRepair?.verifiedHeadSha, FIX1_HEAD);
    assert.equal(finalGate.postReviewRepair?.ciChecks, "passing");
  } finally {
    await h.stop();
  }
});

test("fresh GitHub Inspector cleanliness is required on the repaired head even when the durable ledger shows clean", async () => {
  const { updateInspectorPr } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2448;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;
  let remoteStatus: PostReviewRepairRemoteInspectorStatus = {
    threadsVerified: true,
    openThreadCount: 1,
    cleanReviewOnHead: true,
  };

  const h = await harness("fresh-remote-inspector-cleanliness-required", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: FIX3_HEAD,
          headTreeOid: TREE_FIX3,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: "passing",
        },
        refUpdates: [
          { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
        ]),
        remoteInspectorStatus: remoteStatus,
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    // Durable ledger already reports clean review on FIX3_HEAD with 0 local open findings and green CI.
    // 1. Reopened Inspector thread reported by fresh GitHub read must hold completion.
    const t1 = deliveryTime + 60_000;
    await observeCleanInspectorReview(h, number, FIX3_HEAD, t1);
    updateInspectorPr(key, { baseRefName: "main" }, t1);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", t1);
    await waitFor(
      () => h.store.listEvents(runId).some((e) => e.kind === "pull_request_readback_unverified"),
      "reopened remote Inspector thread did not hold completion",
    );
    assert.notEqual(h.store.getRun(runId)?.status, "completed");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");

    // 2. Incomplete/unverified GitHub thread state must hold completion.
    const unverifiedCount1 = h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length;
    remoteStatus = { threadsVerified: false, openThreadCount: null, cleanReviewOnHead: true };
    const t2 = deliveryTime + 70_000;
    updateInspectorPr(key, { observedAt: t2, baseRefName: "main" }, t2);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", t2);
    await waitFor(
      () => h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length > unverifiedCount1,
      "unverified remote thread state did not hold completion",
    );
    assert.notEqual(h.store.getRun(runId)?.status, "completed");

    // 3. Missing fresh clean review on FIX3_HEAD must hold completion when Live.
    const unverifiedCount2 = h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length;
    remoteStatus = { threadsVerified: true, openThreadCount: 0, cleanReviewOnHead: false };
    const t3 = deliveryTime + 80_000;
    updateInspectorPr(key, { observedAt: t3, baseRefName: "main" }, t3);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", t3);
    await waitFor(
      () => h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length > unverifiedCount2,
      "missing fresh clean review on repaired head did not hold completion",
    );
    assert.notEqual(h.store.getRun(runId)?.status, "completed");

    // 4. Fresh complete GitHub proof with 0 open Inspector threads and clean review on FIX3_HEAD completes.
    remoteStatus = CLEAN_REMOTE_INSPECTOR_STATUS;
    const t4 = deliveryTime + 90_000;
    updateInspectorPr(key, { observedAt: t4, baseRefName: "main" }, t4);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", t4);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "fresh clean Inspector proof did not complete");
    assert.equal(h.store.getRun(runId)?.currentPhase, "complete");
    assert.equal(h.store.listAttemptsForRun(runId).filter((a) => a.nodeId === "upstream").length, 1);
  } finally {
    await h.stop();
  }
});

for (const mode of ["reopened-after-push", "reconciled-after-push"] as const) {
  test(`Inspector finding resolved before push and ${mode === "reopened-after-push" ? "reopened" : "reconciled locally"} after push holds an unexplained edit`, async () => {
    const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
    const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
    setInspectorConfig({ enabled: true });

    const number = mode === "reopened-after-push" ? 2449 : 2450;
    const key = `owner/repo#${number}`;
    const url = `https://github.com/owner/repo/pull/${number}`;
    let deliveryTime = 0;
    let currentRemoteHead = FIX3_HEAD;
    let currentRemoteTree = TREE_FIX3;

    const h = await harness(`resolved-before-push-${mode}`, {
      pullRequest: true,
      inspector: true,
      inspectorFindingsPolicy: "inspector_only",
      resumptionPolicy: "auto",
      probeEvidence: true,
      repositoryHeadOid: A96_HEAD,
      readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
        const baseAt = deliveryTime || actionDeliveredAt;
        const isExtra = currentRemoteHead === EXTRA_EDIT_HEAD;
        return {
          observedAt: Date.now(),
          pr: {
            key,
            state: "OPEN",
            headSha: expectedHeadSha,
            headTreeOid: currentRemoteTree,
            headRefName: BRANCH,
            headRepository: "owner/repo",
            baseRefName: "main",
            baseSha: "99".repeat(20),
            defaultBranch: "main",
            createdAt: baseAt + 6_000,
            checks: "passing",
          },
          refUpdates: [
            ...(isExtra
              ? [{ id: 3, ref: REF, before: FIX3_HEAD, after: EXTRA_EDIT_HEAD, changedAt: baseAt + 125_000, activityType: "push" }]
              : []),
            { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
            { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
          ],
          commits: new Map([
            [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
            // Deliberately NO CI failure on FIX3_HEAD.
            [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
            [EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] }],
          ]),
          remoteInspectorTriggers: [{
            headSha: FIX3_HEAD,
            fingerprint: `fp-${mode}`,
            threadId: `thread-${mode}`,
            postedAt: baseAt + 60_000,
            openUntil: null,
            resolvedAt: null,
          }],
          remoteThreads: [{
            threadId: `thread-${mode}`,
            headSha: FIX3_HEAD,
            fingerprint: `fp-${mode}`,
            isResolved: mode !== "reopened-after-push",
            postedAt: baseAt + 60_000,
          }],
          remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
        };
      },
    });

    try {
      h.contentTree.oid = TREE_R22;
      h.commitTrees.set(A96_HEAD, TREE_R22);
      h.commitTrees.set(FIX3_HEAD, TREE_FIX3);
      h.commitTrees.set(EXTRA_EDIT_HEAD, TREE_EXTRA);

      const runId = await runToAction(h);
      await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
      deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

      h.head.sha = FIX3_HEAD;
      h.contentTree.oid = TREE_FIX3;
      h.runActionTurn();
      h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
      await h.manager.sweepSessionActions(SETTLED());
      await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

      // Inspector posts finding on FIX3_HEAD at +60s.
      const tFindings = deliveryTime + 60_000;
      upsertInspectorComment({
        id: `t-${mode}`, prKey: key, fingerprint: `fp-${mode}`,
        path: "src/a.ts", line: 5, title: "Finding on FIX3", body: "Fix this.", severity: "major",
        round: 1, status: "open", replies: 0, answeredCommentId: null,
        createdAt: tFindings, updatedAt: tFindings, githubUrl: `${url}#discussion_r${number}`, postedAt: tFindings,
      });
      await observeCleanInspectorReview(h, number, FIX3_HEAD, tFindings, false);
      updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: "99".repeat(20) }, tFindings);
      h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tFindings);
      await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "did not wait for repair head");

      const tBeforePush = deliveryTime + 115_000;
      const tAfterPush = deliveryTime + 135_000;
      if (mode === "reopened-after-push") {
        // Thread was resolved at +115s (before push at +125s), then reopened after push at +135s
        // and later closed again at +140s. Monotonic firstResolvedAt must preserve +115s <= pushAt.
        upsertInspectorComment({
          id: `t-${mode}`, prKey: key, fingerprint: `fp-${mode}`,
          path: "src/a.ts", line: 5, title: "Finding on FIX3", body: "Resolved early.", severity: "major",
          round: 1, status: "resolved", replies: 1, answeredCommentId: null,
          createdAt: tFindings, updatedAt: tBeforePush, githubUrl: `${url}#discussion_r${number}`, postedAt: tFindings,
          firstResolvedAt: tBeforePush, witnessCommentUrl: `${url}#discussion_r${number}`,
        });
        upsertInspectorComment({
          id: `t-${mode}`, prKey: key, fingerprint: `fp-${mode}`,
          path: "src/a.ts", line: 5, title: "Finding on FIX3", body: "Reopened after push.", severity: "major",
          round: 2, status: "open", replies: 1, answeredCommentId: null,
          createdAt: tFindings, updatedAt: tAfterPush, githubUrl: `${url}#discussion_r${number}`, postedAt: tFindings,
          openVerifiedUntil: tAfterPush,
        });
        upsertInspectorComment({
          id: `t-${mode}`, prKey: key, fingerprint: `fp-${mode}`,
          path: "src/a.ts", line: 5, title: "Finding on FIX3", body: "Closed on clean review.", severity: "major",
          round: 2, status: "resolved", replies: 1, answeredCommentId: null,
          createdAt: tFindings, updatedAt: deliveryTime + 140_000, githubUrl: `${url}#discussion_r${number}`, postedAt: tFindings,
          openVerifiedUntil: deliveryTime + 140_000,
        });
      } else {
        // Thread resolution was observed at +115s (before push at +125s) and only reconciled
        // locally after the push at +135s. Monotonic firstResolvedAt (+115s <= pushAt) must hold.
        upsertInspectorComment({
          id: `t-${mode}`, prKey: key, fingerprint: `fp-${mode}`,
          path: "src/a.ts", line: 5, title: "Finding on FIX3", body: "Observed resolved before push.", severity: "major",
          round: 1, status: "open", replies: 0, answeredCommentId: null,
          createdAt: tFindings, updatedAt: tFindings, githubUrl: `${url}#discussion_r${number}`, postedAt: tFindings,
          firstResolvedAt: tBeforePush, witnessCommentUrl: `${url}#discussion_r${number}`,
        });
        upsertInspectorComment({
          id: `t-${mode}`, prKey: key, fingerprint: `fp-${mode}`,
          path: "src/a.ts", line: 5, title: "Finding on FIX3", body: "Reconciled after push.", severity: "major",
          round: 2, status: "resolved", replies: 1, answeredCommentId: null,
          createdAt: tFindings, updatedAt: tAfterPush, githubUrl: `${url}#discussion_r${number}`, postedAt: tFindings,
          openVerifiedUntil: null,
        });
      }

      currentRemoteHead = EXTRA_EDIT_HEAD;
      currentRemoteTree = TREE_EXTRA;
      const tClean = deliveryTime + 140_000;
      await observeCleanInspectorReview(h, number, EXTRA_EDIT_HEAD, tClean);
      updateInspectorPr(key, { round: 2, baseRefName: "main", reviewedBaseSha: "99".repeat(20) }, tClean);
      h.registry.inspectionUpdated(key, EXTRA_EDIT_HEAD, "OPEN", tClean);
      await waitFor(
        () => h.store.getRun(runId)?.currentPhase === "inspector_reviewed_tree_changed",
        `${mode} did not hold unexplained edit at reviewed_tree_changed`,
      );

      const run = h.store.getRun(runId)!;
      assert.notEqual(run.status, "completed");
      assert.equal(run.status, "waiting_for_session");
      const gate = WorkflowInspectorGateStateSchema.parse(run.gateState);
      assert.equal(gate.waitReason, "reviewed_tree_changed");
      assert.equal(gate.postReviewRepair, undefined);
    } finally {
      await h.stop();
    }
  });
}

test("post-review repair gate holds when only baseRefOid changes while PR, head, and baseRefName stay fixed", async () => {
  const { updateInspectorPr } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const BASE_OLD = "99".repeat(20);
  const BASE_NEW = "88".repeat(20);
  const number = 2451;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;
  let currentRemoteBaseSha = BASE_NEW;

  const h = await harness("base-oid-only-change-holds", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: FIX3_HEAD,
          headTreeOid: TREE_FIX3,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          baseSha: currentRemoteBaseSha,
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: "passing",
        },
        refUpdates: [
          { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
        ]),
        remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    // Inspector reviewed FIX3_HEAD against BASE_OLD while fresh GitHub proof reports main moved to BASE_NEW.
    const tOldBase = deliveryTime + 60_000;
    await observeCleanInspectorReview(h, number, FIX3_HEAD, tOldBase);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_OLD }, tOldBase);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tOldBase);
    await waitFor(
      () => h.store.listEvents(runId).some((e) => e.kind === "pull_request_readback_unverified"),
      "baseRefOid-only change did not hold completion",
    );
    assert.notEqual(h.store.getRun(runId)?.status, "completed");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");

    // Once Inspector re-reviews FIX3_HEAD against BASE_NEW and fresh proof matches BASE_NEW, completes.
    currentRemoteBaseSha = BASE_NEW;
    const tNewBase = deliveryTime + 70_000;
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_NEW, observedAt: tNewBase }, tNewBase);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tNewBase);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "matching baseRefOid did not complete");
    assert.equal(h.store.getRun(runId)?.currentPhase, "complete");
  } finally {
    await h.stop();
  }
});

for (const [number, scenario, description] of [
  [2452, "advance", "preserves verifiedBaseSha across attempts and holds if base SHA changes between attempts"],
  [3201, "merge", "re-pins a merged stack parent on main and waits for Inspector on that base"],
  [3202, "unexplained", "blocks an unexplained base change with a reason and Resubmit"],
  [3203, "conflict", "retries disagreeing base reads without masking Inspector errors"],
  [3204, "wrong-base", "blocks a confirmed branch mismatch at publication readback"],
  [3205, "retarget-error", "blocks a move with an unresolved retarget error"],
  [3206, "changed-review", "blocks a move when the saved reviewed tree no longer matches"],
  [3207, "legacy-review", "requires the reviewed branch and commit after re-pinning a stacked child"],
  [3208, "auto", "waits for fresh review after GitHub moves an unpinned stacked child"],
] as const) test(`post-review repair gate ${description}`, async (t) => {
  const { updateInspectorPr } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const BASE_OLD = "99".repeat(20);
  const BASE_NEW = "88".repeat(20);
  const parentUrl = `https://github.com/owner/repo/pull/${number + 100}`;
  const stacked = scenario !== "advance";
  let branch = stacked ? "stack-parent" : "main";
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;
  let currentRemoteBaseSha = BASE_OLD;
  let currentChecks: "pending" | "passing" = "pending";

  const h = await harness(`base-change-${scenario}`, {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: FIX3_HEAD,
          headTreeOid: TREE_FIX3,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: branch,
          baseSha: currentRemoteBaseSha,
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: currentChecks,
        },
        refUpdates: [
          { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
        ]),
        remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
      };
    },
  });

  try {
    if (stacked) {
      t.mock.method(h.registry, "taskForSession", () => ({
        id: key, status: "running", kind: "ship", repoRoot: h.repository.root, worktreePath: h.repository.root,
        extraRepos: [], intent: "Ship the child change.", stackParentTaskId: "parent",
        stackBaseBranch: "stack-parent", stackPrUrl: parentUrl,
      }));
    }
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    // Pin the first base while CI is pending.
    const tAttempt1 = deliveryTime + 60_000;
    await observeCleanInspectorReview(h, number, FIX3_HEAD, tAttempt1);
    updateInspectorPr(key, { baseRefName: branch, reviewedBaseSha: BASE_OLD }, tAttempt1);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tAttempt1);
    await waitFor(
      () => WorkflowInspectorGateStateSchema.safeParse(h.store.getRun(runId)?.gateState).data?.postReviewRepair?.verifiedBaseSha === BASE_OLD,
      "attempt 1 did not persist verifiedBaseSha",
    );
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");

    const gateState = () => WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
    const prior = gateState().postReviewRepair!;
    assert.equal(prior.verifiedBaseRef, branch);
    const unverifiedBefore = h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length;
    currentRemoteBaseSha = BASE_NEW;
    currentChecks = "passing";
    const tAttempt2 = deliveryTime + 80_000;
    if (stacked) {
      const { recordInspectorPrLineage, recordStackObservation, noteInspectorPrStack } = await import("../src/server/db.ts");
      const parent = number + 100;
      await observeCleanInspectorReview(h, parent, BASE_OLD, tAttempt2);
      updateInspectorPr(`owner/repo#${parent}`, { headRefName: branch, observedState: "MERGED", mergedAt: tAttempt2 }, tAttempt2);
      assert.ok(recordInspectorPrLineage(key, {
        taskId: key, episode: null, adoptedAt: tAttempt1, parentPrUrl: parentUrl, baseSha: BASE_OLD, history: [],
        observation: null, awaitReplacementAt: null,
      }));
      recordStackObservation(key, {
        observedAt: tAttempt2, childState: "OPEN", childHeadSha: FIX3_HEAD, baseRefName: "main", defaultBranch: "main",
        parentUrl, parentState: "MERGED", parentHeadSha: BASE_OLD, parentHeadRefName: branch,
        parentMergeCommitSha: BASE_NEW, parentHeadInChild: null, baseBehindBy: null, parentMergedAt: tAttempt2,
        parentTaskStopped: null, parentTaskId: "parent", parentEpisodeId: null,
        retargetError: scenario === "retarget-error" ? "Edit refused" : null,
      }, tAttempt2);
      if (scenario !== "unexplained" && scenario !== "auto") noteInspectorPrStack(key, "base moved from stack-parent to main", tAttempt2);
      if (scenario === "changed-review") {
        h.store.setRunState(runId, "waiting_for_inspector", "inspector_awaiting_fresh_observation", {
          ...gateState(), postReviewRepair: { ...prior, reviewedTreeOid: TREE_EXTRA },
        });
      }
      branch = scenario === "wrong-base" ? "release" : "main";
      const readbackBranch = branch;
      h.manager.pullRequestWriting.readback = async () => {
        const observation = { state: "OPEN" as const, headOid: FIX3_HEAD, baseRefName: readbackBranch, baseSha: BASE_NEW };
        return readbackBranch === "main" ? { ...observation, kind: "verified", observedAt: Date.now() }
          : { kind: "failed", observation, baseBranchMismatch: readbackBranch, detail: "Wrong destination" };
      };
      let at = tAttempt2;
      const poll = (patch: Parameters<typeof updateInspectorPr>[1]) => {
        updateInspectorPr(key, { observedAt: ++at, ...patch }, at);
        h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", at);
      };
      if (scenario === "auto") {
        // GitHub moved the base before the publication target caught up. There was
        // no previous repair proof to replace and no Mission Control move note.
        const unpinned = gateState();
        delete unpinned.postReviewRepair;
        h.store.setRunState(runId, "waiting_for_inspector", "inspector_awaiting_fresh_observation", unpinned);
        const confirmedRead = h.manager.pullRequestWriting.readback;
        h.manager.pullRequestWriting.readback = async () => ({
          kind: "failed", baseBranchMismatch: "main", detail: "Publication target still names the parent",
        });
        poll({ baseRefName: "main", observedDefaultBranch: "main", reviewedBaseRef: "stack-parent" });
        await h.manager.settleBackgroundWork();
        assert.equal(h.store.getRun(runId)?.currentPhase, "inspector_awaiting_fresh_observation");
        h.manager.pullRequestWriting.readback = confirmedRead;
      }
      if (scenario === "conflict") branch = "release";
      poll({ baseRefName: readbackBranch, observedDefaultBranch: "main", reviewedBaseRef: "stack-parent",
        lastError: "review failed", nextAttemptAt: at + 120_000 });
      await h.manager.settleBackgroundWork();
      if (scenario !== "merge" && scenario !== "legacy-review" && scenario !== "conflict" && scenario !== "auto") {
        const run = h.store.getRun(runId)!;
        assert.equal(run.status, "blocked");
        assert.equal(run.currentPhase, "stale_capture");
        assert.partialDeepStrictEqual(run.gateState, { code: "reviewed_base_changed" });
        assert.match(JSON.stringify(run.gateState), /pull request base changed/i);
        assert.ok(h.store.runSummary(runId)?.recovery?.operations.includes("resubmit"));
        return;
      }
      assert.equal(h.store.getRun(runId)?.currentPhase, "inspector_review_backoff");
      assert.equal(gateState().waitReason, "review_backoff");
      if (scenario !== "conflict") {
        assert.equal(gateState().postReviewRepair?.verifiedBaseRef, "main");
        assert.equal(gateState().postReviewRepair?.verifiedBaseSha, BASE_NEW);
      } else {
        assert.deepEqual(gateState().postReviewRepair, prior);
        poll({ nextAttemptAt: null });
        await waitFor(() => gateState().waitReason === "review_error", "readback hid the Inspector error");
        branch = "main";
      }
      poll({ lastError: null, nextAttemptAt: null,
        ...(scenario === "legacy-review" && { reviewedBaseRef: null, reviewedBaseSha: null }) });
      await h.manager.settleBackgroundWork();
      assert.equal(gateState().waitReason, "review_pending", "old parent review must not clear main");
      if (scenario === "legacy-review") {
        for (const incomplete of [{ reviewedBaseRef: "main", reviewedBaseSha: null },
          { reviewedBaseRef: null, reviewedBaseSha: BASE_NEW }]) {
          poll(incomplete);
          await h.manager.settleBackgroundWork();
          assert.equal(gateState().lastObservedAt, at);
          assert.equal(gateState().waitReason, "review_pending");
        }
      }
      assert.equal(gateState().postReviewRepair?.verifiedBaseRef, "main");
      assert.equal(gateState().postReviewRepair?.verifiedBaseSha, BASE_NEW);
      poll({ reviewedBaseRef: "main", reviewedBaseSha: BASE_NEW });
      await waitFor(() => h.store.getRun(runId)?.status === "completed", "fresh Inspector review did not complete");
      assert.equal(gateState().postReviewRepair?.reviewedTreeOid, prior.reviewedTreeOid);
      assert.equal(gateState().postReviewRepair?.verifiedHeadSha, FIX3_HEAD);
      return;
    }
    updateInspectorPr(key, { baseRefName: branch, reviewedBaseSha: BASE_NEW, observedAt: tAttempt2 }, tAttempt2);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tAttempt2);
    await waitFor(
      () => h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length > unverifiedBefore,
      "base SHA drift between attempts did not hold completion",
    );
    const run = h.store.getRun(runId)!;
    assert.notEqual(run.status, "completed");
    assert.equal(run.status, "waiting_for_inspector");
    const gate = WorkflowInspectorGateStateSchema.parse(run.gateState);
    assert.equal(gate.postReviewRepair?.verifiedBaseSha, BASE_OLD);
  } finally {
    await h.stop();
  }
});

test("stored Inspector witnesses bind to the originating GitHub comment URL and do not transfer across recurring fingerprints", async () => {
  const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2453;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  const commentUrlOld = `${url}#discussion_r501`;
  const commentUrlNew = `${url}#discussion_r502`;
  let deliveryTime = 0;

  const h = await harness("witness-bound-to-comment-url", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: FIX2_HEAD,
          headTreeOid: TREE_FIX2,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          baseSha: "99".repeat(20),
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: "passing",
        },
        refUpdates: [
          { id: 3, ref: REF, before: FIX1_HEAD, after: FIX2_HEAD, changedAt: baseAt + 70_000, activityType: "push" },
          { id: 2, ref: REF, before: A96_HEAD, after: FIX1_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          // No CI failure on FIX1_HEAD.
          [FIX1_HEAD, { oid: FIX1_HEAD, treeOid: TREE_FIX1, ciFailures: [] }],
          [FIX2_HEAD, { oid: FIX2_HEAD, treeOid: TREE_FIX2, ciFailures: [] }],
        ]),
        // Remote trigger belongs to the OLD posting (#discussion_r501) on FIX1_HEAD.
        remoteInspectorTriggers: [{
          headSha: FIX1_HEAD,
          fingerprint: "fp-recurring",
          threadId: "thread-old-posting",
          commentId: "comment-old",
          commentUrl: commentUrlOld,
          postedAt: baseAt + 40_000,
          openUntil: null,
          resolvedAt: null,
        }],
        remoteThreads: [{
          threadId: "thread-old-posting",
          headSha: FIX1_HEAD,
          fingerprint: "fp-recurring",
          rootCommentId: "comment-old",
          rootCommentUrl: commentUrlOld,
          isResolved: true,
          postedAt: baseAt + 40_000,
        }],
        remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX2_HEAD, TREE_FIX2);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    // Seed old posting resolved before push, then recurring fingerprint re-posted on a DIFFERENT
    // GitHub comment (#discussion_r502) whose stored witness carries openVerifiedUntil > pushAt.
    upsertInspectorComment({
      id: "recur-1", prKey: key, fingerprint: "fp-recurring",
      path: "src/a.ts", line: 10, title: "Recurring finding", body: "Old posting.", severity: "major",
      round: 1, status: "resolved", replies: 0, answeredCommentId: null,
      createdAt: deliveryTime + 40_000, updatedAt: deliveryTime + 50_000,
      githubUrl: commentUrlOld, postedAt: deliveryTime + 40_000,
      firstResolvedAt: deliveryTime + 50_000, witnessCommentUrl: commentUrlOld,
    });
    upsertInspectorComment({
      id: "recur-2", prKey: key, fingerprint: "fp-recurring",
      path: "src/a.ts", line: 10, title: "Recurring finding", body: "New posting.", severity: "major",
      round: 2, status: "resolved", replies: 0, answeredCommentId: null,
      createdAt: deliveryTime + 75_000, updatedAt: deliveryTime + 90_000,
      githubUrl: commentUrlNew, postedAt: deliveryTime + 75_000,
      openVerifiedUntil: deliveryTime + 90_000, witnessCommentUrl: commentUrlNew,
    });

    h.head.sha = FIX2_HEAD;
    h.contentTree.oid = TREE_FIX2;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX2_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    const tClean = deliveryTime + 95_000;
    await observeCleanInspectorReview(h, number, FIX2_HEAD, tClean);
    updateInspectorPr(key, { round: 2, baseRefName: "main", reviewedBaseSha: "99".repeat(20) }, tClean);
    h.registry.inspectionUpdated(key, FIX2_HEAD, "OPEN", tClean);
    await waitFor(
      () => h.store.getRun(runId)?.currentPhase === "inspector_reviewed_tree_changed",
      "witness from a different comment URL must not validate an earlier posting of the same fingerprint",
    );

    const run = h.store.getRun(runId)!;
    assert.notEqual(run.status, "completed");
    assert.equal(run.status, "waiting_for_session");
    const gate = WorkflowInspectorGateStateSchema.parse(run.gateState);
    assert.equal(gate.waitReason, "reviewed_tree_changed");
    assert.equal(gate.postReviewRepair, undefined);
  } finally {
    await h.stop();
  }
});

test("upsertInspectorComment keeps monotonic witnesses per posting and isolates recurring fingerprints across comment URLs", async () => {
  const { loadInspectorComments, upsertInspectorComment } = await import("../src/server/db.ts");
  const key = "owner/repo#2454";
  const url1 = "https://github.com/owner/repo/pull/2454#discussion_r1";
  const url2 = "https://github.com/owner/repo/pull/2454#discussion_r2";

  // 0. A local-only closure (status: "resolved" without confirmed GitHub resolution) must NOT
  //    populate firstResolvedAt from updatedAt.
  upsertInspectorComment({
    id: "w-local", prKey: key, fingerprint: "fp-local-only", path: "src/a.ts", line: 1,
    title: "Local only", body: "Closed locally.", severity: "major", round: 1, status: "resolved",
    replies: 0, answeredCommentId: null, createdAt: 1000, updatedAt: 1500,
    githubUrl: url1, postedAt: 1000,
  });
  const afterLocalOnly = loadInspectorComments(key).find((c) => c.fingerprint === "fp-local-only")!;
  assert.equal(afterLocalOnly.firstResolvedAt, null);
  assert.equal(afterLocalOnly.openVerifiedUntil, null);

  // 1. Initial open posting on url1, then resolved at t=2000 (external or Inspector).
  upsertInspectorComment({
    id: "w-1", prKey: key, fingerprint: "fp-w", path: "src/a.ts", line: 1,
    title: "Issue", body: "First posting.", severity: "major", round: 1, status: "open",
    replies: 0, answeredCommentId: null, createdAt: 1000, updatedAt: 1000,
    githubUrl: url1, postedAt: 1000,
  });
  upsertInspectorComment({
    id: "w-1", prKey: key, fingerprint: "fp-w", path: "src/a.ts", line: 1,
    title: "Issue", body: "Resolved early.", severity: "major", round: 1, status: "resolved",
    replies: 0, answeredCommentId: null, createdAt: 1000, updatedAt: 2000,
    githubUrl: url1, postedAt: 1000, firstResolvedAt: 2000,
  });
  // Reopen + later Inspector resolution on the SAME url1 must keep firstResolvedAt=2000 and
  // keep openVerifiedUntil frozen at null.
  upsertInspectorComment({
    id: "w-1", prKey: key, fingerprint: "fp-w", path: "src/a.ts", line: 1,
    title: "Issue", body: "Reopened then closed.", severity: "major", round: 1, status: "resolved",
    replies: 1, answeredCommentId: null, createdAt: 1000, updatedAt: 4000,
    githubUrl: url1, postedAt: 1000, firstResolvedAt: 4000, openVerifiedUntil: 4000,
  });
  const afterSameUrl = loadInspectorComments(key).find((c) => c.fingerprint === "fp-w")!;
  assert.equal(afterSameUrl.firstResolvedAt, 2000);
  assert.equal(afterSameUrl.openVerifiedUntil, null);
  assert.equal(afterSameUrl.witnessCommentUrl, url1);

  // 2. Recurring fingerprint posted on a DIFFERENT comment url2 resets witness state to url2
  //    instead of inheriting url1's earlier resolution timestamp.
  upsertInspectorComment({
    id: "w-2", prKey: key, fingerprint: "fp-w", path: "src/a.ts", line: 1,
    title: "Issue", body: "Second posting.", severity: "major", round: 2, status: "open",
    replies: 0, answeredCommentId: null, createdAt: 5000, updatedAt: 5000,
    githubUrl: url2, postedAt: 5000,
  });
  const afterNewUrlOpen = loadInspectorComments(key).find((c) => c.fingerprint === "fp-w")!;
  assert.equal(afterNewUrlOpen.firstResolvedAt, null);
  assert.equal(afterNewUrlOpen.openVerifiedUntil, null);
  assert.equal(afterNewUrlOpen.witnessCommentUrl, null);

  // Resolving url2 from open stamps url2's own openVerifiedUntil and firstResolvedAt.
  upsertInspectorComment({
    id: "w-2", prKey: key, fingerprint: "fp-w", path: "src/a.ts", line: 1,
    title: "Issue", body: "Resolved second posting.", severity: "major", round: 2, status: "resolved",
    replies: 0, answeredCommentId: null, createdAt: 5000, updatedAt: 7000,
    githubUrl: url2, postedAt: 5000, firstResolvedAt: 7000, openVerifiedUntil: 7000,
  });
  const afterNewUrlResolved = loadInspectorComments(key).find((c) => c.fingerprint === "fp-w")!;
  assert.equal(afterNewUrlResolved.firstResolvedAt, 7000);
  assert.equal(afterNewUrlResolved.openVerifiedUntil, 7000);
  assert.equal(afterNewUrlResolved.witnessCommentUrl, url2);
});

test("human-resolved GitHub thread on an unchanged head reconciles and completes the final gate without another push", async () => {
  const { loadInspectorComments, updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { recordObservedThreadResolutions } = await import("../src/server/inspector/worker.ts");
  setInspectorConfig({ enabled: true });

  const number = 2455;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  const commentUrl = `${url}#discussion_r555`;
  let deliveryTime = 0;
  let threadResolvedOnGitHub = false;

  const h = await harness("human-resolved-same-head-completes", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: FIX3_HEAD,
          headTreeOid: TREE_FIX3,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          baseSha: "99".repeat(20),
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: "passing",
        },
        refUpdates: [
          { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
        ]),
        remoteThreads: [{
          threadId: "thread-human-same-head",
          headSha: FIX3_HEAD,
          fingerprint: "fp-human-same-head",
          rootCommentId: "comment-human-same-head",
          rootCommentUrl: commentUrl,
          isResolved: threadResolvedOnGitHub,
          postedAt: baseAt + 60_000,
        }],
        remoteInspectorStatus: {
          threadsVerified: true,
          openThreadCount: threadResolvedOnGitHub ? 0 : 1,
          cleanReviewOnHead: threadResolvedOnGitHub,
        },
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    // Inspector posts finding on FIX3_HEAD -> gate enters waiting_for_new_head.
    const tFinding = deliveryTime + 60_000;
    upsertInspectorComment({
      id: "t-human-same", prKey: key, fingerprint: "fp-human-same-head",
      path: "src/a.ts", line: 10, title: "Human-resolvable finding", body: "Check this.", severity: "major",
      round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFinding, updatedAt: tFinding, githubUrl: commentUrl, postedAt: tFinding,
    });
    await observeCleanInspectorReview(h, number, FIX3_HEAD, tFinding, false);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: "99".repeat(20) }, tFinding);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tFinding);
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "did not wait for finding resolution");

    // Human resolves the thread on GitHub WITHOUT pushing code; worker observes isResolved=true
    // and stamps firstResolvedAt while leaving ledger status="open".
    const tResolved = deliveryTime + 80_000;
    threadResolvedOnGitHub = true;
    const rows = new Map(loadInspectorComments(key).map((c) => [c.fingerprint, c]));
    recordObservedThreadResolutions(rows, [{
      id: "thread-human-same-head",
      isResolved: true,
      path: "src/a.ts",
      comments: [{
        id: "comment-human-same-head",
        url: commentUrl,
        databaseId: 555,
        body: `${formatMarker({ id: "t-human-same", fingerprint: "fp-human-same-head", round: 1 })}\nCheck this.`,
        author: "Jordan7265",
        createdAt: new Date(tFinding).toISOString(),
      }],
    }], "Jordan7265", tResolved);
    assert.equal(loadInspectorComments(key)[0]?.status, "open");
    assert.equal(loadInspectorComments(key)[0]?.firstResolvedAt, tResolved);

    // Remaining proof goes green on the unchanged head FIX3_HEAD -> gate reconciles and completes.
    await observeCleanInspectorReview(h, number, FIX3_HEAD, tResolved + 1_000);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: "99".repeat(20) }, tResolved + 1_000);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tResolved + 1_000);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "human-resolved thread on unchanged head did not complete gate");
    assert.equal(loadInspectorComments(key)[0]?.status, "resolved");
    assert.equal(h.store.listAttemptsForRun(runId).filter((a) => a.nodeId === "upstream").length, 1);
  } finally {
    await h.stop();
  }
});

test("worker-to-gate regression: human resolution on GitHub after an attributable Inspector repair push completes without another Persona round", async () => {
  const { loadInspectorComments, updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { recordObservedThreadResolutions } = await import("../src/server/inspector/worker.ts");
  setInspectorConfig({ enabled: true });

  const number = 2456;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  const commentUrl = `${url}#discussion_r556`;
  let deliveryTime = 0;
  let repairedPushed = false;

  const h = await harness("human-resolved-after-repair-push", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: expectedHeadSha,
          headTreeOid: repairedPushed ? TREE_INSP_FIX : TREE_FIX3,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          baseSha: "99".repeat(20),
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: "passing",
        },
        refUpdates: [
          ...(repairedPushed
            ? [{ id: 3, ref: REF, before: FIX3_HEAD, after: INSP_FIX_HEAD, changedAt: baseAt + 120_000, activityType: "push" }]
            : []),
          { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          // No CI failure on FIX3_HEAD: only the Inspector finding can attribute INSP_FIX_HEAD.
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
          [INSP_FIX_HEAD, { oid: INSP_FIX_HEAD, treeOid: TREE_INSP_FIX, ciFailures: [] }],
        ]),
        remoteInspectorTriggers: [{
          headSha: FIX3_HEAD,
          fingerprint: "fp-human-after-push",
          threadId: "thread-human-after-push",
          commentId: "comment-human-after-push",
          commentUrl,
          postedAt: baseAt + 60_000,
          openUntil: null,
          resolvedAt: null,
        }],
        remoteThreads: [{
          threadId: "thread-human-after-push",
          headSha: FIX3_HEAD,
          fingerprint: "fp-human-after-push",
          rootCommentId: "comment-human-after-push",
          rootCommentUrl: commentUrl,
          isResolved: repairedPushed,
          postedAt: baseAt + 60_000,
        }],
        remoteInspectorStatus: {
          threadsVerified: true,
          openThreadCount: repairedPushed ? 0 : 1,
          cleanReviewOnHead: repairedPushed,
        },
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);
    h.commitTrees.set(INSP_FIX_HEAD, TREE_INSP_FIX);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    // Inspector posts finding on FIX3_HEAD at +60s -> waiting_for_new_head.
    const tFinding = deliveryTime + 60_000;
    upsertInspectorComment({
      id: "t-human-after", prKey: key, fingerprint: "fp-human-after-push",
      path: "src/a.ts", line: 10, title: "Fix this bug", body: "Needs repair.", severity: "major",
      round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFinding, updatedAt: tFinding, githubUrl: commentUrl, postedAt: tFinding,
    });
    await observeCleanInspectorReview(h, number, FIX3_HEAD, tFinding, false);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: "99".repeat(20) }, tFinding);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tFinding);
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "did not enter waiting_for_new_head");

    // Author pushes INSP_FIX_HEAD at +120s. Inspector polls at +125s while the thread is still
    // open (recording openVerifiedUntil=+125s >= pushCeil), and a human then resolves the thread
    // on GitHub before Inspector polls again at +130s (recording firstResolvedAt=+130s while
    // preserving openVerifiedUntil=+125s). The gate reconciles the finding as resolved and
    // completes without another Persona round.
    repairedPushed = true;
    const tOpenPoll = deliveryTime + 125_000;
    const tResolvedPoll = deliveryTime + 130_000;
    const threadComment = {
      id: "comment-human-after-push",
      url: commentUrl,
      databaseId: 556,
      body: `${formatMarker({ id: "t-human-after", fingerprint: "fp-human-after-push", round: 1 })}\nNeeds repair.`,
      author: "Jordan7265",
      createdAt: new Date(tFinding).toISOString(),
    };
    const rowsBeforeResolve = new Map(loadInspectorComments(key).map((c) => [c.fingerprint, c]));
    recordObservedThreadResolutions(rowsBeforeResolve, [{
      id: "thread-human-after-push",
      isResolved: false,
      path: "src/a.ts",
      comments: [threadComment],
    }], "Jordan7265", tOpenPoll);
    const witnessedOpen = loadInspectorComments(key)[0]!;
    assert.equal(witnessedOpen.openVerifiedUntil, tOpenPoll);
    assert.equal(witnessedOpen.firstResolvedAt, null);

    const rowsAfterResolve = new Map(loadInspectorComments(key).map((c) => [c.fingerprint, c]));
    recordObservedThreadResolutions(rowsAfterResolve, [{
      id: "thread-human-after-push",
      isResolved: true,
      path: "src/a.ts",
      comments: [threadComment],
    }], "Jordan7265", tResolvedPoll);
    const observed = loadInspectorComments(key)[0]!;
    assert.equal(observed.firstResolvedAt, tResolvedPoll);
    assert.equal(observed.openVerifiedUntil, tOpenPoll);
    assert.equal(observed.status, "open");

    await observeCleanInspectorReview(h, number, INSP_FIX_HEAD, tResolvedPoll);
    updateInspectorPr(key, { round: 2, baseRefName: "main", reviewedBaseSha: "99".repeat(20) }, tResolvedPoll);
    h.registry.inspectionUpdated(key, INSP_FIX_HEAD, "OPEN", tResolvedPoll);
    await waitFor(
      () => h.store.getRun(runId)?.status === "completed",
      "human resolution after attributable Inspector repair push did not complete gate",
    );
    assert.equal(loadInspectorComments(key)[0]?.status, "resolved");
    assert.equal(h.store.listAttemptsForRun(runId).filter((a) => a.nodeId === "upstream").length, 1);
    const finalGate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
    assert.equal(finalGate.postReviewRepair?.verifiedHeadSha, INSP_FIX_HEAD);
  } finally {
    await h.stop();
  }
});

test("Inspector accepts a fresh review on the advanced main commit while retaining the opening", async (t) => {
  const { getInspectorPr, updateInspectorPr } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const BASE_A = "aa".repeat(20);
  const BASE_B = "bb".repeat(20);
  const checkout = tempDir("post-review-base-handoff-");
  const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"];
  git("init", "--quiet", "--initial-branch=feature");
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  writeFileSync(join(checkout, "app.ts"), "export const v = 1;\n");
  git("add", "app.ts");
  git(...author, "commit", "--quiet", "-m", "Reviewed commit");
  const reviewedHead = git("rev-parse", "HEAD");
  const reviewedTree = git("rev-parse", "HEAD^{tree}");

  const policyBefore = getWorkflowPolicy();
  setWorkflowPolicy({ repoAllowlist: [...policyBefore.repoAllowlist, checkout] });
  t.after(() => { setWorkflowPolicy(policyBefore); });

  const ghDir = tempDir("post-review-base-handoff-gh-");
  const fakeGh = join(ghDir, "gh");
  const prFile = join(ghDir, "pr.json");
  const number = 2457;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  writeFileSync(fakeGh, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "pr" && args[1] === "list") {
  process.stdout.write(JSON.stringify([{ url: ${JSON.stringify(url)}, state: "OPEN" }]));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  process.stdout.write(fs.readFileSync(${JSON.stringify(prFile)}, "utf8"));
  process.exit(0);
}
process.exit(1);
`);
  chmodSync(fakeGh, 0o755);
  const previousGh = process.env.MISSION_GH_BIN;
  process.env.MISSION_GH_BIN = fakeGh;
  t.after(() => {
    if (previousGh === undefined) delete process.env.MISSION_GH_BIN;
    else process.env.MISSION_GH_BIN = previousGh;
  });

  let deliveryTime = 0;
  let repairedHead = "";
  let repairedTree = "";
  let currentRemoteBaseSha = BASE_A;

  const h = await harness("publication-base-handoff-holds-on-drift", {
    checkout,
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    realLedger: true,
    repositoryHeadOid: reviewedHead,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: expectedHeadSha,
          headTreeOid: repairedTree,
          headRefName: "feature",
          headRepository: "owner/repo",
          baseRefName: "main",
          baseSha: currentRemoteBaseSha,
          defaultBranch: "main",
          createdAt: baseAt + 5_000,
          checks: "passing",
        },
        refUpdates: [
          { id: 2, ref: "refs/heads/feature", before: reviewedHead, after: repairedHead, changedAt: baseAt + 25_000, activityType: "push" },
          { id: 1, ref: "refs/heads/feature", before: ZERO_SHA, after: reviewedHead, changedAt: baseAt + 4_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [reviewedHead, { oid: reviewedHead, treeOid: reviewedTree, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 15_000, branchName: "feature", repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [repairedHead, { oid: repairedHead, treeOid: repairedTree, ciFailures: [] }],
        ]),
        remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
      };
    },
  });
  t.after(() => h.stop());

  h.contentTree.oid = reviewedTree;
  const runId = await runToAction(h);
  await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
  deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;
  const attemptId = waitingActionAttemptId(h, runId);

  writeFileSync(join(checkout, "app.ts"), "export const v = 2;\n");
  git("add", "app.ts");
  git(...author, "commit", "--quiet", "-m", "CI repair commit");
  repairedHead = git("rev-parse", "HEAD");
  repairedTree = git("rev-parse", "HEAD^{tree}");
  h.head.sha = repairedHead;
  h.contentTree.oid = repairedTree;

  writeFileSync(prFile, JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          state: "OPEN",
          headRefOid: repairedHead,
          headRefName: "feature",
          headRepository: { nameWithOwner: "owner/repo" },
          isDraft: false,
          title: "Repaired PR",
          body: "Body",
          createdAt: new Date(deliveryTime + 5_000).toISOString(),
          mergeable: "MERGEABLE",
          reviewDecision: null,
          baseRefName: "main",
          baseRefOid: BASE_A,
          mergeCommit: null,
          mergedAt: null,
          repository: { defaultBranchRef: { name: "main" } },
          commits: {
            nodes: [{
              commit: {
                oid: repairedHead,
                tree: { oid: repairedTree },
                statusCheckRollup: { state: "SUCCESS", contexts: { pageInfo: { hasNextPage: false }, nodes: [] } },
              },
            }],
          },
          reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          reviews: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
        },
      },
    },
  }));

  // Step 1: Publication adoption verifies repairedHead on BASE_A and enters the Inspector gate.
  h.runActionTurn();
  h.registry.reconcilePrs(new Map(), new Set());
  await h.manager.sweepSessionActions(SETTLED());
  assert.equal(h.manager.retry(runId, { requestId: "adopt-base-a", nodeAttemptId: attemptId }, SETTLED()).ok, true);
  await waitFor(() => getInspectorPr(key) !== null, "repaired PR was not adopted");
  await waitFor(() => h.store.listEvents(runId).some(e => e.kind === "inspector_gate_entered"), "PR action did not enter Inspector gate");

  // Step 2: Before the final gate's first verification, main advances to BASE_B and Inspector
  // reviews repairedHead against BASE_B. The gate must use the current reviewed base.
  currentRemoteBaseSha = BASE_B;
  const advanced = JSON.parse(readFileSync(prFile, "utf8"));
  advanced.data.repository.pullRequest.baseRefOid = BASE_B;
  writeFileSync(prFile, JSON.stringify(advanced));
  const tFinal = deliveryTime + 60_000;
  await observeCleanInspectorReview(h, number, repairedHead, tFinal);
  updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_B, observedAt: tFinal }, tFinal);
  h.registry.inspectionUpdated(key, repairedHead, "OPEN", tFinal);
  await waitFor(() => h.store.getRun(runId)?.status === "completed", "fresh review against BASE_B did not complete");
  const gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
  assert.equal(gate.postReviewRepair?.verifiedBaseSha, BASE_B);
  assert.equal(gate.postReviewRepair?.initialPushHeadSha, reviewedHead);
  assert.equal(gate.postReviewRepair?.verifiedHeadSha, repairedHead);
});

test("temporary proof outage on the original publication continuation preserves verified repair provenance while Inspector findings remain open", async () => {
  const { adoptInspectorPr, updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const BASE_OLD = "99".repeat(20);
  const number = 2458;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  let deliveryTime = 0;
  let outageMode: "ok" | "null" | "stale" | "missing-initial-commit" = "ok";

  const h = await harness("outage-on-original-continuation-preserves-repair", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
      if (outageMode === "null") return null;
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: outageMode === "stale" ? baseAt - 10_000 : Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: FIX3_HEAD,
          headTreeOid: TREE_FIX3,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          baseSha: BASE_OLD,
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: "passing",
        },
        refUpdates: [
          { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        commits: new Map(
          outageMode === "missing-initial-commit"
            ? [[FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }]]
            : [
                [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
                [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
              ],
        ),
        remoteInspectorStatus: { threadsVerified: true, openThreadCount: 1, cleanReviewOnHead: false },
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    // Step 1: Initial attribution succeeds on the original publication continuation and records
    // postReviewRepair with verifiedBaseSha while an Inspector finding remains open.
    const tFirst = deliveryTime + 50_000;
    upsertInspectorComment({
      id: "t-outage", prKey: key, fingerprint: "fp-outage",
      path: "src/a.ts", line: 10, title: "Open finding during outage", body: "Fix this.", severity: "major",
      round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFirst, updatedAt: tFirst, githubUrl: `${url}#discussion_r558`, postedAt: tFirst,
    });
    adoptInspectorPr({
      key, url, owner: "owner", repo: "repo", number,
      repoRoot: h.repository.root, cwd: h.repository.root, sessionId: h.sessionId, source: "hook", state: "open",
      headSha: null, reviewPosture: "live", round: 0, lastReviewedAt: null, lastError: null,
      failCount: 0, lastFailKind: null, nextAttemptAt: null, lastAttemptSha: null,
      mergedAt: null, mergeBlock: null, observedHeadSha: FIX3_HEAD, observedState: "OPEN", observedAt: tFirst,
      headRefName: BRANCH, baseRefName: "main", title: "Publish", adoptedAt: tFirst, updatedAt: tFirst,
    });
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tFirst);
    await waitFor(
      () => WorkflowInspectorGateStateSchema.safeParse(h.store.getRun(runId)?.gateState).data?.postReviewRepair?.verifiedBaseSha === BASE_OLD,
      "initial attribution did not record verifiedBaseSha on publication continuation",
    );

    // Step 2: Temporary proof outage (null, stale, then incomplete batch omitting the initial commit)
    // arrives when Inspector finishes reviewing FIX3_HEAD with the finding still open. Must preserve
    // postReviewRepair and hold for fresh readback instead of deleting provenance or restoring reviewed_tree_changed.
    for (const [idx, mode] of (["null", "stale", "missing-initial-commit"] as const).entries()) {
      outageMode = mode;
      const beforeEvents = h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length;
      const tOutage = deliveryTime + 60_000 + idx * 5_000;
      await observeCleanInspectorReview(h, number, FIX3_HEAD, tOutage, false);
      updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_OLD, observedAt: tOutage }, tOutage);
      h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tOutage);
      await waitFor(
        () => h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length > beforeEvents,
        `${mode} outage did not hold for fresh readback`,
      );
      const run = h.store.getRun(runId)!;
      assert.equal(run.status, "waiting_for_inspector");
      assert.equal(run.currentPhase, "inspector_awaiting_fresh_observation");
      const gate = WorkflowInspectorGateStateSchema.parse(run.gateState);
      assert.equal(gate.reviewedContent, undefined, `${mode} outage must not restore reviewedContent`);
      assert.equal(gate.postReviewRepair?.verifiedBaseSha, BASE_OLD, `${mode} outage must preserve verifiedBaseSha`);
      assert.equal(h.store.listDeliveries(runId).filter((d) => d.kind === "inspector_feedback").length, 0);
    }

    // Step 3: Once fresh proof returns, the open finding routes normally under inspector_only.
    outageMode = "ok";
    const tRecover = deliveryTime + 80_000;
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_OLD, observedAt: tRecover }, tRecover);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tRecover);
    await waitFor(
      () => h.store.getRun(runId)?.status === "waiting_for_new_head",
      "open finding did not route to inspector_only once proof returned",
    );
    const recoveredGate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
    assert.equal(recoveredGate.reviewedContent, undefined);
    assert.equal(recoveredGate.postReviewRepair?.verifiedBaseSha, BASE_OLD);
  } finally {
    await h.stop();
  }
});

test("local-only Inspector finding closure without a GitHub thread operation cannot attribute an unexplained push", async () => {
  const { loadInspectorComments, resolveInspectorFindings, updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  for (const mode of ["resolve-local-upsert", "operator-resolve-findings"] as const) {
    const number = mode === "resolve-local-upsert" ? 2459 : 2460;
    const key = `owner/repo#${number}`;
    const url = `https://github.com/owner/repo/pull/${number}`;
    const commentUrl = `${url}#discussion_r${number}`;
    const BASE_SHA = "99".repeat(20);
    let deliveryTime = 0;
    let currentRemoteHead = FIX3_HEAD;
    let currentRemoteTree = TREE_FIX3;

    const h = await harness(`local-only-closure-${mode}`, {
      pullRequest: true,
      inspector: true,
      inspectorFindingsPolicy: "inspector_only",
      resumptionPolicy: "auto",
      probeEvidence: true,
      repositoryHeadOid: A96_HEAD,
      readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
        const baseAt = deliveryTime || actionDeliveredAt;
        const updates: PostReviewRepairPushUpdate[] = [
          { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ];
        if (currentRemoteHead === EXTRA_EDIT_HEAD) {
          updates.unshift({
            id: 3, ref: REF, before: FIX3_HEAD, after: EXTRA_EDIT_HEAD, changedAt: baseAt + 125_000, activityType: "push",
          });
        }
        return {
          observedAt: Date.now(),
          pr: {
            key, state: "OPEN", headSha: currentRemoteHead, headTreeOid: currentRemoteTree,
            headRefName: BRANCH, headRepository: "owner/repo",
            baseRefName: "main", baseSha: BASE_SHA, defaultBranch: "main",
            createdAt: baseAt + 6_000, checks: "passing",
          },
          refUpdates: updates,
          commits: new Map([
            [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
            [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
            [EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] }],
          ]),
          remoteInspectorTriggers: [{
            headSha: FIX3_HEAD, fingerprint: `fp-${mode}`, threadId: `thread-${mode}`, commentUrl,
            postedAt: baseAt + 60_000, openUntil: null, resolvedAt: null,
          }],
          // GitHub still shows the thread open (no GitHub thread operation happened).
          remoteThreads: [{
            threadId: `thread-${mode}`, headSha: FIX3_HEAD, fingerprint: `fp-${mode}`,
            rootCommentUrl: commentUrl, isResolved: false, postedAt: baseAt + 60_000,
          }] satisfies PostReviewRepairRemoteThread[],
          remoteInspectorStatus: { threadsVerified: true, openThreadCount: 1, cleanReviewOnHead: true },
        };
      },
    });

    try {
      h.contentTree.oid = TREE_R22;
      h.commitTrees.set(A96_HEAD, TREE_R22);
      h.commitTrees.set(FIX3_HEAD, TREE_FIX3);
      h.commitTrees.set(EXTRA_EDIT_HEAD, TREE_EXTRA);

      const runId = await runToAction(h);
      await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
      deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

      h.head.sha = FIX3_HEAD;
      h.contentTree.oid = TREE_FIX3;
      h.runActionTurn();
      h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
      await h.manager.sweepSessionActions(SETTLED());
      await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

      const tFindings = deliveryTime + 60_000;
      upsertInspectorComment({
        id: `t-${mode}`, prKey: key, fingerprint: `fp-${mode}`,
        path: "src/a.ts", line: 10, title: "Finding on FIX3", body: "Fix this.", severity: "major",
        round: 1, status: "open", replies: 0, answeredCommentId: null,
        createdAt: tFindings, updatedAt: tFindings, githubUrl: commentUrl, postedAt: tFindings,
      });
      await observeCleanInspectorReview(h, number, FIX3_HEAD, tFindings, false);
      updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_SHA }, tFindings);
      h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tFindings);
      await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "did not wait for repair head");

      // Local-only closure AFTER the push at +125s without any GitHub thread operation must NOT
      // populate firstResolvedAt or attribute EXTRA_EDIT_HEAD.
      const tLocalClose = deliveryTime + 135_000;
      if (mode === "resolve-local-upsert") {
        const existing = loadInspectorComments(key).find((c) => c.fingerprint === `fp-${mode}`)!;
        upsertInspectorComment({ ...existing, status: "resolved", resolutionPending: false, updatedAt: tLocalClose });
      } else {
        assert.equal(resolveInspectorFindings(key, tLocalClose), 1);
      }
      const afterClose = loadInspectorComments(key).find((c) => c.fingerprint === `fp-${mode}`)!;
      assert.equal(afterClose.status, "resolved");
      assert.equal(afterClose.firstResolvedAt, null, `${mode} must not fabricate firstResolvedAt from updatedAt`);
      assert.equal(afterClose.openVerifiedUntil, null);

      currentRemoteHead = EXTRA_EDIT_HEAD;
      currentRemoteTree = TREE_EXTRA;
      const tClean = deliveryTime + 140_000;
      await observeCleanInspectorReview(h, number, EXTRA_EDIT_HEAD, tClean);
      updateInspectorPr(key, { round: 2, baseRefName: "main", reviewedBaseSha: BASE_SHA }, tClean);
      h.registry.inspectionUpdated(key, EXTRA_EDIT_HEAD, "OPEN", tClean);
      await waitFor(
        () => h.store.getRun(runId)?.currentPhase === "inspector_reviewed_tree_changed",
        `${mode} local-only closure must hold EXTRA_EDIT_HEAD as unexplained`,
      );
      const run = h.store.getRun(runId)!;
      assert.equal(run.status, "waiting_for_session");
      const gate = WorkflowInspectorGateStateSchema.parse(run.gateState);
      assert.equal(gate.waitReason, "reviewed_tree_changed");
      assert.equal(gate.postReviewRepair, undefined);
    } finally {
      await h.stop();
    }
  }
});

test("incomplete GitHub thread read after verifying an Inspector-attributed repair preserves provenance and verifiedBaseSha until complete proof returns", async () => {
  const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2461;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  const commentUrl = `${url}#discussion_r2461`;
  const BASE_OLD = "99".repeat(20);
  let deliveryTime = 0;
  let currentRemoteHead = FIX3_HEAD;
  let currentRemoteTree = TREE_FIX3;
  let currentChecks: "passing" | "pending" = "passing";
  let incompleteThreadRead = false;

  const h = await harness("incomplete-thread-read-preserves-provenance", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      const updates: PostReviewRepairPushUpdate[] = [
        { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
        { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
      ];
      if (currentRemoteHead === INSP_FIX_HEAD) {
        updates.unshift({
          id: 3, ref: REF, before: FIX3_HEAD, after: INSP_FIX_HEAD, changedAt: baseAt + 120_000, activityType: "push",
        });
      }
      return {
        observedAt: Date.now(),
        pr: {
          key, state: "OPEN", headSha: currentRemoteHead, headTreeOid: currentRemoteTree,
          headRefName: BRANCH, headRepository: "owner/repo",
          baseRefName: "main", baseSha: BASE_OLD, defaultBranch: "main",
          createdAt: baseAt + 6_000, checks: currentChecks,
        },
        refUpdates: updates,
        // No CI failure on FIX3_HEAD: FIX3_HEAD -> INSP_FIX_HEAD relies exclusively on Inspector attribution.
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
          [INSP_FIX_HEAD, { oid: INSP_FIX_HEAD, treeOid: TREE_INSP_FIX, ciFailures: [] }],
        ]),
        remoteInspectorTriggers: [{
          headSha: FIX3_HEAD, fingerprint: "fp-insp-hop", threadId: "thread-insp-hop", commentUrl,
          postedAt: baseAt + 60_000, openUntil: null, resolvedAt: null,
        }],
        remoteThreads: incompleteThreadRead
          ? null
          : [{
              threadId: "thread-insp-hop", headSha: FIX3_HEAD, fingerprint: "fp-insp-hop",
              rootCommentUrl: commentUrl, isResolved: currentRemoteHead === INSP_FIX_HEAD, postedAt: baseAt + 60_000,
            }] satisfies PostReviewRepairRemoteThread[],
        remoteInspectorStatus: incompleteThreadRead
          ? { threadsVerified: false, openThreadCount: null, cleanReviewOnHead: false }
          : currentRemoteHead === FIX3_HEAD
            ? { threadsVerified: true, openThreadCount: 1, cleanReviewOnHead: false }
            : CLEAN_REMOTE_INSPECTOR_STATUS,
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);
    h.commitTrees.set(INSP_FIX_HEAD, TREE_INSP_FIX);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    // Step 1: Inspector posts a finding on FIX3_HEAD; gate routes it under inspector_only.
    const tFindings = deliveryTime + 60_000;
    upsertInspectorComment({
      id: "t-insp-hop", prKey: key, fingerprint: "fp-insp-hop",
      path: "src/a.ts", line: 10, title: "Inspector finding", body: "Fix this.", severity: "major",
      round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFindings, updatedAt: tFindings, githubUrl: commentUrl, postedAt: tFindings,
    });
    await observeCleanInspectorReview(h, number, FIX3_HEAD, tFindings, false);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_OLD }, tFindings);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tFindings);
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "did not wait for repair head");

    // Step 2: Author pushes INSP_FIX_HEAD (Inspector-attributed hop); Inspector resolves and marks clean
    // while CI is pending -> gate verifies INSP_FIX_HEAD and pins verifiedBaseSha = BASE_OLD.
    currentRemoteHead = INSP_FIX_HEAD;
    currentRemoteTree = TREE_INSP_FIX;
    currentChecks = "pending";
    const tInspClean = deliveryTime + 130_000;
    upsertInspectorComment({
      id: "t-insp-hop", prKey: key, fingerprint: "fp-insp-hop",
      path: "src/a.ts", line: 10, title: "Inspector finding", body: "Resolved.", severity: "major",
      round: 2, status: "resolved", replies: 1, answeredCommentId: null,
      createdAt: tFindings, updatedAt: tInspClean, githubUrl: commentUrl, postedAt: tFindings,
      firstResolvedAt: tInspClean, openVerifiedUntil: tInspClean, witnessCommentUrl: commentUrl,
    });
    await observeCleanInspectorReview(h, number, INSP_FIX_HEAD, tInspClean);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_OLD }, tInspClean);
    h.registry.inspectionUpdated(key, INSP_FIX_HEAD, "OPEN", tInspClean);
    await waitFor(
      () => WorkflowInspectorGateStateSchema.safeParse(h.store.getRun(runId)?.gateState).data?.postReviewRepair?.verifiedHeadSha === INSP_FIX_HEAD,
      "gate did not verify Inspector-attributed INSP_FIX_HEAD",
    );
    assert.equal(WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState).postReviewRepair?.verifiedBaseSha, BASE_OLD);

    // Step 3: Temporary incomplete thread read (remoteThreads === null) while CI is green must return
    // stale_or_missing_proof, hold for fresh readback, and preserve postReviewRepair + verifiedBaseSha.
    incompleteThreadRead = true;
    currentChecks = "passing";
    const beforeUnverified = h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length;
    const tTruncated = deliveryTime + 150_000;
    updateInspectorPr(key, { observedAt: tTruncated, baseRefName: "main", reviewedBaseSha: BASE_OLD }, tTruncated);
    h.registry.inspectionUpdated(key, INSP_FIX_HEAD, "OPEN", tTruncated);
    await waitFor(
      () => h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length > beforeUnverified,
      "incomplete thread read did not hold for fresh readback",
    );
    const heldRun = h.store.getRun(runId)!;
    assert.equal(heldRun.status, "waiting_for_inspector");
    assert.equal(heldRun.currentPhase, "inspector_awaiting_fresh_observation");
    const heldGate = WorkflowInspectorGateStateSchema.parse(heldRun.gateState);
    assert.equal(heldGate.reviewedContent, undefined);
    assert.equal(heldGate.postReviewRepair?.verifiedHeadSha, INSP_FIX_HEAD);
    assert.equal(heldGate.postReviewRepair?.verifiedBaseSha, BASE_OLD);

    // Step 4: Restore complete thread proof on BASE_OLD -> completes without another Persona round.
    incompleteThreadRead = false;
    const tRestored = deliveryTime + 170_000;
    updateInspectorPr(key, { observedAt: tRestored, baseRefName: "main", reviewedBaseSha: BASE_OLD }, tRestored);
    h.registry.inspectionUpdated(key, INSP_FIX_HEAD, "OPEN", tRestored);
    await waitFor(
      () => h.store.getRun(runId)?.status === "completed",
      "gate did not complete after complete thread proof returned",
    );
    const finalGate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
    assert.equal(finalGate.postReviewRepair?.verifiedHeadSha, INSP_FIX_HEAD);
    assert.equal(finalGate.postReviewRepair?.verifiedBaseSha, BASE_OLD);
    assert.equal(h.store.listAttemptsForRun(runId).filter((a) => a.nodeId === "upstream").length, 1);
  } finally {
    await h.stop();
  }
});

test("earlier pull_request_repair_verified event on the same PR does not leak its base SHA onto a later publication delivery", async () => {
  const { updateInspectorPr } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2462;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  const BASE_EARLIER = "11".repeat(20);
  const BASE_CURRENT = "77".repeat(20);
  let deliveryTime = 0;

  const h = await harness("fallback-base-bound-to-delivery", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key, state: "OPEN", headSha: FIX3_HEAD, headTreeOid: TREE_FIX3,
          headRefName: BRANCH, headRepository: "owner/repo",
          baseRefName: "main", baseSha: BASE_CURRENT, defaultBranch: "main",
          createdAt: baseAt + 6_000, checks: "passing",
        },
        refUpdates: [
          { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
        ]),
        remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    // Seed a historical pull_request_repair_verified event on the SAME PR key from an earlier
    // full-review delivery whose base SHA was BASE_EARLIER.
    h.store.appendEvent(runId, "pull_request_repair_verified", {
      deliveryId: "earlier-review-delivery",
      prKey: key,
      headSha: R21_HEAD,
      baseRefName: "main",
      baseSha: BASE_EARLIER,
    });

    // Publish FIX3_HEAD under the current delivery (without embedded verifiedBaseSha on the
    // expectation) against BASE_CURRENT. The earlier delivery's base SHA must NOT leak onto it.
    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    const tClean = deliveryTime + 50_000;
    await observeCleanInspectorReview(h, number, FIX3_HEAD, tClean);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_CURRENT }, tClean);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tClean);

    await waitFor(
      () => h.store.getRun(runId)?.status === "completed",
      "later publication on BASE_CURRENT was wrongly held against an earlier delivery's base SHA",
    );
    const gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
    assert.equal(gate.postReviewRepair?.verifiedHeadSha, FIX3_HEAD);
    assert.equal(gate.postReviewRepair?.verifiedBaseSha, BASE_CURRENT);
  } finally {
    await h.stop();
  }
});

for (const scenario of ["changed opening", "repair", "review"]) test(scenario === "changed opening"
  ? "unreviewed opening changes survive an unresolved Inspector finding, repair push and clean review"
  : scenario === "repair"
  ? "a test-only push during an Inspector repair round completes on fresh proof after main advances"
  : "a test-only push during Inspector review needs a clean review of the new head and green CI", async (t) => {
  const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { SessionActionCompletedOutputSchema } = await import("../src/shared/protocol.ts");
  setInspectorConfig({ enabled: true });

  const BASE_A = "aa".repeat(20);
  const BASE_B = "bb".repeat(20);
  const checkout = tempDir("unchanged-pub-base-pin-");
  const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
  const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"];
  git("init", "--quiet", "--initial-branch=feature");
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  writeFileSync(join(checkout, "app.ts"), "export const v = 1;\n");
  git("add", "app.ts");
  git(...author, "commit", "--quiet", "-m", "Reviewed commit");
  const reviewedHead = git("rev-parse", "HEAD");
  const reviewedTree = git("rev-parse", "HEAD^{tree}");

  const policyBefore = getWorkflowPolicy();
  setWorkflowPolicy({ repoAllowlist: [...policyBefore.repoAllowlist, checkout] });
  t.after(() => { setWorkflowPolicy(policyBefore); });

  const ghDir = tempDir("unchanged-pub-base-pin-gh-");
  const fakeGh = join(ghDir, "gh");
  const prFile = join(ghDir, "pr.json");
  const changedOpening = scenario === "changed opening";
  const repairRound = scenario !== "review";
  const number = changedOpening ? 3217 : repairRound ? 2463 : 2474;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  writeFileSync(fakeGh, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "pr" && args[1] === "list") {
  process.stdout.write(JSON.stringify([{ url: ${JSON.stringify(url)}, state: "OPEN" }]));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  process.stdout.write(fs.readFileSync(${JSON.stringify(prFile)}, "utf8"));
  process.exit(0);
}
process.exit(1);
`);
  chmodSync(fakeGh, 0o755);
  const previousGh = process.env.MISSION_GH_BIN;
  process.env.MISSION_GH_BIN = fakeGh;
  t.after(() => {
    if (previousGh === undefined) delete process.env.MISSION_GH_BIN;
    else process.env.MISSION_GH_BIN = previousGh;
  });

  let deliveryTime = 0;
  let openingHead = reviewedHead;
  let openingTree = reviewedTree;
  let repairedHead = "";
  let repairedTree = "";
  let checks: "pending" | "passing" = "pending";

  const h = await harness(`unchanged-pub-base-pin-${number}`, {
    checkout,
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    realLedger: true,
    repositoryHeadOid: reviewedHead,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt, currentOnly, initialOnly }) => {
      assert.ok(currentOnly || (changedOpening && initialOnly), "the repair round must reuse the verified opening");
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key, state: "OPEN", headSha: expectedHeadSha, headTreeOid: repairedTree || openingTree,
          headRefName: "feature", headRepository: "owner/repo",
          baseRefName: "main", baseSha: repairedHead ? BASE_B : BASE_A, defaultBranch: "main",
          createdAt: baseAt + 5_000, checks,
        },
        // Earlier push history is no longer needed once this delivery proved its opening.
        refUpdates: initialOnly ? [{ id: 1, ref: REF, before: ZERO_SHA, after: openingHead,
          changedAt: baseAt + 3000, activityType: "branch_creation" }] : [],
        commits: initialOnly ? new Map([[openingHead, { oid: openingHead, treeOid: openingTree, ciFailures: [] }]]) : new Map(),
        remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
      };
    },
  });
  t.after(() => h.stop());

  h.contentTree.oid = reviewedTree;
  const runId = await runToAction(h);
  await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
  deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;
  const attemptId = waitingActionAttemptId(h, runId);

  if (changedOpening) {
    writeFileSync(join(checkout, "app.ts"), "export const v = 2;\n");
    git(...author, "commit", "-qam", "Edit before opening");
    h.head.sha = openingHead = git("rev-parse", "HEAD");
    h.contentTree.oid = openingTree = git("rev-parse", "HEAD^{tree}");
  }
  writeFileSync(prFile, JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          state: "OPEN", headRefOid: openingHead, headRefName: "feature",
          headRepository: { nameWithOwner: "owner/repo" }, isDraft: false,
          title: "Unchanged Reviewed PR", body: "Body",
          createdAt: new Date(deliveryTime + 5_000).toISOString(),
          mergeable: "MERGEABLE", reviewDecision: null,
          baseRefName: "main", baseRefOid: BASE_A, mergeCommit: null, mergedAt: null,
          repository: { defaultBranchRef: { name: "main" } },
          commits: {
            nodes: [{
              commit: {
                oid: openingHead, tree: { oid: openingTree },
                statusCheckRollup: { state: "PENDING", contexts: { pageInfo: { hasNextPage: false }, nodes: [] } },
              },
            }],
          },
          reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          reviews: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
        },
      },
    },
  }));
  h.runActionTurn();
  h.registry.reconcilePrs(new Map(), new Set());
  await h.manager.sweepSessionActions(SETTLED());
  assert.equal(h.manager.retry(runId, { requestId: "adopt-unchanged-base-a", nodeAttemptId: attemptId }, SETTLED()).ok, true);
  await waitFor(
    () => h.store.listEvents(runId).some((e) => e.kind === "inspector_gate_entered"),
    "gate never entered for unchanged head",
  );

  // Pin the original publication independently of the eventual repair.
  const completedAttempt = h.store.getAttempt(attemptId);
  const completedOutput = SessionActionCompletedOutputSchema.parse(completedAttempt?.output);
  assert.equal(completedOutput.expectation?.kind, "pull_request");
  if (completedOutput.expectation?.kind === "pull_request") {
    assert.equal(completedOutput.expectation.verifiedBaseSha, BASE_A);
    if (changedOpening) assert.deepEqual(completedOutput.expectation.openingChanges,
      { reviewedCommitOid: reviewedHead, openingTreeOid: openingTree });
  }

  const postedAt = deliveryTime + 10_000;
  const finding = {
    id: `needs-test-${number}`, prKey: key, fingerprint: "needs-test", path: "app.ts", line: 1,
    title: "Missing test", body: "Cover the return value.", severity: "major" as const, round: 1,
    replies: 0, answeredCommentId: null, createdAt: postedAt, updatedAt: postedAt, postedAt,
    githubUrl: url + "#discussion_r42",
  };
  if (repairRound) {
    upsertInspectorComment({ ...finding, status: "open" });
    await observeCleanInspectorReview(h, number, openingHead, postedAt, false);
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "unresolved finding did not block");
    assert.equal(h.store.getRun(runId)?.currentPhase, "inspector_findings");
    if (changedOpening) {
      const gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
      assert.equal(gate.postReviewRepair?.openingChanges?.reviewedCommitOid, reviewedHead);
      const packet = h.store.listDeliveries(runId).find(d => d.kind === "inspector_feedback");
      assert.match(packet?.payload ?? "", /opening push.*unreviewed by Personas/);
    }
  }

  // Now main advances from BASE_A to BASE_B BEFORE the test-only push arrives,
  // and Inspector reviews the repaired head cleanly against BASE_B with green CI.
  writeFileSync(join(checkout, "app.test.ts"), "import { v } from './app';\nif (v !== 1) throw Error();\n");
  git("add", "app.test.ts");
  git(...author, "commit", "--quiet", "-m", "Add a test");
  repairedHead = git("rev-parse", "HEAD");
  repairedTree = git("rev-parse", "HEAD^{tree}");
  h.head.sha = repairedHead;
  h.contentTree.oid = repairedTree;

  // The publication read and the Inspector observation must see the same repaired head.
  const updated = JSON.parse(readFileSync(prFile, "utf8"));
  const pull = updated.data.repository.pullRequest;
  pull.headRefOid = repairedHead;
  pull.baseRefOid = BASE_B;
  pull.commits.nodes[0].commit.oid = repairedHead;
  pull.commits.nodes[0].commit.tree.oid = repairedTree;
  writeFileSync(prFile, JSON.stringify(updated));
  const tRepaired = deliveryTime + 50_000;
  if (repairRound) {
    upsertInspectorComment({ ...finding, status: "resolved", updatedAt: tRepaired });
  } else {
    // The push is visible but the only clean review belongs to the previous head.
    updateInspectorPr(key, {
      observedHeadSha: repairedHead, observedAt: tRepaired - 1, observedState: "OPEN",
      headSha: reviewedHead, reviewComplete: true, cleanReviewHeadSha: reviewedHead, reviewedBaseSha: BASE_A,
    }, tRepaired - 1);
    h.registry.inspectionUpdated(key, repairedHead, "OPEN", tRepaired - 1);
    await waitFor(() => h.store.latestSubmission(runId)?.prHeadSha === repairedHead, "the new head was not picked up");
    await h.settle();
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");
  }
  await observeCleanInspectorReview(h, number, repairedHead, tRepaired);
  updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_B }, tRepaired);
  h.registry.inspectionUpdated(key, repairedHead, "OPEN", tRepaired);
  await waitFor(() => h.store.listEvents(runId).some(event => event.kind === "pull_request_readback_unverified"
    && JSON.stringify(event.payload).includes("still pending")), "the current head must wait for CI");
  assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");
  checks = "passing";
  await observeCleanInspectorReview(h, number, repairedHead, tRepaired + 1);
  await waitFor(() => h.store.getRun(runId)?.status === "completed", "Inspector did not clear the test-only change");
  const gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
  assert.equal(gate.postReviewRepair?.initialPushHeadSha, openingHead);
  if (changedOpening) assert.deepEqual(gate.postReviewRepair?.openingChanges,
    { reviewedCommitOid: reviewedHead, openingTreeOid: openingTree });
  assert.equal(gate.postReviewRepair?.verifiedHeadSha, repairedHead);
  assert.equal(gate.postReviewRepair?.verifiedBaseSha, BASE_B);
});

test("unchanged-head findings wait reconciles human-resolved GitHub threads individually and completes once remaining threads resolve and Live clean review arrives", async () => {
  const { loadInspectorComments, updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { recordObservedThreadResolutions } = await import("../src/server/inspector/worker.ts");
  setInspectorConfig({ enabled: true });

  const number = 2464;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  const commentUrl1 = `${url}#discussion_r24641`;
  const commentUrl2 = `${url}#discussion_r24642`;
  const BASE_SHA = "99".repeat(20);
  let deliveryTime = 0;
  let thread1Resolved = false;
  let thread2Resolved = false;

  const h = await harness("unchanged-head-human-resolved-reconcile", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      const openThreadCount = Number(!thread1Resolved) + Number(!thread2Resolved);
      return {
        observedAt: Date.now(),
        pr: {
          key, state: "OPEN", headSha: expectedHeadSha, headTreeOid: TREE_R22,
          headRefName: BRANCH, headRepository: "owner/repo",
          baseRefName: "main", baseSha: BASE_SHA, defaultBranch: "main",
          createdAt: baseAt + 5_000, checks: "passing",
        },
        refUpdates: [],
        commits: new Map([[A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [] }]]),
        remoteThreads: [
          {
            threadId: "thread-h1", headSha: A96_HEAD, fingerprint: "fp-h1",
            rootCommentUrl: commentUrl1, isResolved: thread1Resolved, postedAt: baseAt + 30_000,
          },
          {
            threadId: "thread-h2", headSha: A96_HEAD, fingerprint: "fp-h2",
            rootCommentUrl: commentUrl2, isResolved: thread2Resolved, postedAt: baseAt + 30_000,
          },
        ] satisfies PostReviewRepairRemoteThread[],
        remoteInspectorStatus: {
          threadsVerified: true,
          openThreadCount,
          cleanReviewOnHead: openThreadCount === 0,
        },
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    // Publish the ORIGINAL unchanged reviewed head A96_HEAD (so gate has NO postReviewRepair record).
    h.head.sha = A96_HEAD;
    h.contentTree.oid = TREE_R22;
    h.runActionTurn();
    h.adoptPr({ atHead: A96_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");
    assert.equal(WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState).postReviewRepair, undefined);

    // Inspector posts TWO findings on unchanged A96_HEAD -> gate enters waiting_for_new_head.
    const tFindings = deliveryTime + 30_000;
    upsertInspectorComment({
      id: "t-h1", prKey: key, fingerprint: "fp-h1",
      path: "src/a.ts", line: 10, title: "First finding", body: "Check A.", severity: "major",
      round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFindings, updatedAt: tFindings, githubUrl: commentUrl1, postedAt: tFindings,
    });
    upsertInspectorComment({
      id: "t-h2", prKey: key, fingerprint: "fp-h2",
      path: "src/b.ts", line: 20, title: "Second finding", body: "Check B.", severity: "major",
      round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFindings, updatedAt: tFindings, githubUrl: commentUrl2, postedAt: tFindings,
    });
    await observeCleanInspectorReview(h, number, A96_HEAD, tFindings, false);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_SHA }, tFindings);
    h.registry.inspectionUpdated(key, A96_HEAD, "OPEN", tFindings);
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "did not enter waiting_for_new_head");

    // Step 1: Human resolves ONLY thread 1 on GitHub (no push). Worker records firstResolvedAt on
    // fp-h1 while leaving status open. Gate reconciles fp-h1 individually and keeps fp-h2 open.
    thread1Resolved = true;
    const tPartial = deliveryTime + 50_000;
    const rows1 = new Map(loadInspectorComments(key).map((c) => [c.fingerprint, c]));
    recordObservedThreadResolutions(rows1, [{
      id: "thread-h1", isResolved: true, path: "src/a.ts",
      comments: [{
        id: "c-h1", url: commentUrl1, databaseId: 24641,
        body: `${formatMarker({ id: "t-h1", fingerprint: "fp-h1", round: 1 })}\nCheck A.`,
        author: "Jordan7265", createdAt: new Date(tFindings).toISOString(),
      }],
    }], "Jordan7265", tPartial);
    updateInspectorPr(key, { observedAt: tPartial, baseRefName: "main", reviewedBaseSha: BASE_SHA }, tPartial);
    h.registry.inspectionUpdated(key, A96_HEAD, "OPEN", tPartial);
    await waitFor(
      () => loadInspectorComments(key).find((c) => c.fingerprint === "fp-h1")?.status === "resolved",
      "human-resolved fp-h1 was not reconciled individually on unchanged head",
    );
    assert.equal(loadInspectorComments(key).find((c) => c.fingerprint === "fp-h2")?.status, "open");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_new_head");

    // Step 2: Human resolves thread 2 too, WITHOUT Live clean review yet. Gate reconciles fp-h2
    // to resolved, but retains the Live clean-review requirement and does not complete yet.
    thread2Resolved = true;
    const tAllResolvedNoClean = deliveryTime + 60_000;
    const rows2 = new Map(loadInspectorComments(key).map((c) => [c.fingerprint, c]));
    recordObservedThreadResolutions(rows2, [{
      id: "thread-h2", isResolved: true, path: "src/b.ts",
      comments: [{
        id: "c-h2", url: commentUrl2, databaseId: 24642,
        body: `${formatMarker({ id: "t-h2", fingerprint: "fp-h2", round: 1 })}\nCheck B.`,
        author: "Jordan7265", createdAt: new Date(tFindings).toISOString(),
      }],
    }], "Jordan7265", tAllResolvedNoClean);
    updateInspectorPr(key, { observedAt: tAllResolvedNoClean, cleanReviewHeadSha: null, baseRefName: "main", reviewedBaseSha: BASE_SHA }, tAllResolvedNoClean);
    h.registry.inspectionUpdated(key, A96_HEAD, "OPEN", tAllResolvedNoClean);
    await waitFor(
      () => loadInspectorComments(key).find((c) => c.fingerprint === "fp-h2")?.status === "resolved",
      "human-resolved fp-h2 was not reconciled on unchanged head",
    );
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_new_head");

    // Step 3: Live clean review arrives on unchanged A96_HEAD -> gate completes with no push or extra Persona round.
    const tClean = deliveryTime + 70_000;
    await observeCleanInspectorReview(h, number, A96_HEAD, tClean, true);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_SHA }, tClean);
    h.registry.inspectionUpdated(key, A96_HEAD, "OPEN", tClean);
    await waitFor(
      () => h.store.getRun(runId)?.status === "completed",
      "unchanged-head findings wait did not complete after human-resolved threads + Live clean review",
    );
    assert.equal(h.store.getRun(runId)?.currentPhase, "complete");
    assert.equal(h.store.listAttemptsForRun(runId).filter((a) => a.nodeId === "upstream").length, 1);
  } finally {
    await h.stop();
  }
});

test("a moving base during adoption or readback keeps the verified publication and waits for fresh Inspector proof", async () => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { getInspectorPr, updateInspectorPr } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const BASE_A = "aa".repeat(20);
  const BASE_B = "bb".repeat(20);

  for (const mode of ["adoption", "readback-retry", "receipt"] as const) {
    const policyBefore = getWorkflowPolicy();
    const previousGh = process.env.MISSION_GH_BIN;
    try {
      if (mode !== "adoption") {
        assert.ok(applyFeatureFlagIntent({ kind: "flag", id: "pull-request-writing", enabled: true }));
      }
      const checkout = tempDir(`moved-head-base-drift-${mode}-`);
      const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
      const author = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.com"];
      git("init", "--quiet", "--initial-branch=feature");
      git("remote", "add", "origin", "https://github.com/owner/repo.git");
      writeFileSync(join(checkout, "app.ts"), "export const v = 1;\n");
      git("add", "app.ts");
      git(...author, "commit", "--quiet", "-m", "Reviewed commit");
      const reviewedHead = git("rev-parse", "HEAD");
      const reviewedTree = git("rev-parse", "HEAD^{tree}");

      setWorkflowPolicy({ repoAllowlist: [...policyBefore.repoAllowlist, checkout] });

      const ghDir = tempDir(`moved-head-base-drift-gh-${mode}-`);
      const fakeGh = join(ghDir, "gh");
      const prFile = join(ghDir, "pr.json");

      const number = mode === "adoption" ? 2465 : mode === "readback-retry" ? 2466 : 2467;
      const key = `owner/repo#${number}`;
      const url = `https://github.com/owner/repo/pull/${number}`;
      writeFileSync(fakeGh, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "pr" && args[1] === "list") {
  process.stdout.write(JSON.stringify([{ url: ${JSON.stringify(url)}, state: "OPEN" }]));
  process.exit(0);
}
if (args[0] === "api" && args[1] === "graphql") {
  process.stdout.write(fs.readFileSync(${JSON.stringify(prFile)}, "utf8"));
  process.exit(0);
}
process.exit(1);
`);
      chmodSync(fakeGh, 0o755);
      process.env.MISSION_GH_BIN = fakeGh;

      let deliveryTime = 0;
      let repairedHead = "";
      let repairedTree = "";
      let openingReads = 0;
      let staleBase = true;
      const candidate = { title: "fix(workflow): hold on base commit drift", body: "## Summary\n\nChecks base commit consistency." };

      const h = await harness(`moved-head-base-drift-${mode}`, {
      checkout,
      pullRequest: true,
      inspector: true,
      inspectorFindingsPolicy: "inspector_only",
      realLedger: true,
      repositoryHeadOid: reviewedHead,
      readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt, initialOnly }) => {
        if (initialOnly) openingReads++;
        const baseAt = deliveryTime || actionDeliveredAt;
        // For an existing PR the opening predates delivery. Replaying the history
        // would misidentify the later fix as the publication for this delivery.
        const openedAt = baseAt + (mode === "receipt" ? -60_000 : 5_000);
        return {
          observedAt: Date.now(),
          baseShaChangedDuringRead: !initialOnly && staleBase,
          pr: {
            key, state: "OPEN", headSha: expectedHeadSha, headTreeOid: repairedTree,
            headRefName: "feature", headRepository: "owner/repo",
            baseRefName: "main", baseSha: BASE_B, defaultBranch: "main",
            createdAt: openedAt, checks: "passing",
          },
          refUpdates: [
            { id: 2, ref: "refs/heads/feature", before: reviewedHead, after: repairedHead, changedAt: baseAt + 25_000, activityType: "push" },
            { id: 1, ref: "refs/heads/feature", before: ZERO_SHA, after: reviewedHead, changedAt: openedAt - 1_000, activityType: "branch_creation" },
          ],
          commits: new Map([
            [reviewedHead, { oid: reviewedHead, treeOid: reviewedTree, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 15_000, branchName: "feature", repository: "owner/repo", pullRequestNumbers: [number] }] }],
            [repairedHead, { oid: repairedHead, treeOid: repairedTree, ciFailures: [] }],
          ]),
          remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
        };
      },
      });
      try {
      h.contentTree.oid = reviewedTree;
    if (mode !== "adoption") {
      const session = h.registry.getSession(h.sessionId)!;
      const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: session.id });
      assert.ok(bound.ok);
    }

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;
    const attemptId = waitingActionAttemptId(h, runId);

    writeFileSync(join(checkout, "app.ts"), "export const v = 2;\n");
    git("add", "app.ts");
    git(...author, "commit", "--quiet", "-m", "CI repair commit");
    repairedHead = git("rev-parse", "HEAD");
    repairedTree = git("rev-parse", "HEAD^{tree}");
    h.head.sha = repairedHead;
    h.contentTree.oid = repairedTree;

    // Publication snapshot / draft readback observes BASE_A on the same PR, head, and baseRefName "main".
    const makePrPayload = (baseSha: string) => JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            state: "OPEN", headRefOid: repairedHead, headRefName: "feature",
            headRepository: { nameWithOwner: "owner/repo" }, isDraft: false,
            title: candidate.title, body: candidate.body,
            createdAt: new Date(deliveryTime + (mode === "receipt" ? -60_000 : 5_000)).toISOString(),
            mergeable: "MERGEABLE", reviewDecision: null,
            baseRefName: "main", baseRefOid: baseSha, mergeCommit: null, mergedAt: null,
            repository: { defaultBranchRef: { name: "main" } },
            commits: {
              nodes: [{
                commit: {
                  oid: repairedHead, tree: { oid: repairedTree },
                  statusCheckRollup: { state: "SUCCESS", contexts: { pageInfo: { hasNextPage: false }, nodes: [] } },
                },
              }],
            },
            reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            reviews: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
            comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
          },
        },
      },
    });
    writeFileSync(prFile, makePrPayload(BASE_A));

    if (mode === "adoption") {
      h.runActionTurn();
      h.registry.reconcilePrs(new Map(), new Set());
      await h.manager.sweepSessionActions(SETTLED());
      assert.equal(h.manager.retry(runId, { requestId: "adopt-base-drift", nodeAttemptId: attemptId }, SETTLED()).ok, true);
    } else {
      await observeCleanInspectorReview(h, number, reviewedHead, deliveryTime, false);
      if (mode === "receipt") {
        const delivery = h.store.listDeliveries(runId).find(d => d.nodeAttemptId === attemptId)!;
        h.manager.pullRequestWriting.recordAdoption(runId, delivery.id, key, BASE_A, reviewedHead);
        updateInspectorPr(key, { observedHeadSha: repairedHead, baseRefName: "main" }, deliveryTime);
        writeFileSync(prFile, makePrPayload(BASE_B));
      }
      h.runActionTurn();
      await h.manager.sweepSessionActions(SETTLED());
    }
    await waitFor(() => h.store.listEvents(runId).some(e => e.kind === "inspector_gate_entered"), "publication failed on moving main");
    assert.ok(getInspectorPr(key));
    assert.equal(openingReads, mode === "receipt" ? 0 : 1);
    const action = SessionActionCompletedOutputSchema.parse(h.store.getAttempt(attemptId)?.output);
    assert.ok(action.expectation?.kind === "pull_request");
    assert.equal(action.expectation.expectedHeadOid, reviewedHead);
    assert.equal(action.expectation.unreviewedHeadOid, repairedHead);
    assert.equal(action.expectation.verifiedBaseSha, mode === "receipt" ? BASE_A : BASE_B);

    writeFileSync(prFile, makePrPayload(BASE_B));
    const at = deliveryTime + 60_000;
    await observeCleanInspectorReview(h, number, repairedHead, at);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_B }, at);
    h.registry.inspectionUpdated(key, repairedHead, "OPEN", at);
    await waitFor(() => h.store.listEvents(runId).some(e => e.kind === "pull_request_readback_unverified"),
      "a base that moved mid-read was accepted without fresh proof");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");
    staleBase = false;
    await observeCleanInspectorReview(h, number, repairedHead, at + 1);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "fresh review against main did not clear the run");
    const gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
    assert.equal(gate.postReviewRepair?.verifiedBaseSha, BASE_B);
    assert.equal(gate.postReviewRepair?.verifiedHeadSha, repairedHead);
      } finally {
        await h.stop();
      }
    } finally {
      if (previousGh === undefined) delete process.env.MISSION_GH_BIN;
      else process.env.MISSION_GH_BIN = previousGh;
      setWorkflowPolicy(policyBefore);
      if (mode !== "adoption") {
        applyFeatureFlagIntent({ kind: "flag", id: "pull-request-writing", enabled: false });
      }
    }
  }
});

test("post-push inspector_gate_clean event cannot manufacture positive Inspector attribution when no posting witness exists", async () => {
  const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  setInspectorConfig({ enabled: true });

  const number = 2468;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  const BASE_SHA = "99".repeat(20);
  const commentUrl = `${url}#discussion_r24681`;
  let deliveryTime = 0;

  const h = await harness("clean-event-not-positive-witness", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key, state: "OPEN", headSha: expectedHeadSha, headTreeOid: TREE_EXTRA,
          headRefName: BRANCH, headRepository: "owner/repo",
          baseRefName: "main", baseSha: BASE_SHA, defaultBranch: "main",
          createdAt: baseAt + 5_000, checks: "passing",
        },
        refUpdates: [
          { id: 3, ref: REF, before: FIX3_HEAD, after: EXTRA_EDIT_HEAD, changedAt: baseAt + 60_000, activityType: "push" },
          { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 4_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
          [EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] }],
        ]),
        remoteInspectorTriggers: [{
          headSha: FIX3_HEAD,
          fingerprint: "fp-no-witness",
          threadId: "thread-no-witness",
          commentId: "comment-no-witness",
          commentUrl,
          postedAt: baseAt + 40_000,
          openUntil: null,
          resolvedAt: null,
        }],
        remoteThreads: [{
          threadId: "thread-no-witness",
          headSha: FIX3_HEAD,
          fingerprint: "fp-no-witness",
          rootCommentId: "comment-no-witness",
          rootCommentUrl: commentUrl,
          isResolved: true,
          postedAt: baseAt + 40_000,
        }],
        remoteInspectorStatus: CLEAN_REMOTE_INSPECTOR_STATUS,
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    // Publish EXTRA_EDIT_HEAD after A96 -> FIX3 (CI repair) -> EXTRA_EDIT (no CI failure).
    h.head.sha = EXTRA_EDIT_HEAD;
    h.contentTree.oid = TREE_EXTRA;
    h.runActionTurn();
    h.adoptPr({ atHead: EXTRA_EDIT_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "did not enter Inspector gate");

    // Store a locally-closed posted finding on FIX3_HEAD with NO firstResolvedAt and NO
    // openVerifiedUntil (no posting-specific witness), and record a workflow inspector_gate_clean
    // event on FIX3_HEAD AFTER EXTRA_EDIT_HEAD was pushed.
    const tFinding = deliveryTime + 40_000;
    const tCleanAfterPush = deliveryTime + 70_000;
    upsertInspectorComment({
      id: "comment-no-witness",
      prKey: key,
      round: 1,
      fingerprint: "fp-no-witness",
      path: "src/a.ts",
      line: 10,
      title: "Fix this finding",
      severity: "major",
      body: "Fix this.",
      status: "resolved",
      replies: 0,
      answeredCommentId: null,
      githubUrl: commentUrl,
      postedAt: tFinding,
      createdAt: tFinding,
      updatedAt: tFinding,
      firstResolvedAt: null,
      openVerifiedUntil: null,
      witnessCommentUrl: commentUrl,
    });
    h.store.appendEvent(runId, "inspector_gate_clean", {
      prKey: key,
      targetHeadSha: FIX3_HEAD,
    }, tCleanAfterPush);

    // Clean review arrives on EXTRA_EDIT_HEAD -> the post-push inspector_gate_clean event on
    // FIX3_HEAD must NOT manufacture a positive resolvedAt witness, so the gate must stay held.
    await observeCleanInspectorReview(h, number, EXTRA_EDIT_HEAD, deliveryTime + 80_000, true);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_SHA }, deliveryTime + 80_000);
    h.registry.inspectionUpdated(key, EXTRA_EDIT_HEAD, "OPEN", deliveryTime + 80_000);
    await waitFor(
      () => {
        const raw = h.store.getRun(runId)?.gateState;
        return raw != null && WorkflowInspectorGateStateSchema.parse(raw).waitReason === "reviewed_tree_changed";
      },
      "post-push inspector_gate_clean event should not attribute EXTRA_EDIT_HEAD without a posting witness",
    );
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_session");

    // Now record an observed post-push open witness on the exact posting (e.g. Inspector observed
    // the thread open at tCleanAfterPush >= pushCeil before resolving it) -> the gate attributes
    // the repair and completes cleanly without another Persona round.
    upsertInspectorComment({
      id: "comment-no-witness",
      prKey: key,
      round: 1,
      fingerprint: "fp-no-witness",
      path: "src/a.ts",
      line: 10,
      title: "Fix this finding",
      severity: "major",
      body: "Fix this.",
      status: "resolved",
      replies: 0,
      answeredCommentId: null,
      githubUrl: commentUrl,
      postedAt: tFinding,
      createdAt: tFinding,
      updatedAt: tCleanAfterPush,
      firstResolvedAt: tCleanAfterPush,
      openVerifiedUntil: tCleanAfterPush,
      witnessCommentUrl: commentUrl,
    });
    await observeCleanInspectorReview(h, number, EXTRA_EDIT_HEAD, deliveryTime + 90_000, true);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_SHA }, deliveryTime + 90_000);
    h.registry.inspectionUpdated(key, EXTRA_EDIT_HEAD, "OPEN", deliveryTime + 90_000);
    await waitFor(
      () => h.store.getRun(runId)?.status === "completed",
      "observed post-push open witness on exact posting should attribute the repair and complete",
    );
    assert.equal(h.store.getRun(runId)?.currentPhase, "complete");
  } finally {
    await h.stop();
  }
});

test("thread resolved before an unexplained push and first observed afterward is reconciled as resolved while the push remains held", async () => {
  const { loadInspectorComments, updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { recordObservedThreadResolutions } = await import("../src/server/inspector/worker.ts");
  setInspectorConfig({ enabled: true });

  const number = 2469;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  const commentUrl = `${url}#discussion_r24691`;
  const BASE_SHA = "99".repeat(20);
  let deliveryTime = 0;
  let extraPushed = false;

  const h = await harness("resolved-before-push-observed-afterward", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ expectedHeadSha, actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      return {
        observedAt: Date.now(),
        pr: {
          key,
          state: "OPEN",
          headSha: expectedHeadSha,
          headTreeOid: extraPushed ? TREE_EXTRA : TREE_FIX3,
          headRefName: BRANCH,
          headRepository: "owner/repo",
          baseRefName: "main",
          baseSha: BASE_SHA,
          defaultBranch: "main",
          createdAt: baseAt + 6_000,
          checks: "passing",
        },
        refUpdates: [
          ...(extraPushed
            ? [{ id: 3, ref: REF, before: FIX3_HEAD, after: EXTRA_EDIT_HEAD, changedAt: baseAt + 120_000, activityType: "push" }]
            : []),
          { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
          { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
        ],
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          // No CI failure on FIX3_HEAD: only the finding could explain EXTRA_EDIT_HEAD.
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
          [EXTRA_EDIT_HEAD, { oid: EXTRA_EDIT_HEAD, treeOid: TREE_EXTRA, ciFailures: [] }],
        ]),
        remoteInspectorTriggers: [{
          headSha: FIX3_HEAD,
          fingerprint: "fp-prepush-resolved",
          threadId: "thread-prepush-resolved",
          commentId: "comment-prepush-resolved",
          commentUrl,
          postedAt: baseAt + 60_000,
          openUntil: null,
          resolvedAt: null,
        }],
        remoteThreads: [{
          threadId: "thread-prepush-resolved",
          headSha: FIX3_HEAD,
          fingerprint: "fp-prepush-resolved",
          rootCommentId: "comment-prepush-resolved",
          rootCommentUrl: commentUrl,
          isResolved: extraPushed,
          postedAt: baseAt + 60_000,
        }],
        remoteInspectorStatus: {
          threadsVerified: true,
          openThreadCount: extraPushed ? 0 : 1,
          cleanReviewOnHead: extraPushed,
        },
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);
    h.commitTrees.set(EXTRA_EDIT_HEAD, TREE_EXTRA);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    // Inspector posts finding on FIX3_HEAD at +60s -> waiting_for_new_head.
    const tFinding = deliveryTime + 60_000;
    upsertInspectorComment({
      id: "t-prepush-res", prKey: key, fingerprint: "fp-prepush-resolved",
      path: "src/a.ts", line: 10, title: "Fix this bug", body: "Needs repair.", severity: "major",
      round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFinding, updatedAt: tFinding, githubUrl: commentUrl, postedAt: tFinding,
    });
    await observeCleanInspectorReview(h, number, FIX3_HEAD, tFinding, false);
    updateInspectorPr(key, { baseRefName: "main", reviewedBaseSha: BASE_SHA }, tFinding);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tFinding);
    await waitFor(() => h.store.getRun(runId)?.status === "waiting_for_new_head", "did not enter waiting_for_new_head");

    // Human resolves thread on GitHub BEFORE the unexplained push at +120s, and Inspector first
    // observes it resolved on a later poll at +130s (no post-push open witness is recorded).
    extraPushed = true;
    const tObservedAfterPush = deliveryTime + 130_000;
    const rows = new Map(loadInspectorComments(key).map((c) => [c.fingerprint, c]));
    recordObservedThreadResolutions(rows, [{
      id: "thread-prepush-resolved",
      isResolved: true,
      path: "src/a.ts",
      comments: [{
        id: "comment-prepush-resolved",
        url: commentUrl,
        databaseId: 24691,
        body: `${formatMarker({ id: "t-prepush-res", fingerprint: "fp-prepush-resolved", round: 1 })}\nNeeds repair.`,
        author: "Jordan7265",
        createdAt: new Date(tFinding).toISOString(),
      }],
    }], "Jordan7265", tObservedAfterPush);
    const observed = loadInspectorComments(key)[0]!;
    assert.equal(observed.firstResolvedAt, tObservedAfterPush);
    assert.equal(observed.openVerifiedUntil, null);
    assert.equal(observed.status, "open");

    const findingsEventsBefore = h.store.listEvents(runId).filter((e) => e.kind === "inspector_findings").length;
    await observeCleanInspectorReview(h, number, EXTRA_EDIT_HEAD, tObservedAfterPush, true);
    updateInspectorPr(key, { round: 2, baseRefName: "main", reviewedBaseSha: BASE_SHA }, tObservedAfterPush);
    h.registry.inspectionUpdated(key, EXTRA_EDIT_HEAD, "OPEN", tObservedAfterPush);

    // The gate must reconcile the human-resolved finding to status="resolved" (and NOT deliver it
    // as an open finding), while keeping the unexplained push held as reviewed_tree_changed.
    await waitFor(
      () => {
        const raw = h.store.getRun(runId)?.gateState;
        return raw != null
          && WorkflowInspectorGateStateSchema.parse(raw).waitReason === "reviewed_tree_changed"
          && loadInspectorComments(key)[0]?.status === "resolved";
      },
      "gate did not both reconcile human-resolved finding and hold the unexplained push",
    );
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_session");
    assert.equal(WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState).postReviewRepair, undefined);
    assert.equal(
      h.store.listEvents(runId).filter((e) => e.kind === "inspector_findings").length,
      findingsEventsBefore,
      "human-resolved finding must not be re-delivered as open",
    );
  } finally {
    await h.stop();
  }
});

test("worker-to-gate regression: Inspector repair push polled before worker open-thread observation holds pending attribution, keeps findings actionable, and completes after observation and clean review", async () => {
  const { adoptInspectorPr, loadInspectorComments, updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
  const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { recordObservedThreadResolutions } = await import("../src/server/inspector/worker.ts");
  setInspectorConfig({ enabled: true });

  const number = 2470;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  const commentUrl1 = `${url}#discussion_r24701`;
  const commentUrl2 = `${url}#discussion_r24702`;
  const BASE_SHA = "88".repeat(20);
  let deliveryTime = 0;
  let currentRemoteHead = FIX3_HEAD;
  let currentRemoteTree = TREE_FIX3;
  let currentChecks: "passing" | "pending" = "passing";
  let thread1Resolved = false;
  let thread2Resolved = false;
  let cleanReviewOnHead = false;

  const h = await harness("worker-to-gate-pending-open-observation", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    resumptionPolicy: "auto",
    probeEvidence: true,
    repositoryHeadOid: A96_HEAD,
    readPostReviewRepairEvidence: async ({ actionDeliveredAt }) => {
      const baseAt = deliveryTime || actionDeliveredAt;
      const updates: PostReviewRepairPushUpdate[] = [
        { id: 2, ref: REF, before: A96_HEAD, after: FIX3_HEAD, changedAt: baseAt + 30_000, activityType: "push" },
        { id: 1, ref: REF, before: ZERO_SHA, after: A96_HEAD, changedAt: baseAt + 5_000, activityType: "branch_creation" },
      ];
      if (currentRemoteHead === INSP_FIX_HEAD) {
        updates.unshift({
          id: 3, ref: REF, before: FIX3_HEAD, after: INSP_FIX_HEAD, changedAt: baseAt + 90_000, activityType: "push",
        });
      }
      const openThreadCount = (thread1Resolved ? 0 : 1) + (thread2Resolved ? 0 : 1);
      return {
        observedAt: Date.now(),
        pr: {
          key, state: "OPEN", headSha: currentRemoteHead, headTreeOid: currentRemoteTree,
          headRefName: BRANCH, headRepository: "owner/repo",
          baseRefName: "main", baseSha: BASE_SHA, defaultBranch: "main",
          createdAt: baseAt + 6_000, checks: currentChecks,
        },
        refUpdates: updates,
        commits: new Map([
          [A96_HEAD, { oid: A96_HEAD, treeOid: TREE_R22, ciFailures: [{ startedAt: baseAt + 10_000, completedAt: baseAt + 20_000, branchName: BRANCH, repository: "owner/repo", pullRequestNumbers: [number] }] }],
          [FIX3_HEAD, { oid: FIX3_HEAD, treeOid: TREE_FIX3, ciFailures: [] }],
          [INSP_FIX_HEAD, { oid: INSP_FIX_HEAD, treeOid: TREE_INSP_FIX, ciFailures: [] }],
        ]),
        remoteInspectorTriggers: [
          {
            headSha: FIX3_HEAD, fingerprint: "fp-race-1", threadId: "thread-race-1", commentUrl: commentUrl1,
            postedAt: baseAt + 60_000, openUntil: null, resolvedAt: null,
          },
          {
            headSha: FIX3_HEAD, fingerprint: "fp-race-2", threadId: "thread-race-2", commentUrl: commentUrl2,
            postedAt: baseAt + 60_000, openUntil: null, resolvedAt: null,
          },
        ],
        remoteThreads: [
          {
            threadId: "thread-race-1", headSha: FIX3_HEAD, fingerprint: "fp-race-1",
            rootCommentUrl: commentUrl1, isResolved: thread1Resolved, postedAt: baseAt + 60_000,
          },
          {
            threadId: "thread-race-2", headSha: FIX3_HEAD, fingerprint: "fp-race-2",
            rootCommentUrl: commentUrl2, isResolved: thread2Resolved, postedAt: baseAt + 60_000,
          },
        ] satisfies PostReviewRepairRemoteThread[],
        remoteInspectorStatus: { threadsVerified: true, openThreadCount, cleanReviewOnHead },
      };
    },
  });

  try {
    h.contentTree.oid = TREE_R22;
    h.commitTrees.set(A96_HEAD, TREE_R22);
    h.commitTrees.set(FIX3_HEAD, TREE_FIX3);
    h.commitTrees.set(INSP_FIX_HEAD, TREE_INSP_FIX);

    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action");
    deliveryTime = h.store.listDeliveries(runId).find((d) => d.state === "delivered")!.deliveredAt!;

    // Step 1: Publish attributable CI repair head FIX3_HEAD and verify postReviewRepair provenance.
    h.head.sha = FIX3_HEAD;
    h.contentTree.oid = TREE_FIX3;
    h.runActionTurn();
    h.adoptPr({ atHead: FIX3_HEAD, key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.gateState != null, "gate never entered");

    const tFindings = deliveryTime + 60_000;
    upsertInspectorComment({
      id: "t-race-1", prKey: key, fingerprint: "fp-race-1",
      path: "src/a.ts", line: 10, title: "First finding on FIX3", body: "Fix first.", severity: "major",
      round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFindings, updatedAt: tFindings, githubUrl: commentUrl1, postedAt: tFindings,
    });
    upsertInspectorComment({
      id: "t-race-2", prKey: key, fingerprint: "fp-race-2",
      path: "src/b.ts", line: 20, title: "Second finding on FIX3", body: "Fix second.", severity: "major",
      round: 1, status: "open", replies: 0, answeredCommentId: null,
      createdAt: tFindings, updatedAt: tFindings, githubUrl: commentUrl2, postedAt: tFindings,
    });
    adoptInspectorPr({
      key, url, owner: "owner", repo: "repo", number,
      repoRoot: h.repository.root, cwd: h.repository.root, sessionId: h.sessionId, source: "hook", state: "open",
      headSha: null, reviewPosture: "live", round: 0, lastReviewedAt: null, lastError: null,
      failCount: 0, lastFailKind: null, nextAttemptAt: null, lastAttemptSha: null,
      mergedAt: null, mergeBlock: null, observedHeadSha: FIX3_HEAD, observedState: "OPEN", observedAt: tFindings,
      headRefName: BRANCH, baseRefName: "main", title: "Publish", adoptedAt: tFindings, updatedAt: tFindings,
    });
    updateInspectorPr(key, { reviewedBaseSha: BASE_SHA }, tFindings);
    h.registry.inspectionUpdated(key, FIX3_HEAD, "OPEN", tFindings);
    await waitFor(
      () => WorkflowInspectorGateStateSchema.safeParse(h.store.getRun(runId)?.gateState).data?.postReviewRepair?.verifiedHeadSha === FIX3_HEAD,
      "initial CI repair head FIX3_HEAD was not verified",
    );
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_inspector");

    // Step 2: Author pushes INSP_FIX_HEAD at +90s, and the gate evaluates INSP_FIX_HEAD BEFORE
    // the Inspector worker has recorded openVerifiedUntil for the open threads on FIX3_HEAD.
    // The gate must hold pending attribution (awaiting_fresh_observation) while preserving
    // postReviewRepair and verifiedBaseSha, rather than collapsing into reviewed_tree_changed.
    currentRemoteHead = INSP_FIX_HEAD;
    currentRemoteTree = TREE_INSP_FIX;
    currentChecks = "pending";
    const tGatePollsFirst = deliveryTime + 95_000;
    const beforeUnverifiedEvents = h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length;
    updateInspectorPr(key, {
      observedHeadSha: INSP_FIX_HEAD, observedState: "OPEN", observedAt: tGatePollsFirst,
      baseRefName: "main", reviewedBaseSha: BASE_SHA,
    }, tGatePollsFirst);
    h.registry.inspectionUpdated(key, INSP_FIX_HEAD, "OPEN", tGatePollsFirst);
    await waitFor(
      () => h.store.listEvents(runId).filter((e) => e.kind === "pull_request_readback_unverified").length > beforeUnverifiedEvents,
      "gate did not hold pending worker open-thread observation",
    );
    const pendingRun = h.store.getRun(runId)!;
    assert.equal(pendingRun.status, "waiting_for_inspector");
    assert.equal(pendingRun.currentPhase, "inspector_awaiting_fresh_observation");
    const pendingGate = WorkflowInspectorGateStateSchema.parse(pendingRun.gateState);
    assert.equal(pendingGate.waitReason, "review_pending");
    assert.equal(pendingGate.reviewedContent, undefined, "pending open-thread observation must not enter reviewed_tree_changed");
    assert.equal(pendingGate.postReviewRepair?.verifiedHeadSha, FIX3_HEAD);
    assert.equal(pendingGate.postReviewRepair?.verifiedBaseSha, BASE_SHA);

    // Step 3: Inspector worker polls GitHub via recordObservedThreadResolutions, recording
    // openVerifiedUntil >= pushCeil for both open threads. Then Inspector reviews INSP_FIX_HEAD,
    // resolving thread 1 while leaving thread 2 open and actionable.
    const tWorkerPoll = deliveryTime + 100_000;
    const rowsForOpenPoll = new Map(loadInspectorComments(key).map((c) => [c.fingerprint, c]));
    recordObservedThreadResolutions(rowsForOpenPoll, [
      {
        id: "thread-race-1",
        isResolved: false,
        path: "src/a.ts",
        comments: [{
          id: "comment-race-1",
          url: commentUrl1,
          databaseId: 24701,
          body: `${formatMarker({ id: "t-race-1", fingerprint: "fp-race-1", round: 1 })}\nFix first.`,
          author: "Jordan7265",
          createdAt: new Date(tFindings).toISOString(),
        }],
      },
      {
        id: "thread-race-2",
        isResolved: false,
        path: "src/b.ts",
        comments: [{
          id: "comment-race-2",
          url: commentUrl2,
          databaseId: 24702,
          body: `${formatMarker({ id: "t-race-2", fingerprint: "fp-race-2", round: 1 })}\nFix second.`,
          author: "Jordan7265",
          createdAt: new Date(tFindings).toISOString(),
        }],
      },
    ], "Jordan7265", tWorkerPoll);
    assert.equal(loadInspectorComments(key).every((c) => c.openVerifiedUntil === tWorkerPoll), true);

    thread1Resolved = true;
    const tReviewInspFix = deliveryTime + 110_000;
    const row1 = loadInspectorComments(key).find((c) => c.fingerprint === "fp-race-1")!;
    upsertInspectorComment({
      ...row1, status: "resolved", firstResolvedAt: tReviewInspFix, updatedAt: tReviewInspFix,
    });
    await observeCleanInspectorReview(h, number, INSP_FIX_HEAD, tReviewInspFix, false);
    updateInspectorPr(key, { round: 2, baseRefName: "main", reviewedBaseSha: BASE_SHA }, tReviewInspFix);
    h.registry.inspectionUpdated(key, INSP_FIX_HEAD, "OPEN", tReviewInspFix);
    await waitFor(
      () => h.store.getRun(runId)?.status === "waiting_for_new_head",
      "gate did not promote INSP_FIX_HEAD and keep remaining open finding actionable under inspector_only",
    );
    const actionableGate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
    assert.equal(actionableGate.targetHeadSha, INSP_FIX_HEAD);
    assert.equal(actionableGate.waitReason, "findings");
    assert.deepEqual(actionableGate.findingFingerprints, ["fp-race-2"]);
    assert.equal(actionableGate.postReviewRepair?.verifiedHeadSha, INSP_FIX_HEAD);
    assert.equal(actionableGate.postReviewRepair?.verifiedBaseSha, BASE_SHA);
    assert.equal(actionableGate.reviewedContent, undefined);
    assert.equal(h.store.listDeliveries(runId).filter((d) => d.kind === "inspector_feedback").length, 1);

    // Step 4: Remaining finding resolves on GitHub, CI turns green, and Live clean review lands
    // on INSP_FIX_HEAD -> gate completes on INSP_FIX_HEAD without another full Persona round.
    thread2Resolved = true;
    currentChecks = "passing";
    cleanReviewOnHead = true;
    const tClean = deliveryTime + 130_000;
    const row2 = loadInspectorComments(key).find((c) => c.fingerprint === "fp-race-2")!;
    upsertInspectorComment({
      ...row2, status: "resolved", firstResolvedAt: tClean, updatedAt: tClean,
    });
    await observeCleanInspectorReview(h, number, INSP_FIX_HEAD, tClean, true);
    updateInspectorPr(key, { round: 3, baseRefName: "main", reviewedBaseSha: BASE_SHA }, tClean);
    h.registry.inspectionUpdated(key, INSP_FIX_HEAD, "OPEN", tClean);
    await waitFor(
      () => h.store.getRun(runId)?.status === "completed",
      "gate did not complete on INSP_FIX_HEAD after worker observation, resolution, green CI, and clean review",
    );
    const finalRun = h.store.getRun(runId)!;
    assert.equal(finalRun.currentPhase, "complete");
    const finalGate = WorkflowInspectorGateStateSchema.parse(finalRun.gateState);
    assert.equal(finalGate.targetHeadSha, INSP_FIX_HEAD);
    assert.equal(finalGate.postReviewRepair?.reviewedTreeOid, TREE_R22);
    assert.equal(finalGate.postReviewRepair?.verifiedHeadSha, INSP_FIX_HEAD);
    assert.equal(finalGate.postReviewRepair?.verifiedBaseSha, BASE_SHA);
    assert.equal(finalGate.postReviewRepair?.ciChecks, "passing");
    assert.equal(
      h.store.listSubmissions(runId).filter((s) => s.mode === "full_workflow" && s.continuationNodeId === null).length,
      1,
      "must not trigger another full Persona round",
    );
  } finally {
    await h.stop();
  }
});

test("PR-scoped CI attribution requires originating workflow-run PR identity, lagging branch activity retries as missing proof, and unresolved origin holds", () => {
  const deliveryAt = 1_700_000_100_000;
  const base = pr2369ProofInput();

  // 1. PR-scoped failure whose matchingPullRequests shows only [2369] (e.g. sibling PR closed)
  //    but whose workflow run originated on PR #9999 must be rejected as unexplained_edit.
  const wrongOriginCommits = new Map(base.commits);
  wrongOriginCommits.set(A96_HEAD, {
    oid: A96_HEAD,
    treeOid: TREE_R22,
    ciFailures: [{
      startedAt: deliveryAt + 10_000,
      completedAt: deliveryAt + 20_000,
      branchName: BRANCH,
      event: "pull_request",
      repository: "teamupstart/mission-control",
      pullRequestNumbers: [2369],
      workflowRunId: 5001,
      workflowRunPullRequestNumbers: [9999],
    }],
  });
  const wrongOrigin = verifyPostReviewRepairProof({ ...base, commits: wrongOriginCommits });
  assert.equal(wrongOrigin.kind, "rejected");
  assert.equal(wrongOrigin.reason, "unexplained_edit");

  // Missing originating workflow-run PR list on a PR-scoped run also fails closed.
  const missingOriginCommits = new Map(base.commits);
  missingOriginCommits.set(A96_HEAD, {
    oid: A96_HEAD,
    treeOid: TREE_R22,
    ciFailures: [{
      startedAt: deliveryAt + 10_000,
      completedAt: deliveryAt + 20_000,
      branchName: BRANCH,
      event: "pull_request",
      repository: "teamupstart/mission-control",
      pullRequestNumbers: [2369],
    }],
  });
  const missingOrigin = verifyPostReviewRepairProof({ ...base, commits: missingOriginCommits });
  assert.equal(missingOrigin.kind, "rejected");
  assert.equal(missingOrigin.reason, "unexplained_edit");

  // Transient REST error reading workflow run PR identity holds as stale_or_missing_proof.
  const unverifiedOriginCommits = new Map(base.commits);
  unverifiedOriginCommits.set(A96_HEAD, {
    oid: A96_HEAD,
    treeOid: TREE_R22,
    ciFailures: [{
      startedAt: deliveryAt + 10_000,
      completedAt: deliveryAt + 20_000,
      branchName: BRANCH,
      event: "pull_request",
      repository: "teamupstart/mission-control",
      pullRequestNumbers: [2369],
      workflowRunId: 5001,
      workflowRunUnverified: true,
    }],
  });
  const unverifiedOrigin = verifyPostReviewRepairProof({ ...base, commits: unverifiedOriginCommits });
  assert.equal(unverifiedOrigin.kind, "rejected");
  assert.equal(unverifiedOrigin.reason, "stale_or_missing_proof");

  // 2. Lagging branch activity (empty or not yet including expectedHeadSha) returns stale_or_missing_proof.
  const laggingTip = verifyPostReviewRepairProof({
    ...base,
    refUpdates: base.refUpdates.slice(1), // newest update is FIX2_HEAD, lagging behind FIX3_HEAD
  });
  assert.equal(laggingTip.kind, "rejected");
  assert.equal(laggingTip.reason, "stale_or_missing_proof");

  const emptyActivity = verifyPostReviewRepairProof({ ...base, refUpdates: [] });
  assert.equal(emptyActivity.kind, "rejected");
  assert.equal(emptyActivity.reason, "stale_or_missing_proof");

  // 3. Truncated CI check contexts on a superseded commit hold as stale_or_missing_proof.
  const truncatedCiCommits = new Map(base.commits);
  truncatedCiCommits.set(A96_HEAD, {
    oid: A96_HEAD,
    treeOid: TREE_R22,
    ciFailures: [],
    ciFailuresTruncated: true,
  });
  const truncatedCi = verifyPostReviewRepairProof({ ...base, commits: truncatedCiCommits });
  assert.equal(truncatedCi.kind, "rejected");
  assert.equal(truncatedCi.reason, "stale_or_missing_proof");

  // 4. Unresolved expectedRepository fails closed as stale_or_missing_proof (no branch-only fallback).
  const missingOriginRepo = verifyPostReviewRepairProof({ ...base, expectedRepository: null });
  assert.equal(missingOriginRepo.kind, "rejected");
  assert.equal(missingOriginRepo.reason, "stale_or_missing_proof");
});

test("readPostReviewRepairEvidence paginates check contexts and review threads, and readFreshInspectorThreadResolutions rejects partial later thread pages", async (t) => {
  const dir = tempDir("post-review-pagination-");
  const fakeGh = join(dir, "gh");
  const modeFile = join(dir, "mode.txt");
  const deliveryMs = Date.parse("2026-04-12T10:00:00Z");
  const marker1 = formatMarker({ id: "pg-1", fingerprint: "fp-pg-1", round: 1 });
  const marker2 = formatMarker({ id: "pg-2", fingerprint: "fp-pg-2", round: 1 });

  writeFileSync(fakeGh, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const mode = fs.existsSync(${JSON.stringify(modeFile)}) ? fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim() : "ok";

if (args[0] === "api" && args[1] === "user") {
  process.stdout.write("Jordan7265\\n");
  process.exit(0);
}
if (args.some((a) => a.includes("/activity?"))) {
  process.stdout.write(JSON.stringify([
    { id: 2, ref: ${JSON.stringify(REF)}, before: ${JSON.stringify(A96_HEAD)}, after: ${JSON.stringify(FIX1_HEAD)}, timestamp: "2026-04-12T10:02:00Z", activity_type: "push" },
    { id: 1, ref: ${JSON.stringify(REF)}, before: ${JSON.stringify(ZERO_SHA)}, after: ${JSON.stringify(A96_HEAD)}, timestamp: "2026-04-12T10:00:05Z", activity_type: "branch_creation" },
  ]));
  process.exit(0);
}
if (args.some((a) => a.includes("/actions/runs/7001"))) {
  process.stdout.write(JSON.stringify({
    id: 7001,
    event: "pull_request",
    head_sha: ${JSON.stringify(A96_HEAD)},
    repository: { full_name: "teamupstart/mission-control" },
    pull_requests: [{ number: 2369 }],
  }));
  process.exit(0);
}
const queryArg = args.find((a) => a.startsWith("query=")) || "";
const afterArg = (args.find((a) => a.startsWith("after=")) || "").slice("after=".length);

// Paginated check-context query for a single commit
if (queryArg.includes("object(oid:$sha)") && afterArg) {
  if (mode === "ci-page-fail") process.exit(1);
  process.stdout.write(JSON.stringify({
    data: {
      repository: {
        object: {
          oid: ${JSON.stringify(A96_HEAD)},
          statusCheckRollup: {
            contexts: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{
                __typename: "CheckRun",
                name: "shard-105",
                status: "COMPLETED",
                conclusion: "FAILURE",
                startedAt: "2026-04-12T10:00:20Z",
                completedAt: "2026-04-12T10:01:00Z",
                checkSuite: {
                  branch: { name: ${JSON.stringify(BRANCH)} },
                  repository: { nameWithOwner: "teamupstart/mission-control" },
                  workflowRun: { databaseId: 7001, event: "pull_request" },
                  matchingPullRequests: { pageInfo: { hasNextPage: false }, nodes: [{ number: 2369 }] },
                },
              }],
            },
          },
        },
      },
    },
  }));
  process.exit(0);
}

// Paginated reviewThreads query (fetchThreadPage)
if (queryArg.includes("reviewThreads(first:100,after:$after)") || (queryArg.includes("reviewThreads") && afterArg)) {
  const page2Nodes = mode === "thread-page2-error"
    ? [{ id: "thread-pg2-bad", isResolved: false, path: "src/b.ts", comments: { nodes: [] } }]
    : [{
        id: "thread-pg2",
        isResolved: false,
        path: "src/b.ts",
        comments: {
          nodes: [{
            id: "c-pg2",
            url: "https://github.com/teamupstart/mission-control/pull/2369#discussion_r2",
            databaseId: 2,
            body: ${JSON.stringify(`${marker2}\nPage 2 finding`)},
            createdAt: "2026-04-12T10:01:00Z",
            updatedAt: "2026-04-12T10:01:00Z",
            author: { __typename: "User", login: "Jordan7265" },
          }],
        },
      }];
  process.stdout.write(JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: page2Nodes,
          },
        },
      },
    },
  }));
  process.exit(0);
}

// Batch commit query
if (queryArg.includes("object(oid:$sha0)")) {
  const repo = { pullRequest: { reviews: { nodes: [] } } };
  for (const arg of args) {
    const m = /^sha(\\d+)=(.+)$/.exec(arg);
    if (!m) continue;
    const sha = m[2];
    if (sha === ${JSON.stringify(A96_HEAD)}) {
      repo["c" + m[1]] = {
        oid: sha,
        tree: { oid: ${JSON.stringify(TREE_R22)} },
        statusCheckRollup: {
          state: "FAILURE",
          contexts: {
            pageInfo: { hasNextPage: true, endCursor: "ci-cursor-1" },
            nodes: [{
              __typename: "CheckRun",
              name: "shard-1",
              status: "COMPLETED",
              conclusion: "SUCCESS",
              startedAt: "2026-04-12T10:00:20Z",
              completedAt: "2026-04-12T10:00:40Z",
              checkSuite: {
                branch: { name: ${JSON.stringify(BRANCH)} },
                repository: { nameWithOwner: "teamupstart/mission-control" },
                workflowRun: { databaseId: 7001, event: "pull_request" },
                matchingPullRequests: { pageInfo: { hasNextPage: false }, nodes: [{ number: 2369 }] },
              },
            }],
          },
        },
      };
    } else {
      repo["c" + m[1]] = {
        oid: sha,
        tree: { oid: ${JSON.stringify(TREE_FIX1)} },
        statusCheckRollup: { state: "SUCCESS", contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
      };
    }
  }
  process.stdout.write(JSON.stringify({ data: { viewer: { login: "Jordan7265" }, repository: repo } }));
  process.exit(0);
}

// fetchPr query (2 thread pages)
process.stdout.write(JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        state: "OPEN",
        headRefOid: ${JSON.stringify(FIX1_HEAD)},
        headRefName: ${JSON.stringify(BRANCH)},
        headRepository: { nameWithOwner: "teamupstart/mission-control" },
        isDraft: false,
        title: "Paginated test PR",
        body: "Body",
        createdAt: "2026-04-12T10:00:10Z",
        mergeable: "MERGEABLE",
        reviewDecision: null,
        baseRefName: "main",
        baseRefOid: ${JSON.stringify("77".repeat(20))},
        mergeCommit: null,
        mergedAt: null,
        repository: { defaultBranchRef: { name: "main" } },
        commits: {
          nodes: [{
            commit: {
              oid: ${JSON.stringify(FIX1_HEAD)},
              tree: { oid: ${JSON.stringify(TREE_FIX1)} },
              statusCheckRollup: { state: "SUCCESS" },
            },
          }],
        },
        reviewThreads: {
          pageInfo: { hasNextPage: true, endCursor: "thread-cursor-1" },
          nodes: [{
            id: "thread-pg1",
            isResolved: true,
            path: "src/a.ts",
            comments: {
              nodes: [{
                id: "c-pg1",
                url: "https://github.com/teamupstart/mission-control/pull/2369#discussion_r1",
                databaseId: 1,
                body: ${JSON.stringify(`${marker1}\nPage 1 finding`)},
                createdAt: "2026-04-12T10:01:00Z",
                updatedAt: "2026-04-12T10:01:00Z",
                author: { __typename: "User", login: "Jordan7265" },
              }],
            },
          }],
        },
        reviews: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
        comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      },
    },
  },
}));
process.exit(0);
`);
  chmodSync(fakeGh, 0o755);
  const previousGh = process.env.MISSION_GH_BIN;
  process.env.MISSION_GH_BIN = fakeGh;
  t.after(() => {
    if (previousGh === undefined) delete process.env.MISSION_GH_BIN;
    else process.env.MISSION_GH_BIN = previousGh;
  });

  // 1. Both check-context pagination and review-thread pagination succeed, including an open thread on page 2.
  writeFileSync(modeFile, "ok");
  const evidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX1_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(evidence);
  assert.equal(evidence.commits.get(A96_HEAD)?.ciFailuresTruncated, undefined);
  assert.equal(evidence.commits.get(A96_HEAD)?.ciFailures.length, 1);
  assert.equal(evidence.remoteInspectorStatus?.threadsVerified, true);
  assert.equal(evidence.remoteInspectorStatus?.openThreadCount, 1);
  const okFreshThreads = await readFreshInspectorThreadResolutions({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedPrKey: PR_KEY,
    expectedHeadSha: FIX1_HEAD,
  });
  assert.ok(okFreshThreads);
  assert.equal(okFreshThreads.openThreadCount, 1);
  assert.equal(okFreshThreads.threads.length, 2);
  assert.equal(okFreshThreads.threads.find((t) => t.fingerprint === "fp-pg-1")?.isResolved, true);
  assert.equal(okFreshThreads.threads.find((t) => t.fingerprint === "fp-pg-2")?.isResolved, false);
  const verdict = verifyPostReviewRepairProof({
    ...evidence,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX1_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX1,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: [],
  });
  assert.equal(verdict.kind, "accepted");
  assert.equal(verdict.repairChain[0]?.trigger, "ci");

  // 2. Check-context page 2 failure marks ciFailuresTruncated and holds as stale_or_missing_proof.
  writeFileSync(modeFile, "ci-page-fail");
  const truncatedEvidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX1_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(truncatedEvidence);
  assert.equal(truncatedEvidence.commits.get(A96_HEAD)?.ciFailuresTruncated, true);
  const truncatedVerdict = verifyPostReviewRepairProof({
    ...truncatedEvidence,
    expectedPrKey: PR_KEY,
    expectedRepository: "teamupstart/mission-control",
    expectedHeadSha: FIX1_HEAD,
    expectedBase: { kind: "default" },
    expectedBaseRefName: "main",
    expectedPublishedTreeOid: TREE_FIX1,
    reviewedTreeOid: TREE_R22,
    actionDeliveredAt: deliveryMs,
    minimumObservedAt: deliveryMs,
    inspectorTriggers: [],
  });
  assert.equal(truncatedVerdict.kind, "rejected");
  assert.equal(truncatedVerdict.reason, "stale_or_missing_proof");

  // 3. Page-level error on thread page 2 fails closed in both readers.
  writeFileSync(modeFile, "thread-page2-error");
  const badThreadEvidence = await readPostReviewRepairEvidence({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedHeadSha: FIX1_HEAD,
    actionDeliveredAt: deliveryMs,
  });
  assert.ok(badThreadEvidence);
  assert.equal(badThreadEvidence.remoteInspectorStatus?.threadsVerified, false);
  assert.equal(badThreadEvidence.remoteThreads, null);

  const freshThreads = await readFreshInspectorThreadResolutions({
    cwd: dir,
    prUrl: "https://github.com/teamupstart/mission-control/pull/2369",
    expectedPrKey: PR_KEY,
    expectedHeadSha: FIX1_HEAD,
  });
  assert.equal(freshThreads, null, "readFreshInspectorThreadResolutions must reject partial later thread pages");
});

test("schema version advances to 161 and expectedAdoptionSequence guards createInspectorOnlySubmission against concurrent intent adoption", async () => {
  const {
    CURRENT_DATABASE_SCHEMA_VERSION,
    loadInspectorComments,
    openDb,
    upsertInspectorComment,
  } = await import("../src/server/db.ts");
  const { recordFindingUrls, recordObservedThreadResolutions } = await import("../src/server/inspector/worker.ts");
  assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 161, "schema version must include migration 161");
  assert.equal(
    (openDb().prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    CURRENT_DATABASE_SCHEMA_VERSION,
  );

  const h = await harness("concurrent-adoption-guard", {
    pullRequest: true,
    inspector: true,
    inspectorFindingsPolicy: "inspector_only",
    realLedger: true,
    repositoryHeadOid: A96_HEAD,
  });
  try {
    h.contentTree.oid = TREE_R22;
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((d) => d.state === "delivered"), "no PR action delivery");
    const run = h.store.getRun(runId)!;
    const gate = {
      prKey: "owner/repo#2490",
      prUrl: "https://github.com/owner/repo/pull/2490",
      targetHeadSha: A96_HEAD,
      failedHeadSha: A96_HEAD,
      enteredAt: Date.now(),
      lastObservedAt: Date.now(),
      observedHeadSha: A96_HEAD,
      reviewPosture: "live" as const,
      waitReason: "findings" as const,
      findingFingerprints: ["fp-1"],
    };
    h.store.setRunState(runId, "waiting_for_new_head", "inspector_findings", gate as never, Date.now());
    const mismatched = h.store.createInspectorOnlySubmission({
      id: "blocked-by-adoption-seq",
      runId,
      triggerKey: `inspector-head:${runId}:${FIX1_HEAD}`,
      newHeadSha: FIX1_HEAD,
      failedHeadSha: A96_HEAD,
      priorFindingFingerprints: ["fp-1"],
      bypassReason: "Attributable post-review CI or GitHub Inspector repair",
      expectedState: gate,
      state: { ...gate, targetHeadSha: FIX1_HEAD, waitReason: "review_pending" },
      expectedAdoptionSequence: (run.intentAdoption?.sequence ?? 0) + 1,
      now: Date.now(),
    });
    assert.equal(mismatched, null, "store must refuse inspector_only insert when intent adoption sequence changed");
    assert.equal(h.store.listSubmissions(runId).length, 1, "mismatched sequence must leave submission count unchanged");

    const matched = h.store.createInspectorOnlySubmission({
      id: "allowed-by-adoption-seq",
      runId,
      triggerKey: `inspector-head:${runId}:${FIX1_HEAD}`,
      newHeadSha: FIX1_HEAD,
      failedHeadSha: A96_HEAD,
      priorFindingFingerprints: ["fp-1"],
      bypassReason: "Attributable post-review CI or GitHub Inspector repair",
      expectedState: gate,
      state: { ...gate, targetHeadSha: FIX1_HEAD, waitReason: "review_pending" },
      expectedAdoptionSequence: run.intentAdoption?.sequence ?? null,
      now: Date.now(),
    });
    assert.ok(matched, "store must allow inspector_only insert when intent adoption sequence matches");
    assert.equal(h.store.listSubmissions(runId).length, 2);

    // Witness-only updates must never reopen a finding whose status was concurrently reconciled to resolved.
    const prKey = "owner/repo#2491";
    const commentUrl = "https://github.com/owner/repo/pull/2491#discussion_r1";
    const now = Date.now();
    upsertInspectorComment({
      id: "witness-race-1",
      prKey,
      fingerprint: "fp-race",
      path: "src/a.ts",
      line: 10,
      title: "Race check",
      body: "Body",
      severity: "major",
      round: 1,
      status: "resolved",
      replies: 0,
      answeredCommentId: null,
      resolutionPending: false,
      postedAt: now - 5_000,
      githubUrl: commentUrl,
      createdAt: now - 5_000,
      updatedAt: now - 1_000,
      firstResolvedAt: now - 1_000,
      openVerifiedUntil: null,
      witnessCommentUrl: commentUrl,
    });
    const staleOpenRow = {
      id: "witness-race-1",
      prKey,
      fingerprint: "fp-race",
      path: "src/a.ts",
      line: 10,
      title: "Race check",
      body: "Body",
      severity: "major" as const,
      round: 1,
      status: "open" as const,
      replies: 0,
      answeredCommentId: null,
      resolutionPending: false,
      postedAt: now - 5_000,
      githubUrl: commentUrl,
      createdAt: now - 5_000,
      updatedAt: now - 5_000,
      firstResolvedAt: null,
      openVerifiedUntil: null,
      witnessCommentUrl: null,
    };
    recordObservedThreadResolutions(
      new Map([["fp-race", staleOpenRow]]),
      [{
        id: "thread-race-1",
        isResolved: false,
        path: "src/a.ts",
        comments: [{
          id: "c-race-1",
          databaseId: 1,
          url: commentUrl,
          body: `${formatMarker({ id: "witness-race-1", fingerprint: "fp-race", round: 1 })}\nRace check`,
          author: "Jordan7265",
          createdAt: new Date(now - 5_000).toISOString(),
          updatedAt: new Date(now - 5_000).toISOString(),
        }],
      }],
      "Jordan7265",
      now - 2_000,
    );
    const persisted = loadInspectorComments(prKey).find((c) => c.fingerprint === "fp-race");
    assert.equal(persisted?.status, "resolved", "delayed open observation must never reopen a resolved row");
    assert.equal(persisted?.firstResolvedAt, now - 1_000);
    assert.equal(persisted?.openVerifiedUntil, null, "openVerifiedUntil must stay frozen once firstResolvedAt is set");

    // Delayed page discovering an initially unknown URL must also preserve a concurrently resolved status.
    const urlRaceUrl = "https://github.com/owner/repo/pull/2491#discussion_r2";
    upsertInspectorComment({
      id: "url-race-1",
      prKey,
      fingerprint: "fp-url-race",
      path: "src/b.ts",
      line: 20,
      title: "URL race check",
      body: "Body",
      severity: "major",
      round: 1,
      status: "resolved",
      replies: 0,
      answeredCommentId: null,
      resolutionPending: false,
      postedAt: now - 5_000,
      githubUrl: null,
      createdAt: now - 5_000,
      updatedAt: now - 1_000,
      firstResolvedAt: now - 1_000,
      openVerifiedUntil: null,
      witnessCommentUrl: null,
    });
    const staleNoUrlRow = {
      id: "url-race-1",
      prKey,
      fingerprint: "fp-url-race",
      path: "src/b.ts",
      line: 20,
      title: "URL race check",
      body: "Body",
      severity: "major" as const,
      round: 1,
      status: "open" as const,
      replies: 0,
      answeredCommentId: null,
      resolutionPending: false,
      postedAt: now - 5_000,
      githubUrl: null,
      createdAt: now - 5_000,
      updatedAt: now - 5_000,
      firstResolvedAt: null,
      openVerifiedUntil: null,
      witnessCommentUrl: null,
    };
    const urlRaceRows = new Map([["fp-url-race", staleNoUrlRow]]);
    recordFindingUrls(
      urlRaceRows,
      {
        threads: [{
          id: "thread-url-race-1",
          isResolved: false,
          path: "src/b.ts",
          comments: [{
            id: "c-url-race-1",
            databaseId: 2,
            url: urlRaceUrl,
            body: `${formatMarker({ id: "url-race-1", fingerprint: "fp-url-race", round: 1 })}\nURL race check`,
            author: "Jordan7265",
            createdAt: new Date(now - 5_000).toISOString(),
            updatedAt: new Date(now - 5_000).toISOString(),
          }],
        }],
        reviews: [],
        threadsComplete: true,
        reviewsComplete: true,
      },
      "Jordan7265",
    );
    const urlPersisted = loadInspectorComments(prKey).find((c) => c.fingerprint === "fp-url-race");
    assert.equal(urlPersisted?.status, "resolved", "delayed URL discovery must never reopen a concurrently resolved row");
    assert.equal(urlPersisted?.githubUrl, urlRaceUrl, "delayed URL discovery must still record the newly discovered URL");
    assert.equal(urlPersisted?.firstResolvedAt, now - 1_000);
  } finally {
    await h.stop();
  }
});
