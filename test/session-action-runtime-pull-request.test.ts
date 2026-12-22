// Pull Request action continuation, adoption and completion.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isLlmRunnerId } from "../src/shared/llm.ts";
import {
  home,
  inspectorRepository,
  enableLocalInspector,
  WorkflowRepositoryArtifactService,
  RepositoryCaptureSpaceError,
  getWorkflowPolicy,
  setWorkflowPolicy,
  WorkflowContextSnapshotSchema,
  SETTLED,
  waitFor,
  harness,
  runToAction,
  waitingAttempt,
  waitingActionAttemptId,
} from "./helpers/session-action-harness.ts";

for (const [downstream, outcome] of [
  ["paused", "rejects a stale seal when the binding pauses after proof validation"],
  [false, "reseals its end-only child with the recorded review"],
  ["nonreader", "runs its downstream non-reader without recapturing the upstream snapshot"],
  ["disabled", "skips its disabled downstream Inspector and reaches End without a capture or claim"],
  [true, "captures a fresh snapshot for its downstream reader"],
  ["ENOSPC", "retries the manual action continuation and seals its pending action after ENOSPC"],
  ["artifact_storage_space", "offers Retry repository capture for a manual action continuation after the free-space guard"],
] as const) {
  test(`interrupted Pull Request continuation after snapshot cleanup ${outcome}`, async t => {
    const { execFileSync } = await import("node:child_process");
    const { featureEnabled, applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
    const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
    const { WorkflowCheckOutcomeSchema } = await import("../src/shared/protocol.ts");
    const source = inspectorRepository();
    const policy = getWorkflowPolicy();
    const config = getInspectorConfig();
    const preview = featureEnabled("local-inspector-opt-in");
    enableLocalInspector();
    setWorkflowPolicy({ checksEnabled: true, repoAllowlist: [...policy.repoAllowlist, source.repo] });
    t.after(() => {
      setWorkflowPolicy(policy);
      setInspectorConfig({ ...config, runner: config.runner && isLlmRunnerId(config.runner) ? config.runner : "" });
      applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: preview });
      rmSync(source.repo, { recursive: true, force: true });
    });
    const spaceRetry = downstream === "ENOSPC" || downstream === "artifact_storage_space";
    const h = await harness(`reviewed-pr-${downstream}`, { pullRequest: true, inspectedCheckout: source, downstream: downstream !== "paused" && (downstream === "disabled" || spaceRetry || downstream) });
    try {
      const runId = await runToAction(h);
      const attempt = waitingAttempt(h, runId)!;
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "missing PR packet");
      const parent = h.store.getSubmission(attempt.submissionId)!;
      assert.equal(h.reviewedDigests.length, 1);
      const digestRoot = join(home, "workflow-repositories", "digests");
      await waitFor(() => !existsSync(join(digestRoot, h.reviewedDigests[0]!)), "parent digest survived its review");
      assert.equal(h.store.hasActiveRepositoryClaim(parent.id), false);
      const review = WorkflowCheckOutcomeSchema.parse(h.store.latestAttemptForNode(parent.id, "upstream")?.output).localInspector;
      assert.equal(review?.status, "passed");
      assert.equal(review.publicationTree, source.tree);
      assert.equal(review.baseRef, "refs/remotes/origin/main");
      assert.equal(review.mergeBase, source.base);

      const service = WorkflowRepositoryArtifactService.forRoot(h.store);
      await waitFor(() => !service.artifacts().some(row => row.digest === h.reviewedDigests[0]), "parent digest remains charged");
      const prepare = t.mock.method(service, "prepare");
      if (downstream === "disabled") setInspectorConfig({ localReview: false });
      const parentSnapshot = h.store.runDetail(runId)?.repositoryReview?.snapshot;
      assert.equal(parentSnapshot?.digest, h.reviewedDigests[0]);
      const git = (...args: string[]) => execFileSync("git", ["-C", source.repo, ...args], { encoding: "utf8" }).trim();
      // Publication can produce a new commit with the same reviewed tree.
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
        "commit", "--allow-empty", "-qm", "publish");
      h.head.sha = git("rev-parse", "HEAD");
      h.runActionTurn();
      h.adoptPr({ atHead: h.head.sha });
      if (spaceRetry) {
        assert.equal(parent.triggerSource, "manual");
        const { runNextMove } = await import("../src/web/workflows/run-actions.ts");
        prepare.mock.mockImplementation(() => { throw new RepositoryCaptureSpaceError(downstream, new Error("disk full")); });
        await h.manager.sweepSessionActions(SETTLED());
        const child = h.store.latestSubmission(runId)!;
        assert.partialDeepStrictEqual(child, { triggerSource: "manual", triggerKey: `session_action:${attempt.id}:${parent.evidenceFingerprint}`,
          parentSubmissionId: parent.id, continuationNodeAttemptId: attempt.id, status: "failed" });
        assert.equal(runNextMove(h.store.runDetail(runId)!)?.label, "Retry repository capture");
        assert.equal(h.store.runSummary(runId)?.recovery?.resubmit?.captureSubmissionId, child.id);
        assert.equal(h.store.getAttempt(attempt.id)?.state, "waiting");
        assert.deepEqual(h.store.listReceipts(child.id), []);
        prepare.mock.restore();
        const retry = { requestId: "resume-action-child", captureSubmissionId: child.id };
        assert.ok((await h.manager.resubmit(runId, retry)).ok);
        assert.ok((await h.manager.resubmit(runId, retry)).ok);
        await waitFor(() => h.store.getRun(runId)?.status === "completed", "retried action never reached End");
        assert.equal(h.store.getAttempt(attempt.id)?.state, "completed");
        assert.deepEqual(h.store.listSubmissions(runId).map(s => s.id), [parent.id, child.id]);
        assert.deepEqual(h.store.listReceipts(child.id).filter(r => r.edgeId === "e-act").map(r => r.sourceAttemptId), [attempt.id]);
        assert.equal(h.store.listEvents(runId).filter(e => e.kind === "session_action_completed").length, 1);
        return;
      }
      // Stop at the durable capture / action receipt boundary. On restart a
      // segment without readers may seal this captured context without an active claim.
      const seal = t.mock.method(h.store, "completeSessionActionContinuation", () => null);
      await h.manager.sweepSessionActions(SETTLED());
      await waitFor(() => seal.mock.callCount() > 0, "the PR proof never reached the receipt transaction");
      await h.manager.stop();
      const validated = seal.mock.calls[0]!.arguments[0]!;
      seal.mock.restore();
      const child = h.store.listSubmissions(runId)[1]!;
      assert.equal(child.parentSubmissionId, parent.id);
      assert.equal(h.store.hasActiveRepositoryClaim(child.id), false);
      assert.equal(h.store.listReceipts(child.id).length, 0);
      assert.equal(child.status, downstream === true ? "capturing" : "running");
      if (downstream === "paused") {
        h.store.pauseBinding(h.store.getRun(runId)!.bindingId, "conversation_changed");
        assert.equal(h.store.getSubmission(child.id)?.status, "cancelled");
        assert.equal(h.store.completeSessionActionContinuation(validated), null);
        assert.equal(h.store.getAttempt(attempt.id)?.state, "waiting");
        assert.deepEqual(h.store.listReceipts(child.id), []);
        assert.ok(!h.store.listEvents(runId).some(event => event.kind === "session_action_completed"));
        return;
      }
      if (downstream === true) {
        // Move the submitted tree after the interrupted capture. A reused snapshot
        // would return the parent's publication tree to the downstream Inspector.
        writeFileSync(join(source.repo, "continuation.txt"), "fresh capture\n");
        git("add", "continuation.txt");
        h.contentTree.oid = git("write-tree");
      }
      h.manager.start();
      await waitFor(() => h.store.getRun(runId)?.status === "completed", "the recovered PR continuation never reached End");
      assert.equal(h.store.getAttempt(attempt.id)?.state, "completed");
      assert.equal(h.store.listReceipts(child.id).filter(r => r.edgeId === "e-act").length, 1);
      const resealed = h.store.listEvents(runId).some(e => e.kind === "session_action_continuation_resealed");
      assert.equal(resealed, downstream !== true);
      if (downstream === true) {
        assert.equal(h.reviewedDigests.length, 2);
        assert.notEqual(h.reviewedDigests[0], h.reviewedDigests[1]);
        const fresh = WorkflowCheckOutcomeSchema.parse(h.store.latestAttemptForNode(child.id, "downstream")?.output).localInspector;
        assert.equal(fresh?.status, "passed");
        assert.notEqual(h.contentTree.oid, source.tree);
        assert.equal(fresh.publicationTree, h.contentTree.oid);
        await waitFor(() => !service.artifacts().some(row => row.digest === h.reviewedDigests[1]), "child digest survived its review");
        assert.equal(h.store.runDetail(runId)?.repositoryReview?.snapshot?.digest, h.reviewedDigests[1]);
      } else {
        assert.equal(h.reviewedDigests.length, 1);
        if (downstream === "disabled") {
          assert.equal(WorkflowContextSnapshotSchema.parse(h.store.getSubmission(child.id)?.context).evidence.localInspectorEnabled, false);
          const outcome = WorkflowCheckOutcomeSchema.parse(h.store.latestAttemptForNode(child.id, "downstream")?.output);
          assert.equal(outcome.localInspector?.status, "skipped");
          assert.equal(prepare.mock.callCount(), 0);
          assert.equal(service.activeSnapshot(child.id), null);
        }
        if (downstream === "nonreader") assert.equal(h.store.latestAttemptForNode(child.id, "downstream")?.state, "completed");
        assert.deepEqual(h.store.runDetail(runId)?.repositoryReview?.snapshot, { ...parentSnapshot, state: "released" });
        if (downstream !== "disabled") {
          const result = h.store.localReviewState(runId, h.store.getWorkflowVersionById(h.versionId)!);
          assert.equal(result.kind, "passed");
          assert.equal(result.match.treeOid, source.tree);
          assert.equal(result.match.baseRef, review.baseRef);
          assert.equal(result.match.submissionId, parent.id);
        }
      }
    } finally { await h.stop(); }
  });
}

test("a terminal pull request continuation reaches End without starting a new readiness cycle", async () => {
  const h = await harness("terminal-pr-readiness", {
    pullRequest: true,
    evidenceReadinessPolicy: "criterion_mapped_v1",
  });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) =>
        delivery.kind === "session_action" && delivery.state === "delivered"),
      "the pull request action never followed the passing judge",
    );

    h.head.sha = "head-2";
    h.runActionTurn();
    h.adoptPr({ atHead: "head-2" });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.getRun(runId)?.status === "completed",
      "the terminal continuation was incorrectly parked for evidence readiness",
    );

    const [parent, child] = h.store.listSubmissions(runId);
    assert.ok(parent);
    assert.ok(child);
    assert.equal(child.parentSubmissionId, parent.id);
    assert.equal(child.readiness, null);
    assert.equal(
      h.store.listDeliveries(runId).some((delivery) => delivery.kind === "evidence_readiness"),
      false,
    );
    assert.equal(
      h.store.listEvents(runId).filter((event) =>
        event.kind === "evidence_readiness_evaluated"
        && (event.payload as { segment?: number }).segment === 1).length,
      0,
    );
    assert.deepEqual(
      h.store.listAttempts(child.id).map((attempt) => attempt.nodeId),
      ["end"],
    );
    assert.equal(
      h.store.listAttempts(parent.id).filter((attempt) => attempt.nodeId === "upstream").length,
      1,
    );
  } finally {
    await h.stop();
  }
});

test("a local tree mismatch warns on continuation when GitHub confirms publication", async () => {
  const h = await harness("terminal-pr-content-changed", { pullRequest: true });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the pull request packet was never delivered",
    );
    h.head.sha = "packaging-head";
    h.contentTree.oid = h.full("changed-tree");
    h.runActionTurn();
    h.adoptPr({ atHead: "packaging-head" });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.getRun(runId)?.status === "completed",
      "changed published content stopped the completed PR action",
    );

    const attempt = h.store.getAttempt(waitingActionAttemptId(h, runId))!;
    assert.equal(attempt.state, "completed");
    const output = attempt.output as { warnings?: Array<{ code: string; detail: string }> };
    assert.equal(output.warnings?.[0]?.code, "pull_request_review_mismatch");
    assert.match(output.warnings?.[0]?.detail ?? "", /workflow continued/);
    const child = h.store.listSubmissions(runId)[1]!;
    assert.equal(
      h.store.listAttempts(child.id).some((item) => item.nodeId === "end"),
      true,
    );
    assert.equal(
      h.store.listEvents(runId).some((event) => event.kind === "session_action_warning"),
      true,
    );
    assert.equal(
      h.store.listDeliveries(runId).some((delivery) => delivery.kind === "evidence_readiness"),
      false,
    );
  } finally {
    await h.stop();
  }
});

test("a mid-graph pull request continuation still requires fresh criterion evidence", async () => {
  const h = await harness("midgraph-pr-readiness", {
    pullRequest: true,
    downstream: true,
    evidenceReadinessPolicy: "criterion_mapped_v1",
  });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the pull request packet was never delivered",
    );
    h.head.sha = "head-2";
    h.runActionTurn();
    h.adoptPr({ atHead: "head-2" });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.getRun(runId)?.status === "waiting_for_evidence_readiness",
      "the evaluator-bound continuation skipped fresh readiness",
    );

    const child = h.store.listSubmissions(runId)[1]!;
    assert.equal(child.readiness?.status, "gaps");
    assert.equal(
      h.store.listDeliveries(runId).some((delivery) => delivery.kind === "evidence_readiness"),
      true,
    );
    assert.equal(
      h.store.listAttempts(child.id).some((item) => item.nodeId === "downstream"),
      false,
    );
  } finally {
    await h.stop();
  }
});

test("terminal pull request recovery remains idempotent after verified completion", async () => {
  const h = await harness("terminal-pr-recovery", {
    pullRequest: true,
    evidenceReadinessPolicy: "criterion_mapped_v1",
  });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the pull request packet was never delivered",
    );
    h.head.sha = "head-2";
    h.runActionTurn();
    h.adoptPr({ atHead: "head-2" });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "shipping did not complete");

    await h.manager.stop();
    h.manager.start();
    for (let tick = 0; tick < 3; tick += 1) await h.manager.sweepSessionActions(SETTLED());
    const submissions = h.store.listSubmissions(runId);
    assert.deepEqual(submissions.map((item) => [item.round, item.segment]), [[1, 0], [1, 1]]);
    assert.equal(
      h.store.listAttempts(submissions[1]!.id).filter((item) => item.nodeId === "end").length,
      1,
    );
    assert.equal(h.injected.length, 1);
  } finally {
    await h.stop();
  }
});

test("a pull request action waits for adoption, then warns and advances on a different pushed ref", async () => {
  const h = await harness("pr-wait", { pullRequest: true, downstream: true });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );

    // The turn runs and settles, and the session has pushed a new commit - but nothing has
    // adopted a pull request. A `session_turn` action would be finished here.
    h.head.sha = "head-2";
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(waitingAttempt(h, runId)?.state, "waiting");
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");
    assert.equal(h.store.listSubmissions(runId).length, 1, "a segment was captured with no proof");
    assert.deepEqual(h.store.runSummary(runId)?.recovery?.operations, ["cancel", "retry"]);
    const request = { requestId: "recheck-pr", nodeAttemptId: waitingActionAttemptId(h, runId) };
    assert.equal(h.manager.retry(runId, request, SETTLED()).ok, true);
    assert.partialDeepStrictEqual(h.manager.retry(runId, request, SETTLED()), { ok: true, idempotent: true });
    await h.manager.settleBackgroundWork();
    assert.equal(h.store.listEvents(runId).filter(event => event.kind === "pull_request_recheck_requested").length, 1);
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");
    assert.equal(h.store.listSubmissions(runId).length, 1);

    // A pull request appears on the branch, but the poller last saw it at the old commit. The
    // publication is complete, so the mismatch is advisory and downstream review starts.
    h.adoptPr({ atHead: "head-1" });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.listSubmissions(runId).length === 2,
      "an adopted pull request never captured a continuation segment",
    );
    const child = h.store.listSubmissions(runId)[1]!;
    assert.equal(child.segment, 1);
    await waitFor(
      () => h.store.listAttempts(child.id).some((item) => item.nodeId === "downstream"),
      "the downstream reviewer never activated on the child evidence",
    );

    // One packet, whatever the adoption wait cost. The mismatch never retypes the instruction.
    assert.equal(h.injected.length, 1);

    // The observed PR and warning are both durable on the completed attempt.
    const done = h.store.getAttempt(waitingActionAttemptId(h, runId))!;
    assert.equal(done.state, "completed");
    const output = done.output as {
      expectation?: { kind: string; expectedHeadOid?: string; pullRequestUrl?: string };
      warnings?: Array<{ detail: string }>;
    };
    assert.equal(output.expectation?.kind, "pull_request");
    assert.equal(output.expectation?.expectedHeadOid, h.full("head-1"));
    assert.equal(output.expectation?.pullRequestUrl, "https://github.com/owner/repo/pull/7");
    assert.match(output.warnings?.[0]?.detail ?? "", /pushed ref/);
  } finally {
    await h.stop();
  }
});

test("an outdated branch in the ledger warns when the live PR matches the review", async () => {
  const h = await harness("pr-wrong", { pullRequest: true });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.runActionTurn();

    // Same commit, wrong branch - a stacked branch, or one that was never switched.
    h.adoptPr({ branch: "some-other-branch" });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.getRun(runId)?.status === "completed",
      "the branch warning stopped the pull request action",
    );
    const attempt = h.store.getAttempt(waitingActionAttemptId(h, runId))!;
    const output = attempt.output as { warnings?: Array<{ detail: string }> };
    assert.match(output.warnings?.[0]?.detail ?? "", /not the checked branch/);
    assert.equal(h.injected.length, 1);
  } finally {
    await h.stop();
  }
});

test("a cached closure warns when the live PR read confirms an open PR", async () => {
  const h = await harness("pr-closed", { pullRequest: true });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.runActionTurn();
    h.adoptPr({ observedState: "CLOSED" });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "the closed PR warning blocked");

    const attempt = h.store.getAttempt(waitingActionAttemptId(h, runId))!;
    assert.equal(attempt.state, "completed");
    assert.equal(attempt.verdict, null, "an action warning must never become a verdict");
    const output = attempt.output as { warnings?: Array<{ detail: string }> };
    assert.match(output.warnings?.[0]?.detail ?? "", /closed/);
    assert.equal(h.store.runSummary(runId)?.round, 1);
    assert.equal(h.store.listSubmissions(runId).length, 2);
    assert.equal(h.injected.length, 1);
  } finally {
    await h.stop();
  }
});

test("a head that moves between PR observation and capture warns and advances", async () => {
  const h = await harness("pr-head-moved", { pullRequest: true, downstream: true });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );

    // The adapter proves the pull request at `head-2`, and the checkout moves to `head-3`
    // before the capture reads it - the ordinary shape of an agent that pushed and then kept
    // working. The captured child therefore holds `head-3`, which the expectation refuses.
    h.head.sha = "head-2";
    h.runActionTurn();
    h.adoptPr({ atHead: "head-2" });
    // The PROOF still reads `head-2` and matches, and the CAPTURE records `head-3`.
    h.captureHead.sha = "head-3";
    await h.manager.sweepSessionActions(SETTLED());

    // The child seals immediately. The mismatch is retained as an advisory, not a moving target
    // the action waits for the pull request to catch up with.
    assert.equal(h.store.getAttempt(waitingActionAttemptId(h, runId))?.state, "completed");
    assert.equal(h.store.listSubmissions(runId).length, 2, "the reservation was not reused");
    assert.equal(
      h.store.listEvents(runId).some((event) => event.kind === "session_action_warning"),
      true,
    );

    // Still exactly one child segment, one packet, and one receipt.
    assert.equal(h.store.listSubmissions(runId).length, 2);
    assert.equal(h.injected.length, 1);
    const child = h.store.listSubmissions(runId)[1]!;
    assert.equal(
      h.store.listReceipts(child.id).filter((receipt) => receipt.edgeId === "e-act").length,
      1,
    );
    const output = h.store.getAttempt(waitingActionAttemptId(h, runId))!.output as {
      expectation?: { expectedHeadOid?: string };
      warnings?: Array<{ detail: string }>;
    };
    assert.equal(output.expectation?.expectedHeadOid, h.full("head-2"));
    assert.match(output.warnings?.[0]?.detail ?? "", /did not match/);
  } finally {
    await h.stop();
  }
});

test("a restart while waiting for a pull request neither retypes nor completes", async () => {
  const h = await harness("pr-restart", { pullRequest: true, downstream: true });
  try {
    const runId = await runToAction(h);
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.head.sha = "head-2";
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");

    await h.manager.stop();
    h.manager.start();
    // Recovery must not prepare a second packet for an action whose only problem is that its
    // proof has not arrived: the delivery landed, and the wait is the runtime working.
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.injected.length, 1, "the packet was retyped across a restart");
    assert.equal(waitingAttempt(h, runId)?.state, "waiting");
    assert.equal(h.store.listSubmissions(runId).length, 1);

    // And the proof still lands afterwards, so the wait was a wait and not a wedge.
    h.adoptPr({ atHead: "head-2" });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.listSubmissions(runId).length === 2,
      "the run never recovered once its pull request appeared",
    );
    assert.equal(h.injected.length, 1);
  } finally {
    await h.stop();
  }
});

test("a pull request already open at the reviewed commit completes without a second one", async () => {
  const h = await harness("pr-existing", { pullRequest: true });
  try {
    // Adopted BEFORE the run even starts, which is the shape of a branch that already had a
    // pull request open. The action still runs its turn - the description may need updating -
    // but it must not demand that a second pull request be opened.
    const runId = await runToAction(h);
    h.adoptPr();
    await waitFor(
      () => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the action packet never reached the pane",
    );
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(
      () => h.store.listSubmissions(runId).length === 2,
      "an already-matching pull request never satisfied the action",
    );
    assert.equal(h.adopted.length, 1, "the fixture adopted a second pull request");
    assert.equal(h.injected.length, 1);
  } finally {
    await h.stop();
  }
});

test("the PR comparison uses reviewed publication content while retaining the local report", async () => {
  const h = await harness("pr-with-local-report", { pullRequest: true, localReport: true });
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"),
      "the pull request packet was never delivered");
    h.head.sha = "packaging-head";
    h.runActionTurn();
    h.adoptPr({ atHead: "packaging-head" });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "the PR continuation did not finish");
    const attempt = h.store.getAttempt(waitingActionAttemptId(h, runId))!;
    const output = attempt.output as { warnings?: Array<{ code: string }> };
    assert.equal(output.warnings?.length ?? 0, 0,
      "an uncommitted retained report must not create a PR content-mismatch warning");
    for (const submission of h.store.listSubmissions(runId)) {
      assert.equal(h.store.listSubmissionTextArtifacts(submission.id)[0]?.content, "report");
    }
  } finally {
    await h.stop();
  }
});
