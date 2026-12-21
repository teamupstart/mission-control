import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  WORKFLOW_PR_DRAFT_PREFLIGHT_REPAIR_LIMIT,
  blockedPhaseClause,
} from "../src/shared/workflow-lifecycle.ts";
import { tempDir } from "./temp-root.mjs";
import type { Harness } from "./helpers/session-action-harness.ts";

const skillHome = tempDir("pr-preflight-repair-skills-");
for (const agent of ["CLAUDE", "CODEX", "PI", "GEMINI"]) process.env[`${agent}_SKILLS_DIR`] = join(skillHome, agent);

const {
  discovered,
  getWorkflowPolicy,
  harness,
  ReviewManager,
  SETTLED,
  setWorkflowPolicy,
  TaskManager,
  waitFor,
  WorkflowContextSnapshotSchema,
} = await import("./helpers/session-action-harness.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const {
  applySkillsConfig,
  pullRequestWritingSetting,
  updatePullRequestWriting,
} = await import("../src/server/skills/config.ts");
const {
  CURRENT_DATABASE_SCHEMA_VERSION,
  insertReview,
  loadResolvedWorkflowReviews,
  loadWorkflowOperatorAnswers,
  openDb,
  upgradeDatabaseToCurrentSchema,
} = await import("../src/server/db.ts");
const {
  assessWorkflowPullRequestDraft,
  attributableOperatorDecisions,
  attributableOperatorDecisionIds,
  enforcePullRequestDraftAttribution,
  PullRequestDraftModelAssessmentSchema,
  readWorkflowIntentSnapshot,
} = await import("../src/server/workflows/context.ts");
const {
  deliveryKindLabel,
  runPosture,
  runRounds,
  segmentProvenance,
} = await import("../src/web/workflows/run-model.ts");

/** These cases assert on the assessment, or on there being none; the failure's reason is covered elsewhere. */
async function assessedOrNull(...args: Parameters<typeof assessWorkflowPullRequestDraft>) {
  const outcome = await assessWorkflowPullRequestDraft(...args);
  return outcome.ok ? outcome.assessment : null;
}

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

function allowFixtureCheckout(t: TestContext, checkout: string) {
  const policy = getWorkflowPolicy();
  setWorkflowPolicy({ repoAllowlist: [...policy.repoAllowlist, checkout] });
  t.after(() => {
    setWorkflowPolicy(policy);
  });
}

function initGitCheckout(prefix: string): string {
  const checkout = realpathSync(tempDir(prefix));
  execFileSync("git", ["init", "-q"], { cwd: checkout });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: checkout });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: checkout });
  writeFileSync(join(checkout, ".gitignore"), "docs/mockups/\n");
  writeFileSync(join(checkout, "README.md"), "# Fixture\n");
  execFileSync("git", ["add", ".gitignore", "README.md"], { cwd: checkout });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: checkout });
  return checkout;
}

async function stageDraft(
  h: Harness,
  candidate: { title: string; body: string; comment?: string },
  contestations?: Array<{ finding: string; rationale: string; evidenceRefs?: string[] }>,
  sessionId = h.sessionId,
) {
  const session = h.registry.getSession(sessionId)!;
  const scope = { version: 1 as const, repoSlot: "repo-01" };
  const selected = await h.manager.pullRequestWriting.read(session, { ...scope, operation: "draft" });
  assert.equal(selected.workflow, true);
  await h.manager.pullRequestWriting.stage(session, {
    ...scope,
    digest: selected.writing.digest,
    candidate,
    ...(contestations ? { contestations } : {}),
  });
  return selected;
}

test("PR draft preflight needs_changes delivers actionable findings and recovers automatically without operator intervention", async (t) => {
  const checkout = initGitCheckout("pr-preflight-auto-recover-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => {
    changeWriting(null);
    preview(false);
  });
  changeWriting("Include a Migration Note section and summarize test coverage.");

  let calls = 0;
  const h = await harness("pr-preflight-auto", {
    pullRequest: true,
    checkout,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    assessPullRequestDraft: async (prompt) => {
      calls += 1;
      if (!prompt.includes("## Migration Note")) {
        return {
          kind: "ok",
          value: {
            verdict: "needs_changes",
            summary: "The staged PR draft is missing the required Migration Note.",
            findings: [{
              title: "Missing Migration Note",
              detail: "The pinned writing instructions require a Migration Note section, which is absent from the staged body.",
              requiredAction: "Add a '## Migration Note' section describing the schema change and restage the PR draft.",
              evidenceRef: "src/server/db.ts",
            }],
          },
        };
      }
      return {
        kind: "ok",
        value: {
          verdict: "pass",
          summary: "The revised PR draft includes the required Migration Note.",
        },
      };
    },
  });
  t.after(() => h.stop());
  const { SdkSupervisor } = await import("../src/server/sdk/supervisor.ts");
  const { EventStream } = await import("../src/server/sdk/event-stream.ts");
  const supervisor = new SdkSupervisor(h.registry);
  const events = new EventStream();
  const done = { kind: "turn_done" as const, usage: null };
  const { id: owner } = supervisor.adopt({
    registration: {
      id: "sdk:preflight-owner", agent: "codex", name: "Preflight owner", cwd: checkout,
      gitRoot: checkout, repoRoot: checkout, gitBranch: "feature", initialState: "idle",
    },
    durable: { taskId: null, agentSessionId: "draft-owner", model: null, effort: null, turnInProgress: false },
    handle: {
      events, isDrainedAfter: event => event === done,
      send: async () => "started", sendIfIdle: async () => "started",
      interrupt: async () => {}, answer: async () => {}, stop: async () => events.end(),
      setPermissionMode: null, setEffort: null, setModel: null, clearContext: null,
    },
  });
  t.after(() => supervisor.stopAll());

  const bound = h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: owner,
    deliveryMode: "live",
  });
  assert.ok(bound.ok, JSON.stringify(bound));

  await stageDraft(h, {
    title: "fix(workflows): repairable PR draft preflight",
    body: "## Summary\n\nInitial draft without migration note.",
  }, undefined, owner);

  const submitted = await h.manager.submit(bound.value.id, { requestId: "preflight-auto-1" });
  assert.ok(submitted.ok, JSON.stringify(submitted));
  const runId = submitted.value.run.id;
  const firstSubmissionId = submitted.value.submission.id;

  // Must park as a repairable review result, NOT a generic capture_error.
  const waitingRun = h.store.getRun(runId)!;
  assert.equal(waitingRun.status, "waiting_for_session");
  assert.equal(waitingRun.currentPhase, "pull_request_draft_preflight");
  assert.equal(h.store.getSubmission(firstSubmissionId)!.status, "waiting_for_session");

  // Wait for the actionable preflight repair packet to be delivered to the owning session.
  await waitFor(
    () => h.store.listDeliveries(runId).some((d) => d.kind === "pull_request_draft_preflight" && d.state === "delivered"),
    "PR draft preflight packet should be delivered automatically to the owning session",
  );
  const delivery = h.store.listDeliveries(runId).find((d) => d.kind === "pull_request_draft_preflight")!;
  assert.match(delivery.payload, /Missing Migration Note/);
  assert.match(delivery.payload, /Add a '## Migration Note' section/);
  assert.match(delivery.payload, /automatic preflight repair 1 of 3/);
  assert.match(delivery.payload, /stage_pull_request_draft/);
  assert.match(delivery.payload, /contestations/i);
  assert.equal(deliveryKindLabel("pull_request_draft_preflight"), "PR draft preflight");

  // Reproduce an extra reservation left behind by a stray working frame before
  // the actual repair starts. Staging alone must not unblock the running turn.
  events.emit({ kind: "state", state: "working", activity: null });
  await waitFor(() => supervisor.hasOutstandingTurn(owner), "working backstop was not recorded");
  assert.equal(await supervisor.send(owner, { text: delivery.payload }), "started");
  await stageDraft(h, {
    title: "fix(workflows): repairable PR draft preflight",
    body: "## Summary\n\nRevised draft.\n\n## Migration Note\n\nAdds nullable task_id column to reviews.",
  }, undefined, owner);
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(runId).length, 1);
  assert.equal(h.store.getRun(runId)?.status, "waiting_for_session");
  assert.deepEqual(h.store.latestEvent(runId, "resumption_withheld")?.payload, {
    reason: "session_busy", submissionId: firstSubmissionId, round: 1,
  });
  events.emit(done);
  await waitFor(() => h.registry.getSession(owner)?.workCycle?.active === false, "turn did not complete");
  assert.equal(h.registry.getSession(owner)?.state, "idle");

  // Automatic resumption recaptures without operator intervention and spends no Persona repair round.
  await h.manager.sweepResumptions(SETTLED());
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_action",
    "Revised draft should automatically recapture, pass preflight, pass Persona, and reach Pull Request action",
  );

  assert.equal(calls, 2);
  const submissions = h.store.listSubmissions(runId);
  assert.equal(submissions.length, 2);
  // First submission remains immutable.
  assert.equal(submissions[0]!.id, firstSubmissionId);
  assert.equal(submissions[0]!.status, "waiting_for_session");
  assert.equal(submissions[0]!.round, 1);
  assert.equal(submissions[0]!.segment, 0);
  // Second submission is a same-round refinement (round 1, segment 1) — zero repair rounds spent.
  assert.equal(submissions[1]!.round, 1);
  assert.equal(submissions[1]!.segment, 1);
  assert.equal(submissions[1]!.refinementReason, "pull_request_draft_preflight");
  assert.equal(submissions[1]!.parentSubmissionId, firstSubmissionId);
  const childDraft = WorkflowContextSnapshotSchema.parse(submissions[1]!.context).pullRequestDraft;
  assert.match(childDraft?.candidate.body ?? "", /## Migration Note/);
  assert.match(childDraft?.candidate.body ?? "", /Adds nullable task_id column to reviews/);
  const rounds = runRounds(h.store.runDetail(runId)!);
  const prov = segmentProvenance(rounds[rounds.length - 1]!);
  assert.equal(prov?.clause, "no repair round spent");
  assert.match(prov?.sentence ?? "", /rerun pull request draft preflight/i);
});

test("PR draft preflight preserves and reuses frozen screenshots when evidence is added and keeps genuine capture errors distinct", async (t) => {
  const checkout = initGitCheckout("pr-preflight-evidence-reuse-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => {
    changeWriting(null);
    preview(false);
  });
  changeWriting("Include UI proof and verification evidence.");

  const screenshotDir = join(checkout, "docs", "mockups");
  mkdirSync(screenshotDir, { recursive: true });
  const screenshotRel = "docs/mockups/phase5-inbox.png";
  const screenshotAbs = join(checkout, screenshotRel);
  writeFileSync(screenshotAbs, PNG_1X1);

  let calls = 0;
  const h = await harness("pr-preflight-evidence", {
    pullRequest: true,
    checkout,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    assessPullRequestDraft: async (prompt) => {
      calls += 1;
      if (calls === 1) {
        assert.ok(
          prompt.includes("phase5-inbox-shot") && prompt.includes("Phase 5 Inbox rendered view"),
          "Initial preflight prompt must include registered screenshot metadata",
        );
        return {
          kind: "ok",
          value: {
            verdict: "needs_changes",
            summary: "Register supporting focused test output for the PR claim.",
            findings: [{
              title: "Missing focused test output",
              detail: "The PR body claims focused regression tests passed, but no command evidence is registered.",
              requiredAction: "Register focused test output with submit_workflow_evidence.",
            }],
          },
        };
      }
      const hasRegisteredCommand = prompt.includes("phase5-test-run")
        && prompt.includes("Focused inbox regression passed")
        && /"exitCode"\s*:\s*0\b/.test(prompt)
        && prompt.includes("phase5-inbox-shot");
      if (!hasRegisteredCommand) {
        return {
          kind: "ok",
          value: {
            verdict: "needs_changes",
            summary: "Registered command evidence metadata was missing from preflight input.",
            findings: [{
              title: "Missing focused test output",
              detail: "Recaptured preflight prompt omitted the newly registered command metadata or reused screenshot.",
              requiredAction: "Include registered evidence metadata in the preflight prompt.",
            }],
          },
        };
      }
      return {
        kind: "ok",
        value: { verdict: "pass", summary: "Evidence and PR draft match." },
      };
    },
  });
  t.after(() => h.stop());
  h.reportIdle();

  const bound = h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: h.sessionId,
    deliveryMode: "live",
  });
  assert.ok(bound.ok, JSON.stringify(bound));

  // Register a screenshot before initial submission.
  h.store.stageWorkflowEvidence(bound.value.noteKey, [{
    id: "img-phase5-inbox",
    clientItemId: "phase5-inbox-shot",
    sourceKind: "agent",
    evidenceKind: "image",
    sourceRoot: checkout,
    sourceLocator: screenshotRel,
    displayName: "phase5-inbox.png",
    caption: "Phase 5 Inbox rendered view",
    repositoryScope: "repo-01",
    mimeType: "image/png",
    bytes: PNG_1X1.length,
    sha256: createHash("sha256").update(PNG_1X1).digest("hex"),
  }], Date.now());

  await stageDraft(h, {
    title: "feat(ui): Phase 5 inbox answers",
    body: "## For Humans\n\nIncludes screenshot and verified tests.",
  });

  const submitted = await h.manager.submit(bound.value.id, { requestId: "preflight-evidence-1" });
  assert.ok(submitted.ok, JSON.stringify(submitted));
  const runId = submitted.value.run.id;
  const firstSubId = submitted.value.submission.id;

  await waitFor(
    () => h.store.listDeliveries(runId).some((d) => d.kind === "pull_request_draft_preflight" && d.state === "delivered"),
    "Preflight delivery should complete before evidence registration",
  );
  // First submission froze the screenshot.
  const firstImages = h.store.listSubmissionImages(firstSubId);
  assert.equal(firstImages.length, 1);
  assert.equal(firstImages[0]!.displayName, "phase5-inbox.png");
  assert.equal(firstImages[0]!.caption, "Phase 5 Inbox rendered view");

  // Delete the temporary gitignored screenshot on disk to prove reuse preserves the frozen copy safely.
  rmSync(screenshotAbs, { force: true });

  // Agent registers supporting command evidence WITHOUT editing the PR draft or git tree.
  const cmdOutput = "ok 1 - focused inbox regression\n";
  h.store.stageWorkflowEvidence(bound.value.noteKey, [{
    id: "cmd-phase5-test",
    clientItemId: "phase5-test-run",
    sourceKind: "command",
    evidenceKind: "text",
    sourceRoot: checkout,
    sourceLocator: "node --test test/inbox.test.ts",
    inlineContent: cmdOutput,
    commandExitCode: 0,
    displayName: "node --test test/inbox.test.ts",
    caption: "Focused inbox regression passed",
    repositoryScope: "repo-01",
    mimeType: "text/plain",
    bytes: Buffer.byteLength(cmdOutput),
    sha256: createHash("sha256").update(cmdOutput).digest("hex"),
  }], Date.now());
  h.reportIdle();

  await h.manager.sweepResumptions(SETTLED());
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_action",
    "Registering supporting evidence should trigger automatic recapture and pass preflight",
  );

  const submissions = h.store.listSubmissions(runId);
  assert.equal(submissions.length, 2);
  // First submission stays immutable with only the original screenshot.
  assert.equal(h.store.listSubmissionImages(firstSubId).length, 1);
  assert.equal(h.store.listSubmissionTextArtifacts(firstSubId).length, 0);
  // Second submission preserved & reused the frozen screenshot AND captured the newly registered command evidence.
  const secondSubId = submissions[1]!.id;
  const secondImages = h.store.listSubmissionImages(secondSubId);
  const secondArtifacts = h.store.listSubmissionTextArtifacts(secondSubId);
  assert.equal(secondImages.length, 1);
  assert.equal(secondImages[0]!.displayName, "phase5-inbox.png");
  assert.equal(secondImages[0]!.sha256, firstImages[0]!.sha256);
  assert.equal(secondArtifacts.length, 1);
  assert.equal(secondArtifacts[0]!.displayName, "node --test test/inbox.test.ts");

  // Also verify evidence-only re-staging (unchanged checkout, unchanged PR draft, unchanged generation)
  // triggers automatic recapture without withholding, while untouched state stays withheld.
  let restageCalls = 0;
  const hRestage = await harness("pr-preflight-restage-only", {
    pullRequest: true,
    checkout,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    assessPullRequestDraft: async () => {
      restageCalls += 1;
      if (restageCalls === 1) {
        return {
          kind: "ok",
          value: {
            verdict: "needs_changes",
            summary: "Confirm supporting command output is staged.",
            findings: [{
              title: "Re-confirm supporting output",
              detail: "Supporting command evidence must be confirmed for this round.",
              requiredAction: "Register or re-stage supporting evidence.",
            }],
          },
        };
      }
      return { kind: "ok", value: { verdict: "pass", summary: "Evidence confirmed." } };
    },
  });
  t.after(() => hRestage.stop());
  hRestage.reportIdle();
  const restageBound = hRestage.manager.createBinding({
    workflowVersionId: hRestage.versionId,
    sessionId: hRestage.sessionId,
    deliveryMode: "live",
  });
  assert.ok(restageBound.ok);
  const reusedCmdOutput = "ok 1 - existing focused proof\n";
  const reusedCmdWrite = {
    id: "cmd-restage-proof",
    clientItemId: "restage-proof-item",
    sourceKind: "command" as const,
    evidenceKind: "text" as const,
    sourceRoot: checkout,
    sourceLocator: "node --test test/proof.test.ts",
    inlineContent: reusedCmdOutput,
    commandExitCode: 0,
    displayName: "node --test test/proof.test.ts",
    caption: "Focused proof output",
    repositoryScope: "repo-01" as const,
    mimeType: "text/plain" as const,
    bytes: Buffer.byteLength(reusedCmdOutput),
    sha256: createHash("sha256").update(reusedCmdOutput).digest("hex"),
  };
  hRestage.store.stageWorkflowEvidence(restageBound.value.noteKey, [reusedCmdWrite], Date.now());
  await stageDraft(hRestage, { title: "fix: restage proof", body: "Body with unchanged text" });
  const restageSubmit = await hRestage.manager.submit(restageBound.value.id, { requestId: "restage-1" });
  assert.ok(restageSubmit.ok);
  const restageRunId = restageSubmit.value.run.id;
  await waitFor(
    () => hRestage.store.listDeliveries(restageRunId).some((d) => d.kind === "pull_request_draft_preflight" && d.state === "delivered"),
    "Preflight packet should deliver before sweep",
  );
  // Before any repair, sweeping with untouched checkout/draft/evidence stays withheld.
  const genBefore = hRestage.store.workflowEvidenceGeneration(restageBound.value.noteKey, checkout);
  await hRestage.manager.sweepResumptions(SETTLED());
  assert.equal(hRestage.store.listSubmissions(restageRunId).length, 1);
  // Re-staging the exact reserved item leaves generation unchanged (same bytes) and checkout/draft untouched,
  // yet puts the item back in the staged tray and must trigger automatic recapture.
  hRestage.store.stageWorkflowEvidence(restageBound.value.noteKey, [reusedCmdWrite], Date.now());
  assert.equal(hRestage.store.workflowEvidenceGeneration(restageBound.value.noteKey, checkout), genBefore);
  hRestage.reportIdle();
  await hRestage.manager.sweepResumptions(SETTLED());
  await waitFor(
    () => hRestage.store.getRun(restageRunId)?.status === "waiting_for_action",
    "Re-staged evidence alone must lift unchanged hold and recover automatically",
  );
  assert.equal(restageCalls, 2);

  // Genuine capture errors (e.g., unavailable preflight model) remain blocked in capture_error, NOT waiting_for_session.
  const hError = await harness("pr-preflight-genuine-error", {
    pullRequest: true,
    checkout,
    assessPullRequestDraft: async () => ({ kind: "failed", cause: "transport", reason: "Preflight service unavailable" }),
  });
  t.after(() => hError.stop());
  hError.reportIdle();
  const errBound = hError.manager.createBinding({ workflowVersionId: hError.versionId, sessionId: hError.sessionId });
  assert.ok(errBound.ok);
  await stageDraft(hError, { title: "fix: genuine error case", body: "Body" });
  const errSubmit = await hError.manager.submit(errBound.value.id, { requestId: "genuine-error-1" });
  assert.equal(errSubmit.ok, false);
  const errRun = hError.store.activeRunForBinding(errBound.value.id)!;
  assert.equal(errRun.status, "blocked");
  assert.equal(errRun.currentPhase, "capture_error");
  assert.equal(hError.store.latestSubmission(errRun.id)!.status, "failed");
  assert.deepEqual(hError.store.listDeliveries(errRun.id), []);
});

test("repeated PR draft preflight failures enforce bounded retries and escalate cleanly when unresolved", async (t) => {
  const checkout = initGitCheckout("pr-preflight-bounded-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => {
    changeWriting(null);
    preview(false);
  });
  changeWriting("Require a crisp release impact section.");

  let attempt = 0;
  const h = await harness("pr-preflight-exhaust", {
    pullRequest: true,
    checkout,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    assessPullRequestDraft: async () => {
      attempt += 1;
      return {
        kind: "ok",
        value: {
          verdict: "needs_changes",
          summary: `Attempt ${attempt}: Release impact section is still missing.`,
          findings: [{
            title: `Missing Release Impact (attempt ${attempt})`,
            detail: "The staged PR draft still omits the required Release Impact section.",
            requiredAction: "Add a '## Release Impact' section and restage.",
          }],
        },
      };
    },
  });
  t.after(() => h.stop());
  h.reportIdle();

  const bound = h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: h.sessionId,
    deliveryMode: "live",
  });
  assert.ok(bound.ok);

  await stageDraft(h, { title: "fix: attempt 0", body: "Body 0" });
  const submitted = await h.manager.submit(bound.value.id, { requestId: "exhaust-1" });
  assert.ok(submitted.ok);
  const runId = submitted.value.run.id;

  // Bounded retries: WORKFLOW_PR_DRAFT_PREFLIGHT_REPAIR_LIMIT = 3 repair attempts before escalation.
  for (let retry = 1; retry <= WORKFLOW_PR_DRAFT_PREFLIGHT_REPAIR_LIMIT; retry += 1) {
    const run = h.store.getRun(runId)!;
    assert.equal(run.status, "waiting_for_session");
    assert.equal(run.currentPhase, "pull_request_draft_preflight");
    const gateDetail = run.gateState as Record<string, unknown> | null;
    assert.equal(gateDetail?.attempts, retry);
    assert.equal(gateDetail?.limit, WORKFLOW_PR_DRAFT_PREFLIGHT_REPAIR_LIMIT);

    await waitFor(
      () => h.store.listDeliveries(runId).filter((d) => d.kind === "pull_request_draft_preflight" && d.state === "delivered").length === retry,
      `Preflight delivery ${retry} should land before next auto-retry`,
    );

    await stageDraft(h, { title: `fix: attempt ${retry}`, body: `Body ${retry}` });
    h.reportIdle();
    await h.manager.sweepResumptions(SETTLED());
  }

  // On the (limit + 1)-th rejection, the run must escalate to blocked / pull_request_draft_preflight_exhausted.
  const escalated = h.store.getRun(runId)!;
  const escalatedDetail = escalated.gateState as Record<string, unknown> | null;
  assert.equal(attempt, WORKFLOW_PR_DRAFT_PREFLIGHT_REPAIR_LIMIT + 1);
  assert.equal(escalated.status, "blocked");
  assert.equal(escalated.currentPhase, "pull_request_draft_preflight_exhausted");
  assert.equal(escalatedDetail?.attempts, WORKFLOW_PR_DRAFT_PREFLIGHT_REPAIR_LIMIT);
  assert.equal(escalatedDetail?.limit, WORKFLOW_PR_DRAFT_PREFLIGHT_REPAIR_LIMIT);
  assert.match(String(escalatedDetail?.summary), /Attempt 4/);
  // No extra repair delivery should be sent after escalation.
  assert.equal(
    h.store.listDeliveries(runId).filter((d) => d.kind === "pull_request_draft_preflight").length,
    WORKFLOW_PR_DRAFT_PREFLIGHT_REPAIR_LIMIT,
  );
  // Another sweep must not loop or open another submission.
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(runId).length, WORKFLOW_PR_DRAFT_PREFLIGHT_REPAIR_LIMIT + 1);

  // Verify UI projection & blocked clause for escalated run.
  assert.equal(blockedPhaseClause("pull_request_draft_preflight_exhausted"), "PR draft preflight unresolved");
  const detail = h.store.runDetail(runId)!;
  const posture = runPosture(detail);
  assert.ok(posture);
  assert.equal(posture.tone, "yours");
  assert.equal(posture.headline, "Your move");
  assert.match(posture.sentence, /stayed unresolved after 3 automatic repair attempts/i);
  assert.match(posture.sentence, /Attempt 4: Release impact section is still missing/);
});

test("contesting an unsupported preflight finding without changing PR text triggers recapture and recovers", async (t) => {
  const checkout = initGitCheckout("pr-preflight-contest-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => {
    changeWriting(null);
    preview(false);
  });
  changeWriting("Follow repo PR rules.");

  const seenPrompts: string[] = [];
  const h = await harness("pr-preflight-contest", {
    pullRequest: true,
    checkout,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    assessPullRequestDraft: async (prompt) => {
      seenPrompts.push(prompt);
      if (seenPrompts.length === 1) {
        return {
          kind: "ok",
          value: {
            verdict: "needs_changes",
            summary: "Draft mentions a What's New card that appears unnecessary.",
            findings: [{
              title: "Verify What's New card scope",
              detail: "Clarify why the PR body describes a What's New card.",
              requiredAction: "Either remove the What's New entry or contest with evidence of operator approval.",
            }],
          },
        };
      }
      assert.match(prompt, /authorContestations/);
      assert.match(prompt, /Operator explicitly approved the What's New card/);
      return {
        kind: "ok",
        value: {
          verdict: "pass",
          summary: "Contestation verified; PR draft passes preflight.",
        },
      };
    },
  });
  t.after(() => h.stop());
  h.reportIdle();

  const bound = h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: h.sessionId,
    deliveryMode: "live",
  });
  assert.ok(bound.ok);

  const candidate = {
    title: "feat(inbox): voice-filled inbox answers",
    body: "## For Humans\n\nIncludes What's New card as approved.",
  };
  await stageDraft(h, candidate);

  const submitted = await h.manager.submit(bound.value.id, { requestId: "contest-1" });
  assert.ok(submitted.ok);
  const runId = submitted.value.run.id;

  await waitFor(
    () => h.store.listDeliveries(runId).some((d) => d.kind === "pull_request_draft_preflight" && d.state === "delivered"),
    "Initial preflight findings should be delivered",
  );

  // Agent keeps the EXACT same PR text and submits a structured contestation.
  await stageDraft(h, candidate, [{
    finding: "Verify What's New card scope",
    rationale: "Operator explicitly approved the What's New card for Phase 5 in this session.",
    evidenceRefs: ["transcript-turn-2"],
  }]);
  h.reportIdle();

  await h.manager.sweepResumptions(SETTLED());
  await waitFor(
    () => h.store.getRun(runId)?.status === "waiting_for_action",
    "Contestation alone should trigger recapture, pass preflight, and advance without operator intervention",
  );

  assert.equal(seenPrompts.length, 2);
  const latestSub = h.store.latestSubmission(runId)!;
  const parsedContext = WorkflowContextSnapshotSchema.parse(latestSub.context);
  assert.equal(parsedContext.pullRequestDraftContestations?.length, 1);
  assert.equal(parsedContext.pullRequestDraftContestations?.[0]?.finding, "Verify What's New card scope");
});

test("two parallel sessions with differing What's New answers stay isolated by task and reject unattributed rejection claims", async (t) => {
  const checkout = initGitCheckout("pr-preflight-parallel-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => {
    changeWriting(null);
    preview(false);
  });
  changeWriting("Follow AGENTS.md including the What's New card rule.");

  const phase5SessionId = "session-phase5-whats-new";
  const dispatchSessionId = "session-dispatch-whats-new";

  const promptsBySession = new Map<string, string>();
  let phase5ReviewId = "";
  let dispatchReviewId = "";

  const h = await harness(phase5SessionId, {
    pullRequest: true,
    checkout,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    useFrozenIntentDecisions: true,
    assessPullRequestDraft: async (prompt) => {
      const match = /"sessionId":\s*"([^"]+)"/.exec(prompt);
      const sid = match?.[1] ?? "unknown";
      promptsBySession.set(sid, prompt);

      if (sid === phase5SessionId) {
        // Simulate a buggy model attempting to assert the operator skipped What's New
        // by citing the OTHER session's review ID (Dispatch's "Skip" answer).
        return {
          kind: "ok",
          value: {
            verdict: "needs_changes",
            summary: "Operator said Skip on What's New card.",
            findings: [{
              title: "Remove What's New card",
              detail: "The operator answered Skip to the What's New question.",
              requiredAction: "Remove the entry from src/server/whats-new-registry.ts.",
              claimsOperatorRejection: true,
              operatorDecisionId: `review:${dispatchReviewId}`,
            }],
          },
        };
      }

      // On Dispatch session, citing Dispatch's OWN attributable review ID is legitimate and must be kept.
      return {
        kind: "ok",
        value: {
          verdict: "needs_changes",
          summary: "Operator skipped the What's New card.",
          findings: [{
            title: "Remove What's New card",
            detail: "The operator answered Skip for the What's New card.",
            requiredAction: "Remove the unrequested What's New entry.",
            claimsOperatorRejection: true,
            operatorDecisionId: `review:${dispatchReviewId}`,
          }],
        },
      };
    },
  });
  t.after(() => h.stop());

  // Add second parallel session on the same repository checkout.
  h.registry.applyDiscovery([
    discovered(phase5SessionId, checkout),
    discovered(dispatchSessionId, checkout),
  ]);
  const tasks = new TaskManager(h.registry);
  const reviews = new ReviewManager(h.registry);

  const phase5Task = tasks.create({
    kind: "ship",
    title: "Voice-filled forms - Phase 5: Inbox answers and approvals",
    intent: "Implement Phase 5 inbox answers and approvals.",
    repoRoot: checkout,
    backlog: true,
    workflowId: null,
  });
  const dispatchTask = tasks.create({
    kind: "ship",
    title: "Voice-filled Dispatch model and effort",
    intent: "Implement voice-filled Dispatch model and effort.",
    repoRoot: checkout,
    backlog: true,
    workflowId: null,
  });
  h.registry.upsertTask({ ...phase5Task, status: "running", sessionId: phase5SessionId });
  h.registry.upsertTask({ ...dispatchTask, status: "running", sessionId: dispatchSessionId });

  // Operator answers "Yes" on Phase 5 and "Skip" on Dispatch (both voice-verified workflow decisions).
  const phase5Review = reviews.create(
    phase5SessionId,
    "input",
    "Should this feature get a 'what's new' card?",
    "Decide whether Phase 5 should add a what's new entry.",
    undefined,
    { snoozable: true, workflowDecisionEligible: true },
  );
  phase5ReviewId = phase5Review.id;
  assert.equal(phase5Review.taskId, phase5Task.id);
  reviews.resolve(phase5Review.id, "answer", "Yes", "human", null, undefined, true);

  const dispatchReview = reviews.create(
    dispatchSessionId,
    "input",
    "Should this feature get a 'what's new' card?",
    "Decide whether Dispatch should add a what's new entry.",
    undefined,
    { snoozable: true, workflowDecisionEligible: true },
  );
  dispatchReviewId = dispatchReview.id;
  assert.equal(dispatchReview.taskId, dispatchTask.id);
  reviews.resolve(dispatchReview.id, "answer", "Skip", "human", null, undefined, true);

  // Also verify task_id scoping directly at the DB layer:
  // 1. A foreign-task review attached to the same session_id is excluded when taskId is supplied.
  // 2. A legacy pre-migration review row with task_id = NULL is ALSO excluded when taskId is known,
  //    so an untagged review from an earlier task in the same session cannot leak into the current task.
  // 3. When taskId is null/omitted (taskless session), untagged session reviews remain readable.
  const foreignRowId = "rev-foreign-task-leak";
  insertReview({
    id: foreignRowId,
    sessionId: phase5SessionId,
    taskId: dispatchTask.id,
    kind: "input",
    title: "Should this feature get a 'what's new' card?",
    body: "Foreign task question.",
    status: "pending",
    response: null,
    decisions: null,
    selections: null,
    createdAt: Date.now() - 2_000,
    resolvedAt: null,
    resolvedBy: null,
    snoozable: true,
    workflowDecisionEligible: true,
  });
  openDb().prepare(
    "UPDATE reviews SET status = 'answered', response = ?, resolved_at = ?, resolved_by = 'human', workflow_decision_verified = 1 WHERE id = ?",
  ).run("Skip", Date.now() - 1_000, foreignRowId);

  const legacyNullTaskRowId = "rev-legacy-null-task";
  insertReview({
    id: legacyNullTaskRowId,
    sessionId: phase5SessionId,
    taskId: null,
    kind: "input",
    title: "Legacy pre-migration question",
    body: "Pre-migration review row.",
    status: "pending",
    response: null,
    decisions: null,
    selections: null,
    createdAt: Date.now() - 3_000,
    resolvedAt: null,
    resolvedBy: null,
    snoozable: true,
    workflowDecisionEligible: true,
  });
  openDb().prepare(
    "UPDATE reviews SET status = 'answered', response = ?, resolved_at = ?, resolved_by = 'human', workflow_decision_verified = 1 WHERE id = ?",
  ).run("Keep legacy behavior", Date.now() - 2_500, legacyNullTaskRowId);

  // Confirm DB schema migrated reviews.task_id cleanly.
  const reviewColumns = openDb().prepare("PRAGMA table_info(reviews)").all() as Array<{ name: string }>;
  assert.ok(reviewColumns.some((col) => col.name === "task_id"), "reviews table must have task_id column");

  const scopedPhase5Reviews = loadResolvedWorkflowReviews(phase5SessionId, 100, phase5Task.id);
  assert.ok(scopedPhase5Reviews.some((r) => r.id === phase5ReviewId && r.response === "Yes"));
  assert.ok(
    !scopedPhase5Reviews.some((r) => r.id === legacyNullTaskRowId),
    "Untagged legacy review (task_id IS NULL) must NOT leak when current taskId is known",
  );
  assert.ok(!scopedPhase5Reviews.some((r) => r.id === foreignRowId), "Foreign task review must not leak into Phase 5");
  const unscopedReviews = loadResolvedWorkflowReviews(phase5SessionId, 100, null);
  assert.ok(unscopedReviews.some((r) => r.id === legacyNullTaskRowId), "Taskless session query still reads untagged reviews");

  // Bind and submit BOTH parallel sessions.
  const phase5Binding = h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: phase5SessionId,
    deliveryMode: "live",
  });
  const dispatchBinding = h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: dispatchSessionId,
    deliveryMode: "live",
  });
  assert.ok(phase5Binding.ok, JSON.stringify(phase5Binding));
  assert.ok(dispatchBinding.ok, JSON.stringify(dispatchBinding));

  await stageDraft(h, {
    title: "feat(voice): Phase 5 inbox answers and approvals",
    body: "## For Humans\n\nAdds Phase 5 What's New card approved by operator.",
  }, undefined, phase5SessionId);
  await stageDraft(h, {
    title: "feat(voice): Voice-filled Dispatch model and effort",
    body: "## For Humans\n\nIncludes a What's New card for Dispatch.",
  }, undefined, dispatchSessionId);

  const phase5Submitted = await h.manager.submit(phase5Binding.value.id, { requestId: "parallel-phase5" });
  const dispatchSubmitted = await h.manager.submit(dispatchBinding.value.id, { requestId: "parallel-dispatch" });
  assert.ok(phase5Submitted.ok);
  assert.ok(dispatchSubmitted.ok);

  // Phase 5: unsupported operator-rejection claim citing Dispatch's review ID is dropped by attribution guard,
  // turning the unsupported finding into pass and recording telemetry.
  const phase5RunId = phase5Submitted.value.run.id;
  const scopedAnswers = [...loadWorkflowOperatorAnswers(phase5RunId, phase5SessionId, 0, undefined, phase5Task.id)];
  assert.ok(scopedAnswers.some(({ record }) => "reviewId" in record && record.reviewId === phase5ReviewId && record.answer === "Yes"));
  assert.ok(!scopedAnswers.some(({ record }) => "reviewId" in record && record.reviewId === foreignRowId));
  assert.ok(
    !scopedAnswers.some(({ record }) => "reviewId" in record && record.reviewId === legacyNullTaskRowId),
    "loadWorkflowOperatorAnswers must NOT include task_id IS NULL reviews when taskId is known",
  );
  const unscopedAnswers = [...loadWorkflowOperatorAnswers(phase5RunId, phase5SessionId, 0, undefined, null)];
  assert.ok(unscopedAnswers.some(({ record }) => "reviewId" in record && record.reviewId === legacyNullTaskRowId));
  await waitFor(
    () => h.store.getRun(phase5RunId)?.status === "waiting_for_action",
    "Phase 5 should pass preflight after dropping unsupported operator-rejection finding",
  );
  const discardedEvent = h.store.listEvents(phase5RunId).find((e) => e.kind === "pull_request_draft_preflight_unsupported_discarded");
  assert.ok(discardedEvent, "Must record discarded unsupported operator-rejection finding");
  const discardedPayload = (discardedEvent.payload ?? {}) as Record<string, unknown>;
  assert.equal(discardedPayload.count, 1);
  assert.equal(discardedPayload.reason, "missing_attributable_operator_rejection_decision");
  assert.equal("titles" in discardedPayload, false, "Discarded event must not copy unsupported finding titles");
  assert.doesNotMatch(
    JSON.stringify(discardedPayload),
    /what's new|skipped|rejected/i,
    "Discarded workflow event must suppress unsupported operator-rejection text",
  );

  // Phase 5 prompt must include Phase 5's task/Yes answer and must NOT include Dispatch's Skip answer.
  const phase5Prompt = promptsBySession.get(phase5SessionId)!;
  assert.match(phase5Prompt, new RegExp(phase5Task.id));
  assert.match(phase5Prompt, new RegExp(phase5ReviewId));
  assert.doesNotMatch(phase5Prompt, new RegExp(dispatchReviewId));
  assert.doesNotMatch(phase5Prompt, new RegExp(foreignRowId));
  assert.doesNotMatch(phase5Prompt, new RegExp(legacyNullTaskRowId));

  // Dispatch: genuine attributable rejection citing Dispatch's own review ID is KEPT as repairable needs_changes.
  const dispatchRunId = dispatchSubmitted.value.run.id;
  const dispatchRun = h.store.getRun(dispatchRunId)!;
  assert.equal(dispatchRun.status, "waiting_for_session");
  assert.equal(dispatchRun.currentPhase, "pull_request_draft_preflight");
  assert.equal(
    h.store.listEvents(dispatchRunId).find((e) => e.kind === "pull_request_draft_preflight_unsupported_discarded"),
    undefined,
    "Verified Dispatch rejection must not emit an unsupported-discarded event",
  );
  const dispatchPrompt = promptsBySession.get(dispatchSessionId)!;
  assert.match(dispatchPrompt, new RegExp(dispatchTask.id));
  assert.match(dispatchPrompt, new RegExp(dispatchReviewId));
  assert.doesNotMatch(dispatchPrompt, new RegExp(phase5ReviewId));
});

test("retired Foreman escalation episodes (disposition skipped) do not fabricate 'Answer: skipped' after a human Inbox 'Yes' answer", async (t) => {
  const checkout = initGitCheckout("pr-preflight-foreman-retire-");
  allowFixtureCheckout(t, checkout);
  const h = await harness("phase5-foreman-retire", { pullRequest: true, checkout });
  t.after(() => h.stop());
  const reviews = new ReviewManager(h.registry);

  // Reproduce the exact Phase 5 run 68adcd1b sequence:
  // 1. Agent asks the What's New question via request_input.
  const review = reviews.create(
    h.sessionId,
    "input",
    "Should this feature get a 'what's new' card?",
    "Phase 5 extends Voice form fill to Inbox answers and approvals.",
    undefined,
    { snoozable: true, workflowDecisionEligible: true },
  );
  // 2. Foreman escalates the question to the human (`disposition: "escalated"`).
  const escalatedMarker = `review:${review.id}`;
  h.registry.upsertNote(h.sessionId, {
    purpose: "decision",
    disposition: "escalated",
    handledMarker: escalatedMarker,
    recommendation: "Choose whether to add a What's New card.",
    brief: "Choose whether to add a What's New card for Phase 5.",
  });
  h.registry.recordEpisode(h.sessionId, {
    marker: escalatedMarker,
    situation: "input",
    surface: "input-review",
    reviewId: review.id,
    question: "Should this feature get a 'what's new' card?",
    disposition: "escalated",
    recommendation: "Choose whether to add a What's New card.",
    brief: "Choose whether to add a What's New card for Phase 5.",
    sentOption: null,
    sentText: null,
  });
  // 3. Human answers "Yes" on the Inbox card, and Mission Control retires Foreman's escalation
  //    with `disposition: "skipped"`, `resolvedBy: "you"`, `sentText: null`.
  reviews.resolve(review.id, "answer", "Answered:\n\n• Should this feature get a 'what's new' card?\n  → Yes", "human", null, undefined, true);
  h.registry.retireNoteAnsweredByYou(h.sessionId, escalatedMarker);
  const retiredEpisode = h.registry.listEpisodes(h.sessionId).find((ep) => ep.marker === escalatedMarker);
  assert.ok(retiredEpisode);
  assert.equal(retiredEpisode.disposition, "skipped");
  assert.equal(retiredEpisode.resolvedBy, "you");

  // Also record a genuine Foreman-answered human episode to confirm real answers still survive.
  const genuineMarker = "genuine-foreman-answer";
  h.registry.recordEpisode(h.sessionId, {
    marker: genuineMarker,
    situation: "input",
    surface: "input-review",
    question: "Should we include telemetry?",
    disposition: "escalated",
    recommendation: null,
    brief: null,
    sentOption: null,
    sentText: null,
  });
  h.registry.resolveEpisode(h.sessionId, {
    marker: genuineMarker,
    disposition: "answered",
    sentText: "No, skip telemetry",
  });

  const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: h.sessionId });
  assert.ok(bound.ok);
  const snapshot = readWorkflowIntentSnapshot(h.registry, bound.value);
  assert.ok(snapshot);

  // The real "Yes" review answer is kept; the retired `disposition: "skipped"` Foreman episode MUST NOT appear.
  assert.ok(
    snapshot.decisions.some((d) => d.source.kind === "review" && d.source.id === review.id && d.decision.includes("→ Yes")),
    "Real Inbox 'Yes' answer must be retained in frozen intent decisions",
  );
  assert.ok(
    !snapshot.decisions.some((d) => d.source.kind === "foreman_episode" && d.decision.includes("Answer: skipped")),
    "Retired Foreman escalation (disposition: skipped) must NOT fabricate an 'Answer: skipped' decision",
  );
  assert.ok(
    snapshot.decisions.some((d) => d.source.kind === "foreman_episode" && d.decision.includes("No, skip telemetry")),
    "Genuine Foreman human answer (disposition: answered) must still be preserved",
  );
});

function createAttributionSnapshot() {
  return WorkflowContextSnapshotSchema.parse({
    primaryGoal: { rawPrompt: "Build Phase 5", refined: null, sourceNoteKey: "note-1" },
    humanDecisions: [
      {
        decision: "Answer: Answered:\n\n• Should this feature get a 'what's new' card?\n  → Yes\nShould this feature get a 'what's new' card?",
        rationale: null,
        source: { kind: "review" as const, id: "rev-phase5-yes" },
        verified: true,
      },
      {
        decision: "Should we run the nightly benchmark suite?\nAnswer: Skip",
        rationale: null,
        source: { kind: "review" as const, id: "rev-other-question-skip" },
        verified: true,
      },
      {
        decision: "Answer: Answered:\n\n• Should this feature get a “what’s new” card?\n  → Skip the card\nShould this feature get a “what’s new” card?",
        rationale: null,
        source: { kind: "review" as const, id: "rev-same-question-skip" },
        verified: true,
      },
      {
        decision: [
          "Answer: Answered:",
          "",
          "• Should this feature get a 'what's new' card?",
          "  → Yes",
          "• Should we add telemetry benchmarks for voice inbox?",
          "  → Skip",
          "Multi-question Inbox review",
        ].join("\n"),
        rationale: null,
        source: { kind: "review" as const, id: "rev-multi-qa" },
        verified: true,
      },
      {
        decision: "Should we add a telemetry badge to the voice preview?\nAnswer: Skip",
        rationale: null,
        source: { kind: "review" as const, id: "rev-single-token-overlap" },
        verified: true,
      },
      {
        decision: "Should we include a dispatch model selector?\nAnswer: Skip",
        rationale: null,
        source: { kind: "review" as const, id: "rev-dispatch-selector-skip" },
        verified: true,
      },
      {
        decision: "Should we add voice effort telemetry?\nAnswer: Skip",
        rationale: null,
        source: { kind: "review" as const, id: "rev-voice-effort-telemetry-skip" },
        verified: true,
      },
      {
        decision: "Should we add a dispatch model?\nAnswer: Skip",
        rationale: null,
        source: { kind: "review" as const, id: "rev-dispatch-model-subset-skip" },
        verified: true,
      },
      {
        decision: "Should 'Voice-filled Dispatch model and effort' get a What's New card?\nAnswer: Skip the card",
        rationale: null,
        source: { kind: "review" as const, id: "rev-verbose-whats-new-skip" },
        verified: true,
      },
    ],
    constraints: [],
    acceptanceCriteria: [],
    priorPersonaFeedback: [],
    session: {
      id: "sess-phase5",
      agent: "claude",
      name: "Phase 5",
      cwd: "/repo",
      repoRoot: "/repo",
      branch: "feat/phase5",
    },
    evidence: {
      headSha: "abc1234",
      diffFingerprint: "diff-fp-1",
      diff: "",
      diffTruncated: false,
      workingTreeDirty: false,
      workingTreeStatus: [],
      transcript: [
        { role: "user" as const, content: "Skip" },
        { role: "assistant" as const, content: "Should this feature get a 'what's new' card?" },
        { role: "user" as const, content: "Yes" },
      ],
      transcriptAnchor: 3,
      transcriptTruncated: false,
      standards: [],
      standardsTruncated: false,
      priorReport: null,
    },
    compaction: { status: "fallback", runner: "claude", model: "fake", error: null },
  });
}

test("attributableOperatorDecisions extracts bullet/arrow, Other/Context, verified-review, and operator-only transcript entries", () => {
  const fullSnapshot = createAttributionSnapshot();
  const decisions = attributableOperatorDecisions(fullSnapshot);
  const ids = attributableOperatorDecisionIds(fullSnapshot);
  assert.ok(ids.has("rev-phase5-yes"));
  assert.ok(ids.has("review:rev-phase5-yes"));
  assert.ok(ids.has("transcript-turn-3"), "User transcript turn must be attributable");
  assert.ok(!ids.has("transcript-turn-2"), "Assistant question turn must NOT be attributable as an operator decision");

  // Multi-Q&A records must split into separate per-question entries, never combined into "Yes; Skip".
  const multiEntries = decisions.filter((d) => d.ids.includes("review:rev-multi-qa"));
  assert.equal(multiEntries.length, 2);
  assert.equal(multiEntries[0]?.answer, "Yes");
  assert.equal(multiEntries[1]?.answer, "Skip");

  // Typed "Other:" and "Context:" answers parse under their own questions, unverified reviews are
  // excluded from rejection attribution, and nonOperator transcript turns are skipped.
  const typedAndProvenanceSnapshot = WorkflowContextSnapshotSchema.parse({
    ...fullSnapshot,
    humanDecisions: [
      {
        decision: "Answer: Answered:\n\n• Add telemetry?\n  Other: No\nAdd telemetry?",
        rationale: null,
        source: { kind: "review" as const, id: "rev-other-no" },
        verified: true,
      },
      {
        decision: "Answer: Answered:\n\n• Add metrics?\n  → Yes\n  Context: No, skip for now\nAdd metrics?",
        rationale: null,
        source: { kind: "review" as const, id: "rev-context-no" },
        verified: true,
      },
      {
        decision: "Answer: Yes\nShould this feature get a 'what's new' card?\nExample format:\n• Should this feature get a 'what's new' card?\n  → Skip",
        rationale: null,
        source: { kind: "review" as const, id: "rev-body-sample-skip" },
        verified: true,
      },
      {
        decision: "Should this feature get a 'what's new' card?\nAnswer: Skip",
        rationale: null,
        source: { kind: "review" as const, id: "rev-unverified-skip" },
        verified: false,
      },
      {
        decision: "Should this feature get a 'what's new' card?\nAnswer: Skip",
        rationale: null,
        source: { kind: "review" as const, id: "rev-legacy-absent-verified-skip" },
      },
    ],
    evidence: {
      ...fullSnapshot.evidence,
      transcript: [
        { role: "assistant" as const, content: "Should this feature get a 'what's new' card?" },
        { role: "user" as const, content: "Skip", nonOperator: true as const },
        { role: "user" as const, content: "Yes" },
      ],
    },
  });
  const extracted = attributableOperatorDecisions(typedAndProvenanceSnapshot);
  const extractedIds = attributableOperatorDecisionIds(typedAndProvenanceSnapshot);
  const otherEntry = extracted.find((d) => d.ids.includes("review:rev-other-no"));
  assert.equal(otherEntry?.question, "Add telemetry?");
  assert.equal(otherEntry?.answer, "No");
  const contextEntry = extracted.find((d) => d.ids.includes("review:rev-context-no"));
  assert.equal(contextEntry?.question, "Add metrics?");
  assert.equal(contextEntry?.answer, "Yes; No, skip for now");
  const bodySampleEntries = extracted.filter((d) => d.ids.includes("review:rev-body-sample-skip"));
  assert.equal(bodySampleEntries.length, 1, "Sample bullets inside review body must not be parsed as operator answers");
  assert.equal(bodySampleEntries[0]?.answer, "Yes");
  assert.ok(!extractedIds.has("review:rev-unverified-skip"), "Unverified review must not be attributable");
  assert.ok(!extractedIds.has("review:rev-legacy-absent-verified-skip"), "Pre-upgrade review lacking verified: true must not be attributable");
  assert.ok(!extractedIds.has("transcript-turn-2"), "Non-operator user turn must not be attributable");
  assert.ok(extractedIds.has("transcript-turn-3"), "Operator user turn remains attributable");

  // Typed Other: No and Context: No both support deterministic rejection attribution.
  const otherKept = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Operator said No on telemetry.",
    findings: [{
      title: "Remove telemetry",
      detail: "Operator answered No on telemetry.",
      requiredAction: "Remove telemetry.",
      claimsOperatorRejection: true,
      operatorDecisionId: "review:rev-other-no",
    }],
  }, extracted);
  assert.equal(otherKept.verdict, "needs_changes");
  assert.equal(otherKept.findings?.length, 1);

  const contextKept = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Operator skipped metrics.",
    findings: [{
      title: "Remove metrics",
      detail: "Operator said skip for now on metrics.",
      requiredAction: "Remove metrics.",
      claimsOperatorRejection: true,
      operatorDecisionId: "review:rev-context-no",
    }],
  }, extracted);
  assert.equal(contextKept.verdict, "needs_changes");
  assert.equal(contextKept.findings?.length, 1);
});

test("enforcePullRequestDraftAttribution enforces deterministic rejection semantics, metadata sanitization, and independent requirement preservation", async () => {
  const fullSnapshot = createAttributionSnapshot();
  const decisions = attributableOperatorDecisions(fullSnapshot);

  // 1. Rejects: assistant turn ID, missing ID, affirmative 'Yes' cited as rejection,
  //    'Skip' on an unrelated question, bare 'Skip' with no question context,
  //    omitted claimsOperatorRejection, cross-question 'Skip' inside a multi-Q&A review,
  //    AND single-incidental-token overlap ('voice').
  const dropped = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Operator rejected card.",
    findings: [
      {
        title: "Assistant turn misattribution",
        detail: "Cites assistant question instead of user answer.",
        requiredAction: "Remove card.",
        claimsOperatorRejection: true,
        operatorDecisionId: "transcript-turn-2",
      },
      {
        title: "Missing decision ID",
        detail: "No decision ID supplied.",
        requiredAction: "Remove card.",
        claimsOperatorRejection: true,
      },
      {
        title: "Affirmative answer cited as rejection",
        detail: "Operator rejected the What's New card.",
        requiredAction: "Remove the What's New card.",
        claimsOperatorRejection: true,
        operatorDecisionId: "review:rev-phase5-yes",
      },
      {
        title: "Unrelated question skip cited for What's New",
        detail: "Operator skipped the What's New card.",
        requiredAction: "Remove the What's New card.",
        claimsOperatorRejection: true,
        operatorDecisionId: "review:rev-other-question-skip",
      },
      {
        title: "Bare transcript skip without question context",
        detail: "Operator said Skip on the What's New card.",
        requiredAction: "Remove the What's New card.",
        claimsOperatorRejection: true,
        operatorDecisionId: "transcript-turn-1",
      },
      {
        title: "Remove What's New card claim",
        detail: "The later operator answer skipped that decision, so adding the What's New card was not authorized.",
        requiredAction: "Remove the What's New card claim from the body and planned comment.",
        // Deliberately omit claimsOperatorRejection and operatorDecisionId to verify no bypass.
      },
      {
        title: "Cross-question Skip inside multi-Q&A review",
        detail: "The operator answered Skip on the voice inbox What's New card.",
        requiredAction: "Remove the voice inbox What's New card.",
        claimsOperatorRejection: true,
        operatorDecisionId: "review:rev-multi-qa",
      },
      {
        title: "Single-token incidental overlap rejected",
        detail: "The operator answered Skip on the voice What's New card.",
        requiredAction: "Remove the voice What's New card.",
        claimsOperatorRejection: true,
        operatorDecisionId: "review:rev-single-token-overlap",
      },
      {
        title: "Remove dispatch model effort",
        detail: "The operator answered Skip on dispatch model effort.",
        requiredAction: "Remove dispatch model effort from the draft.",
        claimsOperatorRejection: true,
        operatorDecisionId: "review:rev-dispatch-selector-skip",
      },
      {
        title: "Remove dispatch model effort (subset attack)",
        detail: "The operator answered Skip on dispatch model effort.",
        requiredAction: "Remove dispatch model effort from the draft.",
        claimsOperatorRejection: true,
        operatorDecisionId: "review:rev-dispatch-model-subset-skip",
      },
      {
        title: "Remove What's New card (vetoed without attribution fields)",
        detail: "The operator vetoed the What's New card.",
        requiredAction: "Remove the What's New card from the draft.",
      },
      {
        title: "Remove voice inbox telemetry benchmarks",
        detail: "The operator answered Skip on adding telemetry benchmarks for voice inbox.",
        requiredAction: "Remove the telemetry benchmarks.",
        evidenceRef: "The operator rejected the What's New card",
        claimsOperatorRejection: true,
        operatorDecisionId: "review:rev-multi-qa",
      },
    ],
  }, decisions);
  assert.equal(dropped.verdict, "pass");
  assert.equal(dropped.discardedUnsupportedFindings?.length, 12);

  // Valid independent requirements whose evidenceRef or operatorDecisionId smuggles an unsupported
  // rejection claim must preserve the core requirement while stripping the smuggled metadata.
  const sanitizedMetadata = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Operator rejected the What's New card and verification is blank.",
    findings: [
      {
        title: "Missing test command",
        detail: "Verification section is blank.",
        requiredAction: "Add the focused test command.",
        evidenceRef: "The operator rejected the What's New card",
      },
      {
        title: "Missing test command (smuggled via operatorDecisionId)",
        detail: "Verification section is blank.",
        requiredAction: "Add the focused test command.",
        operatorDecisionId: "The operator rejected the What's New card",
      },
    ],
  }, decisions);
  assert.equal(sanitizedMetadata.verdict, "needs_changes");
  assert.equal(sanitizedMetadata.findings?.length, 2);
  assert.equal(sanitizedMetadata.findings?.[0]?.evidenceRef, undefined);
  assert.equal(sanitizedMetadata.findings?.[1]?.operatorDecisionId, undefined);
  assert.doesNotMatch(sanitizedMetadata.summary, /rejected|what's new/i);
  assert.equal(sanitizedMetadata.discardedUnsupportedFindings?.length, 2);

  // Mixed finding combining an unsupported rejection claim with an independent requirement in prose
  // preserves the independent requirement while dropping the unsupported rejection claim.
  const mixedProse = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "The operator rejected the What's New card, and the PR body omits the Migration Note.",
    findings: [{
      title: "Draft gaps",
      detail: "The operator rejected the What's New card, and the PR body omits the Migration Note.",
      requiredAction: "Remove the What's New card, and add the Migration Note section.",
    }],
  }, decisions);
  assert.equal(mixedProse.verdict, "needs_changes");
  assert.ok((mixedProse.findings?.length ?? 0) >= 1);
  assert.ok(mixedProse.findings?.some((f) => /Migration Note/i.test(f.detail)));
  assert.doesNotMatch(JSON.stringify(mixedProse.findings), /what's new/i);
  assert.equal(mixedProse.discardedUnsupportedFindings?.length, 1);

  // Non-rejection finding with unrecognized free text in `operatorDecisionId` has that field stripped.
  const strippedDecisionId = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Verification section is blank.",
    findings: [{
      title: "Missing test command",
      detail: "Verification section is blank.",
      requiredAction: "Add the focused test command.",
      operatorDecisionId: "invented-unverified-decision-note",
    }],
  }, decisions);
  assert.equal(strippedDecisionId.verdict, "needs_changes");
  assert.equal(strippedDecisionId.findings?.length, 1);
  assert.equal(strippedDecisionId.findings?.[0]?.operatorDecisionId, undefined);

  // Verify the ACTUAL skipped question inside the multi-Q&A review IS still accepted when matched properly.
  const multiValid = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Operator skipped telemetry benchmarks.",
    findings: [{
      title: "Remove voice inbox telemetry benchmarks",
      detail: "The operator answered Skip on adding telemetry benchmarks for voice inbox.",
      requiredAction: "Remove the telemetry benchmarks.",
      claimsOperatorRejection: true,
      operatorDecisionId: "review:rev-multi-qa",
    }],
  }, decisions);
  assert.equal(multiValid.verdict, "needs_changes");
  assert.equal(multiValid.findings?.length, 1);

  // 2. Summary-only operator-rejection claim without findings array is also rejected,
  //    EXCEPT any independent non-rejection draft requirements in that summary MUST be preserved
  //    as actionable findings instead of silently waiving them to `pass`.
  assert.equal(
    PullRequestDraftModelAssessmentSchema.safeParse({
      verdict: "needs_changes",
      summary: "Missing Migration Note.",
    }).success,
    false,
    "Live model schema must reject needs_changes without actionable findings",
  );
  assert.equal(
    PullRequestDraftModelAssessmentSchema.safeParse({
      verdict: "pass",
      summary: "Looks good.",
    }).success,
    true,
  );
  const summaryOnlyDropped = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Remove the What's New card claim: the operator skipped that decision, so adding the card was not authorized.",
  }, decisions);
  assert.equal(summaryOnlyDropped.verdict, "pass");
  assert.equal(summaryOnlyDropped.discardedUnsupportedFindings?.length, 1);

  const summaryMixedSingleSentence = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "A required Migration Note is missing and the operator rejected the What's New card.",
  }, decisions);
  assert.equal(summaryMixedSingleSentence.verdict, "needs_changes");
  assert.equal(summaryMixedSingleSentence.findings?.length, 1);
  assert.match(summaryMixedSingleSentence.findings?.[0]?.title ?? "", /Migration Note/);
  assert.doesNotMatch(summaryMixedSingleSentence.summary, /rejected|what's new/i);
  assert.match(summaryMixedSingleSentence.summary, /Migration Note/);
  assert.equal(summaryMixedSingleSentence.discardedUnsupportedFindings?.length, 1);

  const summaryMixedMultiSentence = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Add the required Migration Note section. The operator rejected the What's New card.",
  }, decisions);
  assert.equal(summaryMixedMultiSentence.verdict, "needs_changes");
  assert.equal(summaryMixedMultiSentence.findings?.length, 1);
  assert.match(summaryMixedMultiSentence.findings?.[0]?.title ?? "", /Migration Note/);
  assert.doesNotMatch(summaryMixedMultiSentence.summary, /rejected|what's new/i);
  assert.equal(summaryMixedMultiSentence.discardedUnsupportedFindings?.length, 1);

  // 2b. A needs_changes summary asserting an unsupported operator rejection MUST NOT be delivered
  //     unchanged when the assessment also includes an unrelated finding (both when no finding
  //     claimed the rejection and when a rejection finding was discarded).
  const summarySanitizedWithUnrelatedOnly = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "The operator skipped the What's New card, and the verification section is missing the test command.",
    findings: [{
      title: "Missing test command",
      detail: "Verification section is blank.",
      requiredAction: "Add the exact focused test command.",
    }],
  }, decisions);
  assert.equal(summarySanitizedWithUnrelatedOnly.verdict, "needs_changes");
  assert.equal(summarySanitizedWithUnrelatedOnly.findings?.length, 1);
  assert.equal(summarySanitizedWithUnrelatedOnly.findings?.[0]?.title, "Missing test command");
  assert.doesNotMatch(summarySanitizedWithUnrelatedOnly.summary, /skipped|what's new/i);
  assert.match(summarySanitizedWithUnrelatedOnly.summary, /Missing test command/);
  assert.equal(summarySanitizedWithUnrelatedOnly.discardedUnsupportedFindings?.length, 1);

  const summarySanitizedWithDiscardedFinding = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "The operator skipped dispatch model effort and the PR draft is missing a test command.",
    findings: [
      {
        title: "Remove dispatch model effort",
        detail: "The operator skipped dispatch model effort.",
        requiredAction: "Remove dispatch model effort.",
        claimsOperatorRejection: true,
        operatorDecisionId: "review:rev-dispatch-selector-skip",
      },
      {
        title: "Missing test command",
        detail: "Verification section is blank.",
        requiredAction: "Add focused test command.",
      },
    ],
  }, decisions);
  assert.equal(summarySanitizedWithDiscardedFinding.verdict, "needs_changes");
  assert.equal(summarySanitizedWithDiscardedFinding.findings?.length, 1);
  assert.equal(summarySanitizedWithDiscardedFinding.findings?.[0]?.title, "Missing test command");
  assert.doesNotMatch(summarySanitizedWithDiscardedFinding.summary, /dispatch model effort|skipped/i);
  assert.match(summarySanitizedWithDiscardedFinding.summary, /Missing test command/);
  assert.ok((summarySanitizedWithDiscardedFinding.discardedUnsupportedFindings?.length ?? 0) >= 1);

  // 2c. Verified rejection on telemetry benchmarks + unrelated finding mentioning What's New card
  //     MUST NOT allow summary "The operator skipped the What's New card" by pooling tokens from
  //     the unrelated finding; both supported findings are preserved and summary is sanitized.
  const summaryNoPoolWithUnrelated = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "The operator skipped the What's New card.",
    findings: [
      {
        title: "Remove voice inbox telemetry benchmarks",
        detail: "The operator answered Skip on adding telemetry benchmarks for voice inbox.",
        requiredAction: "Remove the telemetry benchmarks.",
        claimsOperatorRejection: true,
        operatorDecisionId: "review:rev-multi-qa",
      },
      {
        title: "Verify the What's New card copy",
        detail: "Confirm the What's New card matches the changelog wording.",
        requiredAction: "Verify the What's New card copy.",
      },
    ],
  }, decisions);
  assert.equal(summaryNoPoolWithUnrelated.verdict, "needs_changes");
  assert.equal(summaryNoPoolWithUnrelated.findings?.length, 2);
  assert.doesNotMatch(summaryNoPoolWithUnrelated.summary, /skipped/i);
  assert.match(summaryNoPoolWithUnrelated.summary, /Remove voice inbox telemetry benchmarks/);
  assert.match(summaryNoPoolWithUnrelated.summary, /Verify the What's New card copy/);
  assert.equal(summaryNoPoolWithUnrelated.discardedUnsupportedFindings?.length, 1);

  // 2d. Two separate verified rejection decisions MUST NOT pool tokens across decisions to
  //     authorize a summary claiming a third unattributed rejection ("dispatch model effort").
  const summaryNoPoolAcrossDecisions = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "The operator skipped dispatch model effort.",
    findings: [
      {
        title: "Remove dispatch model selector",
        detail: "The operator answered Skip on dispatch model selector.",
        requiredAction: "Remove dispatch model selector.",
        claimsOperatorRejection: true,
        operatorDecisionId: "review:rev-dispatch-selector-skip",
      },
      {
        title: "Remove voice effort telemetry",
        detail: "The operator answered Skip on voice effort telemetry.",
        requiredAction: "Remove voice effort telemetry.",
        claimsOperatorRejection: true,
        operatorDecisionId: "review:rev-voice-effort-telemetry-skip",
      },
    ],
  }, decisions);
  assert.equal(summaryNoPoolAcrossDecisions.verdict, "needs_changes");
  assert.equal(summaryNoPoolAcrossDecisions.findings?.length, 2);
  assert.doesNotMatch(summaryNoPoolAcrossDecisions.summary, /dispatch model effort|skipped/i);
  assert.equal(summaryNoPoolAcrossDecisions.discardedUnsupportedFindings?.length, 1);

  // 3. Valid rejection citing a matching rejection decision on the SAME question IS kept
  //    (both with claimsOperatorRejection omitted and with it true), while non-rejection findings are untouched.
  const validKept = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Two genuine issues.",
    findings: [
      {
        title: "Remove What's New card",
        detail: "The operator answered Skip on the What's New card question.",
        requiredAction: "Remove the What's New card entry.",
        operatorDecisionId: "review:rev-same-question-skip",
      },
      {
        title: "Missing test command",
        detail: "Verification section is blank.",
        requiredAction: "Add focused test command.",
      },
    ],
  }, decisions);
  assert.equal(validKept.verdict, "needs_changes");
  assert.equal(validKept.findings?.length, 2);
  assert.equal(validKept.discardedUnsupportedFindings, undefined);

  // 4. Also test assessWorkflowPullRequestDraft end-to-end when claimsOperatorRejection is omitted.
  let capturedPrompt = "";
  const assessed = await assessedOrNull(
    fullSnapshot,
    {
      repoSlot: "repo-01",
      repoRoot: "/repo",
      checkout: "/repo",
      writing: { version: 1, source: "shipped", digest: "a".repeat(64), markdown: "PR rules" },
      candidate: { title: "feat: phase 5", body: "## For Humans\n\nIncludes card." },
    },
    [],
    {
      task: { taskId: null, title: "Phase 5", sessionId: "sess-phase5" },
      execute: async (prompt) => {
        capturedPrompt = prompt;
        return {
          kind: "ok",
          value: {
            verdict: "needs_changes",
            summary: "Remove the What's New card claim: the operator skipped that decision.",
            findings: [{
              title: "Remove What's New card",
              detail: "The operator skipped that decision, so adding the What's New card was not authorized.",
              requiredAction: "Remove card",
              operatorDecisionId: "review:rev-phase5-yes",
            }],
          },
        };
      },
    },
  );
  assert.match(capturedPrompt, /"sessionTranscript"/);
  assert.match(capturedPrompt, /"attributableDecisions"/);
  assert.match(capturedPrompt, /"attributableDecisionIds"/);
  assert.match(capturedPrompt, /do not reject a pre-review draft for lacking embedded Markdown image URLs/i);
  assert.equal(assessed?.verdict, "pass");
  assert.equal(assessed?.discardedUnsupportedFindings?.length, 1);
});

test("assessWorkflowPullRequestDraft semantic audit verifies natural-language rejections, rejects duplicate indices, and preserves independent finding requirements", async () => {
  const fullSnapshot = createAttributionSnapshot();
  const decisions = attributableOperatorDecisions(fullSnapshot);
  // 5. Unconditional full-assessment semantic audit path (`auditAttribution`):
  //    (a) Rejects "dispatch model selector" (Skip) vs "dispatch model effort" and sanitizes summary.
  let auditPrompts: string[] = [];
  const semanticRejected = await assessedOrNull(
    fullSnapshot,
    {
      repoSlot: "repo-01",
      repoRoot: "/repo",
      checkout: "/repo",
      writing: { version: 1, source: "shipped", digest: "a".repeat(64), markdown: "PR rules" },
      candidate: { title: "feat: dispatch", body: "## For Humans\n\nIncludes effort." },
    },
    [],
    {
      task: { taskId: "task-dispatch", title: "Dispatch", sessionId: "sess-dispatch" },
      execute: async () => ({
        kind: "ok",
        value: {
          verdict: "needs_changes",
          summary: "The operator skipped dispatch model effort and verification is incomplete.",
          findings: [
            {
              title: "Remove dispatch model effort",
              detail: "The operator skipped dispatch model effort.",
              requiredAction: "Remove dispatch model effort from the draft.",
              claimsOperatorRejection: true,
              operatorDecisionId: "review:rev-dispatch-selector-skip",
            },
            {
              title: "Add focused verification command",
              detail: "Verification section lacks a command.",
              requiredAction: "Add the command.",
            },
          ],
        },
      }),
      auditAttribution: async (prompt) => {
        auditPrompts.push(prompt);
        return {
          kind: "ok",
          value: {
            summaryClaimsOperatorRejection: true,
            summarySupportedByDecisionIndex: null,
            summaryIndependentRequirements: [],
            findings: [
              {
                findingIndex: 0,
                claimsOperatorRejection: true,
                supportedByDecisionIndex: null,
                rationale: "Decision asked about dispatch model selector, not dispatch model effort.",
              },
              {
                findingIndex: 1,
                claimsOperatorRejection: false,
                supportedByDecisionIndex: null,
                rationale: "Verification command finding does not claim an operator rejection.",
              },
            ],
          },
        };
      },
    },
  );
  assert.equal(auditPrompts.length, 1);
  assert.match(auditPrompts[0]!, /dispatch model selector/);
  assert.match(auditPrompts[0]!, /dispatch model effort/);
  assert.equal(semanticRejected?.verdict, "needs_changes");
  assert.equal(semanticRejected?.findings?.length, 1);
  assert.equal(semanticRejected?.findings?.[0]?.title, "Add focused verification command");
  assert.doesNotMatch(semanticRejected?.summary ?? "", /dispatch model effort|skipped/i);

  //    (b) Returns unavailable (`null`) when the audit errors/times out or omits a finding so a real
  //        attributable operator rejection is never silently converted from needs_changes to pass
  //        and unaudited findings are never delivered.
  const semanticUnavailable = await assessedOrNull(
    fullSnapshot,
    {
      repoSlot: "repo-01",
      repoRoot: "/repo",
      checkout: "/repo",
      writing: { version: 1, source: "shipped", digest: "a".repeat(64), markdown: "PR rules" },
      candidate: { title: "feat: dispatch", body: "## For Humans\n\nIncludes card." },
    },
    [],
    {
      execute: async () => ({
        kind: "ok",
        value: {
          verdict: "needs_changes",
          summary: "Operator skipped the What's New card.",
          findings: [{
            title: "Remove What's New card",
            detail: "The operator skipped the What's New card.",
            requiredAction: "Remove the card.",
            claimsOperatorRejection: true,
            operatorDecisionId: "review:rev-verbose-whats-new-skip",
          }],
        },
      }),
      auditAttribution: async () => ({ kind: "failed", cause: "transport", reason: "audit unavailable" }),
      transientRetryDelayMs: 0,
    },
  );
  assert.equal(
    semanticUnavailable,
    null,
    "Audit unavailability must return null (unavailable), never discard a real rejection to pass",
  );

  //    (c) Accepts a legitimate verbose question matched by the independent attribution audit.
  const verboseIdx = decisions.findIndex((d) => d.ids.includes("review:rev-verbose-whats-new-skip"));
  assert.ok(verboseIdx >= 0);
  const semanticAccepted = await assessedOrNull(
    fullSnapshot,
    {
      repoSlot: "repo-01",
      repoRoot: "/repo",
      checkout: "/repo",
      writing: { version: 1, source: "shipped", digest: "a".repeat(64), markdown: "PR rules" },
      candidate: { title: "feat: dispatch", body: "## For Humans\n\nIncludes card." },
    },
    [],
    {
      execute: async () => ({
        kind: "ok",
        value: {
          verdict: "needs_changes",
          summary: "Operator skipped the What's New card.",
          findings: [{
            title: "Remove What's New card",
            detail: "The operator chose 'Skip the card' for the What's New card.",
            requiredAction: "Remove the What's New card from the PR draft.",
            claimsOperatorRejection: true,
            operatorDecisionId: "review:rev-verbose-whats-new-skip",
          }],
        },
      }),
      auditAttribution: async () => ({
        kind: "ok",
        value: {
          summaryClaimsOperatorRejection: true,
          summarySupportedByDecisionIndex: verboseIdx,
          summaryIndependentRequirements: [],
          findings: [{
            findingIndex: 0,
            claimsOperatorRejection: true,
            supportedByDecisionIndex: verboseIdx,
            rationale: "Both ask about adding a What's New card and the operator answered 'Skip the card'.",
          }],
        },
      }),
    },
  );
  assert.equal(semanticAccepted?.verdict, "needs_changes");
  assert.equal(semanticAccepted?.findings?.length, 1);
  assert.equal(semanticAccepted?.discardedUnsupportedFindings, undefined);

  //    (d) Semantic audit checks summary against individual verified rejection decisions (never
  //        pooling unrelated finding words): verified telemetry Skip + unrelated What's New
  //        finding with summary "The operator skipped the What's New card." omits the unsupported
  //        summary assertion while preserving both supported findings.
  const telemetryIdx = decisions.findIndex(
    (d) => d.ids.includes("review:rev-multi-qa") && d.question.includes("telemetry benchmarks"),
  );
  assert.ok(telemetryIdx >= 0);
  const semanticSummaryNoPool = await assessedOrNull(
    fullSnapshot,
    {
      repoSlot: "repo-01",
      repoRoot: "/repo",
      checkout: "/repo",
      writing: { version: 1, source: "shipped", digest: "a".repeat(64), markdown: "PR rules" },
      candidate: { title: "feat: voice inbox", body: "## For Humans\n\nIncludes telemetry and card." },
    },
    [],
    {
      execute: async () => ({
        kind: "ok",
        value: {
          verdict: "needs_changes",
          summary: "The operator skipped the What's New card.",
          findings: [
            {
              title: "Remove voice inbox telemetry benchmarks",
              detail: "The operator answered Skip on adding telemetry benchmarks for voice inbox.",
              requiredAction: "Remove telemetry benchmarks.",
              claimsOperatorRejection: true,
              operatorDecisionId: "review:rev-multi-qa",
            },
            {
              title: "Verify the What's New card copy",
              detail: "Confirm the What's New card matches the feature.",
              requiredAction: "Verify the What's New card copy.",
            },
          ],
        },
      }),
      auditAttribution: async () => ({
        kind: "ok",
        value: {
          summaryClaimsOperatorRejection: true,
          summarySupportedByDecisionIndex: null,
          summaryIndependentRequirements: [],
          findings: [
            {
              findingIndex: 0,
              claimsOperatorRejection: true,
              supportedByDecisionIndex: telemetryIdx,
              rationale: "Both concern telemetry benchmarks for voice inbox.",
            },
            {
              findingIndex: 1,
              claimsOperatorRejection: false,
              supportedByDecisionIndex: null,
              rationale: "Copy verification finding does not claim an operator rejection.",
            },
          ],
        },
      }),
    },
  );
  assert.equal(semanticSummaryNoPool?.verdict, "needs_changes");
  assert.equal(semanticSummaryNoPool?.findings?.length, 2);
  assert.doesNotMatch(semanticSummaryNoPool?.summary ?? "", /skipped/i);
  assert.match(semanticSummaryNoPool?.summary ?? "", /Remove voice inbox telemetry benchmarks/);
  assert.match(semanticSummaryNoPool?.summary ?? "", /Verify the What's New card copy/);
  assert.equal(semanticSummaryNoPool?.discardedUnsupportedFindings?.length, 1);

  //    (e) Unconditional audit catches novel phrasing NOT in any regex (e.g. "thumbs down" /
  //        "vetoed") even when BOTH `claimsOperatorRejection` and `operatorDecisionId` are omitted,
  //        AND deterministic validation still rejects any audit attempt to endorse an affirmative
  //        "Yes" decision.
  let novelAuditRan = false;
  const novelPhrasingBlocked = await assessedOrNull(
    fullSnapshot,
    {
      repoSlot: "repo-01",
      repoRoot: "/repo",
      checkout: "/repo",
      writing: { version: 1, source: "shipped", digest: "a".repeat(64), markdown: "PR rules" },
      candidate: { title: "feat: phase 5", body: "## For Humans\n\nIncludes card." },
    },
    [],
    {
      execute: async () => ({
        kind: "ok",
        value: {
          verdict: "needs_changes",
          summary: "The human gave a thumbs down to the What's New card.",
          findings: [{
            title: "What's New card",
            detail: "The human gave a thumbs down to the What's New card.",
            requiredAction: "Remove the What's New card.",
            // Both claimsOperatorRejection and operatorDecisionId deliberately omitted.
          }],
        },
      }),
      auditAttribution: async () => {
        novelAuditRan = true;
        return {
          kind: "ok",
          value: {
            summaryClaimsOperatorRejection: true,
            summarySupportedByDecisionIndex: null,
            summaryIndependentRequirements: [],
            findings: [{
              findingIndex: 0,
              claimsOperatorRejection: true,
              supportedByDecisionIndex: null,
              rationale: "Asserts human gave thumbs down with no attributable rejection decision.",
            }],
          },
        };
      },
    },
  );
  assert.equal(novelAuditRan, true, "Audit must run unconditionally on every needs_changes verdict");
  assert.equal(novelPhrasingBlocked?.verdict, "pass");
  assert.equal(novelPhrasingBlocked?.discardedUnsupportedFindings?.length, 1);

  const yesIdx = decisions.findIndex((d) => d.ids.includes("review:rev-phase5-yes"));
  assert.ok(yesIdx >= 0);
  const auditCannotEndorseYes = await assessedOrNull(
    fullSnapshot,
    {
      repoSlot: "repo-01",
      repoRoot: "/repo",
      checkout: "/repo",
      writing: { version: 1, source: "shipped", digest: "a".repeat(64), markdown: "PR rules" },
      candidate: { title: "feat: phase 5", body: "## For Humans\n\nIncludes card." },
    },
    [],
    {
      execute: async () => ({
        kind: "ok",
        value: {
          verdict: "needs_changes",
          summary: "The operator vetoed the What's New card.",
          findings: [{
            title: "Remove What's New card",
            detail: "The operator vetoed the What's New card.",
            requiredAction: "Remove the card.",
            claimsOperatorRejection: true,
            operatorDecisionId: "review:rev-phase5-yes",
          }],
        },
      }),
      auditAttribution: async () => ({
        kind: "ok",
        value: {
          summaryClaimsOperatorRejection: true,
          summarySupportedByDecisionIndex: yesIdx,
          summaryIndependentRequirements: [],
          findings: [{
            findingIndex: 0,
            claimsOperatorRejection: true,
            supportedByDecisionIndex: yesIdx,
            rationale: "Simulated misbehaving audit endorsing an affirmative Yes decision.",
          }],
        },
      }),
    },
  );
  assert.equal(
    auditCannotEndorseYes?.verdict,
    "pass",
    "Deterministic decisionRecordsRejection must still reject an affirmative Yes even if audit endorses it",
  );
  assert.equal(auditCannotEndorseYes?.discardedUnsupportedFindings?.length, 1);

  //    (f) Audit prompt receives `evidenceRef` and blocks novel rejection claims smuggled in
  //        `evidenceRef` on an otherwise valid non-rejection finding.
  let evidenceRefAuditPrompt = "";
  const smuggledEvidenceRefBlocked = await assessedOrNull(
    fullSnapshot,
    {
      repoSlot: "repo-01",
      repoRoot: "/repo",
      checkout: "/repo",
      writing: { version: 1, source: "shipped", digest: "a".repeat(64), markdown: "PR rules" },
      candidate: { title: "feat: phase 5", body: "## For Humans\n\nIncludes card." },
    },
    [],
    {
      execute: async () => ({
        kind: "ok",
        value: {
          verdict: "needs_changes",
          summary: "Verification section is incomplete.",
          findings: [{
            title: "Missing test command",
            detail: "Verification section is blank.",
            requiredAction: "Add the focused test command.",
            evidenceRef: "The human gave a thumbs down to the What's New card",
          }],
        },
      }),
      auditAttribution: async (prompt) => {
        evidenceRefAuditPrompt = prompt;
        return {
          kind: "ok",
          value: {
            summaryClaimsOperatorRejection: false,
            summarySupportedByDecisionIndex: null,
            summaryIndependentRequirements: [],
            findings: [{
              findingIndex: 0,
              claimsOperatorRejection: true,
              supportedByDecisionIndex: null,
              claimOnlyInMetadata: true,
              rationale: "evidenceRef asserts the human gave a thumbs down to the What's New card without an attributable decision.",
            }],
          },
        };
      },
    },
  );
  assert.match(evidenceRefAuditPrompt, /"evidenceRef": "The human gave a thumbs down to the What's New card"/);
  assert.equal(smuggledEvidenceRefBlocked?.verdict, "needs_changes");
  assert.equal(smuggledEvidenceRefBlocked?.findings?.length, 1);
  assert.equal(smuggledEvidenceRefBlocked?.findings?.[0]?.title, "Missing test command");
  assert.equal(smuggledEvidenceRefBlocked?.findings?.[0]?.evidenceRef, undefined);
  assert.doesNotMatch(JSON.stringify(smuggledEvidenceRefBlocked?.findings), /thumbs down|what's new/i);
  assert.equal(smuggledEvidenceRefBlocked?.discardedUnsupportedFindings?.length, 1);

  //    (g) Semantic audit preserves independent non-rejection draft requirements from a
  //        findings-less needs_changes summary while discarding its unsupported rejection claim.
  const semanticSummaryIndependentPreserved = await assessedOrNull(
    fullSnapshot,
    {
      repoSlot: "repo-01",
      repoRoot: "/repo",
      checkout: "/repo",
      writing: { version: 1, source: "shipped", digest: "a".repeat(64), markdown: "PR rules" },
      candidate: { title: "feat: phase 5", body: "## For Humans\n\nIncludes card." },
    },
    [],
    {
      execute: async () => ({
        kind: "ok",
        value: {
          verdict: "needs_changes",
          summary: "A required Migration Note is missing and the operator rejected the What's New card.",
        },
      }),
      auditAttribution: async () => ({
        kind: "ok",
        value: {
          summaryClaimsOperatorRejection: true,
          summarySupportedByDecisionIndex: null,
          summaryIndependentRequirements: [{
            title: "Missing Migration Note",
            detail: "A required Migration Note is missing from the staged pull request draft.",
            requiredAction: "Add the required Migration Note section and restage the pull request draft.",
          }],
          findings: [],
        },
      }),
    },
  );
  assert.equal(semanticSummaryIndependentPreserved?.verdict, "needs_changes");
  assert.equal(semanticSummaryIndependentPreserved?.findings?.length, 1);
  assert.equal(semanticSummaryIndependentPreserved?.findings?.[0]?.title, "Missing Migration Note");
  assert.doesNotMatch(semanticSummaryIndependentPreserved?.summary ?? "", /rejected|what's new/i);
  assert.match(semanticSummaryIndependentPreserved?.summary ?? "", /Missing Migration Note/);
  assert.equal(semanticSummaryIndependentPreserved?.discardedUnsupportedFindings?.length, 1);
});

test("reused session isolates Foreman episodes and transcript user turns by owning task", async (t) => {
  const checkout = initGitCheckout("pr-preflight-reused-session-");
  allowFixtureCheckout(t, checkout);
  const h = await harness("reused-session", { pullRequest: true, checkout });
  t.after(() => h.stop());
  const tasks = new TaskManager(h.registry);
  const reviews = new ReviewManager(h.registry);

  // Task 1 runs on h.sessionId first and records an answered Foreman rejection ("No, skip the card").
  const task1 = tasks.create({
    kind: "ship",
    title: "Earlier task on reused session",
    intent: "Earlier task work.",
    repoRoot: checkout,
    backlog: true,
    workflowId: null,
  });
  h.registry.upsertTask({ ...task1, status: "running", sessionId: h.sessionId, dispatchedAt: 1_000 });
  h.registry.recordEpisode(h.sessionId, {
    marker: "task1-whats-new-episode",
    situation: "input",
    surface: "input-review",
    question: "Should this feature get a 'what's new' card?",
    disposition: "escalated",
    recommendation: null,
    brief: null,
    sentOption: null,
    sentText: null,
  }, 1_100);
  h.registry.resolveEpisode(h.sessionId, {
    marker: "task1-whats-new-episode",
    disposition: "answered",
    sentText: "No, skip the card",
  }, 1_200);
  const task1Episode = h.registry.listEpisodes(h.sessionId).find((ep) => ep.marker === "task1-whats-new-episode");
  assert.equal(task1Episode?.taskId, task1.id);

  // Also seed a legacy untagged Foreman episode (task_id IS NULL) on the same session.
  openDb().prepare(
    `INSERT INTO foreman_episodes
       (note_key, session_id, task_id, marker, situation, surface, question, disposition, sent_text, sent_by, created_at, resolved_at, resolved_by)
     VALUES (?, ?, NULL, ?, 'input', 'input-review', ?, 'answered', ?, 'you', ?, ?, 'you')`,
  ).run(
    `agent:${h.sessionId}`,
    h.sessionId,
    "legacy-null-task-episode",
    "Should this feature get a 'what's new' card?",
    "Skip legacy card",
    1_300,
    1_350,
  );

  // Task 1 finishes and the SAME session is reused for Task 2 starting at t = 5_000.
  h.registry.upsertTask({ ...task1, status: "done", sessionId: null, completedAt: 2_000 });
  const task2 = tasks.create({
    kind: "ship",
    title: "Second task on reused session",
    intent: "Current task work.",
    repoRoot: checkout,
    backlog: true,
    workflowId: null,
  });
  h.registry.upsertTask({ ...task2, status: "running", sessionId: h.sessionId, dispatchedAt: 5_000 });

  // Task 2 records its own Inbox "Yes" and its own Foreman episode answer.
  const task2Review = reviews.create(
    h.sessionId,
    "input",
    "Should this feature get a 'what's new' card?",
    "Task 2 What's New choice.",
    undefined,
    { snoozable: true, workflowDecisionEligible: true },
  );
  reviews.resolve(task2Review.id, "answer", "Yes", "human", null, undefined, true);
  h.registry.recordEpisode(h.sessionId, {
    marker: "task2-audit-episode",
    situation: "input",
    surface: "input-review",
    question: "Should we keep the audit log?",
    disposition: "escalated",
    recommendation: null,
    brief: null,
    sentOption: null,
    sentText: null,
  }, 5_100);
  h.registry.resolveEpisode(h.sessionId, {
    marker: "task2-audit-episode",
    disposition: "answered",
    sentText: "Yes, keep audit log",
  }, 5_200);

  const bound = h.manager.createBinding({ workflowVersionId: h.versionId, sessionId: h.sessionId });
  assert.ok(bound.ok);
  const snapshot = readWorkflowIntentSnapshot(h.registry, bound.value);
  assert.ok(snapshot);

  // Task 2's intent snapshot must include Task 2's review and Foreman episode, and MUST NOT
  // include Task 1's Foreman rejection OR the legacy untagged Foreman episode.
  assert.ok(snapshot.decisions.some((d) => d.source.kind === "review" && d.source.id === task2Review.id));
  assert.ok(snapshot.decisions.some((d) => d.source.kind === "foreman_episode" && d.decision.includes("keep audit log")));
  assert.ok(
    !snapshot.decisions.some((d) => d.decision.includes("No, skip the card")),
    "Earlier task Foreman episode must not leak into a reused session's new task",
  );
  assert.ok(
    !snapshot.decisions.some((d) => d.decision.includes("Skip legacy card")),
    "Untagged legacy Foreman episode (task_id IS NULL) must not leak when taskId is known",
  );

  // Verify transcript turn task scoping in attributableOperatorDecisions and assessWorkflowPullRequestDraft:
  // Earlier-task turns (timestamp < taskStartedAt) and untimestamped turns must NOT be attributable
  // to Task 2, and earlier-task assistant prompts must not bleed into Task 2 user replies.
  const reusedTranscriptSnapshot = WorkflowContextSnapshotSchema.parse({
    version: 1,
    primaryGoal: { rawPrompt: "Ship Task 2", refined: null, sourceNoteKey: `agent:${h.sessionId}` },
    humanDecisions: [
      {
        decision: "No, skip the card",
        rationale: null,
        source: { kind: "transcript" as const, id: "legacy-transcript-decision" },
      },
    ],
    constraints: [],
    acceptanceCriteria: [],
    priorPersonaFeedback: [],
    session: {
      id: h.sessionId,
      agent: "claude",
      name: "Reused",
      cwd: checkout,
      repoRoot: checkout,
      branch: "feat/task-2",
    },
    evidence: {
      headSha: "abc1234",
      diffFingerprint: "diff-fp-2",
      diff: "",
      diffTruncated: false,
      workingTreeDirty: false,
      workingTreeStatus: [],
      transcript: [
        { role: "assistant" as const, content: "Should this feature get a 'what's new' card?", timestamp: 1_500 },
        { role: "user" as const, content: "Skip", timestamp: 1_600 },
        { role: "assistant" as const, content: "Should this feature get a 'what's new' card?" },
        { role: "user" as const, content: "Skip" },
        { role: "assistant" as const, content: "Should Task 1 skip docs?", timestamp: 4_500 },
        { role: "user" as const, content: "Skip", timestamp: 5_050 },
        { role: "assistant" as const, content: "Should this feature get a 'what's new' card?", timestamp: 5_100 },
        { role: "user" as const, content: "Yes", timestamp: 5_200 },
      ],
      transcriptAnchor: 8,
      transcriptTruncated: false,
      standards: [],
      standardsTruncated: false,
      priorReport: null,
    },
    compaction: { status: "fallback", runner: "claude", model: "fake", error: null },
  });

  const task2ScopedIds = attributableOperatorDecisionIds(reusedTranscriptSnapshot, undefined, {
    taskId: task2.id,
    taskStartedAt: 5_000,
  });
  assert.ok(!task2ScopedIds.has("transcript-turn-2"), "Earlier-task transcript Skip (t=1600 < 5000) must be excluded");
  assert.ok(!task2ScopedIds.has("transcript-turn-4"), "Untimestamped transcript Skip must be excluded when taskId is known");
  assert.ok(!task2ScopedIds.has("transcript:legacy-transcript-decision"), "Unanchored humanDecisions transcript entry must be excluded when taskId is known");
  assert.ok(task2ScopedIds.has("transcript-turn-8"), "Current-task transcript Yes (t=5200 >= 5000) must be included");

  // Turn 6 (t=5050 >= 5000) must NOT inherit turn 5's assistant prompt (t=4500 < 5000).
  const task2ScopedDecisions = attributableOperatorDecisions(reusedTranscriptSnapshot, undefined, {
    taskId: task2.id,
    taskStartedAt: 5_000,
  });
  const turn6 = task2ScopedDecisions.find((d) => d.ids.includes("transcript-turn-6"));
  assert.ok(turn6);
  assert.equal(turn6.question, "", "Earlier-task assistant prompt must not bleed into current-task user reply");

  // When taskId is known but taskStartedAt is unknown (null), ZERO transcript turns are attributable.
  const unknownStartIds = attributableOperatorDecisionIds(reusedTranscriptSnapshot, undefined, {
    taskId: task2.id,
    taskStartedAt: null,
  });
  assert.equal(unknownStartIds.size, 0, "No transcript turns may be attributed to a task without a verified start boundary");

  // End-to-end: preflight finding citing Task 1's transcript Skip turn is discarded on Task 2.
  let task2Prompt = "";
  const task2Assessed = await assessedOrNull(
    reusedTranscriptSnapshot,
    {
      repoSlot: "repo-01",
      repoRoot: checkout,
      checkout,
      writing: { version: 1, source: "shipped", digest: "a".repeat(64), markdown: "PR rules" },
      candidate: { title: "feat: task 2", body: "## For Humans\n\nIncludes What's New card." },
    },
    [],
    {
      task: { taskId: task2.id, title: task2.title, sessionId: h.sessionId, startedAt: 5_000 },
      execute: async (prompt) => {
        task2Prompt = prompt;
        return {
          kind: "ok",
          value: {
            verdict: "needs_changes",
            summary: "The operator skipped the What's New card.",
            findings: [{
              title: "Remove What's New card",
              detail: "The operator answered Skip on the What's New card question.",
              requiredAction: "Remove the What's New card.",
              claimsOperatorRejection: true,
              operatorDecisionId: "transcript-turn-2",
            }],
          },
        };
      },
    },
  );
  assert.doesNotMatch(task2Prompt, /"transcript-turn-2"/);
  assert.doesNotMatch(task2Prompt, /"transcript-turn-4"/);
  assert.match(task2Prompt, /"transcript-turn-8"/);
  assert.equal(task2Assessed?.verdict, "pass");
  assert.equal(task2Assessed?.discardedUnsupportedFindings?.length, 1);
});

test("semantic audit accepts ordinary-language verified rejections, rejects duplicate indices, and preserves independent finding requirements", async () => {
  const snapshot = WorkflowContextSnapshotSchema.parse({
    ...createAttributionSnapshot(),
    humanDecisions: [
      {
        decision: "Should this feature get a 'what's new' card?\nAnswer: Not for this release",
        rationale: null,
        source: { kind: "review" as const, id: "rev-ordinary-reject" },
        verified: true,
      },
    ],
  });
  const draft = {
    repoSlot: "repo-01" as const,
    repoRoot: "/repo",
    checkout: "/repo",
    writing: { version: 1 as const, source: "shipped" as const, digest: "a".repeat(64), markdown: "PR rules" },
    candidate: { title: "feat: release", body: "## For Humans\n\nIncludes card." },
  };

  // 1. Ordinary-language verified rejection ("Not for this release") is preserved when semantic audit matches it.
  const naturalKept = await assessedOrNull(snapshot, draft, [], {
    execute: async () => ({
      kind: "ok",
      value: {
        verdict: "needs_changes",
        summary: "Operator said not for this release on the What's New card.",
        findings: [{
          title: "Remove What's New card",
          detail: "The operator declined the What's New card for this release.",
          requiredAction: "Remove the What's New card.",
          claimsOperatorRejection: true,
          operatorDecisionId: "review:rev-ordinary-reject",
        }],
      },
    }),
    auditAttribution: async () => ({
      kind: "ok",
      value: {
        summaryClaimsOperatorRejection: true,
        summarySupportedByDecisionIndex: 0,
        summaryIndependentRequirements: [],
        findings: [{
          findingIndex: 0,
          claimsOperatorRejection: true,
          supportedByDecisionIndex: 0,
          rationale: "Matches verified answer 'Not for this release'.",
        }],
      },
    }),
  });
  assert.equal(naturalKept?.verdict, "needs_changes");
  assert.equal(naturalKept?.findings?.length, 1);
  assert.equal(naturalKept?.discardedUnsupportedFindings, undefined);

  // 2. Duplicate findingIndex audit entries with matching entry count are rejected (fail closed to null),
  //    while distinct indices 0 and 1 pass validation.
  const duplicateRejected = await assessedOrNull(snapshot, draft, [], {
    execute: async () => ({
      kind: "ok",
      value: {
        verdict: "needs_changes",
        summary: "Draft needs changes.",
        findings: [
          {
            title: "Remove card",
            detail: "Operator did not want this.",
            requiredAction: "Remove it.",
            claimsOperatorRejection: false,
          },
          {
            title: "Missing Migration Note",
            detail: "PR body omits the Migration Note.",
            requiredAction: "Add the Migration Note.",
            claimsOperatorRejection: false,
          },
        ],
      },
    }),
    auditAttribution: async () => ({
      kind: "ok",
      value: {
        summaryClaimsOperatorRejection: false,
        summarySupportedByDecisionIndex: null,
        summaryIndependentRequirements: [],
        findings: [
          { findingIndex: 0, claimsOperatorRejection: true, supportedByDecisionIndex: null, rationale: "First" },
          { findingIndex: 0, claimsOperatorRejection: false, supportedByDecisionIndex: null, rationale: "Conflicting duplicate for index 0" },
        ],
      },
    }),
  });
  assert.equal(duplicateRejected, null);

  const distinctIndicesAccepted = await assessedOrNull(snapshot, draft, [], {
    execute: async () => ({
      kind: "ok",
      value: {
        verdict: "needs_changes",
        summary: "Draft needs changes.",
        findings: [
          {
            title: "Remove card",
            detail: "Operator did not want this.",
            requiredAction: "Remove it.",
            claimsOperatorRejection: false,
          },
          {
            title: "Missing Migration Note",
            detail: "PR body omits the Migration Note.",
            requiredAction: "Add the Migration Note.",
            claimsOperatorRejection: false,
          },
        ],
      },
    }),
    auditAttribution: async () => ({
      kind: "ok",
      value: {
        summaryClaimsOperatorRejection: false,
        summarySupportedByDecisionIndex: null,
        summaryIndependentRequirements: [],
        findings: [
          { findingIndex: 0, claimsOperatorRejection: true, supportedByDecisionIndex: null, rationale: "Unsupported rejection" },
          { findingIndex: 1, claimsOperatorRejection: false, supportedByDecisionIndex: null, rationale: "Independent requirement" },
        ],
      },
    }),
  });
  assert.equal(distinctIndicesAccepted?.verdict, "needs_changes");
  assert.equal(distinctIndicesAccepted?.findings?.length, 1);
  assert.equal(distinctIndicesAccepted?.findings?.[0]?.title, "Missing Migration Note");

  // 3. Mixed finding preserves independent requirements reported by semantic audit while dropping unsupported rejection.
  const auditMixed = await assessedOrNull(snapshot, draft, [], {
    execute: async () => ({
      kind: "ok",
      value: {
        verdict: "needs_changes",
        summary: "Operator skipped telemetry and test command is missing.",
        findings: [{
          title: "Drop telemetry and add test command",
          detail: "Operator skipped telemetry and verification omits the focused test command.",
          requiredAction: "Remove telemetry and add the focused test command.",
          claimsOperatorRejection: true,
        }],
      },
    }),
    auditAttribution: async () => ({
      kind: "ok",
      value: {
        summaryClaimsOperatorRejection: true,
        summarySupportedByDecisionIndex: null,
        summaryIndependentRequirements: [],
        findings: [{
          findingIndex: 0,
          claimsOperatorRejection: true,
          supportedByDecisionIndex: null,
          independentRequirements: [{
            title: "Missing focused test command",
            detail: "Verification omits the focused test command.",
            requiredAction: "Add the focused test command.",
          }],
          rationale: "Telemetry rejection is unsupported, but missing test command is independent.",
        }],
      },
    }),
  });
  assert.equal(auditMixed?.verdict, "needs_changes");
  assert.equal(auditMixed?.findings?.length, 1);
  assert.equal(auditMixed?.findings?.[0]?.title, "Missing focused test command");
  assert.doesNotMatch(auditMixed?.summary ?? "", /telemetry|skipped/i);
  assert.equal(auditMixed?.discardedUnsupportedFindings?.length, 1);

  // 4. Mandatory requirement in summary is preserved even when the only structured finding is discarded.
  const summaryReqPreservedWithFinding = await assessedOrNull(snapshot, draft, [], {
    execute: async () => ({
      kind: "ok",
      value: {
        verdict: "needs_changes",
        summary: "Operator skipped the What's New card, and the PR body omits the required Migration Note.",
        findings: [{
          title: "Remove What's New card",
          detail: "Operator skipped the What's New card.",
          requiredAction: "Remove the What's New card.",
          claimsOperatorRejection: true,
        }],
      },
    }),
    auditAttribution: async () => ({
      kind: "ok",
      value: {
        summaryClaimsOperatorRejection: true,
        summarySupportedByDecisionIndex: null,
        summaryIndependentRequirements: [{
          title: "Missing Migration Note",
          detail: "The PR body omits the required Migration Note.",
          requiredAction: "Add a Migration Note section.",
        }],
        findings: [{
          findingIndex: 0,
          claimsOperatorRejection: true,
          supportedByDecisionIndex: null,
          rationale: "No attributable rejection supports removing the What's New card.",
        }],
      },
    }),
  });
  assert.equal(summaryReqPreservedWithFinding?.verdict, "needs_changes");
  assert.equal(summaryReqPreservedWithFinding?.findings?.length, 1);
  assert.equal(summaryReqPreservedWithFinding?.findings?.[0]?.title, "Missing Migration Note");
  assert.doesNotMatch(summaryReqPreservedWithFinding?.summary ?? "", /what's new|skipped/i);
  assert.equal(summaryReqPreservedWithFinding?.discardedUnsupportedFindings?.length, 1);

  // Distinct requirements that share the same title (e.g. a Security Note finding and an extracted
  // Migration Note requirement both titled "Missing mandatory note") must BOTH be retained and
  // disambiguated in the synthesized summary.
  const sameTitleDistinctRequirements = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Operator skipped the What's New card, and the Migration Note is missing.",
    findings: [{
      title: "Missing mandatory note",
      detail: "The Security Note section is absent.",
      requiredAction: "Add a Security Note section.",
    }],
  }, [], {
    audit: {
      summaryClaimsOperatorRejection: true,
      summarySupportedByDecisionIndex: null,
      summaryIndependentRequirements: [{
        title: "Missing mandatory note",
        detail: "The Migration Note section is absent.",
        requiredAction: "Add a Migration Note section.",
      }],
      findings: [{
        findingIndex: 0,
        claimsOperatorRejection: false,
        supportedByDecisionIndex: null,
        rationale: "Independent Security Note requirement.",
      }],
    },
  });
  assert.equal(sameTitleDistinctRequirements.verdict, "needs_changes");
  assert.equal(sameTitleDistinctRequirements.findings?.length, 2);
  assert.match(sameTitleDistinctRequirements.summary, /Add a Security Note section/);
  assert.match(sameTitleDistinctRequirements.summary, /Add a Migration Note section/);

  // Non-rejection mandatory summary requirement is preserved even when the only structured finding
  // is an unsupported operator rejection (and summary itself does not claim rejection).
  const nonRejectionSummaryPreserved = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "The required Migration Note is missing.",
    findings: [{
      title: "Remove What's New card",
      detail: "Operator skipped the What's New card.",
      requiredAction: "Remove the What's New card.",
      claimsOperatorRejection: true,
    }],
  }, [], {
    audit: {
      summaryClaimsOperatorRejection: false,
      summarySupportedByDecisionIndex: null,
      summaryIndependentRequirements: [{
        title: "Missing Migration Note",
        detail: "The required Migration Note is missing.",
        requiredAction: "Add the Migration Note.",
      }],
      findings: [{
        findingIndex: 0,
        claimsOperatorRejection: true,
        supportedByDecisionIndex: null,
        rationale: "Unsupported rejection.",
      }],
    },
  });
  assert.equal(nonRejectionSummaryPreserved.verdict, "needs_changes");
  assert.equal(nonRejectionSummaryPreserved.findings?.length, 1);
  assert.equal(nonRejectionSummaryPreserved.findings?.[0]?.title, "Missing Migration Note");

  // Same case when the summary only echoes the discarded rejection: still returns pass.
  const echoedRejectionSummaryPasses = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Remove the What's New card.",
    findings: [{
      title: "Remove What's New card",
      detail: "Operator skipped the What's New card.",
      requiredAction: "Remove the What's New card.",
      claimsOperatorRejection: true,
    }],
  }, []);
  assert.equal(echoedRejectionSummaryPasses.verdict, "pass");

  // Version-qualified requirements (v1 vs v2 compatibility tests) must never suppress each other
  // via topic-token containment.
  const distinctVersionedRequirements = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Operator skipped the What's New card, and add v2 compatibility test.",
    findings: [{
      title: "Add v1 compatibility test",
      detail: "Add v1 compatibility test.",
      requiredAction: "Add v1 compatibility test.",
    }],
  }, [], {
    audit: {
      summaryClaimsOperatorRejection: true,
      summarySupportedByDecisionIndex: null,
      summaryIndependentRequirements: [{
        title: "Add v2 compatibility test",
        detail: "Add v2 compatibility test.",
        requiredAction: "Add v2 compatibility test.",
      }],
      findings: [{
        findingIndex: 0,
        claimsOperatorRejection: false,
        supportedByDecisionIndex: null,
        rationale: "Independent v1 compatibility requirement.",
      }],
    },
  });
  assert.equal(distinctVersionedRequirements.verdict, "needs_changes");
  assert.equal(distinctVersionedRequirements.findings?.length, 2);
  assert.ok(distinctVersionedRequirements.findings?.some((f) => /v1/.test(f.title)));
  assert.ok(distinctVersionedRequirements.findings?.some((f) => /v2/.test(f.title)));

  // Deterministic (no-audit) path: v1 vs v2 compatibility tests AND directional requirements using
  // the same words (SQLite->PostgreSQL vs PostgreSQL->SQLite) both survive summary rebuilding.
  const noAuditVersioned = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Add v2 compatibility test.",
    findings: [
      {
        title: "Add v1 compatibility test",
        detail: "Add v1 compatibility test.",
        requiredAction: "Add v1 compatibility test.",
      },
      {
        title: "Remove What's New card",
        detail: "Operator skipped the What's New card.",
        requiredAction: "Remove the What's New card.",
        claimsOperatorRejection: true,
      },
    ],
  }, []);
  assert.equal(noAuditVersioned.verdict, "needs_changes");
  assert.equal(noAuditVersioned.findings?.length, 2);
  assert.ok(noAuditVersioned.findings?.some((f) => /v1/.test(f.detail)));
  assert.ok(noAuditVersioned.findings?.some((f) => /v2/.test(f.detail)));

  const noAuditDirectional = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Test migration from PostgreSQL to SQLite.",
    findings: [
      {
        title: "Test migration from SQLite to PostgreSQL",
        detail: "Test migration from SQLite to PostgreSQL.",
        requiredAction: "Test migration from SQLite to PostgreSQL.",
      },
      {
        title: "Remove What's New card",
        detail: "Operator skipped the What's New card.",
        requiredAction: "Remove the What's New card.",
        claimsOperatorRejection: true,
      },
    ],
  }, []);
  assert.equal(noAuditDirectional.verdict, "needs_changes");
  assert.equal(noAuditDirectional.findings?.length, 2);
  assert.ok(noAuditDirectional.findings?.some((f) => /SQLite to PostgreSQL/i.test(f.detail)));
  assert.ok(noAuditDirectional.findings?.some((f) => /PostgreSQL to SQLite/i.test(f.detail)));

  // Shared subject with a discarded rejection (e.g. accessibility screenshot for the What's New card)
  // must NOT be waived while exact restatements of the rejected removal action are still removed.
  const sharedSubjectKept = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Attach an accessibility screenshot for the What's New card.",
    findings: [{
      title: "Remove What's New card",
      detail: "Operator skipped the What's New card.",
      requiredAction: "Remove the What's New card.",
      claimsOperatorRejection: true,
    }],
  }, []);
  assert.equal(sharedSubjectKept.verdict, "needs_changes");
  assert.equal(sharedSubjectKept.findings?.length, 1);
  assert.match(sharedSubjectKept.findings?.[0]?.detail ?? "", /accessibility screenshot/i);

  // Synthetic "Unsupported operator-rejection summary" entry added when no structured finding was
  // discarded must NOT suppress independent mandatory requirements in that summary.
  const noDiscardedFindingSummaryReq = enforcePullRequestDraftAttribution({
    verdict: "needs_changes",
    summary: "Operator skipped the What's New card, and the Migration Note is missing.",
    findings: [{
      title: "Missing test command",
      detail: "Verification section is blank.",
      requiredAction: "Add the focused test command.",
    }],
  }, []);
  assert.equal(noDiscardedFindingSummaryReq.verdict, "needs_changes");
  assert.equal(noDiscardedFindingSummaryReq.findings?.length, 2);
  assert.ok(noDiscardedFindingSummaryReq.findings?.some((f) => /Migration Note/i.test(f.detail)));
  assert.equal(noDiscardedFindingSummaryReq.discardedUnsupportedFindings?.length, 1);
});

test("schema 148 upgrade backfills active running task ownership for pre-upgrade reviews and Foreman episodes", () => {
  assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 148);
  const dir = tempDir("schema-148-backfill-");
  const legacy = new DatabaseSync(join(dir, "legacy.db"));
  // Seed a current DB, roll PRAGMA user_version back to 147, and insert untagged pre-upgrade rows.
  upgradeDatabaseToCurrentSchema(legacy);
  legacy.exec("PRAGMA user_version = 147");
  legacy.prepare(
    `INSERT INTO tasks (id, title, intent, kind, agent, repo_root, session_id, status, created_at, updated_at, dispatched_at)
     VALUES (?, ?, ?, 'ship', 'claude', ?, ?, 'running', ?, ?, ?)`,
  ).run("task-active-148", "Active task", "Ship change", dir, "sess-active-148", 4_500, 5_000, 5_000);
  // Completed task whose session still holds an active workflow binding.
  legacy.prepare(
    `INSERT INTO tasks (id, title, intent, kind, agent, repo_root, session_id, status, created_at, updated_at, dispatched_at, completed_at)
     VALUES (?, ?, ?, 'ship', 'claude', ?, ?, 'done', ?, ?, ?, ?)`,
  ).run("task-completed-148", "Completed task", "Ship change", dir, "sess-completed-148", 1_900, 3_000, 2_000, 3_000);
  legacy.prepare(
    `INSERT INTO reviews (id, session_id, kind, title, body, status, response, created_at, resolved_at, resolved_by, task_id)
     VALUES (?, ?, 'input', 'Completed Q', '', 'answered', 'Yes', ?, ?, 'human', NULL)`,
  ).run("rev-completed-148", "sess-completed-148", 2_500, 2_600);
  // Pre-upgrade rows for the active task (created_at >= dispatched_at) MUST be backfilled.
  legacy.prepare(
    `INSERT INTO reviews (id, session_id, kind, title, body, status, response, created_at, resolved_at, resolved_by, task_id)
     VALUES (?, ?, 'input', 'Active Q', '', 'answered', 'Yes', ?, ?, 'human', NULL)`,
  ).run("rev-active-148", "sess-active-148", 5_100, 5_200);
  legacy.prepare(
    `INSERT INTO foreman_episodes (note_key, session_id, task_id, marker, situation, surface, question, disposition, sent_text, sent_by, created_at, resolved_at, resolved_by)
     VALUES ('agent:sess-active-148', 'sess-active-148', NULL, 'ep-active', 'input', 'input-review', 'Active Q', 'answered', 'Yes', 'you', 5100, 5200, 'you')`,
  ).run();
  // Earlier-task rows on the same reused session (created_at < dispatched_at) MUST remain NULL.
  legacy.prepare(
    `INSERT INTO reviews (id, session_id, kind, title, body, status, response, created_at, resolved_at, resolved_by, task_id)
     VALUES (?, ?, 'input', 'Old Q', '', 'answered', 'Skip', ?, ?, 'human', NULL)`,
  ).run("rev-earlier-148", "sess-active-148", 1_500, 1_600);
  legacy.prepare(
    `INSERT INTO foreman_episodes (note_key, session_id, task_id, marker, situation, surface, question, disposition, sent_text, sent_by, created_at, resolved_at, resolved_by)
     VALUES ('agent:sess-active-148', 'sess-active-148', NULL, 'ep-earlier', 'input', 'input-review', 'Old Q', 'answered', 'Skip', 'you', 1500, 1600, 'you')`,
  ).run();

  upgradeDatabaseToCurrentSchema(legacy);
  assert.equal((legacy.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, CURRENT_DATABASE_SCHEMA_VERSION);
  assert.equal(
    (legacy.prepare("SELECT task_id FROM reviews WHERE id = ?").get("rev-active-148") as { task_id: string | null }).task_id,
    "task-active-148",
  );
  assert.equal(
    (legacy.prepare("SELECT task_id FROM reviews WHERE id = ?").get("rev-earlier-148") as { task_id: string | null }).task_id,
    null,
  );
  assert.equal(
    (legacy.prepare("SELECT task_id FROM foreman_episodes WHERE marker = ?").get("ep-active") as { task_id: string | null }).task_id,
    "task-active-148",
  );
  assert.equal(
    (legacy.prepare("SELECT task_id FROM foreman_episodes WHERE marker = ?").get("ep-earlier") as { task_id: string | null }).task_id,
    null,
  );
  assert.equal(
    (legacy.prepare("SELECT task_id FROM reviews WHERE id = ?").get("rev-completed-148") as { task_id: string | null }).task_id,
    "task-completed-148",
  );
  legacy.close();
});

test("PR draft preflight preserves phase on unchanged resubmit, stays quiet with captured operator answer, routes adoption-only to next round, clears unclaimed contestations, and blocks Foreman while delivery is in flight", async (t) => {
  const checkout = initGitCheckout("pr-preflight-edge-cases-");
  allowFixtureCheckout(t, checkout);
  preview(true);
  t.after(() => {
    changeWriting(null);
    preview(false);
  });
  changeWriting("Include a Migration Note.");

  let assessmentCalls = 0;
  const h = await harness("pr-preflight-edges", {
    pullRequest: true,
    checkout,
    probeEvidence: true,
    resumptionPolicy: "auto",
    deliveryMode: "live",
    useFrozenIntentDecisions: true,
    assessPullRequestDraft: async (prompt) => {
      assessmentCalls += 1;
      if (prompt.includes("FIXED_DRAFT_BODY")) {
        return { kind: "ok", value: { verdict: "pass", summary: "Draft fixed." } };
      }
      return {
        kind: "ok",
        value: {
          verdict: "needs_changes",
          summary: "Migration Note is missing.",
          findings: [{
            title: "Missing Migration Note",
            detail: "Add Migration Note.",
            requiredAction: "Add Migration Note and restage.",
          }],
        },
      };
    },
  });
  t.after(() => h.stop());
  h.reportIdle();

  // 1. Unclaimed draft restaging with empty contestations clears previous contestations.
  const bound = h.manager.createBinding({
    workflowVersionId: h.versionId,
    sessionId: h.sessionId,
    deliveryMode: "live",
  });
  assert.ok(bound.ok, JSON.stringify(bound));
  const anchor = bound.value;
  await stageDraft(h, { title: "fix: initial", body: "Initial" }, [{
    finding: "Old finding",
    rationale: "Old rationale",
  }]);
  await stageDraft(h, { title: "fix: initial", body: "Initial" }, []);
  const liveUnclaimed = h.store.readStagedPullRequestDraft(anchor.id, "repo-01");
  assert.equal(liveUnclaimed?.contestations, undefined, "Staging contestations: [] on unclaimed draft must clear previous contestations");

  // Record a verified operator answer BEFORE submission so it is captured in the parked preflight snapshot.
  const reviews = new ReviewManager(h.registry);
  const preAnswer = reviews.create(
    h.sessionId,
    "input",
    "Keep compatibility?",
    "Decide compatibility.",
    undefined,
    { snoozable: true, workflowDecisionEligible: true },
  );
  reviews.resolve(preAnswer.id, "answer", "Yes", "human", null, undefined, true);

  const submitted = await h.manager.submit(anchor.id, { requestId: "edges-submit-1" });
  assert.ok(submitted.ok, JSON.stringify(submitted));
  const runId = submitted.value.run.id;
  await waitFor(
    () => h.store.listDeliveries(runId).some((d) => d.kind === "pull_request_draft_preflight" && d.state === "delivered"),
    "Preflight packet should be delivered",
  );
  // Parked preflight first submission records durable submission_captured + preflight waiting events.
  assert.ok(
    h.store.listEvents(runId).some((e) => e.kind === "submission_captured"),
    "Parked preflight submission must record submission_captured for durable acceptance receipt",
  );

  // 2. Quiet sweep with an already-captured operator answer MUST stay withheld and NOT spend a refinement.
  h.reportIdle();
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(runId).length, 1, "Quiet sweep must not treat already-captured operator answer as new work");
  assert.equal(assessmentCalls, 1);

  // 2b. Tracked file edit before restaging the PR draft keeps the run parked in pull_request_draft_preflight
  //     instead of reserving a refinement against a stale staging proof and failing into capture_error.
  const originalTreeOid = h.contentTree.oid;
  h.contentTree.oid = h.full("edited-before-restaging");
  h.reportIdle();
  await h.manager.sweepResumptions(SETTLED());
  assert.equal(h.store.listSubmissions(runId).length, 1, "Tracked edit before restage must keep preflight parked");
  assert.equal(h.store.getRun(runId)?.currentPhase, "pull_request_draft_preflight");
  h.contentTree.oid = originalTreeOid;

  // 3. Unchanged manual resubmit over maxRepairRounds preserves pull_request_draft_preflight phase
  //    so a subsequent draft edit still takes the preflight exemption.
  openDb().prepare("UPDATE workflow_runs SET max_repair_rounds = 1 WHERE id = ?").run(runId);
  openDb().prepare("UPDATE workflow_submissions SET round = 2 WHERE run_id = ?").run(runId);
  const unchangedResubmit = await h.manager.resubmit(runId, { requestId: "edges-unchanged-manual" });
  assert.equal(unchangedResubmit.ok, false);
  assert.equal(unchangedResubmit.reason, "unchanged_repository");
  assert.equal(
    h.store.getRun(runId)?.currentPhase,
    "pull_request_draft_preflight",
    "Unchanged manual resubmit must preserve pull_request_draft_preflight phase",
  );
  // Restore round = 1 so the adoption test below verifies opening round 2.
  openDb().prepare("UPDATE workflow_submissions SET round = 1 WHERE run_id = ?").run(runId);

  // 4. Foreman completion while a parent preflight delivery is in flight ('sending') must be blocked.
  const delivery = h.store.listDeliveries(runId).find((d) => d.kind === "pull_request_draft_preflight")!;
  openDb().prepare("UPDATE workflow_deliveries SET state = 'sending' WHERE id = ?").run(delivery.id);
  const foremanBlocked = h.store.claimForemanCompletion({
    binding: anchor,
    completionKind: "drain",
    marker: "marker-inflight",
    expectedWorkCycle: null,
    summary: "Done",
    evidenceFingerprint: "fp-inflight",
    evidenceGroupKey: "group-inflight",
    expectedIntent: null,
    runId,
    submissionId: "foreman-inflight-sub",
    intent: h.store.getRun(runId)!.intent!,
    retireGuard: false,
    now: Date.now(),
  });
  assert.equal(foremanBlocked.created, false, "Foreman completion must not reserve while preflight delivery is sending");
  assert.equal(h.store.getRun(runId)?.currentPhase, "pull_request_draft_preflight");
  openDb().prepare("UPDATE workflow_deliveries SET state = 'delivered' WHERE id = ?").run(delivery.id);

  // 5. Adoption-only intent change during pull_request_draft_preflight opens a new round (respecting maxRepairRounds)
  //    instead of spending a same-round preflight attempt.
  openDb().prepare("UPDATE workflow_runs SET max_repair_rounds = 3 WHERE id = ?").run(runId);
  const existingRun = h.store.getRun(runId)!;
  assert.ok(existingRun.intent);
  const adopted = h.store.adoptRunIntent(runId, {
    intent: { ...existingRun.intent, rawGoal: "Adopted updated goal", fingerprint: "b".repeat(64) },
    changeId: null,
    actor: "human",
    surface: "browser",
  }, Date.now());
  assert.equal(adopted.ok, true);
  h.reportIdle();
  await h.manager.sweepResumptions(SETTLED());
  const afterAdoption = h.store.listSubmissions(runId);
  assert.equal(afterAdoption.length, 2);
  assert.equal(afterAdoption[1]!.round, 2, "Adoption-only resumption must open round 2 so capture reads adopted intent");
  assert.equal(afterAdoption[1]!.refinementReason, null);
});
