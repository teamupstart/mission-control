import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  PULL_REQUEST_DRAFT_MISSING_CODE,
  PULL_REQUEST_DRAFT_STALE_CHECKOUT_CODE,
  WORKFLOW_CAPTURE_REPAIR_IDLE_LIMIT_MS,
  WORKFLOW_CAPTURE_REPAIR_LIMIT,
  blockedPhaseClause,
  workflowPreparationRecovery,
} from "../src/shared/workflow-lifecycle.ts";
import { recoveryChoicesFor } from "../src/shared/workflow-recovery-moves.ts";
import { tempDir } from "./temp-root.mjs";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { mkTask as makeFixtureTask } from "./helpers/session-fixture.ts";
import type { Harness } from "./helpers/session-action-harness.ts";
import type { SdkSupervisor } from "../src/server/sdk/supervisor.ts";
import type { Task } from "../src/shared/types.ts";
import type { WorkflowRun, WorkflowSubmission, WorkflowVersion } from "../src/shared/workflow.ts";

const skillHome = tempDir("pr-draft-capture-repair-skills-");
for (const agent of ["CLAUDE", "CODEX", "PI", "GEMINI"]) process.env[`${agent}_SKILLS_DIR`] = join(skillHome, agent);

const {
  fallbackWorkflowContext,
  getWorkflowPolicy,
  harness,
  SETTLED,
  setWorkflowPolicy,
  TaskManager,
  waitFor,
  WorkflowContextSnapshotSchema,
} = await import("./helpers/session-action-harness.ts");
const { submissionCoverageSelection } = await import("../src/server/workflows/coverage-selection.ts");
const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { Registry } = await import("../src/server/registry.ts");
const { Dispatcher } = await import("../src/server/dispatcher.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const {
  applySkillsConfig,
  pullRequestWritingSetting,
  updatePullRequestWriting,
} = await import("../src/server/skills/config.ts");
const { captureWorktreeTree } = await import("../src/server/git/worktree-tree.ts");
const { WorkflowRecoveryNotifier } = await import("../src/server/workflows/recovery-notifier.ts");
const { withTaskKindContract } = await import("../src/server/task-contract.ts");
const { renderInspectorFeedback, renderWorkflowFeedback } = await import("../src/server/workflows/feedback.ts");
const {
  deliveryKindLabel,
  runPosture,
  runRounds,
  segmentProvenance,
} = await import("../src/web/workflows/run-model.ts");

test.before(() => {
  assert.deepEqual(applySkillsConfig({ enabled: true, globalInstall: true }, 1).refused, []);
});

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const preview = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: "pull-request-writing", enabled });
const changeWriting = (markdown: string | null) =>
  assert.equal(updatePullRequestWriting({ expectedRevision: pullRequestWritingSetting().revision, markdown }), true);

function allowFixtureCheckout(t: TestContext, ...checkouts: string[]) {
  const policy = getWorkflowPolicy();
  setWorkflowPolicy({ repoAllowlist: [...policy.repoAllowlist, ...checkouts] });
  t.after(() => {
    setWorkflowPolicy(policy);
  });
}

function initGitCheckout(prefix: string): string {
  const checkout = realpathSync(tempDir(prefix));
  execFileSync("git", ["init", "-q", "-b", "feature"], { cwd: checkout });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: checkout });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: checkout });
  writeFileSync(join(checkout, ".gitignore"), "docs/mockups/\n");
  writeFileSync(join(checkout, "README.md"), "# Fixture\n");
  execFileSync("git", ["add", ".gitignore", "README.md"], { cwd: checkout });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: checkout });
  return checkout;
}

async function stageDraftForSlot(
  h: Harness,
  repoSlot: string,
  candidate: { title: string; body: string; comment?: string },
) {
  const session = h.registry.getSession(h.sessionId)!;
  const scope = { version: 1 as const, repoSlot };
  const selected = await h.manager.pullRequestWriting.read(session, { ...scope, operation: "draft" });
  assert.equal(selected.workflow, true);
  await h.manager.pullRequestWriting.stage(session, {
    ...scope,
    digest: selected.writing.digest,
    candidate,
  });
  return selected;
}

test("unstaged PR draft on initial submission delivers actionable repair, suppresses generic recovery notes, preserves reserved evidence and coverage, and resumes automatically", async (t) => {
  const checkout = initGitCheckout("pr-draft-capture-initial-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => {
    changeWriting(null);
    preview(false);
  });
  changeWriting("Include a short Summary and Verification section.");

  const shotDir = join(checkout, "docs", "mockups");
  mkdirSync(shotDir, { recursive: true });
  const shotRel = "docs/mockups/cards.png";
  writeFileSync(join(checkout, shotRel), PNG_1X1);

  const recoveryNotes: string[] = [];
  let preflightCalls = 0;
  const h = await harness("pr-draft-capture-initial", {
    pullRequest: true,
    checkout,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    assessPullRequestDraft: async () => {
      preflightCalls += 1;
      return { kind: "ok", value: { verdict: "pass", summary: "Staged draft matches writing instructions." } };
    },
  });
  t.after(() => h.stop());
  h.reportIdle();

  const notifier = new WorkflowRecoveryNotifier({
    registry: h.registry,
    store: h.store,
    run: (runId) => h.manager.run(runId),
    outbox: () => ({
      submitWorkflowRecoveryNote: (_sessionId, text) => {
        recoveryNotes.push(text);
        return { ok: true };
      },
    }),
    reviews: () => null,
    enabled: () => true,
  });

  const bound = h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: h.sessionId,
    deliveryMode: "live",
  });
  assert.ok(bound.ok, JSON.stringify(bound));

  // Session registers screenshot, command output, and coverage BEFORE initial submission,
  // but forgets to stage the PR draft (exact concrete reproduction shape).
  const cmdOutput = "ok 1 - announcement cards reduced\n";
  const stagedEvidence = await h.manager.stageAgentEvidence(h.sessionId, {
    images: [{
      kind: "agent",
      clientItemId: "cards-shot",
      path: shotRel,
      caption: "Reduced upgrade announcement cards",
      repositoryScope: "repo-01",
    }],
    commandOutputs: [{
      kind: "command",
      clientItemId: "cards-test",
      command: "node --test test/cards.test.ts",
      output: cmdOutput,
      exitCode: 0,
      caption: "Focused card test output",
      repositoryScope: "repo-01",
    }],
    coverage: [{
      clientCriterionId: "claim-cards",
      criterion: "Upgrade announcement cards are reduced",
      proofClass: "focused_execution",
      repositoryScope: "repo-01",
      links: [{ clientItemId: "cards-test", role: "execution" }],
    }],
  });
  assert.equal(stagedEvidence.images.length, 1);
  assert.equal(stagedEvidence.artifacts.length, 1);
  assert.equal(stagedEvidence.coverage?.length, 1);

  const submitted = await h.manager.submit(bound.value.id, { requestId: "initial-no-draft" });
  assert.equal(submitted.ok, false);
  assert.match(submitted.message, /Prepare and stage the pull request draft for repo-01 before review/);

  const run = h.store.activeRunForBinding(bound.value.id)!;
  const firstSub = h.store.latestSubmission(run.id)!;
  assert.equal(run.status, "blocked");
  assert.equal(run.currentPhase, "pull_request_draft_capture");
  assert.equal(blockedPhaseClause("pull_request_draft_capture"), "PR draft not staged");
  assert.equal(firstSub.status, "failed");
  const recovery = workflowPreparationRecovery({
    status: run.status,
    phase: run.currentPhase,
    gateState: run.gateState,
  });
  assert.deepEqual(recovery, {
    kind: "pr_draft",
    submissionId: firstSub.id,
    attempts: 0,
    limit: WORKFLOW_CAPTURE_REPAIR_LIMIT,
    state: "pending",
    retryAt: null,
    idleSince: null,
  });

  // Generic dashboard-only recovery notes MUST be suppressed while automatic repair is pending.
  notifier.consider(run.id);
  assert.deepEqual(recoveryNotes, []);
  const pendingDetail = h.store.runDetail(run.id)!;
  assert.equal(recoveryChoicesFor(pendingDetail), null);
  const pendingPosture = runPosture(pendingDetail);
  assert.equal(pendingPosture?.tone, "auto");
  assert.match(pendingPosture?.sentence ?? "", /Automatic pull request draft repair 1 of 3/);

  // Actionable repair packet is delivered automatically to the owning session.
  await waitFor(
    () => h.store.listDeliveries(run.id).some((d) =>
      d.kind === "pull_request_draft_capture_repair" && d.state === "delivered"),
    "PR draft capture repair packet should be delivered automatically",
  );
  const repairDelivery = h.store.listDeliveries(run.id).find((d) => d.kind === "pull_request_draft_capture_repair")!;
  assert.match(repairDelivery.payload, /get_pull_request_writing/);
  assert.match(repairDelivery.payload, /stage_pull_request_draft/);
  assert.match(repairDelivery.payload, /repo-01/);
  assert.match(repairDelivery.payload, /preserved automatically/i);
  assert.match(repairDelivery.payload, /Staging a draft does not authorize publication/i);
  assert.equal(deliveryKindLabel("pull_request_draft_capture_repair"), "PR draft capture repair");

  // Publication boundary: publish operation is refused before review completes.
  const session = h.registry.getSession(h.sessionId)!;
  await assert.rejects(
    () => h.manager.pullRequestWriting.read(session, { version: 1, operation: "publish", repoSlot: "repo-01" }),
    /No current reviewed pull request handoff/,
  );

  // Sweeping before a draft is staged does NOT spend an attempt or spin.
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(run.id).length, 1);
  assert.equal(preflightCalls, 0);

  // Owning session stages ONLY the required PR draft (does NOT re-stage evidence) and settles idle.
  await stageDraftForSlot(h, "repo-01", {
    title: "feat(whats-new): reduce upgrade announcement cards",
    body: "## Summary\n\nReduced cards.\n\n## Verification\n\nFocused tests passed.",
  });
  h.reportIdle();

  // Overlapping sweeps while draft repair is eligible reserve only one child and persist its trigger key.
  const resumeAt = SETTLED();
  await Promise.all([
    h.manager.sweepResumptions(resumeAt),
    h.manager.sweepResumptions(resumeAt),
  ]);
  await waitFor(
    () => h.store.getRun(run.id)?.status === "waiting_for_action",
    "Workflow should automatically recapture, pass preflight and Persona, and reach Pull Request action",
  );

  const submissions = h.store.listSubmissions(run.id);
  assert.equal(submissions.length, 2);
  assert.equal(submissions[0]!.id, firstSub.id);
  assert.equal(submissions[0]!.status, "failed");
  const child = submissions[1]!;
  assert.equal(child.round, 1);
  assert.equal(child.segment, 1);
  assert.equal(child.refinementReason, "pull_request_draft_capture");
  assert.equal(child.parentSubmissionId, firstSub.id);
  const expectedTriggerKey = `pr-draft-capture-repair:${firstSub.id}:1`;
  assert.equal(child.triggerKey, expectedTriggerKey);
  assert.equal(h.store.submissionByTrigger(expectedTriggerKey)?.id, child.id);
  assert.equal(
    h.store.reservePullRequestDraftCaptureRepair({
      id: randomUUID(),
      runId: run.id,
      parentId: firstSub.id,
      draftRevision: 1,
      now: Date.now(),
    }),
    null,
  );
  assert.equal(h.store.listSubmissions(run.id).length, 2);
  assert.equal(preflightCalls, 1);

  // All pre-staged evidence & coverage were preserved intact on the repaired submission.
  assert.deepEqual(h.store.listSubmissionImages(child.id).map((img) => img.displayName), ["cards.png"]);
  assert.deepEqual(
    h.store.listSubmissionTextArtifacts(child.id).map((art) => art.displayName),
    ["cards-test-command-output.txt"],
  );
  assert.deepEqual(
    h.store.listSubmissionCoverage(child.id).map((cov) => cov.clientCriterionId),
    ["claim-cards"],
  );
  const childContext = WorkflowContextSnapshotSchema.parse(child.context);
  assert.equal(childContext.pullRequestDraft?.candidate.title, "feat(whats-new): reduce upgrade announcement cards");

  // UI provenance reports zero repair rounds spent.
  const rounds = runRounds(h.store.runDetail(run.id)!);
  const prov = segmentProvenance(rounds[rounds.length - 1]!);
  assert.equal(prov?.clause, "no repair round spent");
  assert.match(prov?.sentence ?? "", /staging the pull request draft/i);

  // Overlapping sweep after completion is idempotent.
  await h.manager.sweepResumptions(SETTLED() + 60_000);
  assert.equal(h.store.listSubmissions(run.id).length, 2);
});

test("stale PR draft on repair round (retry) repairs automatically while preserving new reserved evidence and round-1 inherited images", async (t) => {
  const checkout = initGitCheckout("pr-draft-capture-retry-stale-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => {
    changeWriting(null);
    preview(false);
  });
  changeWriting("Include Summary and Verification.");

  const shotDir = join(checkout, "docs", "mockups");
  mkdirSync(shotDir, { recursive: true });
  const shotRel = "docs/mockups/round1.png";
  writeFileSync(join(checkout, shotRel), PNG_1X1);

  const h = await harness("pr-draft-capture-retry-stale", {
    pullRequest: true,
    checkout,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    capturePullRequestCandidateCheckout: captureWorktreeTree,
    verdict: () => "fail",
    assessPullRequestDraft: async () => ({ kind: "ok", value: { verdict: "pass", summary: "Draft OK." } }),
  });
  t.after(() => h.stop());
  h.reportIdle();
  h.captureHead.sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim();
  h.contentTree.oid = (await captureWorktreeTree(checkout)).treeOid;

  const bound = h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: h.sessionId,
    deliveryMode: "live",
  });
  assert.ok(bound.ok);

  // Round 1 stages screenshot + PR draft, passes capture, then Persona fails requesting changes.
  h.store.stageWorkflowEvidence(bound.value.noteKey, [{
    id: "img-r1",
    clientItemId: "round1-shot",
    sourceKind: "agent",
    evidenceKind: "image",
    sourceRoot: checkout,
    sourceLocator: shotRel,
    displayName: "round1.png",
    caption: "Round 1 screenshot",
    repositoryScope: "repo-01",
    mimeType: "image/png",
    bytes: PNG_1X1.length,
    sha256: createHash("sha256").update(PNG_1X1).digest("hex"),
  }], Date.now());
  const selected = await stageDraftForSlot(h, "repo-01", {
    title: "fix: initial attempt",
    body: "## Summary\n\nInitial.\n\n## Verification\n\nTests.",
  });
  const first = await h.manager.submit(bound.value.id, { requestId: "r1-submit" });
  assert.ok(first.ok, JSON.stringify(first));
  const runId = first.value.run.id;
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_session"
      && h.store.listDeliveries(runId).some((d) => d.kind === "persona_feedback" && d.state === "delivered"),
    "Round 1 should fail Persona and deliver feedback",
  );
  const feedbackPacket = h.store.listDeliveries(runId).find((d) => d.kind === "persona_feedback")!;
  assert.match(feedbackPacket.payload, /Prepare the pull request draft for review/);

  // Agent edits code and stages new command evidence for round 2, WITHOUT restaging PR draft.
  writeFileSync(join(checkout, "README.md"), "# Fixture updated for round 2\n");
  h.contentTree.oid = (await captureWorktreeTree(checkout)).treeOid;
  const r2Cmd = "ok 1 - round 2 fix verified\n";
  h.store.stageWorkflowEvidence(bound.value.noteKey, [{
    id: "cmd-r2",
    clientItemId: "round2-cmd",
    sourceKind: "command",
    evidenceKind: "text",
    sourceRoot: checkout,
    sourceLocator: "node --test test/fix.test.ts",
    inlineContent: r2Cmd,
    commandExitCode: 0,
    displayName: "node --test test/fix.test.ts",
    caption: "Round 2 focused test",
    repositoryScope: "repo-01",
    mimeType: "text/plain",
    bytes: Buffer.byteLength(r2Cmd),
    sha256: createHash("sha256").update(r2Cmd).digest("hex"),
  }], Date.now());
  h.setVerdict(() => "pass");
  h.reportIdle();

  // Automatic round-2 resumption hits stale_checkout in validateCaptureDraft.
  await h.manager.sweepResumptions(SETTLED());
  const staleRun = h.store.getRun(runId)!;
  assert.equal(staleRun.status, "blocked");
  assert.equal(staleRun.currentPhase, "pull_request_draft_capture");
  const staleGate = staleRun.gateState as Record<string, unknown>;
  assert.equal(staleGate.code, PULL_REQUEST_DRAFT_STALE_CHECKOUT_CODE);
  assert.equal(staleGate.priorStagedRevision, 1);

  await waitFor(
    () => h.store.listDeliveries(runId).some((d) =>
      d.kind === "pull_request_draft_capture_repair" && d.state === "delivered"),
    "Stale checkout repair packet should be delivered automatically",
  );
  const staleDelivery = h.store.listDeliveries(runId).find((d) => d.kind === "pull_request_draft_capture_repair")!;
  assert.match(staleDelivery.payload, /checkout changed after the earlier draft was staged/i);
  assert.ok(staleDelivery.payload.includes(selected.writing.digest));

  // Sweeping before restaging MUST NOT spin or consume an attempt.
  const countBeforeRestage = h.store.listSubmissions(runId).length;
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(runId).length, countBeforeRestage);

  // Even if the checkout is restored to match the earlier draft's tree without restaging,
  // the unchanged stagedRevision <= priorStagedRevision guard MUST still prevent reservation.
  writeFileSync(join(checkout, "README.md"), "# Fixture\n");
  h.contentTree.oid = (await captureWorktreeTree(checkout)).treeOid;
  h.reportIdle();
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(runId).length, countBeforeRestage);

  // Restore round-2 checkout edits, then reaffirm/restage draft for the updated checkout and settle idle.
  writeFileSync(join(checkout, "README.md"), "# Fixture updated for round 2\n");
  h.contentTree.oid = (await captureWorktreeTree(checkout)).treeOid;
  await stageDraftForSlot(h, "repo-01", {
    title: "fix: initial attempt",
    body: "## Summary\n\nUpdated for round 2.\n\n## Verification\n\nTests.",
  });
  h.reportIdle();

  await h.manager.sweepResumptions(SETTLED());
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_action",
    "Restaging draft on round 2 should automatically resume and reach Pull Request action",
  );

  const repaired = h.store.latestSubmission(runId)!;
  assert.equal(repaired.round, 2);
  assert.equal(repaired.segment, 1);
  assert.equal(repaired.refinementReason, "pull_request_draft_capture");
  // Coverage-selection provenance reader agrees with the producer when skipping the uncaptured failed parent.
  const selection = submissionCoverageSelection(h.store, repaired);
  assert.ok(selection, "submissionCoverageSelection should accept a repaired submission that skipped an uncaptured failed parent");
  assert.equal(selection.sourceSubmissionId, first.value.submission.id);
  // Preserves BOTH round 2's reserved command output AND round 1's inherited screenshot!
  assert.deepEqual(
    h.store.listSubmissionTextArtifacts(repaired.id).map((a) => a.displayName),
    ["node --test test/fix.test.ts"],
  );
  assert.deepEqual(
    h.store.listSubmissionImages(repaired.id).map((img) => img.displayName),
    ["round1.png"],
  );
});

test("bounded retries exhaust cleanly, idle sessions stall cleanly, and restart recovery is idempotent", async (t) => {
  const checkout = initGitCheckout("pr-draft-capture-bounds-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => {
    changeWriting(null);
    preview(false);
  });
  changeWriting("Include Summary.");

  // 1. Exhaustion after WORKFLOW_CAPTURE_REPAIR_LIMIT (3) repeated stale-checkout failures.
  const h = await harness("pr-draft-capture-exhaust", {
    pullRequest: true,
    checkout,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    capturePullRequestCandidateCheckout: captureWorktreeTree,
    assessPullRequestDraft: async () => ({ kind: "ok", value: { verdict: "pass", summary: "OK." } }),
  });
  t.after(() => h.stop());
  h.reportIdle();
  h.captureHead.sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim();
  h.contentTree.oid = (await captureWorktreeTree(checkout)).treeOid;

  const bound = h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: h.sessionId,
    deliveryMode: "live",
  });
  assert.ok(bound.ok);

  const initial = await h.manager.submit(bound.value.id, { requestId: "exhaust-start" });
  assert.equal(initial.ok, false);
  const runId = h.store.activeRunForBinding(bound.value.id)!.id;

  await waitFor(
    () => h.store.listDeliveries(runId).filter((d) =>
      d.kind === "pull_request_draft_capture_repair" && d.state === "delivered").length === 1,
    "Initial repair delivery should land",
  );
  // Staging a draft and mutating the checkout before settling MUST NOT reserve or burn a retry.
  await stageDraftForSlot(h, "repo-01", { title: "fix: stale before settle", body: "Stale body" });
  writeFileSync(join(checkout, "README.md"), "# Mutated before settling\n");
  h.contentTree.oid = (await captureWorktreeTree(checkout)).treeOid;
  h.reportIdle();
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(runId).length, 1);
  assert.equal(
    workflowPreparationRecovery({
      status: h.store.getRun(runId)!.status,
      phase: h.store.getRun(runId)!.currentPhase,
      gateState: h.store.getRun(runId)!.gateState,
    })?.attempts,
    0,
  );

  for (let attempt = 1; attempt <= WORKFLOW_CAPTURE_REPAIR_LIMIT; attempt += 1) {
    await waitFor(
      () => h.store.listDeliveries(runId).filter((d) =>
        d.kind === "pull_request_draft_capture_repair" && d.state === "delivered").length === attempt,
      `Repair delivery ${attempt} should land`,
    );
    // Stage draft matching the live worktree so readiness passes, then simulate a checkout change
    // occurring during capture (divergent captured tree OID) so validateCaptureDraft refuses it.
    await stageDraftForSlot(h, "repo-01", { title: `fix: try ${attempt}`, body: `Body ${attempt}` });
    h.contentTree.oid = createHash("sha1").update(`mid-capture-drift-${attempt}`).digest("hex");
    h.reportIdle();
    await h.manager.sweepResumptions(SETTLED());
  }

  const exhaustedRun = h.store.getRun(runId)!;
  assert.equal(exhaustedRun.status, "blocked");
  assert.equal(exhaustedRun.currentPhase, "pull_request_draft_capture");
  const exhaustedRec = workflowPreparationRecovery({
    status: exhaustedRun.status,
    phase: exhaustedRun.currentPhase,
    gateState: exhaustedRun.gateState,
  });
  assert.equal(exhaustedRec?.kind, "pr_draft");
  assert.equal(exhaustedRec?.state, "exhausted");
  assert.equal(exhaustedRec?.attempts, WORKFLOW_CAPTURE_REPAIR_LIMIT);
  // No 4th repair packet is sent; operator recovery choices & posture are restored.
  assert.equal(
    h.store.listDeliveries(runId).filter((d) => d.kind === "pull_request_draft_capture_repair").length,
    WORKFLOW_CAPTURE_REPAIR_LIMIT,
  );
  const exhaustedDetail = h.store.runDetail(runId)!;
  assert.notEqual(recoveryChoicesFor(exhaustedDetail), null);
  const exhaustedPosture = runPosture(exhaustedDetail);
  assert.equal(exhaustedPosture?.tone, "yours");
  assert.match(exhaustedPosture?.sentence ?? "", /stopped after 3 attempts/i);

  // Additional sweeps do not loop even after staging a valid draft.
  await stageDraftForSlot(h, "repo-01", { title: "fix: late", body: "Late" });
  h.reportIdle();
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(runId).length, WORKFLOW_CAPTURE_REPAIR_LIMIT + 1);

  // 2. Stalling after idle limit without staging a draft.
  const hStall = await harness("pr-draft-capture-stall", {
    pullRequest: true,
    checkout,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
  });
  t.after(() => hStall.stop());
  hStall.reportIdle();
  const stallBound = hStall.manager.createBinding({
    workflowVersionId: hStall.versionId,
    sessionId: hStall.sessionId,
    deliveryMode: "live",
  });
  assert.ok(stallBound.ok);
  await hStall.manager.submit(stallBound.value.id, { requestId: "stall-start" });
  const stallRunId = hStall.store.activeRunForBinding(stallBound.value.id)!.id;
  await waitFor(
    () => hStall.store.listDeliveries(stallRunId).some((d) =>
      d.kind === "pull_request_draft_capture_repair" && d.state === "delivered"),
    "Stall fixture repair delivery should land",
  );
  const t0 = SETTLED();
  await hStall.manager.sweepResumptions(t0);
  const midRec = workflowPreparationRecovery({
    status: hStall.store.getRun(stallRunId)!.status,
    phase: hStall.store.getRun(stallRunId)!.currentPhase,
    gateState: hStall.store.getRun(stallRunId)!.gateState,
  });
  assert.equal(midRec?.state, "pending");
  assert.equal(typeof midRec?.idleSince, "number");
  const observedIdleSince = midRec!.idleSince!;
  assert.ok(
    observedIdleSince <= t0,
    `Recorded idleSince (${observedIdleSince}) should not be after explicit sweep time (${t0})`,
  );

  // Just before the idle limit remains pending regardless of whether the interval or explicit sweep recorded idleSince.
  await hStall.manager.sweepResumptions(observedIdleSince + WORKFLOW_CAPTURE_REPAIR_IDLE_LIMIT_MS - 1);
  assert.equal(
    workflowPreparationRecovery({
      status: hStall.store.getRun(stallRunId)!.status,
      phase: hStall.store.getRun(stallRunId)!.currentPhase,
      gateState: hStall.store.getRun(stallRunId)!.gateState,
    })?.state,
    "pending",
  );

  await hStall.manager.sweepResumptions(observedIdleSince + WORKFLOW_CAPTURE_REPAIR_IDLE_LIMIT_MS);
  const stalledRun = hStall.store.getRun(stallRunId)!;
  const stalledRec = workflowPreparationRecovery({
    status: stalledRun.status,
    phase: stalledRun.currentPhase,
    gateState: stalledRun.gateState,
  });
  assert.equal(stalledRec?.state, "stalled");
  assert.ok(hStall.store.listEvents(stallRunId).some((e) => e.kind === "pull_request_draft_capture_repair_stalled"));
  const stalledDetail = hStall.store.runDetail(stallRunId)!;
  assert.notEqual(recoveryChoicesFor(stalledDetail), null);
  assert.equal(runPosture(stalledDetail)?.tone, "yours");
  assert.match(runPosture(stalledDetail)?.sentence ?? "", /no draft was staged within 15 minutes/i);

  // 3. Stalled negative control: restarting does not duplicate deliveries or resume a stalled run.
  await hStall.restartWorkflowManager();
  await hStall.settle();
  assert.equal(
    hStall.store.listDeliveries(stallRunId).filter((d) => d.kind === "pull_request_draft_capture_repair").length,
    1,
  );
  assert.equal(
    workflowPreparationRecovery({
      status: hStall.store.getRun(stallRunId)!.status,
      phase: hStall.store.getRun(stallRunId)!.currentPhase,
      gateState: hStall.store.getRun(stallRunId)!.gateState,
    })?.state,
    "stalled",
  );

  // 4. Restart recovery on a pending PR draft capture repair recovers delivery cleanly and stays idempotent.
  const hRestart = await harness("pr-draft-capture-restart", {
    pullRequest: true,
    checkout,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
  });
  t.after(() => hRestart.stop());
  hRestart.reportIdle();
  const restartBound = hRestart.manager.createBinding({
    workflowVersionId: hRestart.versionId,
    sessionId: hRestart.sessionId,
    deliveryMode: "live",
  });
  assert.ok(restartBound.ok);
  // Seed the pending pull_request_draft_capture failure before any delivery starts
  // (modeling a daemon crash between failEvidencePreparation and preparePullRequestDraftCaptureRepair).
  const restartRunId = randomUUID();
  const restartSubId = randomUUID();
  const restartNow = Date.now();
  const restartTrigger = `manual:${restartBound.value.id}:restart-pending-start`;
  const [seeded] = hRestart.store.reserveManualSubmissionGroup([{
    run: {
      id: restartRunId,
      binding: restartBound.value,
      triggerSource: "manual",
      triggerKey: restartTrigger,
      now: restartNow,
      intent: {
        rawGoal: "Stage PR draft and complete review.",
        refinedGoal: "Stage PR draft and complete review.",
        sourceNoteKey: restartBound.value.noteKey,
        decisions: [],
        frozenAt: restartNow,
      },
    },
    submission: {
      id: restartSubId,
      triggerSource: "manual",
      triggerKey: restartTrigger,
      evidenceGroupKey: `manual:${restartBound.value.noteKey}:restart-pending-start`,
      context: {},
      evidence: {},
      now: restartNow,
    },
  }]);
  assert.ok(seeded && !seeded.active && !("expired" in seeded.reservation));
  hRestart.store.failEvidencePreparation({
    submissionId: restartSubId,
    kind: "pr_draft",
    detail: {
      error: "Prepare and stage the pull request draft for repo-01 before review using get_pull_request_writing and stage_pull_request_draft.",
      code: PULL_REQUEST_DRAFT_MISSING_CODE,
      repoSlot: "repo-01",
      priorStagedRevision: 0,
    },
    now: restartNow,
    automatic: true,
  });
  assert.equal(hRestart.injected.length, 0);
  assert.equal(hRestart.store.listDeliveries(restartRunId).length, 0);

  await hRestart.restartWorkflowManager();
  await hRestart.settle();
  assert.equal(hRestart.injected.length, 1);
  assert.equal(
    hRestart.store.listDeliveries(restartRunId).filter((d) =>
      d.kind === "pull_request_draft_capture_repair" && d.state === "delivered").length,
    1,
  );
  // A second restart stays idempotent and sends no duplicate repair packet.
  await hRestart.restartWorkflowManager();
  await hRestart.settle();
  assert.equal(hRestart.injected.length, 1);
  assert.equal(
    hRestart.store.listDeliveries(restartRunId).filter((d) =>
      d.kind === "pull_request_draft_capture_repair").length,
    1,
  );

  // 5. Post-await race guard: if the session resumes work or opens an operator question while
  // draftRepairReady awaits the live checkout probe, no repair child is reserved.
  let raceMode: "none" | "working" | "question" = "none";
  let questionHeld = false;
  let hRaceRef: Harness | null = null;
  const hRace = await harness("pr-draft-capture-post-await-race", {
    pullRequest: true,
    checkout,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    capturePullRequestCandidateCheckout: async (dir) => {
      const result = await captureWorktreeTree(dir);
      if (raceMode === "working") {
        hRaceRef?.reportWorking();
      } else if (raceMode === "question") {
        questionHeld = true;
      }
      return result;
    },
  });
  hRaceRef = hRace;
  t.after(() => hRace.stop());
  t.mock.method(hRace.registry, "completionHeldByQuestion", () => questionHeld);
  hRace.reportIdle();
  const raceBound = hRace.manager.createBinding({
    workflowVersionId: hRace.versionId,
    sessionId: hRace.sessionId,
    deliveryMode: "live",
  });
  assert.ok(raceBound.ok);
  await hRace.manager.submit(raceBound.value.id, { requestId: "race-start" });
  const raceRunId = hRace.store.activeRunForBinding(raceBound.value.id)!.id;
  await waitFor(
    () => hRace.store.listDeliveries(raceRunId).some((d) =>
      d.kind === "pull_request_draft_capture_repair" && d.state === "delivered"),
    "Race fixture repair delivery should land",
  );
  await stageDraftForSlot(hRace, "repo-01", { title: "fix: race", body: "Race body" });

  // Case A: session resumes working mid-probe -> no reservation.
  raceMode = "working";
  hRace.reportIdle();
  await hRace.manager.sweepResumptions(SETTLED());
  assert.equal(hRace.store.listSubmissions(raceRunId).length, 1);
  assert.equal(hRace.store.getRun(raceRunId)?.currentPhase, "pull_request_draft_capture");

  // Case B: operator question opens mid-probe -> no reservation and records session_needs_you.
  raceMode = "question";
  questionHeld = false;
  hRace.reportIdle();
  await hRace.manager.sweepResumptions(SETTLED());
  assert.equal(hRace.store.listSubmissions(raceRunId).length, 1);
  assert.ok(
    hRace.store.listEvents(raceRunId).some((e) =>
      e.kind === "resumption_withheld"
      && (e.payload as Record<string, unknown>).reason === "session_needs_you"),
  );
});

test("multi-repo repair enforces repository scope isolation and preserves only scoped evidence", async (t) => {
  const repo1 = initGitCheckout("pr-draft-scope-repo1-");
  const repo2 = initGitCheckout("pr-draft-scope-repo2-");
  allowFixtureCheckout(t, repo1, repo2);
  preview(true);
  t.after(() => {
    changeWriting(null);
    preview(false);
  });
  changeWriting("Include Summary.");

  const h = await harness("pr-draft-scope-multi", {
    pullRequest: true,
    checkout: repo1,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    assessPullRequestDraft: async () => ({ kind: "ok", value: { verdict: "pass", summary: "OK." } }),
  });
  t.after(() => h.stop());
  h.reportIdle();

  const tasks = new TaskManager(h.registry);
  const createdTask = tasks.create({
    kind: "ship",
    title: "Multi-repo fix",
    intent: "Fix repo1 and repo2",
    repoRoot: repo1,
    backlog: true,
    workflowId: null,
  });
  h.registry.upsertTask({
    ...createdTask,
    status: "running",
    sessionId: h.sessionId,
    worktreePath: repo1,
    extraRepos: [{
      repoRoot: repo2,
      worktreePath: repo2,
      baseSha: null,
      branch: "feature",
      provider: "git",
      worktreeLeaseId: null,
      prUrl: null,
      prState: null,
      mergedAt: null,
    }],
  });

  const primary = h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: h.sessionId,
    deliveryMode: "live",
  });
  assert.ok(primary.ok);
  const secondary = h.store.insertBinding({
    ...primary.value,
    id: "binding-repo-02",
    sessionId: h.sessionId,
    repoRoot: repo2,
    sessionRepoRoot: repo2,
    sessionCwd: repo2,
    now: Date.now(),
  });

  // Stage scoped command evidence for repo-01, repo-02, and all.
  const now = Date.now();
  const mkCmd = (id: string, clientItemId: string, scope: "repo-01" | "repo-02" | "all", root: string, out: string) => ({
    id,
    clientItemId,
    sourceKind: "command" as const,
    evidenceKind: "text" as const,
    sourceRoot: root,
    sourceLocator: `verify ${clientItemId}`,
    inlineContent: out,
    commandExitCode: 0,
    displayName: `verify ${clientItemId}`,
    caption: `Proof for ${scope}`,
    repositoryScope: scope,
    mimeType: "text/plain" as const,
    bytes: Buffer.byteLength(out),
    sha256: createHash("sha256").update(out).digest("hex"),
  });
  h.store.stageWorkflowEvidence(primary.value.noteKey, [
    mkCmd(randomUUID(), "item-r1", "repo-01", repo1, "repo1 ok\n"),
    mkCmd(randomUUID(), "item-r2", "repo-02", repo2, "repo2 ok\n"),
    mkCmd(randomUUID(), "item-all", "all", repo1, "all ok\n"),
  ], now);

  // Submit secondary (repo-02) WITHOUT staging repo-02's PR draft.
  const submitted = await h.manager.submit(secondary.id, { requestId: "multi-r2-submit" });
  assert.equal(submitted.ok, false);
  const run2 = h.store.activeRunForBinding(secondary.id)!;
  assert.equal(run2.currentPhase, "pull_request_draft_capture");
  assert.equal((run2.gateState as Record<string, unknown>).repoSlot, "repo-02");

  await waitFor(
    () => h.store.listDeliveries(run2.id).some((d) =>
      d.kind === "pull_request_draft_capture_repair" && d.state === "delivered"),
    "repo-02 repair packet should deliver",
  );
  const delivery = h.store.listDeliveries(run2.id).find((d) => d.kind === "pull_request_draft_capture_repair")!;
  assert.match(delivery.payload, /repo-02/);

  // Staging a draft for repo-01 MUST NOT trigger repo-02 resumption.
  await stageDraftForSlot(h, "repo-01", { title: "fix(repo1): unrelated", body: "## Summary\n\nRepo 1." });
  h.reportIdle();
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(run2.id).length, 1);

  // Staging repo-02's draft resumes repo-02 and preserves ONLY repo-02 + all evidence.
  await stageDraftForSlot(h, "repo-02", { title: "fix(repo2): scoped", body: "## Summary\n\nRepo 2." });
  h.reportIdle();
  await h.manager.sweepResumptions(SETTLED());
  await waitFor(
    () => h.store.getRun(run2.id)?.status === "waiting_for_action",
    "repo-02 should resume and pass after its own draft is staged",
  );
  const repaired = h.store.latestSubmission(run2.id)!;
  const artifacts = h.store.listSubmissionTextArtifacts(repaired.id).map((a) => a.displayName).sort();
  assert.deepEqual(artifacts, ["verify item-all", "verify item-r2"]);
});

test("non-repairable capture errors and manual/preview modes stay distinct without automatic repair loops", async (t) => {
  const checkout = initGitCheckout("pr-draft-capture-nonrepairable-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => {
    changeWriting(null);
    preview(false);
  });
  changeWriting("Include Summary.");

  // 1. Preflight unavailable stays blocked in capture_error with NO preparationRecovery or repair delivery.
  const hUnavailable = await harness("pr-draft-nonrepair-unavail", {
    pullRequest: true,
    checkout,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    assessPullRequestDraft: async () => ({ kind: "failed", cause: "transport", reason: "Model offline" }),
  });
  t.after(() => hUnavailable.stop());
  hUnavailable.reportIdle();
  const b1 = hUnavailable.manager.createBinding({
    workflowVersionId: hUnavailable.versionId,
    sessionId: hUnavailable.sessionId,
    deliveryMode: "live",
  });
  assert.ok(b1.ok);
  await stageDraftForSlot(hUnavailable, "repo-01", { title: "fix: x", body: "## Summary\n\nX." });
  const r1 = await hUnavailable.manager.submit(b1.value.id, { requestId: "nonrepair-unavail" });
  assert.equal(r1.ok, false);
  const run1 = hUnavailable.store.activeRunForBinding(b1.value.id)!;
  assert.equal(run1.currentPhase, "capture_error");
  assert.equal(workflowPreparationRecovery({ status: run1.status, phase: run1.currentPhase, gateState: run1.gateState }), null);
  assert.deepEqual(hUnavailable.store.listDeliveries(run1.id), []);

  // 2. Scope/episode mismatch stays blocked in capture_error with NO automatic repair.
  const hScope = await harness("pr-draft-nonrepair-scope", {
    pullRequest: true,
    checkout,
    resumptionPolicy: "auto",
    deliveryMode: "live",
  });
  t.after(() => hScope.stop());
  hScope.reportIdle();
  const b2 = hScope.manager.createBinding({
    workflowVersionId: hScope.versionId,
    sessionId: hScope.sessionId,
    deliveryMode: "live",
  });
  assert.ok(b2.ok);
  const selected = await stageDraftForSlot(hScope, "repo-01", { title: "fix: wrong episode", body: "Body" });
  const staged = hScope.store.readStagedPullRequestDraft(b2.value.id, "repo-01")!;
  hScope.store.writeStagedPullRequestDraft(b2.value.id, { ...staged, episode: "foreign-episode-id", writing: selected.writing });
  const r2 = await hScope.manager.submit(b2.value.id, { requestId: "nonrepair-scope" });
  assert.equal(r2.ok, false);
  assert.match(r2.message, /different work episode or checkout/);
  const run2 = hScope.store.activeRunForBinding(b2.value.id)!;
  assert.equal(run2.currentPhase, "capture_error");
  assert.equal(workflowPreparationRecovery({ status: run2.status, phase: run2.currentPhase, gateState: run2.gateState }), null);
  assert.deepEqual(hScope.store.listDeliveries(run2.id), []);

  // 3. Manual resumption policy stays in capture_error (no auto repair), and manual resubmit preserves reserved evidence.
  const hManual = await harness("pr-draft-manual-preserve", {
    pullRequest: true,
    checkout,
    resumptionPolicy: "manual",
    deliveryMode: "live",
    assessPullRequestDraft: async () => ({ kind: "ok", value: { verdict: "pass", summary: "OK." } }),
  });
  t.after(() => hManual.stop());
  hManual.reportIdle();
  const b3 = hManual.manager.createBinding({
    workflowVersionId: hManual.versionId,
    sessionId: hManual.sessionId,
    deliveryMode: "live",
  });
  assert.ok(b3.ok);
  const manualOut = "ok 1 - manual proof\n";
  hManual.store.stageWorkflowEvidence(b3.value.noteKey, [{
    id: "cmd-manual",
    clientItemId: "manual-proof",
    sourceKind: "command",
    evidenceKind: "text",
    sourceRoot: checkout,
    sourceLocator: "node --test test/manual.test.ts",
    inlineContent: manualOut,
    commandExitCode: 0,
    displayName: "node --test test/manual.test.ts",
    caption: "Manual proof",
    repositoryScope: "repo-01",
    mimeType: "text/plain",
    bytes: Buffer.byteLength(manualOut),
    sha256: createHash("sha256").update(manualOut).digest("hex"),
  }], Date.now());
  const r3 = await hManual.manager.submit(b3.value.id, { requestId: "manual-initial" });
  assert.equal(r3.ok, false);
  const run3 = hManual.store.activeRunForBinding(b3.value.id)!;
  assert.equal(run3.currentPhase, "capture_error");
  assert.equal((run3.gateState as Record<string, unknown>).code, PULL_REQUEST_DRAFT_MISSING_CODE);
  assert.equal(workflowPreparationRecovery({ status: run3.status, phase: run3.currentPhase, gateState: run3.gateState }), null);
  assert.deepEqual(hManual.store.listDeliveries(run3.id), []);

  // Operator/session stages draft and manually clicks resubmit: reserved evidence carries forward!
  await stageDraftForSlot(hManual, "repo-01", { title: "fix: manual", body: "## Summary\n\nManual." });
  const manualRetry = await hManual.manager.resubmit(run3.id, { requestId: "manual-retry" });
  assert.ok(manualRetry.ok, JSON.stringify(manualRetry));
  assert.deepEqual(
    hManual.store.listSubmissionTextArtifacts(manualRetry.value.submission.id).map((a) => a.displayName),
    ["node --test test/manual.test.ts"],
  );

  // 3b. Preview delivery mode with automatic resumption stays in capture_error with no auto repair.
  const hPreviewDelivery = await harness("pr-draft-preview-delivery", {
    pullRequest: true,
    checkout,
    resumptionPolicy: "auto",
    deliveryMode: "preview",
  });
  t.after(() => hPreviewDelivery.stop());
  hPreviewDelivery.reportIdle();
  const bPreview = hPreviewDelivery.manager.createBinding({
    workflowVersionId: hPreviewDelivery.versionId,
    sessionId: hPreviewDelivery.sessionId,
    deliveryMode: "preview",
  });
  assert.ok(bPreview.ok);
  const rPreview = await hPreviewDelivery.manager.submit(bPreview.value.id, { requestId: "preview-delivery-initial" });
  assert.equal(rPreview.ok, false);
  const runPreview = hPreviewDelivery.store.activeRunForBinding(bPreview.value.id)!;
  assert.equal(runPreview.status, "blocked");
  assert.equal(runPreview.currentPhase, "capture_error");
  assert.equal((runPreview.gateState as Record<string, unknown>).code, PULL_REQUEST_DRAFT_MISSING_CODE);
  assert.equal(
    workflowPreparationRecovery({ status: runPreview.status, phase: runPreview.currentPhase, gateState: runPreview.gateState }),
    null,
  );
  await hPreviewDelivery.manager.sweepResumptions(SETTLED());
  assert.deepEqual(hPreviewDelivery.store.listDeliveries(runPreview.id), []);

  // 4. Manual resubmit after real delivery_refused and delivery_blocked paths following PR draft capture failure
  // preserves reserved evidence.
  for (const deliveryPhase of ["delivery_refused", "delivery_blocked"] as const) {
    const hDel = await harness(`pr-draft-${deliveryPhase}`, {
      pullRequest: true,
      checkout,
      resumptionPolicy: "auto",
      deliveryMode: "live",
      refuseInject: deliveryPhase === "delivery_refused",
      assessPullRequestDraft: async () => ({ kind: "ok", value: { verdict: "pass", summary: "OK." } }),
    });
    t.after(() => hDel.stop());
    const savedLiveEnabled = getWorkflowPolicy().liveEnabled;
    hDel.reportIdle();
    const bDel = hDel.manager.createBinding({
      workflowVersionId: hDel.versionId,
      sessionId: hDel.sessionId,
      deliveryMode: "live",
    });
    assert.ok(bDel.ok);
    if (deliveryPhase === "delivery_blocked") {
      // Disabling live delivery authorization after binding triggers the real pre-send deliveryBlock
      // ("live_not_authorized") so the repair packet transitions the run to blocked / delivery_blocked.
      patchWorkflowPolicy({ liveEnabled: false });
      t.after(() => patchWorkflowPolicy({ liveEnabled: savedLiveEnabled }));
    }
    const delOut = `ok 1 - ${deliveryPhase} proof\n`;
    hDel.store.stageWorkflowEvidence(bDel.value.noteKey, [{
      id: `cmd-${deliveryPhase}`,
      clientItemId: `proof-${deliveryPhase}`,
      sourceKind: "command",
      evidenceKind: "text",
      sourceRoot: checkout,
      sourceLocator: `node --test test/${deliveryPhase}.test.ts`,
      inlineContent: delOut,
      commandExitCode: 0,
      displayName: `node --test test/${deliveryPhase}.test.ts`,
      caption: `Proof for ${deliveryPhase}`,
      repositoryScope: "repo-01",
      mimeType: "text/plain",
      bytes: Buffer.byteLength(delOut),
      sha256: createHash("sha256").update(delOut).digest("hex"),
    }], Date.now());
    const init = await hDel.manager.submit(bDel.value.id, { requestId: `init-${deliveryPhase}` });
    assert.equal(init.ok, false);
    const delRun = hDel.store.activeRunForBinding(bDel.value.id)!;
    await waitFor(
      () => hDel.store.getRun(delRun.id)?.currentPhase === deliveryPhase,
      `Repair delivery failure should move the run to ${deliveryPhase}`,
    );
    await hDel.settle();
    if (deliveryPhase === "delivery_blocked") {
      patchWorkflowPolicy({ liveEnabled: savedLiveEnabled });
    }
    await stageDraftForSlot(hDel, "repo-01", { title: `fix: ${deliveryPhase}`, body: "## Summary\n\nRecovered." });
    assert.equal(hDel.store.getRun(delRun.id)?.currentPhase, deliveryPhase);
    const recovered = await hDel.manager.resubmit(delRun.id, { requestId: `resubmit-${deliveryPhase}` });
    assert.ok(recovered.ok, JSON.stringify(recovered));
    assert.deepEqual(
      hDel.store.listSubmissionTextArtifacts(recovered.value.submission.id).map((a) => a.displayName),
      [`node --test test/${deliveryPhase}.test.ts`],
    );
  }
});

test("launch and repair handoff guidance covers PR-preparing workflows across task kinds and repair packets", async (t) => {
  preview(true);
  t.after(() => preview(false));

  const mkTask = (kind: Task["kind"], workflowId: string | null): Task => ({
    id: `task-${kind}`,
    kind,
    status: "queued",
    title: "Test task",
    intent: "Do the work.",
    repoRoot: "/repo",
    worktreePath: "/repo",
    extraRepos: [],
    workflowId,
    labels: [],
    priority: 0,
    createdAt: 1,
    updatedAt: 1,
  } as unknown as Task);

  // Document and chat tasks receive PR draft instructions when their selected workflow prepares a PR.
  const docWithPr = withTaskKindContract(mkTask("document", "wf-doc"), "Update docs.", {
    workflowPullRequestDraft: true,
  });
  assert.match(docWithPr, /## Prepare the pull request draft for review/);

  const chatWithPr = withTaskKindContract(mkTask("chat", "wf-review"), "Review changes.", {
    workflowPullRequestDraft: true,
  });
  assert.match(chatWithPr, /## Prepare the pull request draft for review/);

  const shipWithoutPr = withTaskKindContract(mkTask("ship", "wf-no-pr"), "Implement feature.", {
    workflowPullRequestDraft: false,
  });
  assert.doesNotMatch(shipWithoutPr, /## Prepare the pull request draft for review/);

  // Dispatch forwards published workflow PR draft eligibility into the first-turn prompt for non-ship tasks.
  const dispatchRepo = realpathSync(tempDir("pr-draft-dispatch-doc-"));
  seedGitRepo(dispatchRepo, { branch: "main", files: { "README.md": "# Docs\n" } });
  const hDispatch = await harness("pr-draft-dispatch-doc", {
    pullRequest: true,
    checkout: dispatchRepo,
    deliveryMode: "live",
  });
  t.after(() => hDispatch.stop());
  const publishedWorkflowId = hDispatch.store.getWorkflowVersionById(hDispatch.versionId)!.workflowId;
  assert.equal(hDispatch.manager.preparesPullRequest(publishedWorkflowId), true);

  const prevClaudeBin = process.env.MISSION_CLAUDE_BIN;
  const prevMcpServer = process.env.MISSION_MCP_SERVER;
  const dummyMcpServer = join(tempDir("pr-draft-dispatch-mcp-"), "server.mjs");
  writeFileSync(dummyMcpServer, "// fixture\n");
  process.env.MISSION_CLAUDE_BIN = "/bin/echo";
  process.env.MISSION_MCP_SERVER = dummyMcpServer;
  t.after(() => {
    if (prevClaudeBin === undefined) delete process.env.MISSION_CLAUDE_BIN;
    else process.env.MISSION_CLAUDE_BIN = prevClaudeBin;
    if (prevMcpServer === undefined) delete process.env.MISSION_MCP_SERVER;
    else process.env.MISSION_MCP_SERVER = prevMcpServer;
  });

  const dispatchRegistry = new Registry();
  const dispatchedStarts: Parameters<SdkSupervisor["start"]>[0][] = [];
  const fakeSupervisor = {
    async start(input: Parameters<SdkSupervisor["start"]>[0]) {
      dispatchedStarts.push(input);
      const session = dispatchRegistry.registerSdkSession({
        id: `sdk:doc-pr-${dispatchedStarts.length}`,
        agent: input.agent,
        name: input.name,
        cwd: input.cwd,
      });
      return { ...session, acceptedPromptFingerprint: null };
    },
    async stop(): Promise<void> {},
    taskLiveness: () => null,
  } as unknown as SdkSupervisor;
  dispatchRegistry.upsertTask(makeFixtureTask({
    id: "doc-pr-workflow-dispatch",
    kind: "document",
    agent: "claude",
    status: "backlog",
    repoRoot: dispatchRepo,
    workflowId: publishedWorkflowId,
    intent: "Update operator docs.",
  }));
  await new Dispatcher(dispatchRegistry, async () => {}, {
    resolveRuntime: () => "sdk",
    supervisor: fakeSupervisor,
    missionMcpDescriptor: async () => ({
      serverName: "mission-control",
      command: "/usr/bin/node",
      args: [dummyMcpServer],
      env: {},
    }),
    verifyMissionMcpTools: async () => ({ ok: true }),
    workflowPullRequestDraftEnabled: (task) =>
      Boolean(task.workflowId && hDispatch.manager.preparesPullRequest(task.workflowId)),
  }).dispatch("doc-pr-workflow-dispatch");
  assert.equal(dispatchedStarts.length, 1, dispatchRegistry.getTask("doc-pr-workflow-dispatch")?.error ?? "expected SDK dispatch");
  assert.match(dispatchedStarts[0]!.prompt, /## Prepare the pull request draft for review/);

  // Repair packet after an unchanged round 1 (pullRequestDraft === null) still instructs staging for round 2.
  const version = {
    id: "v1",
    workflowId: "wf",
    version: 1,
    graph: { nodes: [{ id: "p1", kind: "persona", personaId: "p1", persona: { id: "p1", name: "Reviewer" } }], edges: [] },
    completionPolicy: { kind: "none" },
  } as unknown as WorkflowVersion;
  const baseContext = {
    ...fallbackWorkflowContext({
      primaryGoal: { rawPrompt: "Do the work.", refined: "Do the work.", sourceNoteKey: "note-1" },
      humanDecisions: [],
      session: { name: "s1", agent: "claude", cwd: "/repo", branch: "feature" },
      evidence: {
        headSha: "a".repeat(40),
        diff: "",
        diffTruncated: false,
        diffFingerprint: "diff-1",
        workingTreeDirty: false,
        workingTreeStatus: [],
        workingTreeStatusTruncated: false,
        standards: [],
        standardsTruncated: false,
        transcript: [],
        transcriptTruncated: false,
        transcriptAnchor: 0,
      },
      priorPersonaFeedback: [],
    }, "test"),
    pullRequestDraft: null,
  };
  const submission = {
    id: "sub-1",
    runId: "run-1",
    round: 1,
    segment: 0,
    evidenceFingerprint: "abcdef1234567890",
    context: baseContext,
  } as unknown as WorkflowSubmission;
  const run = { id: "run-1" } as unknown as WorkflowRun;
  const feedback = renderWorkflowFeedback({
    workflowName: "No-Mistakes",
    version,
    run,
    submission,
    attempts: [],
  });
  assert.match(feedback.payload, /## Prepare the pull request draft for review/);

  // Inspector restart-workflow feedback includes PR draft staging instructions when required; inspector_only omits them.
  const inspectorRestart = renderInspectorFeedback({
    workflowName: "No-Mistakes",
    workflowVersion: 1,
    runId: "run-1",
    submissionRound: 1,
    originalGoal: "Do the work.",
    prUrl: "https://github.com/org/repo/pull/1",
    targetHeadSha: "a".repeat(40),
    inspectorRound: 1,
    reviewPosture: "live",
    policy: "restart_workflow",
    findings: [],
    workflowEvidence: true,
    pullRequestDraftRequired: true,
  });
  assert.match(inspectorRestart.payload, /## Prepare the pull request draft for review/);

  const inspectorOnly = renderInspectorFeedback({
    workflowName: "No-Mistakes",
    workflowVersion: 1,
    runId: "run-1",
    submissionRound: 1,
    originalGoal: "Do the work.",
    prUrl: "https://github.com/org/repo/pull/1",
    targetHeadSha: "a".repeat(40),
    inspectorRound: 1,
    reviewPosture: "live",
    policy: "inspector_only",
    findings: [],
    workflowEvidence: true,
    pullRequestDraftRequired: true,
  });
  assert.doesNotMatch(inspectorOnly.payload, /## Prepare the pull request draft for review/);
});

test("after automatic PR draft capture repair succeeds, separate evidence-coverage readiness repair runs in the same round", async (t) => {
  const checkout = initGitCheckout("pr-draft-then-evidence-readiness-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => {
    changeWriting(null);
    preview(false);
  });
  changeWriting("Include Summary.");

  const h = await harness("pr-draft-then-readiness", {
    pullRequest: true,
    checkout,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    evidenceReadinessPolicy: "criterion_mapped_v1",
    assessPullRequestDraft: async () => ({ kind: "ok", value: { verdict: "pass", summary: "Draft OK." } }),
  });
  t.after(() => h.stop());
  h.reportIdle();

  const bound = h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: h.sessionId,
    deliveryMode: "live",
  });
  assert.ok(bound.ok);

  // Initial submission omits BOTH PR draft AND coverage proof.
  const first = await h.manager.submit(bound.value.id, { requestId: "draft-then-readiness" });
  assert.equal(first.ok, false);
  const runId = h.store.activeRunForBinding(bound.value.id)!.id;
  assert.equal(h.store.getRun(runId)?.currentPhase, "pull_request_draft_capture");

  await waitFor(
    () => h.store.listDeliveries(runId).some((d) =>
      d.kind === "pull_request_draft_capture_repair" && d.state === "delivered"),
    "PR draft capture repair should deliver first",
  );

  // Session stages the required PR draft and stops.
  await stageDraftForSlot(h, "repo-01", {
    title: "feat: reduce cards",
    body: "## Summary\n\nReduced cards.",
  });
  h.reportIdle();

  // Automatic resumption captures segment 1, passes PR draft preflight, then cleanly transitions
  // to separate evidence_readiness delivery in the SAME round (round 1, segment 1).
  await h.manager.sweepResumptions(SETTLED());
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_evidence_readiness"
      && h.store.listDeliveries(runId).some((d) => d.kind === "evidence_readiness" && d.state === "delivered"),
    "After PR draft repair succeeds, separate evidence_readiness packet should be delivered automatically",
  );
  const latest = h.store.latestSubmission(runId)!;
  assert.equal(latest.round, 1);
  assert.equal(latest.segment, 1);
  assert.equal(latest.refinementReason, "pull_request_draft_capture");
});
