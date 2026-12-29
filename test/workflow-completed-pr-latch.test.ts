import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolvedSessionIntent } from "../src/shared/goal.ts";
import { promptedCompletionClaim } from "../src/server/foreman/workflow-claim.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { seedGoal } from "./helpers/goal-seed.ts";
import {
  SETTLED,
  TaskManager,
  configurePublicationForeman,
  harness,
  observeCleanInspectorReview,
  processPromptedWrapup,
  runToAction,
  waitFor,
} from "./helpers/session-action-harness.ts";

async function completePublishedRun(
  t: import("node:test").TestContext,
  name: string,
  options: { taskKind: "ship" | "bugfix" | "chat"; prNumber: number },
) {
  const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { enabled } = getInspectorConfig();
  setInspectorConfig({ enabled: true });
  t.after(() => setInspectorConfig({ enabled }));
  const h = await harness(name, {
    pullRequest: true,
    inspector: true,
    probeEvidence: true,
    evidenceReadinessPolicy: "criterion_mapped_v1",
  });
  t.after(() => h.stop());
  const taskId = `task-${h.sessionId}`;
  h.registry.upsertTask(mkTask({
    id: taskId,
    kind: options.taskKind,
    status: "running",
    sessionId: h.sessionId,
    branch: "feature",
    worktreePath: "/repo",
    dispatchedAt: Date.now(),
    workflowId: h.store.getWorkflowVersionById(h.versionId)!.workflowId,
  }));
  h.registry.bindTaskToWorkEpisode(taskId, h.sessionId);
  const runId = await runToAction(h, true, "intent:1:1");
  await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "PR action delivered");
  const packet = h.store.listDeliveries(runId).find(d => d.state === "delivered")!;
  h.reportPrompt(packet.payload);
  h.head.sha = "published";
  h.runActionTurn();
  const prKey = `owner/repo#${options.prNumber}`;
  const prUrl = `https://github.com/owner/repo/pull/${options.prNumber}`;
  const episode = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
  h.registry.reconcilePrs(new Map([[h.sessionId, {
    url: prUrl,
    number: options.prNumber,
    state: "open",
    branch: "feature",
    checks: "passing",
    episodeId: episode.episodeId,
    agentSessionId: episode.agentSessionId,
    createdAt: episode.startedAt,
    mergedAt: null,
    headSha: h.full(h.head.sha),
    worktreeHeadSha: h.full(h.head.sha),
  }]]), new Set());
  h.adoptPr({ key: prKey, url: prUrl, number: options.prNumber });
  await h.manager.sweepSessionActions(SETTLED());
  await waitFor(() => h.store.listEvents(runId).some(e => e.kind === "inspector_gate_entered"), "gate entered");
  await observeCleanInspectorReview(h, options.prNumber, h.full(h.head.sha), Date.now());
  await waitFor(() => h.store.getRun(runId)?.status === "completed", "run completed");
  return { h, taskId, runId, prKey, prUrl };
}

test("non-chat task: post-PR commits, repairs, and follow-up edits do not re-trigger Foreman or start another workflow run", async (t) => {
  const { h, runId, prKey, prUrl } = await completePublishedRun(t, "ship-completed-pr-latch", {
    taskKind: "ship",
    prNumber: 2739,
  });
  const bindingId = h.store.getRun(runId)!.bindingId;
  const { client, cfg, claims, verifications } = configurePublicationForeman(t, h);

  // Restart into a live daemon app so ForemanClient hits real HTTP routes.
  await h.restartDaemon();
  // Simulate post-workflow CI repair / review-feedback commits on the PR.
  h.head.sha = "ci-repair-commit";
  h.contentTree.oid = h.full("ci-repair-tree");
  h.runActionTurn();
  const episode = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
  h.registry.reconcilePrs(new Map([[h.sessionId, {
    url: prUrl,
    number: 2739,
    state: "open",
    branch: "feature",
    checks: "passing",
    episodeId: episode.episodeId,
    agentSessionId: episode.agentSessionId,
    createdAt: episode.startedAt,
    mergedAt: null,
    headSha: h.full(h.head.sha),
    worktreeHeadSha: h.full(h.head.sha),
  }]]), new Set());

  const session = h.registry.getSession(h.sessionId)!;
  const { completedWorkflowPrFor } = await import("../src/server/foreman/worker.ts");
  assert.equal(await completedWorkflowPrFor(client, session), true, "Foreman sees completed PR workflow for non-chat task");
  const advanced = await processPromptedWrapup(client, cfg, session, [session], h.registry.getQueue(h.sessionId), new Set());
  assert.equal(advanced, false, "Foreman must skip verification once the task workflow completed and has an associated PR");
  assert.equal(verifications(), 0, "no verifier tokens spent on post-PR repairs");
  assert.equal(claims.length, 0, "no completion claim posted");

  // Even a direct completion claim after an amended prompt and pruned evidence reuses Run 1.
  const { openDb } = await import("../src/server/db.ts");
  openDb().prepare("UPDATE workflow_runs SET evidence_pruned_at = ? WHERE id = ?").run(Date.now(), runId);
  seedGoal(h.registry, h.sessionId, {
    objective: "Address a review comment on the PR",
    text: "Address a review comment on the PR",
    prompt: "Address a review comment on the PR",
    focus: "Address a review comment on the PR",
    relationship: "amend",
    rationale: "PR feedback",
    objectiveVersion: 2,
    promptRevision: 2,
    resolvedPromptRevision: 2,
    pendingPrompts: [],
    source: "heuristic",
  }, Date.now());
  const cycle = h.registry.getSession(h.sessionId)!.workCycle!;
  const intent = resolvedSessionIntent(h.registry.getGoal(h.sessionId))!;
  const direct = await h.manager.claimCompletion(h.sessionId, promptedCompletionClaim({
    noteKey: cycle.logicalKey,
    workCycle: { logicalKey: cycle.logicalKey, generation: cycle.generation },
    intent,
    headSha: h.head.sha,
    transcriptAnchor: 200,
    summary: "Pushed CI repair and review fixes.",
  }));
  assert.deepEqual(direct, { claimed: true, runId, submissionId: null, state: "already_claimed" });
  assert.equal(h.store.listRuns().filter(r => r.bindingId === bindingId).length, 1);
  const latchEvent = h.store.listEvents(runId).findLast(e => e.kind === "workflow_completion_claimed");
  assert.partialDeepStrictEqual(latchEvent?.payload, { completedPullRequestLatch: { prKey } });

  // Explicit operator Run again still starts a fresh run.
  const manual = await h.manager.submit(bindingId, { requestId: "operator-run-again" });
  assert.ok(manual.ok);
  assert.notEqual(manual.value.run.id, runId);
});

test("non-chat task: closing the PR without merging releases the latch for replacement work", async (t) => {
  const { h, runId, prKey } = await completePublishedRun(t, "ship-closed-unmerged-release", {
    taskKind: "bugfix",
    prNumber: 2740,
  });
  const { updateInspectorPr } = await import("../src/server/db.ts");
  const now = Date.now();
  updateInspectorPr(prKey, { state: "closed", observedState: "CLOSED", observedAt: now, mergedAt: null }, now);
  h.registry.reconcilePrs(new Map(), new Set([h.sessionId]));

  h.head.sha = "replacement-commit";
  h.contentTree.oid = h.full("replacement-tree");
  h.runActionTurn();

  const cycle = h.registry.getSession(h.sessionId)!.workCycle!;
  const intent = resolvedSessionIntent(h.registry.getGoal(h.sessionId))!;
  const result = await h.manager.claimCompletion(h.sessionId, promptedCompletionClaim({
    noteKey: cycle.logicalKey,
    workCycle: { logicalKey: cycle.logicalKey, generation: cycle.generation },
    intent,
    headSha: h.head.sha,
    transcriptAnchor: 300,
    summary: "Started replacement approach after closing the abandoned PR.",
  }));
  assert.ok(result.claimed);
  assert.equal(result.state, "started");
  assert.notEqual(result.runId, runId);
});

test("chat task: post-PR repairs under unchanged intent reuse the completed run, while a new objective starts a fresh run", async (t) => {
  const { h, runId } = await completePublishedRun(t, "chat-episode-pr-latch", {
    taskKind: "chat",
    prNumber: 2741,
  });
  h.head.sha = "chat-ci-repair";
  h.contentTree.oid = h.full("chat-ci-repair-tree");
  h.runActionTurn();

  const firstCycle = h.registry.getSession(h.sessionId)!.workCycle!;
  const sameIntent = resolvedSessionIntent(h.registry.getGoal(h.sessionId))!;
  const repairClaim = await h.manager.claimCompletion(h.sessionId, promptedCompletionClaim({
    noteKey: firstCycle.logicalKey,
    workCycle: { logicalKey: firstCycle.logicalKey, generation: firstCycle.generation },
    intent: sameIntent,
    headSha: h.head.sha,
    transcriptAnchor: 400,
    summary: "Fixed CI on the chat PR.",
  }));
  assert.deepEqual(repairClaim, { claimed: true, runId, submissionId: null, state: "already_claimed" });

  // A new human objective in the same chat session still earns a fresh workflow run.
  seedGoal(h.registry, h.sessionId, {
    objective: "Implement the next feature on a new PR",
    text: "Implement the next feature on a new PR",
    prompt: "Implement the next feature on a new PR",
    focus: "Implement the next feature on a new PR",
    relationship: "replace",
    rationale: "New work in chat",
    objectiveVersion: 2,
    promptRevision: 2,
    resolvedPromptRevision: 2,
    pendingPrompts: [],
    source: "heuristic",
  }, Date.now());
  h.head.sha = "second-feature";
  h.contentTree.oid = h.full("second-feature-tree");
  h.runActionTurn();
  const secondCycle = h.registry.getSession(h.sessionId)!.workCycle!;
  const nextIntent = resolvedSessionIntent(h.registry.getGoal(h.sessionId))!;
  const nextClaim = await h.manager.claimCompletion(h.sessionId, promptedCompletionClaim({
    noteKey: secondCycle.logicalKey,
    workCycle: { logicalKey: secondCycle.logicalKey, generation: secondCycle.generation },
    intent: nextIntent,
    headSha: h.head.sha,
    transcriptAnchor: 500,
    summary: "Finished second feature.",
  }));
  assert.ok(nextClaim.claimed);
  assert.equal(nextClaim.state, "started");
  assert.notEqual(nextClaim.runId, runId);
});

test("superseded PR-closed automatic runs auto-cancel on restart, emit no inbox attention, and let the merged task settle", async (t) => {
  const { h, taskId, runId, prKey, prUrl } = await completePublishedRun(t, "superseded-pr-closed-cleanup", {
    taskKind: "ship",
    prNumber: 2742,
  });
  const completedRun = h.store.getRun(runId)!;
  const { openDb, updateInspectorPr } = await import("../src/server/db.ts");
  const db = openDb();
  const now = Date.now();
  const strandedId = randomUUID();
  const strandedGate = {
    prKey,
    prUrl,
    targetHeadSha: h.full("repair-head"),
    failedHeadSha: null,
    enteredAt: now - 10_000,
    lastObservedAt: now - 5_000,
    observedHeadSha: h.full("repair-head"),
    reviewPosture: "live",
    waitReason: "pr_closed",
    findingFingerprints: [],
  };
  // Seed a Round-2 follow-on automatic run stranded in blocked/inspector_pr_closed (as created before this fix).
  db.prepare(
    `INSERT INTO workflow_runs (
       id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
       trigger_source, trigger_key, inspector_pr_key, inspector_head_sha,
       gate_state_json, started_at, updated_at, completed_at, intent_json
     ) VALUES (?, ?, ?, 'blocked', 'inspector_pr_closed', 20, 'foreman', ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  ).run(
    strandedId,
    completedRun.bindingId,
    completedRun.workflowVersionId,
    `foreman:${completedRun.bindingId}:prompted:stranded`,
    prKey,
    h.full("repair-head"),
    JSON.stringify(strandedGate),
    now - 20_000,
    now - 5_000,
  );
  // Publish the stranded run into Registry so TaskManager sees it holding the session before restart.
  const strandedSummary = h.store.runSummary(strandedId);
  assert.ok(strandedSummary);
  h.registry.upsertWorkflowRun(strandedSummary);
  // Subscribe TaskManager with mocked checkout proof (the fake /repo path is not on disk)
  // so cancelling the superseded run triggers automatic merged-task settlement.
  const tasks = new TaskManager(h.registry, {
    mergedPublicationCoversCheckout: async () => true,
  });
  t.after(() => tasks.stop());
  // Mark PR merged on both Inspector ledger and session/task episode.
  updateInspectorPr(prKey, { state: "closed", observedState: "MERGED", observedAt: now, mergedAt: now }, now);
  const episode = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
  h.registry.reconcilePrs(new Map([[h.sessionId, {
    url: prUrl,
    number: 2742,
    state: "merged",
    branch: "feature",
    checks: "passing",
    episodeId: episode.episodeId,
    agentSessionId: episode.agentSessionId,
    createdAt: episode.startedAt,
    mergedAt: now,
    headSha: h.full(h.head.sha),
    worktreeHeadSha: h.full(h.head.sha),
  }]]), new Set());
  assert.equal(h.registry.getTask(taskId)?.status, "running", "stranded blocked run holds task settlement before restart");

  // Restarting WorkflowManager reconciles the stranded PR-closed run without prompting Check again.
  await h.restartWorkflowManager();
  await waitFor(() => h.store.getRun(strandedId)?.status === "cancelled", "superseded run did not cancel on restart");
  const reconciled = h.store.getRun(strandedId)!;
  assert.equal(reconciled.status, "cancelled");
  assert.equal(reconciled.currentPhase, "superseded_by_completed_pr");
  assert.ok(h.store.listEvents(strandedId).some(e => e.kind === "workflow_run_superseded_by_completed_pr"));
  const summary = h.registry.workflowRunSummaries().find(r => r.id === strandedId);
  assert.equal(summary?.attention ?? null, null, "superseded run must never carry inbox attention");
  await waitFor(() => h.registry.getTask(taskId)?.status === "done", "merged task settles once superseded run clears");
});

test("manual Run again on a closed PR is not auto-superseded, while automatic foreman gate evaluation auto-supersedes", async (t) => {
  const { h, runId, prKey, prUrl } = await completePublishedRun(t, "manual-vs-auto-superseded", {
    taskKind: "ship",
    prNumber: 2743,
  });
  const completedRun = h.store.getRun(runId)!;
  const { openDb, updateInspectorPr } = await import("../src/server/db.ts");
  const db = openDb();
  const now = Date.now();
  const makeGate = () => JSON.stringify({
    prKey,
    prUrl,
    targetHeadSha: h.full("repair-head"),
    failedHeadSha: null,
    enteredAt: now - 10_000,
    lastObservedAt: now - 5_000,
    observedHeadSha: h.full("repair-head"),
    reviewPosture: "live",
    waitReason: "awaiting_fresh_observation",
    findingFingerprints: [],
  });
  const manualId = randomUUID();
  db.prepare(
    `INSERT INTO workflow_runs (
       id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
       trigger_source, trigger_key, inspector_pr_key, inspector_head_sha,
       gate_state_json, started_at, updated_at, completed_at, intent_json
     ) VALUES (?, ?, ?, 'blocked', 'inspector_pr_closed', 20, 'manual', ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  ).run(manualId, completedRun.bindingId, completedRun.workflowVersionId, `manual:${completedRun.bindingId}:1`,
    prKey, h.full("repair-head"), makeGate(), now - 15_000, now - 5_000);

  const waitingAutoId = randomUUID();
  db.prepare(
    `INSERT INTO workflow_runs (
       id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
       trigger_source, trigger_key, inspector_pr_key, inspector_head_sha,
       gate_state_json, started_at, updated_at, completed_at, intent_json
     ) VALUES (?, ?, ?, 'waiting_for_inspector', 'inspector_awaiting_fresh_observation', 20, 'foreman', ?, ?, ?, ?, ?, ?, NULL, NULL)`,
  ).run(waitingAutoId, completedRun.bindingId, completedRun.workflowVersionId, `foreman:${completedRun.bindingId}:prompted:waiting`,
    prKey, h.full("repair-head"), makeGate(), now - 12_000, now - 4_000);

  updateInspectorPr(prKey, { state: "closed", observedState: "MERGED", observedAt: now, mergedAt: now }, now);
  await h.restartWorkflowManager();
  await waitFor(() => h.store.getRun(waitingAutoId)?.status === "cancelled", "waiting foreman run auto-cancels when PR closes");
  assert.equal(h.store.getRun(waitingAutoId)?.currentPhase, "superseded_by_completed_pr");
  assert.equal(h.store.getRun(manualId)?.status, "blocked", "explicit manual Run again stays blocked for operator review");
  assert.equal(h.store.getRun(manualId)?.currentPhase, "inspector_pr_closed");
});

test("multi-repo task: latches only when every repo PR is published with a completed run, and leaves unpublished or closed-unmerged repos unlatched", async (t) => {
  const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { enabled } = getInspectorConfig();
  setInspectorConfig({ enabled: true });
  t.after(() => setInspectorConfig({ enabled }));

  const h = await harness("multi-repo-completed-pr-latch", {
    pullRequest: true,
    inspector: true,
    probeEvidence: true,
    evidenceReadinessPolicy: "criterion_mapped_v1",
  });
  t.after(() => h.stop());

  const taskId = `task-${h.sessionId}`;
  const baseSha = h.full("base");
  const workflowId = h.store.getWorkflowVersionById(h.versionId)!.workflowId;
  const primaryPrUrl = "https://github.com/owner/repo/pull/2750";
  const primaryPrKey = "owner/repo#2750";
  const siblingPrUrl = "https://github.com/owner/sibling/pull/2751";
  const siblingPrKey = "owner/sibling#2751";

  const makeTask = (siblingPr: { prUrl: string | null; prState: "open" | "merged" | "closed" | null }) => mkTask({
    id: taskId,
    kind: "ship",
    status: "running",
    sessionId: h.sessionId,
    repoRoot: "/repo",
    worktreePath: "/repo",
    branch: "feature",
    provider: "git",
    baseSha,
    dispatchedAt: Date.now(),
    workflowId,
    extraRepos: [{
      repoRoot: "/sibling",
      worktreePath: "/sibling",
      branch: "feature",
      provider: "git",
      worktreeLeaseId: null,
      baseSha,
      prUrl: siblingPr.prUrl,
      prState: siblingPr.prState,
      mergedAt: null,
    }],
  });

  // Start with only the primary repo changed so Run 1 publishes /repo's PR first.
  h.registry.upsertTask(makeTask({ prUrl: null, prState: null }));
  h.registry.bindTaskToWorkEpisode(taskId, h.sessionId);
  h.registry.recordWorktreeHeads(new Map([["/repo", h.full("published-a")], ["/sibling", baseSha]]));

  const primaryRunId = await runToAction(h, true, "intent:1:1");
  await waitFor(() => h.store.listDeliveries(primaryRunId).some(d => d.state === "delivered"), "primary PR action delivered");
  const packet = h.store.listDeliveries(primaryRunId).find(d => d.state === "delivered")!;
  h.reportPrompt(packet.payload);
  h.head.sha = "published-a";
  h.runActionTurn();
  const reconcilePrimary = () => {
    const ep = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
    h.registry.reconcilePrs(new Map([[h.sessionId, {
      url: primaryPrUrl,
      number: 2750,
      state: "open",
      branch: "feature",
      checks: "passing",
      episodeId: ep.episodeId,
      agentSessionId: ep.agentSessionId,
      createdAt: ep.startedAt,
      mergedAt: null,
      headSha: h.full("published-a"),
      worktreeHeadSha: h.full("published-a"),
    }]]), new Set());
  };
  reconcilePrimary();
  h.adoptPr({ key: primaryPrKey, url: primaryPrUrl, number: 2750 });
  await h.manager.sweepSessionActions(SETTLED());
  await waitFor(() => h.store.listEvents(primaryRunId).some(e => e.kind === "inspector_gate_entered"), "primary gate entered");
  await observeCleanInspectorReview(h, 2750, h.full("published-a"), Date.now());
  await waitFor(() => h.store.getRun(primaryRunId)?.status === "completed", "primary run completed");

  const primaryBinding = h.store.getBinding(h.store.getRun(primaryRunId)!.bindingId)!;
  const { client, cfg, claims, verifications } = configurePublicationForeman(t, h);

  // (b) Partially published two-repo task: /repo has a completed run + open PR, /sibling has
  // local changes with NO PR and NO completed run. Foreman must NOT skip, and claimCompletion
  // must latch /repo while starting a fresh run for /sibling.
  await h.restartDaemon();
  h.registry.recordWorktreeHeads(new Map([["/repo", h.full("repair-a")], ["/sibling", h.full("work-b")]]));
  h.head.sha = "repair-a";
  h.contentTree.oid = h.full("repair-tree-a");
  h.runActionTurn();
  reconcilePrimary();

  const partialSession = h.registry.getSession(h.sessionId)!;
  const { completedWorkflowPrFor } = await import("../src/server/foreman/worker.ts");
  assert.equal(partialSession.task?.repoPrs?.length, 2, "two-repo task projects both repoPrs");
  assert.equal(partialSession.task?.repoPrs?.[0]?.prState, "open");
  assert.equal(partialSession.task?.repoPrs?.[1]?.prUrl, null);
  assert.equal(await completedWorkflowPrFor(client, partialSession), false, "partially published two-repo task must not latch in Foreman");

  const partialAdvanced = await processPromptedWrapup(client, cfg, partialSession, [partialSession], h.registry.getQueue(h.sessionId), new Set());
  assert.equal(partialAdvanced, true, "Foreman runs verification for the unpublished second repo");
  assert.equal(verifications(), 1);
  assert.equal(claims.length, 1);

  const siblingBinding = h.store.activeBindingForNoteRepo(primaryBinding.noteKey, "/sibling");
  assert.ok(siblingBinding, "claimCompletion created the secondary repo binding");
  const primaryRunsAfterPartial = h.store.listRuns().filter(r => r.bindingId === primaryBinding.id);
  const siblingRunsAfterPartial = h.store.listRuns().filter(r => r.bindingId === siblingBinding.id);
  assert.equal(primaryRunsAfterPartial.length, 1, "primary repo stayed latched on its completed run");
  assert.equal(siblingRunsAfterPartial.length, 1, "unpublished secondary repo started a fresh run");
  const siblingRunId = siblingRunsAfterPartial[0]!.id;

  // (a) Mark /sibling's run completed with its own open PR so BOTH repos have completed runs
  // and open PRs. Foreman must now skip and claimCompletion must return already_claimed for both.
  const { openDb, recordWorkEpisodeRepoPr, updateInspectorPr } = await import("../src/server/db.ts");
  const now = Date.now();
  openDb().prepare(
    `UPDATE workflow_runs
        SET status = 'completed', current_phase = 'complete', inspector_pr_key = ?,
            inspector_head_sha = ?, completed_at = ?, updated_at = ?
      WHERE id = ?`,
  ).run(siblingPrKey, h.full("work-b"), now, now, siblingRunId);
  openDb().prepare(
    `UPDATE workflow_submissions SET status = 'completed', completed_at = ?, updated_at = ? WHERE run_id = ?`,
  ).run(now, now, siblingRunId);
  h.adoptPr({ key: siblingPrKey, url: siblingPrUrl, number: 2751 });
  updateInspectorPr(siblingPrKey, {
    state: "open",
    observedState: "OPEN",
    headSha: h.full("work-b"),
    observedHeadSha: h.full("work-b"),
    cleanReviewHeadSha: h.full("work-b"),
    reviewComplete: true,
    observedAt: now,
  }, now);
  const currentEpisode = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
  recordWorkEpisodeRepoPr({
    episodeId: currentEpisode.episodeId,
    repoRoot: "/sibling",
    sessionId: h.sessionId,
    taskId,
    prUrl: siblingPrUrl,
    prState: "open",
    prHeadSha: h.full("work-b"),
  }, now);
  h.registry.upsertTask(makeTask({ prUrl: siblingPrUrl, prState: "open" }));
  await h.restartDaemon();
  h.registry.recordWorktreeHeads(new Map([["/repo", h.full("repair-a-2")], ["/sibling", h.full("repair-b-2")]]));
  h.head.sha = "repair-a-2";
  h.contentTree.oid = h.full("repair-tree-2");
  h.runActionTurn();
  reconcilePrimary();

  const bothPublishedSession = h.registry.getSession(h.sessionId)!;
  assert.equal(bothPublishedSession.task?.repoPrs?.[0]?.prState, "open");
  assert.equal(bothPublishedSession.task?.repoPrs?.[1]?.prState, "open");
  assert.equal(await completedWorkflowPrFor(client, bothPublishedSession), true, "Foreman latches once every repo PR has a completed run");

  const verificationsBeforeSkip = verifications();
  const claimsBeforeSkip = claims.length;
  const bothAdvanced = await processPromptedWrapup(client, cfg, bothPublishedSession, [bothPublishedSession], h.registry.getQueue(h.sessionId), new Set());
  assert.equal(bothAdvanced, false, "Foreman skips verification once both repos have published PRs and completed runs");
  assert.equal(verifications(), verificationsBeforeSkip);
  assert.equal(claims.length, claimsBeforeSkip);

  const cycle = h.registry.getSession(h.sessionId)!.workCycle!;
  const intent = resolvedSessionIntent(h.registry.getGoal(h.sessionId))!;
  const direct = await h.manager.claimCompletion(h.sessionId, promptedCompletionClaim({
    noteKey: cycle.logicalKey,
    workCycle: { logicalKey: cycle.logicalKey, generation: cycle.generation },
    intent,
    headSha: h.head.sha,
    transcriptAnchor: 300,
    summary: "Pushed post-PR repairs in both repositories.",
  }));
  assert.equal(direct.claimed, true);
  assert.equal(direct.state, "already_claimed");
  assert.equal(h.store.listRuns().filter(r => r.bindingId === primaryBinding.id).length, 1);
  assert.equal(h.store.listRuns().filter(r => r.bindingId === siblingBinding.id).length, 1);

  // (c) Closing only the secondary repo's PR without merging releases /sibling's latch while
  // keeping /repo latched.
  const closedAt = Date.now();
  updateInspectorPr(siblingPrKey, { state: "closed", observedState: "CLOSED", observedAt: closedAt, mergedAt: null }, closedAt);
  recordWorkEpisodeRepoPr({
    episodeId: currentEpisode.episodeId,
    repoRoot: "/sibling",
    sessionId: h.sessionId,
    taskId,
    prUrl: siblingPrUrl,
    prState: "closed",
    prHeadSha: h.full("work-b"),
  }, closedAt);
  h.registry.upsertTask(makeTask({ prUrl: siblingPrUrl, prState: "closed" }));
  h.head.sha = "replacement-b";
  h.runActionTurn();
  const siblingClosedSession = h.registry.getSession(h.sessionId)!;
  assert.equal(await completedWorkflowPrFor(client, siblingClosedSession), false, "closed-unmerged secondary PR releases Foreman latch");

  const nextCycle = h.registry.getSession(h.sessionId)!.workCycle!;
  const replacementClaim = await h.manager.claimCompletion(h.sessionId, promptedCompletionClaim({
    noteKey: nextCycle.logicalKey,
    workCycle: { logicalKey: nextCycle.logicalKey, generation: nextCycle.generation },
    intent: resolvedSessionIntent(h.registry.getGoal(h.sessionId))!,
    headSha: h.head.sha,
    transcriptAnchor: 400,
    summary: "Replacement work in secondary repo after closing its PR unmerged.",
  }));
  assert.equal(replacementClaim.claimed, true);
  assert.equal(replacementClaim.state, "already_claimed", "lead primary repo stays latched while secondary starts a fresh run");
  assert.equal(h.store.listRuns().filter(r => r.bindingId === primaryBinding.id).length, 1, "primary repo stays latched");
  assert.equal(h.store.listRuns().filter(r => r.bindingId === siblingBinding.id).length, 2, "secondary repo starts a fresh run");
});

test("Foreman worker completedWorkflowPrFor refusal cases end to end: closed-unmerged PR, chat task, active in-flight run, and no completed run on active binding", async (t) => {
  const { completedWorkflowPrFor } = await import("../src/server/foreman/worker.ts");
  await t.test("closed-unmerged PR on a non-chat task resumes Foreman verification", async (st) => {
    const { h, runId, prKey } = await completePublishedRun(st, "worker-refusal-closed-unmerged", {
      taskKind: "bugfix",
      prNumber: 2760,
    });
    const { updateInspectorPr } = await import("../src/server/db.ts");
    const { client, cfg, claims, verifications } = configurePublicationForeman(st, h);
    await h.restartDaemon();

    const now = Date.now();
    updateInspectorPr(prKey, { state: "closed", observedState: "CLOSED", observedAt: now, mergedAt: null }, now);
    h.registry.reconcilePrs(new Map(), new Set([h.sessionId]));
    h.head.sha = "replacement-after-close";
    h.contentTree.oid = h.full("replacement-tree");
    h.runActionTurn();

    const session = h.registry.getSession(h.sessionId)!;
    assert.equal(await completedWorkflowPrFor(client, session), false);
    const advanced = await processPromptedWrapup(client, cfg, session, [session], h.registry.getQueue(h.sessionId), new Set());
    assert.equal(advanced, true, "Foreman must resume verification after the PR is closed without merging");
    assert.equal(verifications(), 1);
    assert.equal(claims.length, 1);
    const latest = h.store.latestRunForBinding(h.store.getRun(runId)!.bindingId);
    assert.notEqual(latest?.id, runId, "a fresh run started for the replacement work");
  });

  await t.test("chat task with a completed PR workflow does not skip in Foreman worker", async (st) => {
    const { h, runId, prUrl } = await completePublishedRun(st, "worker-refusal-chat-task", {
      taskKind: "chat",
      prNumber: 2761,
    });
    const { client, cfg, claims, verifications } = configurePublicationForeman(st, h);
    await h.restartDaemon();

    seedGoal(h.registry, h.sessionId, {
      objective: "Build the next feature in chat",
      text: "Build the next feature in chat",
      prompt: "Build the next feature in chat",
      focus: "Build the next feature in chat",
      relationship: "replace",
      rationale: "New chat objective",
      objectiveVersion: 2,
      promptRevision: 2,
      resolvedPromptRevision: 2,
      pendingPrompts: [],
      source: "heuristic",
    }, Date.now());
    h.head.sha = "chat-next-feature";
    h.contentTree.oid = h.full("chat-next-tree");
    h.runActionTurn();
    const episode = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
    h.registry.reconcilePrs(new Map([[h.sessionId, {
      url: prUrl,
      number: 2761,
      state: "open",
      branch: "feature",
      checks: "passing",
      episodeId: episode.episodeId,
      agentSessionId: episode.agentSessionId,
      createdAt: episode.startedAt,
      mergedAt: null,
      headSha: h.full(h.head.sha),
      worktreeHeadSha: h.full(h.head.sha),
    }]]), new Set());

    const session = h.registry.getSession(h.sessionId)!;
    assert.equal(await completedWorkflowPrFor(client, session), false, "chat tasks never skip via completedWorkflowPrFor");
    const advanced = await processPromptedWrapup(client, cfg, session, [session], h.registry.getQueue(h.sessionId), new Set());
    assert.equal(advanced, true, "Foreman verifies the new chat objective instead of skipping");
    assert.equal(verifications(), 1);
    assert.equal(claims.length, 1);
    const latest = h.store.latestRunForBinding(h.store.getRun(runId)!.bindingId);
    assert.notEqual(latest?.id, runId, "new chat objective starts a fresh workflow run");
  });

  await t.test("active in-flight workflow run or no completed run on an active binding refuses the Foreman latch", async (st) => {
    const { h, runId, prUrl } = await completePublishedRun(st, "worker-refusal-active-and-archived", {
      taskKind: "ship",
      prNumber: 2762,
    });
    const bindingId = h.store.getRun(runId)!.bindingId;
    const { client, cfg, claims, verifications } = configurePublicationForeman(st, h);
    await h.restartDaemon();

    const reconcileOpen = () => {
      const episode = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
      h.registry.reconcilePrs(new Map([[h.sessionId, {
        url: prUrl,
        number: 2762,
        state: "open",
        branch: "feature",
        checks: "passing",
        episodeId: episode.episodeId,
        agentSessionId: episode.agentSessionId,
        createdAt: episode.startedAt,
        mergedAt: null,
        headSha: h.full(h.head.sha),
        worktreeHeadSha: h.full(h.head.sha),
      }]]), new Set());
    };
    reconcileOpen();
    assert.equal(await completedWorkflowPrFor(client, h.registry.getSession(h.sessionId)!), true, "baseline completed run latches");

    // Start an active in-flight manual run on the same binding so activeWorkflowOwnsSession(runs) is true.
    const manual = h.manager.enqueueSubmit(bindingId, { requestId: "in-flight-manual" });
    assert.equal(manual.ok, true);
    assert.equal(await completedWorkflowPrFor(client, h.registry.getSession(h.sessionId)!), false,
      "active in-flight run must make completedWorkflowPrFor return false");

    // Cancel the in-flight run and archive the completed run's binding (creating a fresh active binding
    // with no completed run) to verify no completed run on an active binding also refuses the latch.
    h.store.cancelRun(manual.value.run.id, "test_cleanup", Date.now());
    const { openDb } = await import("../src/server/db.ts");
    openDb().prepare("UPDATE workflow_bindings SET state = 'archived' WHERE id = ?").run(bindingId);
    await h.restartDaemon();
    reconcileOpen();
    assert.equal(await completedWorkflowPrFor(client, h.registry.getSession(h.sessionId)!), false,
      "archived binding with no completed run on an active binding must return false");

    // With no completed run on an active binding and a new work cycle, Foreman resumes verification.
    h.head.sha = "after-archive";
    h.contentTree.oid = h.full("after-archive-tree");
    h.runActionTurn();
    reconcileOpen();
    const session = h.registry.getSession(h.sessionId)!;
    const advanced = await processPromptedWrapup(client, cfg, session, [session], h.registry.getQueue(h.sessionId), new Set());
    assert.equal(advanced, true, "Foreman resumes verification when no completed run exists on an active binding");
    assert.equal(verifications(), 1);
    assert.equal(claims.length, 1, "Foreman posts a fresh workflow claim for the task's workflow");
    const activeBinding = h.store.activeBindingForNote(h.registry.getSession(h.sessionId)!.workCycle!.logicalKey);
    assert.ok(activeBinding && activeBinding.id !== bindingId, "a fresh active binding owns the new run");
    assert.notEqual(h.store.latestRunForBinding(activeBinding.id)?.id, runId);
  });

  await t.test("completed run without a PR or pinned to a different PR does not latch an open PR in Foreman worker", async (st) => {
    const { h, runId } = await completePublishedRun(st, "worker-refusal-unmatched-pr", {
      taskKind: "ship",
      prNumber: 2763,
    });
    const { client, cfg, claims, verifications } = configurePublicationForeman(st, h);
    await h.restartDaemon();

    const reconcilePr = (prNumber: number) => {
      const episode = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
      h.registry.reconcilePrs(new Map([[h.sessionId, {
        url: `https://github.com/owner/repo/pull/${prNumber}`,
        number: prNumber,
        state: "open",
        branch: "feature",
        checks: "passing",
        episodeId: episode.episodeId,
        agentSessionId: episode.agentSessionId,
        createdAt: episode.startedAt,
        mergedAt: null,
        headSha: h.full(h.head.sha),
        worktreeHeadSha: h.full(h.head.sha),
      }]]), new Set());
    };

    // Session opens a different PR (#2799) than the completed run's pinned PR (#2763).
    reconcilePr(2799);
    assert.equal(await completedWorkflowPrFor(client, h.registry.getSession(h.sessionId)!), false,
      "completed run for PR #2763 must not latch a session with PR #2799");

    // Completed run that never created or pinned any PR at all must not latch PR #2763 either.
    const { openDb } = await import("../src/server/db.ts");
    openDb().prepare("UPDATE workflow_runs SET inspector_pr_key = NULL, gate_state_json = NULL WHERE id = ?").run(runId);
    openDb().prepare("UPDATE workflow_node_attempts SET output_json = '{}' WHERE submission_id IN (SELECT id FROM workflow_submissions WHERE run_id = ?)").run(runId);
    await h.restartDaemon();
    reconcilePr(2763);
    assert.equal(await completedWorkflowPrFor(client, h.registry.getSession(h.sessionId)!), false,
      "completed run without any PR identity must not suppress Foreman wrap-up");

    h.head.sha = "post-review-pr-work";
    h.contentTree.oid = h.full("post-review-pr-tree");
    h.runActionTurn();
    reconcilePr(2763);
    const session = h.registry.getSession(h.sessionId)!;
    const advanced = await processPromptedWrapup(client, cfg, session, [session], h.registry.getQueue(h.sessionId), new Set());
    assert.equal(advanced, true, "Foreman verifies an open PR when the completed run had no PR");
    assert.equal(verifications(), 1);
    assert.equal(claims.length, 1);
  });
});
