// Foreman's final idle handoff after a publication or an Inspector-only repair, and publication CI across restart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolvedSessionIntent } from "../src/shared/goal.ts";
import { promptedCompletionClaim } from "../src/server/foreman/workflow-claim.ts";
import { forgetInjections, recordInjection } from "../src/server/injections.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import {
  home,
  TaskManager,
  WorkflowStore,
  processPromptedWrapup,
  sessionMessages,
  LocalArtifactChangedError,
  WorkflowInspectorGateStateSchema,
  FULL_COMMIT,
  SETTLED,
  waitFor,
  harness,
  type Harness,
  runToAction,
  observeCleanInspectorReview,
  reachCleanInspectorOnlyRepair,
  configurePublicationForeman,
} from "./helpers/session-action-harness.ts";
import { seedGoal } from "./helpers/goal-seed.ts";

for (const inspector of [false, true]) {
  test(`resident follow-ups after publication ${inspector ? "with" : "without"} Inspector reuse the review until a repair push`, async t => {
    const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
    const { enabled } = getInspectorConfig();
    setInspectorConfig({ enabled: inspector });
    t.after(() => setInspectorConfig({ enabled }));
    let probes = 0;
    const h = await harness(`resident-publication-${inspector}`, {
      pullRequest: true, inspector, probeEvidence: true, trackCiFailures: () => true,
      evidenceReadinessPolicy: "criterion_mapped_v1", afterEvidenceProbe: () => { probes++; },
    });
    t.after(() => h.stop());
    // Match the incident's work cycles. The PR action finishes in generation 8.
    for (let i = 0; i < 6; i++) h.runActionTurn();
    const runId = await runToAction(h, true, "intent:1:1");
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no PR action");
    h.head.sha = "published";
    const path = join(home, `resident-${inspector}.jsonl`);
    writeFileSync(path, "");
    h.reportWorking();
    h.reportIdle(path);
    const number = 2688;
    h.adoptPr({ key: `owner/repo#${number}`, url: `https://github.com/owner/repo/pull/${number}`, number });
    await h.manager.sweepSessionActions(SETTLED());
    if (inspector) {
      await waitFor(() => h.store.listEvents(runId).some(e => e.kind === "inspector_gate_entered"), "no gate");
      await observeCleanInspectorReview(h, number, h.full(h.head.sha), Date.now());
    }
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "publication did not complete");
    const submissions = h.store.listSubmissions(runId).map(s => s.id);
    const deliveries = h.store.listDeliveries(runId).map(d => d.id);
    const claim = (expectedGeneration: number) => {
      const { logicalKey, generation } = h.registry.getSession(h.sessionId)!.workCycle!;
      const intent = resolvedSessionIntent(h.registry.getGoal(h.sessionId));
      assert.equal(generation, expectedGeneration);
      assert.equal(intent?.episodeKey, "intent:1:1");
      return h.manager.claimCompletion(h.sessionId, promptedCompletionClaim({
        noteKey: logicalKey, workCycle: { logicalKey, generation }, intent: intent!,
        headSha: h.head.sha, transcriptAnchor: generation * 100, summary: "Checked CI and reported the result",
      }));
    };
    const followUp = async (generation: number) => {
      const before = probes;
      const result = await claim(generation);
      assert.deepEqual(result, { claimed: true, runId, state: "already_claimed", submissionId: null },
        `generation ${generation} must attach without a new submission`);
      assert.equal(probes, before + 1, "each claim rechecks the checkout");
      assert.equal(h.registry.getQueue(h.sessionId)?.promptedConsumedGeneration, generation);
      assert.deepEqual(h.store.listSubmissions(runId).map(s => s.id), submissions);
      assert.deepEqual(h.store.listDeliveries(runId).map(d => d.id), deliveries);
    };
    await followUp(8);
    const note = "Shepherd note: CI finished all green. Clear the wait, confirm the PR is ready and report the result.";
    // A resident sending to another session uses the delegated delivery path.
    const { reserveDelegatedTurn, forgetDelegatedTurnCache } = await import("../src/server/delegated-turns.ts");
    const target = h.registry.getSession(h.sessionId)!;
    reserveDelegatedTurn({ key: target.workCycle!.logicalKey, transcript: sessionMessages(target) }, note,
      { id: "sdk:resident", name: "Shepherd" });
    recordInjection(h.sessionId, note, "session");
    h.reportPrompt(note);
    appendFileSync(path, JSON.stringify({ type: "user", uuid: "shepherd", timestamp: new Date().toISOString(),
      message: { role: "user", content: note } }) + "\n");
    h.reportWorking();
    h.reportIdle(path); // The transcript gained a non-operator turn, the checkout stayed clean.
    await followUp(9);
    h.runActionTurn();
    await followUp(10);
    h.runActionTurn(); // No claim for generation 11.
    forgetInjections(h.sessionId);
    forgetDelegatedTurnCache();
    await h.restartDaemon();
    h.reportWorking();
    h.reportIdle(path);
    await followUp(12);

    // Even a new commit with identical content needs its own review.
    h.head.sha = "repair";
    h.runActionTurn();
    const repair = await claim(13);
    assert.ok(repair.claimed);
    assert.equal(repair.state, "started");
    assert.notEqual(repair.runId, runId);
    const root = h.store.latestSubmission(repair.runId)!;
    assert.deepEqual([root.mode, root.round, root.segment], ["full_workflow", 1, 0]);
    assert.equal(root.status, "waiting_for_evidence_readiness");
  });
}

// ---- the pull request completion, driven through the real runtime ---------------------------
//
// The adapter's own decisions are unit-tested in `session-action-pull-request-adapter.test.ts`.
// What these prove is the WIRING: that the manager reads the repository and the ledger at the
// right moment, that a decision reaches the continuation, that the captured commit is held to
// the one the pull request was proven at, and that none of it sends or completes twice.

for (const next of ["unchanged", "edited tree", "tree edited during PR action", "human instruction", "changed sibling", "proof only", "author idle before End", "probe rejection", "expired proof", "skipped first claim", "new human decision", "Inspector completion", "different commit with the published tree"] as const) {
  test(`final idle handoff after a completed publication: ${next}`, async (t) => {
    const inspector = next === "Inspector completion";
    if (inspector) {
      const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
      const { enabled } = getInspectorConfig();
      setInspectorConfig({ enabled: true });
      t.after(() => setInspectorConfig({ enabled }));
    }
    let rejectedProbes = 0;
    const h = await harness(`publication-handoff-${next.replaceAll(" ", "-")}`, {
      pullRequest: true, probeEvidence: true, inspector, evidenceReadinessPolicy: "criterion_mapped_v1",
      readEvidenceProbe: next === "probe rejection" ? async () => {
        rejectedProbes++;
        throw new Error("checkout unavailable");
      } : undefined,
    });
    try {
      const sibling = "/second-publication-checkout";
      if (next === "changed sibling") {
        const base = h.full("base");
        const task = mkTask({
          id: h.sessionId, sessionId: h.sessionId, status: "running", worktreePath: "/repo",
          branch: "feature", baseSha: base, provider: "git",
          extraRepos: [{ repoRoot: sibling, worktreePath: sibling, branch: "feature", provider: "git",
            worktreeLeaseId: null, baseSha: base, prUrl: null, prState: null, mergedAt: null }],
        });
        h.registry.upsertTask(task);
        h.registry.bindTaskToWorkEpisode(task.id, h.sessionId);
        h.registry.recordWorktreeHeads(new Map([["/repo", h.full("primary")], [sibling, base]]));
      }
      const runId = await runToAction(h, true);
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no PR action");
      h.head.sha = "published";
      if (next === "tree edited during PR action") h.contentTree.oid = h.full("published-without-review");
      h.runActionTurn();
      const number = 1847;
      h.adoptPr(inspector ? { key: `owner/repo#${number}`, url: `https://github.com/owner/repo/pull/${number}`, number } : {});
      await h.manager.sweepSessionActions(SETTLED());
      if (inspector) {
        await waitFor(() => h.store.listEvents(runId).some(event => event.kind === "inspector_gate_entered"),
          "publication must reach the Inspector gate");
        assert.notEqual(h.store.getRun(runId)?.status, "completed");
        // Separate the generation at End from the generation Inspector will accept.
        h.runActionTurn();
        await observeCleanInspectorReview(h, number, h.full(h.head.sha), Date.now());
      }
      await waitFor(() => h.store.getRun(runId)?.status === "completed", "publication did not complete");
      if (inspector) {
        const gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
        assert.equal(gate.observedHeadSha, h.full(h.head.sha));
        assert.equal(gate.waitReason, null);
      }
      const published = h.store.latestSubmission(runId)!;
      const reviewed = h.store.listSubmissions(runId)[0]!;
      const retained = h.store.listSubmissionTextArtifacts(reviewed.id);
      assert.ok(retained.length, "the reviewed submission carries its registered proof");
      // History can expire before raw evidence. The pending handoff still owns this
      // publication, even if the session only reports completion after the sweep.
      const finishedRun = h.store.getRun(runId)!;
      const sweepHistory = (rawEvidenceBefore = 0) => h.store.runRetention({
        mode: "age-only", completedRunsBefore: finishedRun.completedAt!, rawEvidenceBefore,
        maxCompletedRuns: 1_000, now: Date.now(),
      });
      if (next === "unchanged") {
        assert.ok(!sweepHistory().deletedRunIds.includes(runId));
        assert.ok(!sweepHistory(finishedRun.completedAt!).compactedRunIds.includes(runId));
      }
      await h.restartWorkflowManager();
      const revision = next === "human instruction" ? 2 : 1;
      const objective = "Publish the reviewed plan";
      if (revision === 2) {
        seedGoal(h.registry, h.sessionId, {
          prompt: "Review my follow-up", text: objective, objective, focus: "Review my follow-up",
          relationship: "amend", rationale: "Follow-up", objectiveVersion: 1,
          promptRevision: revision, resolvedPromptRevision: revision, pendingPrompts: [], source: "heuristic",
        }, Date.now());
      }
      if (next === "changed sibling") h.registry.recordWorktreeHeads(new Map([[sibling, h.full("changed")]]));
      if (next === "edited tree") h.contentTree.oid = h.full("edited");
      if (next === "different commit with the published tree") {
        h.captureHead.sha = h.head.sha;
        h.head.sha += "-other";
      }
      if (next === "proof only") {
        const { noteKey } = h.store.getBinding(h.store.getRun(runId)!.bindingId)!;
        const before = h.store.workflowEvidenceGeneration(noteKey, "/repo");
        const output = "CI follow-through passed";
        h.store.stageWorkflowEvidence(noteKey, [{
          id: "follow-through-output", clientItemId: "final-ci", sourceKind: "command", evidenceKind: "text",
          sourceRoot: "/repo", sourceLocator: "ci-summary", inlineContent: output, commandExitCode: 0,
          displayName: "ci-summary", caption: "Final CI result", repositoryScope: "repo-01", mimeType: "text/plain",
          bytes: Buffer.byteLength(output), sha256: createHash("sha256").update(output).digest("hex"),
        }], Date.now());
        assert.ok(h.store.workflowEvidenceGeneration(noteKey, "/repo") > before);
      }
      if (next === "expired proof" || next === "skipped first claim") {
        h.runActionTurn();
        assert.ok(!sweepHistory().deletedRunIds.includes(runId), "the last usable generation keeps the publication");
      }
      if (next !== "author idle before End") h.runActionTurn();
      if (next === "expired proof") {
        assert.ok(sweepHistory().deletedRunIds.includes(runId), "expired history can now be deleted");
      }
      const { logicalKey, generation } = h.registry.getSession(h.sessionId)!.workCycle!;
      const claim = {
        completionKind: "prompted" as const, marker: "b".repeat(64), summary: "Author finished follow-through",
        evidenceFingerprint: "later-transcript", expectedWorkCycle: { logicalKey, generation },
        expectedIntent: { objective, objectiveVersion: 1, promptRevision: revision, episodeKey: `intent:1:${revision}` },
      };
      const result = await h.manager.claimCompletion(h.sessionId, claim);
      assert.ok(result.claimed);
      assert.equal(h.registry.getQueue(h.sessionId)?.promptedConsumedGeneration, generation);
      if (next === "unchanged" || next === "changed sibling" || next === "proof only" || next === "author idle before End"
        || next === "skipped first claim" || next === "new human decision" || inspector) {
        assert.equal(result.runId, runId);
        assert.equal(h.store.latestSubmission(runId)?.id, published.id);
        assert.deepEqual(h.store.listSubmissionTextArtifacts(reviewed.id), retained);
        assert.equal(result.state, "already_claimed");
        assert.deepEqual(await h.manager.claimCompletion(h.sessionId, claim), result);
        if (next === "new human decision") {
          // A transcript decision can arrive without a new Goal revision.
          const path = join(home, "follow-up-instruction.jsonl");
          writeFileSync(path, JSON.stringify({ type: "user", uuid: "operator", timestamp: new Date().toISOString(),
            message: { role: "user", content: "Also change the export format." } }) + "\n");
          h.reportWorking();
          h.reportIdle(path);
          const changed = await h.manager.claimCompletion(h.sessionId, {
            ...claim, marker: "c".repeat(64), expectedWorkCycle: { logicalKey, generation: generation + 1 },
          });
          assert.ok(changed.claimed);
          assert.equal(changed.state, "started");
          assert.notEqual(changed.runId, runId);
          assert.equal(h.store.getRun(changed.runId)?.intent?.decisions.at(-1)?.decision, "Also change the export format.");
          return;
        }
        if (next === "unchanged") {
          assert.ok(!sweepHistory().deletedRunIds.includes(runId), "the next claim can still need this proof");
          h.runActionTurn();
          assert.ok(!sweepHistory(finishedRun.completedAt!).compactedRunIds.includes(runId));
          h.runActionTurn();
          assert.ok(sweepHistory().deletedRunIds.includes(runId), "skipping the next claim releases the proof");
        }
        if (next === "proof only" || next === "author idle before End" || inspector) {
          await h.restartWorkflowManager();
          h.runActionTurn();
          const cycle = h.registry.getSession(h.sessionId)!.workCycle!;
          assert.equal(cycle.generation, generation + 1);
          const independent = await h.manager.claimCompletion(h.sessionId, {
            ...claim, marker: "c".repeat(64), expectedWorkCycle: { logicalKey, generation: cycle.generation },
          });
          assert.ok(independent.claimed);
          assert.equal(independent.runId, runId, "a new cycle alone does not invalidate a publication");
          assert.equal(independent.state, "already_claimed");
          assert.equal(h.store.latestSubmission(runId)?.id, published.id);
          assert.equal(h.registry.getQueue(h.sessionId)?.promptedConsumedGeneration, cycle.generation);
          return;
        }
        if (next === "changed sibling") {
          const binding = h.store.getRun(runId)!.bindingId;
          const noteKey = h.store.getBinding(binding)!.noteKey;
          const runs = h.store.listRuns().filter(run => h.store.getBinding(run.bindingId)?.noteKey === noteKey);
          assert.equal(runs.length, 2, "the same proof creates only the new sibling review");
          const siblingRun = runs.find(run => run.id !== runId)!;
          assert.equal(h.store.getBinding(siblingRun.bindingId)?.repoRoot, sibling);
          await waitFor(() => h.store.latestSubmission(siblingRun.id)?.status === "waiting_for_evidence_readiness",
            "sibling review must require its own evidence");
          return;
        }
        const again = await h.manager.submit(finishedRun.bindingId, { requestId: "run-again" });
        assert.ok(again.ok);
        assert.notEqual(again.value.run.id, runId, "explicit Run again starts a fresh review");
        await waitFor(() => h.store.latestSubmission(again.value.run.id)?.status === "waiting_for_evidence_readiness",
          "Run again must require fresh evidence");
      } else {
        if (next === "probe rejection") assert.equal(rejectedProbes, 1);
        assert.notEqual(result.runId, runId);
        assert.equal(h.store.latestSubmission(result.runId)?.round, 1);
        await waitFor(() => h.store.latestSubmission(result.runId)?.status === "waiting_for_evidence_readiness",
          "new content or intent must pass evidence readiness");
      }
    } finally { await h.stop(); }
  });
}

// ---- a completed publication whose terminal content is a clean Inspector-only repair ----------
//
// The run reviews and publishes, Inspector posts a finding on the published head, the author
// pushes a repair that the published policy routes through Inspector alone, and Inspector
// reviews that exact head clean. The run has no full snapshot of that final content, so the
// author's next idle must be judged against the reviewed commit itself, across a restart.

const INSPECTOR_REPAIR_CASES = ["unchanged", "independent later cycle", "edited after repair", "head moved after repair",
  "human instruction", "unresolvable repair commit", "checkout edited during claim", "changed sibling",
  "repair replaced another head", "retained report unchanged", "retained report rewritten",
  "checkout revision unavailable"] as const;
for (const [index, next] of INSPECTOR_REPAIR_CASES.entries()) {
  test(`final idle handoff after a clean Inspector-only repair: ${next}`, async (t) => {
    const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
    const { enabled } = getInspectorConfig();
    setInspectorConfig({ enabled: true });
    t.after(() => setInspectorConfig({ enabled }));
    const number = 1900 + index;
    let h!: Harness;
    let editDuringRead = false;
    // The reviewed publication's captured head names a different commit than the one the first
    // Inspector-only round replaced. Everything else about the terminal repair stays clean.
    let otherPublishedHead = false;
    let revisionUnavailable = false;
    // The reviewed publication retained a local report outside Git. The checkout read below
    // honors the artifacts the manager hands it, the way `captureWorktreeTree` does.
    const retainsReport = next.startsWith("retained report");
    const reportPath = "docs/reports/result/report.html";
    let reportBytes = "report";
    const artifactsRead: Array<Array<{ path: string; sha256: string }>> = [];
    const checkoutReads: string[] = [];
    h = await harness(`inspector-repair-handoff-${next.replaceAll(" ", "-")}`, {
      pullRequest: true, probeEvidence: true, inspector: true, inspectorFindingsPolicy: "inspector_only",
      resumptionPolicy: "auto", evidenceReadinessPolicy: "criterion_mapped_v1",
      resolveCommitTree: async (_root, oid) => {
        if (next === "unresolvable repair commit" && oid === h.full("repaired")) throw new Error("object not found");
        return h.commitTrees.get(oid) ?? h.contentTree.oid;
      },
      resolveCommit: async (_root, headSha) => FULL_COMMIT.test(headSha) ? headSha
        : h.full(otherPublishedHead && headSha === "published" ? "another-published" : headSha),
      localReport: retainsReport,
      publicationCheckoutRevision: () => revisionUnavailable ? null : h.contentTree.oid,
      readPublishedCheckout: async (checkout, options) => {
        checkoutReads.push(checkout);
        const localArtifacts = (options?.localArtifacts ?? []).map(({ path, sha256 }) => ({ path, sha256 }));
        artifactsRead.push(localArtifacts);
        const current = createHash("sha256").update(reportBytes).digest("hex");
        for (const artifact of localArtifacts) {
          if (artifact.path !== reportPath || !retainsReport || artifact.sha256 !== current) {
            throw new LocalArtifactChangedError(artifact.path);
          }
        }
        // A report present in the checkout and not set aside is work left to publish.
        const unpublished = retainsReport && !localArtifacts.some(artifact => artifact.path === reportPath) ? [reportPath] : [];
        const read = { treeOid: retainsReport ? h.full("tree-with-report") : h.contentTree.oid,
          headOid: h.full(h.head.sha), publicationTreeOid: h.contentTree.oid, unpublishedPaths: unpublished };
        // The checkout matched when read and was edited before the claim could spend it.
        if (editDuringRead) h.contentTree.oid = h.full("edited-during-claim");
        return read;
      },
    });
    try {
      const sibling = "/second-inspector-repair-checkout";
      if (next === "changed sibling") {
        const base = h.full("base");
        const task = mkTask({
          id: h.sessionId, sessionId: h.sessionId, status: "running", worktreePath: "/repo",
          branch: "feature", baseSha: base, provider: "git",
          extraRepos: [{ repoRoot: sibling, worktreePath: sibling, branch: "feature", provider: "git",
            worktreeLeaseId: null, baseSha: base, prUrl: null, prState: null, mergedAt: null }],
        });
        h.registry.upsertTask(task);
        h.registry.bindTaskToWorkEpisode(task.id, h.sessionId);
        h.registry.recordWorktreeHeads(new Map([["/repo", h.full("primary")], [sibling, base]]));
      }
      const { runId, reviewed, retained, terminal } = await reachCleanInspectorOnlyRepair(h, number);
      assert.deepEqual(checkoutReads, ["/repo"], "the PR prompt must verify the original checkout before delivery");
      assert.deepEqual(artifactsRead, [[]], "the delivery guard compares the complete reviewed tree");
      checkoutReads.length = artifactsRead.length = 0;

      // The daemon restarts before the author's final idle.
      await h.restartWorkflowManager();
      const objective = "Publish the reviewed plan";
      const revision = next === "human instruction" ? 2 : 1;
      if (revision === 2) {
        seedGoal(h.registry, h.sessionId, {
          prompt: "Also show the alias", text: objective, objective, focus: "Also show the alias",
          relationship: "amend", rationale: "Follow-up", objectiveVersion: 1,
          promptRevision: revision, resolvedPromptRevision: revision, pendingPrompts: [], source: "heuristic",
        }, Date.now());
      }
      if (next === "edited after repair") h.contentTree.oid = h.full("edited-after-repair");
      if (next === "head moved after repair") h.head.sha = "unpushed-commit";
      if (next === "changed sibling") h.registry.recordWorktreeHeads(new Map([[sibling, h.full("changed")]]));
      editDuringRead = next === "checkout edited during claim";
      otherPublishedHead = next === "repair replaced another head";
      revisionUnavailable = next === "checkout revision unavailable";
      if (next === "retained report rewritten") reportBytes = "report rewritten after review";
      h.runActionTurn();
      const { logicalKey, generation } = h.registry.getSession(h.sessionId)!.workCycle!;
      const noteKey = h.store.getBinding(h.store.getRun(runId)!.bindingId)!.noteKey;
      const runsForNote = () => h.store.listRuns().filter(run => h.store.getBinding(run.bindingId)?.noteKey === noteKey);
      assert.equal(runsForNote().length, 1);
      const claim = {
        completionKind: "prompted" as const, marker: "b".repeat(64), summary: "Author finished follow-through",
        evidenceFingerprint: "later-transcript", expectedWorkCycle: { logicalKey, generation },
        expectedIntent: { objective, objectiveVersion: 1, promptRevision: revision, episodeKey: `intent:1:${revision}` },
      };
      const result = await h.manager.claimCompletion(h.sessionId, claim);
      assert.ok(result.claimed);
      assert.equal(h.registry.getQueue(h.sessionId)?.promptedConsumedGeneration, generation);
      const owned = next === "unchanged" || next === "independent later cycle" || next === "changed sibling"
        || next === "retained report unchanged";
      if (retainsReport) {
        assert.deepEqual(artifactsRead, [[{ path: reportPath, sha256: createHash("sha256").update("report").digest("hex") }]],
          "the claim must set aside exactly the reviewed publication's retained report at its recorded bytes");
      }
      const provedFromRepository = () => assert.deepEqual(checkoutReads,
        next === "human instruction" || next === "checkout revision unavailable" || next === "changed sibling" ? [] : ["/repo"],
        "only a matching intent with a readable checkout revision reaches the exact-commit repository proof");
      if (!owned) {
        assert.notEqual(result.runId, runId, `${next} must earn an ordinary review`);
        provedFromRepository();
        assert.equal(h.store.latestSubmission(result.runId)?.round, 1);
        await waitFor(() => h.store.latestSubmission(result.runId)?.status === "waiting_for_evidence_readiness",
          "the new review must pass evidence readiness");
        assert.equal(h.store.publicationHandoffTree(runId, generation) !== null, true,
          "a refused proof leaves the completed run's pin unspent");
        return;
      }
      // A matching repair needs no new root or capture.
      assert.equal(result.runId, runId, "unchanged Inspector-only follow-through must not start a new root");
      assert.equal(result.state, "already_claimed");
      provedFromRepository();
      assert.equal(h.store.latestSubmission(runId)?.id, terminal.id);
      assert.equal(h.store.listSubmissions(runId).length, 3);
      assert.deepEqual(h.store.listSubmissionTextArtifacts(reviewed.id), retained);
      assert.equal(h.store.publicationHandoffTree(runId, generation), null, "the follow-through was spent once");
      if (next === "changed sibling") {
        const runs = runsForNote();
        assert.equal(runs.length, 2, "the same proof creates only the changed sibling's review");
        const siblingRun = runs.find(run => run.id !== runId)!;
        assert.equal(h.store.getBinding(siblingRun.bindingId)?.repoRoot, sibling);
        await waitFor(() => h.store.latestSubmission(siblingRun.id)?.status === "waiting_for_evidence_readiness",
          "the sibling review must require its own evidence");
        return;
      }
      assert.equal(runsForNote().length, 1, "unchanged follow-through creates no new root");
      assert.deepEqual(await h.manager.claimCompletion(h.sessionId, claim), result, "a replay is answered, not re-spent");
      assert.equal(runsForNote().length, 1);
      if (next === "retained report unchanged") return;
      if (next === "independent later cycle") {
        const readsBefore = checkoutReads.length;
        await h.restartWorkflowManager();
        h.runActionTurn();
        const cycle = h.registry.getSession(h.sessionId)!.workCycle!;
        assert.equal(cycle.generation, generation + 1);
        const independent = await h.manager.claimCompletion(h.sessionId, {
          ...claim, marker: "c".repeat(64), expectedWorkCycle: { logicalKey, generation: cycle.generation },
        });
        assert.ok(independent.claimed);
        assert.equal(independent.runId, runId, "the same accepted Inspector repair still owns the checkout");
        assert.equal(independent.state, "already_claimed");
        assert.equal(h.store.latestSubmission(runId)?.id, terminal.id);
        assert.deepEqual(checkoutReads.slice(readsBefore), ["/repo"], "the later claim proves the repair commit again");
        return;
      }
      const again = await h.manager.submit(h.store.getRun(runId)!.bindingId, { requestId: "run-again" });
      assert.ok(again.ok);
      assert.notEqual(again.value.run.id, runId, "explicit Run again starts a fresh review");
      await waitFor(() => h.store.latestSubmission(again.value.run.id)?.status === "waiting_for_evidence_readiness",
        "Run again must require fresh evidence");
    } finally { await h.stop(); }
  });
}

const postPrScenarios = [
  "unchanged pending and passing CI",
  "failing CI and repair commit",
  "amended follow-up intent on open PR",
  "pruned evidence on completed run",
  "explicit Run again after latch",
] as const;

for (const [index, scenario] of postPrScenarios.entries()) {
  test(`Foreman post-PR workflow latch across restart: ${scenario}`, async t => {
    const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
    const { enabled, mode, repoAllowlist } = getInspectorConfig();
    setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: ["/repo"] });
    t.after(() => setInspectorConfig({ enabled, mode, repoAllowlist }));
    const number = 1970 + index;
    const h: Harness = await harness(`post-pr-latch-${scenario.replaceAll(" ", "-")}`, {
      pullRequest: true,
      inspector: true,
      probeEvidence: true,
      trackCiFailures: () => true,
      evidenceReadinessPolicy: "criterion_mapped_v1",
    });
    try {
      const taskId = `task-${h.sessionId}`;
      h.registry.upsertTask(mkTask({
        id: taskId,
        kind: "bugfix",
        status: "running",
        sessionId: h.sessionId,
        branch: "feature",
        worktreePath: "/repo",
        dispatchedAt: Date.now(),
        workflowId: h.store.getWorkflowVersionById(h.versionId)!.workflowId,
      }));
      h.registry.bindTaskToWorkEpisode(taskId, h.sessionId);
      const runId = await runToAction(h, true, "intent:1:1");
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no publication");
      const publication = h.store.listDeliveries(runId).find(d => d.state === "delivered")!;
      h.reportPrompt(publication.payload);
      h.head.sha = "published";
      h.runActionTurn();
      const url = `https://github.com/owner/repo/pull/${number}`;
      const observe = (checks: "pending" | "passing" | "failing" | null) => {
        const episode = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
        h.registry.reconcilePrs(new Map([[h.sessionId, {
          url,
          number,
          state: "open",
          branch: "feature",
          checks,
          episodeId: episode.episodeId,
          agentSessionId: episode.agentSessionId,
          createdAt: episode.startedAt,
          mergedAt: null,
          headSha: h.full(h.head.sha),
          worktreeHeadSha: h.full(h.head.sha),
        }]]), new Set());
      };
      h.adoptPr({ key: `owner/repo#${number}`, url, number });
      await h.manager.sweepSessionActions(SETTLED());
      await waitFor(() => h.store.listEvents(runId).some(e => e.kind === "inspector_gate_entered"), "no gate");
      await observeCleanInspectorReview(h, number, h.full(h.head.sha), Date.now());
      await waitFor(() => h.store.getRun(runId)?.status === "completed", "no clean review");
      const submissions = h.store.listSubmissions(runId).map(s => s.id);
      const { client, cfg, claims, verifications } = configurePublicationForeman(t, h);

      await h.restartDaemon();
      if (scenario === "pruned evidence on completed run") {
        const { openDb } = await import("../src/server/db.ts");
        openDb().prepare("UPDATE workflow_runs SET evidence_pruned_at = ? WHERE id = ?").run(Date.now(), runId);
      }
      if (scenario === "failing CI and repair commit") {
        h.head.sha = "repair-commit";
        h.contentTree.oid = h.full("repair-tree");
      }
      if (scenario === "amended follow-up intent on open PR") {
        const objective = "Address review feedback on the open pull request.";
        seedGoal(h.registry, h.sessionId, {
          objective, text: objective, prompt: objective, focus: objective,
          relationship: "amend", rationale: "PR review comment",
          objectiveVersion: 2, promptRevision: 2, resolvedPromptRevision: 2,
          pendingPrompts: [], source: "heuristic",
        }, Date.now());
      }
      h.runActionTurn();
      observe(scenario === "failing CI and repair commit" ? "failing" : "pending");
      const session = h.registry.getSession(h.sessionId)!;
      const advanced = await processPromptedWrapup(client, cfg, session, [session], h.registry.getQueue(h.sessionId), new Set());
      assert.equal(advanced, false, "Foreman skips verification once a workflow already completed and published a task PR");
      assert.equal(verifications(), 0);
      assert.equal(claims.length, 0);

      if (scenario === "unchanged pending and passing CI") {
        observe("passing");
        const passing = h.registry.getSession(h.sessionId)!;
        assert.equal(
          await processPromptedWrapup(client, cfg, passing, [passing], h.registry.getQueue(h.sessionId), new Set()),
          false,
          "Foreman still skips verification when CI transitions from pending to passing",
        );
        assert.equal(verifications(), 0);
        assert.equal(claims.length, 0);
      }

      // Direct completion claim also attaches to Run 1 as already_claimed without starting a duplicate run.
      const cycle = h.registry.getSession(h.sessionId)!.workCycle!;
      const intent = resolvedSessionIntent(h.registry.getGoal(h.sessionId))!;
      const claimed = await h.manager.claimCompletion(h.sessionId, promptedCompletionClaim({
        noteKey: cycle.logicalKey,
        workCycle: { logicalKey: cycle.logicalKey, generation: cycle.generation },
        intent,
        headSha: h.head.sha,
        transcriptAnchor: cycle.generation * 100,
        summary: "Finished post-PR follow-through.",
      }));
      assert.deepEqual(claimed, { claimed: true, runId, submissionId: null, state: "already_claimed" });
      assert.equal(h.store.latestRunForBinding(h.store.getRun(runId)!.bindingId)?.id, runId);
      assert.deepEqual(h.store.listSubmissions(runId).map(s => s.id), submissions);

      if (scenario === "explicit Run again after latch") {
        const again = h.manager.enqueueSubmit(h.store.getRun(runId)!.bindingId, { requestId: "operator-run-again" });
        assert.ok(again.ok);
        assert.notEqual(again.value.run.id, runId);
        assert.equal(again.value.run.triggerSource, "manual");
      }
    } finally {
      await h.stop();
    }
  });
}

test("superseded PR-closed recovery preserves every safety hold before cancelling and settling a merged task", async t => {
  const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { enabled, mode, repoAllowlist } = getInspectorConfig();
  setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: ["/repo"] });
  t.after(() => setInspectorConfig({ enabled, mode, repoAllowlist }));

  const { reobserveInspectorPr } = await import("../src/server/inspector/worker.ts");
  const number = 1991;
  const githubRecordPath = join(home, "superseded-holds-pr-record.json");
  const threadPagesPath = join(home, "superseded-holds-thread-pages.json");
  const fakeGh = join(home, "superseded-holds-gh");
  const previousGh = process.env.MISSION_GH_BIN;
  writeFileSync(threadPagesPath, JSON.stringify({}));
  writeFileSync(fakeGh, `#!${process.execPath}
if (!process.argv.includes("graphql") || !process.argv.includes("number=${number}")) process.exit(2);
const afterArg = process.argv.find(a => a.startsWith("after="));
if (afterArg) {
  const pages = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(threadPagesPath)}, "utf8"));
  const page = pages[afterArg.slice(6)];
  if (!page) process.exit(1);
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: page } } } }));
  process.exit(0);
}
const pullRequest = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(githubRecordPath)}, "utf8"));
process.stdout.write(JSON.stringify({ data: { repository: { pullRequest } } }));
`);
  chmodSync(fakeGh, 0o755);
  process.env.MISSION_GH_BIN = fakeGh;
  t.after(() => {
    if (previousGh === undefined) delete process.env.MISSION_GH_BIN;
    else process.env.MISSION_GH_BIN = previousGh;
  });

  let afterProbe: (() => void) | undefined;
  const h: Harness = await harness("superseded-pr-closed-safety-holds", {
    pullRequest: true,
    inspector: true,
    probeEvidence: true,
    afterEvidenceProbe: () => afterProbe?.(),
    reobservePullRequest: prKey => reobserveInspectorPr(h.registry, prKey),
    trackCiFailures: () => true,
    evidenceReadinessPolicy: "criterion_mapped_v1",
  });
  try {
    const taskId = `task-${h.sessionId}`;
    h.registry.upsertTask(mkTask({
      id: taskId,
      kind: "bugfix",
      status: "running",
      sessionId: h.sessionId,
      branch: "feature",
      worktreePath: "/repo",
      dispatchedAt: Date.now(),
      workflowId: h.store.getWorkflowVersionById(h.versionId)!.workflowId,
    }));
    h.registry.bindTaskToWorkEpisode(taskId, h.sessionId);

    h.head.sha = "published";
    const head = h.full(h.head.sha);
    const tree = h.contentTree.oid;
    h.commitTrees.set(head, tree);

    const runId = await runToAction(h, true, "intent:1:1");
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no publication");
    const publication = h.store.listDeliveries(runId).find(d => d.state === "delivered")!;
    h.reportPrompt(publication.payload);
    h.runActionTurn();

    const key = `owner/repo#${number}`;
    const url = `https://github.com/owner/repo/pull/${number}`;
    const observe = (merged: boolean) => {
      const episode = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
      h.registry.reconcilePrs(new Map([[h.sessionId, {
        url,
        number,
        state: merged ? "merged" : "open",
        branch: "feature",
        checks: "passing",
        episodeId: episode.episodeId,
        agentSessionId: episode.agentSessionId,
        createdAt: episode.startedAt,
        mergedAt: merged ? Date.now() : null,
        headSha: head,
        worktreeHeadSha: head,
      }]]), new Set());
    };
    observe(false);
    h.adoptPr({ key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.listEvents(runId).some(e => e.kind === "inspector_gate_entered"), "no gate");
    await observeCleanInspectorReview(h, number, head, Date.now());
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "initial workflow did not complete");

    const { openDb, updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
    const db = openDb();
    const now = Date.now();
    const acceptedRun = h.store.getRun(runId)!;
    const strandedId = randomUUID();
    db.prepare(
      `INSERT INTO workflow_runs (
         id, binding_id, workflow_version_id, status, current_phase, max_repair_rounds,
         trigger_source, trigger_key, inspector_pr_key, inspector_head_sha,
         gate_state_json, started_at, updated_at, completed_at, intent_json
       ) VALUES (?, ?, ?, 'blocked', 'inspector_pr_closed', 8, 'foreman', ?, ?, ?, ?, ?, ?, NULL, NULL)`,
    ).run(
      strandedId,
      acceptedRun.bindingId,
      acceptedRun.workflowVersionId,
      `foreman:${acceptedRun.bindingId}:prompted:legacy-stranded`,
      key,
      head,
      JSON.stringify({
        prKey: key,
        prUrl: url,
        targetHeadSha: head,
        failedHeadSha: null,
        enteredAt: now - 10_000,
        lastObservedAt: now - 5_000,
        observedHeadSha: head,
        reviewPosture: "live",
        waitReason: "pr_closed",
        findingFingerprints: [],
      }),
      now - 20_000,
      now - 5_000,
    );
    const strandedSummary = h.store.runSummary(strandedId);
    assert.ok(strandedSummary);
    h.registry.upsertWorkflowRun(strandedSummary);

    const tasks = new TaskManager(h.registry, {
      mergedPublicationCoversCheckout: async () => true,
    });
    t.after(() => tasks.stop());

    updateInspectorPr(key, { state: "closed", observedState: "MERGED", observedAt: now, mergedAt: now }, now);
    observe(true);
    h.reportIdle();
    assert.equal(h.registry.getTask(taskId)?.status, "running");

    const githubRecord = {
      state: "MERGED",
      headRefName: "feature",
      headRefOid: head,
      mergedAt: new Date(now).toISOString(),
      isDraft: false,
      reviewDecision: "APPROVED",
      reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
      commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: "SUCCESS", contexts: { pageInfo: { hasNextPage: false }, nodes: [] } } } }] },
    };
    const recheck = async (requestId: string) => {
      assert.equal(h.manager.recheckInspector(strandedId, requestId).ok, true);
      await h.settle();
    };
    const assertHeld = (label: string) => {
      const held = h.store.getRun(strandedId);
      assert.equal(held?.status, "blocked", `${label}: run must stay blocked`);
      assert.equal(held?.currentPhase, "inspector_pr_closed", `${label}: phase must stay inspector_pr_closed`);
      assert.equal(h.registry.getTask(taskId)?.status, "running", `${label}: merged task must stay running`);
      assert.equal(h.store.listEvents(strandedId).some(e => e.kind === "workflow_run_superseded_by_completed_pr"), false, `${label}: must not emit supersede event`);
      assert.equal(
        h.registry.workflowRunSummaries().find(r => r.id === strandedId)?.attention ?? null,
        null,
        `${label}: superseded PR-closed run must never raise a workflow inbox card`,
      );
    };

    const thread = {
      id: "review-thread",
      isResolved: false,
      path: "src/card.ts",
      comments: {
        nodes: [{
          id: "review-comment",
          url: `${url}#discussion_r1`,
          body: "Please address this finding.",
          updatedAt: new Date(now).toISOString(),
          author: { __typename: "User", login: "reviewer" },
        }],
      },
    };
    for (const [hold, review, pages] of [
      ["changes requested", { reviewDecision: "CHANGES_REQUESTED" }, {}],
      ["unresolved GitHub review thread", { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [thread] } }, {}],
      ["paginated GitHub review threads with failed page-2 read", { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: "cursor-1" }, nodes: [] } }, {}],
      ["paginated GitHub review threads with schema-invalid page-2 read", { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: "cursor-1" }, nodes: [] } }, { "cursor-1": { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [null] } }],
      ["paginated GitHub review threads with unresolved thread on page 2", { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: "cursor-1" }, nodes: [] } }, { "cursor-1": { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [thread] } }],
      ["paginated GitHub review threads with repeating cursor", { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: "cursor-1" }, nodes: [] } }, { "cursor-1": { pageInfo: { hasNextPage: true, endCursor: "cursor-1" }, nodes: [] } }],
    ] as const) {
      await t.test(`holds the superseded run and merged task with ${hold}`, async () => {
        writeFileSync(threadPagesPath, JSON.stringify(pages));
        writeFileSync(githubRecordPath, JSON.stringify({ ...githubRecord, ...review }));
        await recheck(`hold-${hold}`);
        assertHeld(hold);
      });
    }
    writeFileSync(threadPagesPath, JSON.stringify({}));
    writeFileSync(githubRecordPath, JSON.stringify(githubRecord));

    await t.test("holds the superseded run and merged task with an open Inspector finding", async () => {
      const finding = {
        id: "post-publication-finding",
        prKey: key,
        fingerprint: "open-finding",
        path: "src/card.ts",
        line: 4,
        title: "Review required",
        body: "Resolve this finding",
        severity: "major" as const,
        round: 1,
        replies: 0,
        answeredCommentId: null,
        createdAt: now,
        updatedAt: now,
        githubUrl: url,
        postedAt: now,
      };
      upsertInspectorComment({ ...finding, status: "open" });
      await recheck("hold-open-inspector-finding");
      assertHeld("open Inspector finding");
      upsertInspectorComment({ ...finding, status: "resolved", replies: 1, updatedAt: Date.now() });
    });

    await t.test("holds the superseded run and merged task when the checkout has changed", async () => {
      h.contentTree.oid = h.full("edited");
      await recheck("hold-changed-tree");
      assertHeld("changed tree");
      h.contentTree.oid = tree;

      h.head.sha = "local-unpushed-commit";
      await recheck("hold-moved-head");
      assertHeld("moved head");
      h.head.sha = "published";
    });

    await t.test("holds the superseded run and merged task while a session blocker is active", async () => {
      assert.ok(h.registry.reportBlocker(h.sessionId, {
        kind: "dependency",
        reason: "Release signoff still pending",
        waitingOn: "Release owner",
        resumeWhen: "Approved",
        referenceUrl: null,
        details: null,
      }).ok);
      await recheck("hold-session-blocker");
      assertHeld("active session blocker");
      h.registry.clearBlocker(h.sessionId, "operator", "Approved");
    });

    await t.test("holds the superseded run and preserves an operator persona directive", async () => {
      const nodeId = "upstream";
      const feedback = "Review the release checklist before closing this task.";
      assert.ok(h.manager.setPersonaDirective(strandedId, { nodeId, feedback, requestId: "hold-for-review" }).ok);
      await recheck("hold-persona-directive");
      assertHeld("active persona directive");
      assert.equal(h.store.getRun(strandedId)?.personaDirectives?.find(d => d.nodeId === nodeId)?.feedback, feedback);
      assert.ok(h.manager.removePersonaDirective(strandedId, { nodeId, requestId: "release-review-hold" }).ok);
    });

    await t.test("holds the superseded run while a pending or Inbox-dismissed question awaits an answer", async () => {
      const { dismissAttentionItems } = await import("../src/server/attention-dismissals.ts");
      const { questionOccurrence, reviewDismissalId } = await import("../src/shared/inbox/index.ts");
      const { reportBucket } = await import("../src/shared/session.ts");
      const reviewId = `dismissed-hold-${h.sessionId}`;
      const asked = {
        id: reviewId,
        sessionId: h.sessionId,
        kind: "input" as const,
        title: "Confirm release notes?",
        body: "Confirm release notes?",
        status: "pending" as const,
        response: null,
        snoozable: true,
        waitMode: "message" as const,
        snooze: null,
        createdAt: Date.now(),
        resolvedAt: null,
      };
      h.registry.upsertReview(asked);
      assert.equal(h.registry.getSession(h.sessionId)?.openQuestions, 1);
      await recheck("hold-pending-question");
      assertHeld("pending question");

      assert.equal(
        dismissAttentionItems([{ itemId: reviewDismissalId(reviewId), occurrence: questionOccurrence(asked), basis: 0 }], Date.now()).stored,
        true,
      );
      h.registry.emitAttentionDismissalsChanged();
      assert.equal(h.registry.getSession(h.sessionId)?.openQuestions, 0);
      assert.equal(reportBucket(h.registry.getSession(h.sessionId)!), "idle");
      await recheck("hold-dismissed-pending-question");
      assertHeld("Inbox-dismissed pending question");
      h.registry.upsertReview({ ...asked, status: "answered", response: "Confirmed", resolvedAt: Date.now(), resolvedBy: "human" });
    });

    const { ReviewManager } = await import("../src/server/reviews.ts");
    const snoozePlan = () => {
      const reviews = new ReviewManager(h.registry);
      const plan = reviews.create(h.sessionId, "plan-decisions", "Release plan", "# Release plan", [
        { id: "q", question: "Ship now?", options: [{ id: "a", label: "Yes" }, { id: "b", label: "Wait" }] },
      ], { waitMode: "message" });
      reviews.snooze(plan.id, 60 * 60_000, { mode: "hold" });
      assert.equal(h.registry.getSession(h.sessionId)?.pendingReviews, 0);
      assert.equal(h.registry.getSession(h.sessionId)?.snoozedPlanForms, 1);
      return () => { reviews.withdrawQuestion(h.sessionId, plan.id, "The scope changed."); };
    };

    await t.test("holds the superseded run while a plan form is snoozed before the check", async () => {
      const takeBack = snoozePlan();
      await recheck("hold-snoozed-plan-before");
      assertHeld("snoozed plan before check");
      takeBack();
      assert.equal(h.registry.getSession(h.sessionId)?.snoozedPlanForms, 0);
    });

    await t.test("holds the superseded run when a plan form is snoozed during the async checkout probe", async () => {
      let takeBack: (() => void) | undefined;
      let snoozedDuringProbe = false;
      afterProbe = () => {
        afterProbe = undefined;
        snoozedDuringProbe = true;
        takeBack = snoozePlan();
      };
      await recheck("hold-snoozed-plan-during-probe");
      assert.equal(snoozedDuringProbe, true, "first check passed and reached the checkout probe");
      assertHeld("snoozed plan during probe");
      takeBack!();
      assert.equal(h.registry.getSession(h.sessionId)?.snoozedPlanForms, 0);
    });

    await t.test("cancels once on concurrent unheld checks even across paginated all-resolved review threads and settles the merged task", async () => {
      const resolvedThread = { ...thread, id: "resolved-page-2-thread", isResolved: true };
      writeFileSync(threadPagesPath, JSON.stringify({
        "cursor-1": { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [resolvedThread] },
      }));
      writeFileSync(githubRecordPath, JSON.stringify({
        ...githubRecord,
        reviewThreads: { pageInfo: { hasNextPage: true, endCursor: "cursor-1" }, nodes: [{ ...thread, id: "resolved-page-1-thread", isResolved: true }] },
      }));
      await Promise.all([recheck("supersede-a"), recheck("supersede-b")]);
      const settled = h.store.getRun(strandedId);
      assert.equal(settled?.status, "cancelled");
      assert.equal(settled?.currentPhase, "superseded_by_completed_pr");
      assert.equal(h.store.listEvents(strandedId).filter(e => e.kind === "workflow_run_superseded_by_completed_pr").length, 1);
      await waitFor(() => h.registry.getTask(taskId)?.status === "done", "merged task did not settle once unheld");
    });
  } finally {
    await h.stop();
  }
});

for (const [index, scenario] of (["unchanged", "changed checkout", "same-tree head race", "failing CI"] as const).entries()) {
  test(`publicationComparison on a non-latched taskless session: ${scenario}`, async t => {
    const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
    const { enabled, mode, repoAllowlist } = getInspectorConfig();
    setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: ["/repo"] });
    t.after(() => setInspectorConfig({ enabled, mode, repoAllowlist }));
    const number = 2050 + index;
    const h: Harness = await harness(`non-latched-pub-comparison-${scenario.replaceAll(" ", "-")}`, {
      pullRequest: true,
      inspector: true,
      probeEvidence: true,
      trackCiFailures: () => true,
      evidenceReadinessPolicy: "criterion_mapped_v1",
    });
    try {
      h.head.sha = "published";
      const runId = await runToAction(h, true, "intent:1:1");
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no publication");
      const publication = h.store.listDeliveries(runId).find(d => d.state === "delivered")!;
      h.reportPrompt(publication.payload);
      h.runActionTurn();
      const url = `https://github.com/owner/repo/pull/${number}`;
      const observe = (checks: "pending" | "passing" | "failing") => {
        const episode = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
        h.registry.reconcilePrs(new Map([[h.sessionId, {
          url,
          number,
          state: "open",
          branch: "feature",
          checks,
          episodeId: episode.episodeId,
          agentSessionId: episode.agentSessionId,
          createdAt: episode.startedAt,
          mergedAt: null,
          headSha: h.full("published"),
          worktreeHeadSha: h.full("published"),
        }]]), new Set());
      };
      h.adoptPr({ key: `owner/repo#${number}`, url, number });
      await h.manager.sweepSessionActions(SETTLED());
      await waitFor(() => h.store.listEvents(runId).some(e => e.kind === "inspector_gate_entered"), "no gate");
      await observeCleanInspectorReview(h, number, h.full("published"), Date.now());
      await waitFor(() => h.store.getRun(runId)?.status === "completed", "no clean review");
      const submissions = h.store.listSubmissions(runId).map(s => s.id);
      const bindingId = h.store.getRun(runId)!.bindingId;

      const claimNow = async () => {
        const cycle = h.registry.getSession(h.sessionId)!.workCycle!;
        const intent = resolvedSessionIntent(h.registry.getGoal(h.sessionId))!;
        const heldAt = performance.now();
        const clock = t.mock.method(performance, "now", () => heldAt);
        try {
          return await h.manager.claimCompletion(h.sessionId, promptedCompletionClaim({
            noteKey: cycle.logicalKey,
            workCycle: { logicalKey: cycle.logicalKey, generation: cycle.generation },
            intent,
            headSha: h.head.sha,
            transcriptAnchor: cycle.generation * 100,
            summary: `Follow-up turn for ${scenario}.`,
          }));
        } finally {
          clock.mock.restore();
        }
      };

      // Pending CI turn on an unchanged checkout renews the publication handoff without starting a new run.
      h.runActionTurn();
      observe(scenario === "failing CI" ? "failing" : "pending");
      if (scenario === "failing CI") {
        // Failing CI does not renew the handoff: a subsequent repair turn earns a fresh review.
        const first = await claimNow();
        assert.deepEqual(first, { claimed: true, runId, submissionId: null, state: "already_claimed" });
        const receipt = h.store.listEvents(runId).filter(e => e.kind === "workflow_completion_claimed").at(-1)!;
        assert.equal(Object.hasOwn(receipt.payload as object, "pendingCi"), false, "failing CI must not renew pendingCi");
        h.head.sha = "ci-fix";
        h.contentTree.oid = h.full("ci-fix-tree");
        h.runActionTurn();
        observe("passing");
        const second = await claimNow();
        assert.equal(second.claimed, true);
        assert.equal(second.state, "started");
        assert.notEqual(second.runId, runId);
        await waitFor(() => h.store.latestSubmission(second.runId)?.status === "waiting_for_evidence_readiness",
          "failing CI repair must require fresh evidence");
        return;
      }

      const pendingClaim = await claimNow();
      assert.deepEqual(pendingClaim, { claimed: true, runId, submissionId: null, state: "already_claimed" });
      const pendingReceipt = h.store.listEvents(runId).filter(e => e.kind === "workflow_completion_claimed").at(-1)!;
      assert.equal(Object.hasOwn(pendingReceipt.payload as object, "pendingCi"), true);

      if (scenario === "changed checkout") h.contentTree.oid = h.full("edited");
      if (scenario === "same-tree head race") {
        h.captureHead.sha = h.head.sha;
        h.head.sha = "published-other";
      }
      h.runActionTurn();
      observe("passing");
      const passingClaim = await claimNow();
      if (scenario === "unchanged") {
        assert.deepEqual(passingClaim, { claimed: true, runId, submissionId: null, state: "already_claimed" });
        assert.equal(h.store.latestRunForBinding(bindingId)?.id, runId);
        assert.deepEqual(h.store.listSubmissions(runId).map(s => s.id), submissions);
        return;
      }
      assert.equal(passingClaim.claimed, true);
      assert.equal(passingClaim.state, "started");
      assert.notEqual(passingClaim.runId, runId, `${scenario} must start a fresh review`);
      await waitFor(() => h.store.latestSubmission(passingClaim.runId)?.status === "waiting_for_evidence_readiness",
        `${scenario} must require fresh evidence`);
    } finally {
      await h.stop();
    }
  });
}

test("recoverMergedDuplicate fallback boundaries: CI-window bounds, merge-offset bounds, invalid CI histories, and late decision", async t => {
  const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { enabled, mode, repoAllowlist } = getInspectorConfig();
  setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: ["/repo"] });
  t.after(() => setInspectorConfig({ enabled, mode, repoAllowlist }));

  const { mergedCiWitness } = await import("../src/server/inspector/github.ts");
  const { reobserveInspectorPr } = await import("../src/server/inspector/worker.ts");
  const number = 2070;
  const githubRecordPath = join(home, "recover-duplicate-boundaries-pr.json");
  const fakeGh = join(home, "recover-duplicate-boundaries-gh");
  const previousGh = process.env.MISSION_GH_BIN;
  writeFileSync(fakeGh, `#!${process.execPath}
if (!process.argv.includes("graphql") || !process.argv.includes("number=${number}")) process.exit(2);
const pullRequest = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(githubRecordPath)}, "utf8"));
process.stdout.write(JSON.stringify({ data: { repository: { pullRequest } } }));
`);
  chmodSync(fakeGh, 0o755);
  process.env.MISSION_GH_BIN = fakeGh;
  t.after(() => {
    if (previousGh === undefined) delete process.env.MISSION_GH_BIN;
    else process.env.MISSION_GH_BIN = previousGh;
  });

  let afterProbe: (() => void) | undefined;
  const h: Harness = await harness("recover-duplicate-boundaries", {
    pullRequest: true,
    inspector: true,
    probeEvidence: true,
    afterEvidenceProbe: () => afterProbe?.(),
    reobservePullRequest: prKey => reobserveInspectorPr(h.registry, prKey),
    trackCiFailures: () => true,
    evidenceReadinessPolicy: "off",
  });
  try {
    const taskId = `task-${h.sessionId}`;
    h.registry.upsertTask(mkTask({
      id: taskId,
      kind: "bugfix",
      status: "running",
      sessionId: h.sessionId,
      branch: "feature",
      worktreePath: "/repo",
      dispatchedAt: Date.now(),
      workflowId: h.store.getWorkflowVersionById(h.versionId)!.workflowId,
    }));
    h.registry.bindTaskToWorkEpisode(taskId, h.sessionId);

    h.head.sha = "published";
    const head = h.full(h.head.sha);
    h.commitTrees.set(head, h.contentTree.oid);

    const runId = await runToAction(h, true, "intent:1:1");
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no publication");
    const publication = h.store.listDeliveries(runId).find(d => d.state === "delivered")!;
    h.reportPrompt(publication.payload);
    h.runActionTurn();

    const key = `owner/repo#${number}`;
    const url = `https://github.com/owner/repo/pull/${number}`;
    const observe = (checks: "pending" | "passing", merged = false) => {
      const episode = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
      h.registry.reconcilePrs(new Map([[h.sessionId, {
        url,
        number,
        state: merged ? "merged" : "open",
        branch: "feature",
        checks,
        episodeId: episode.episodeId,
        agentSessionId: episode.agentSessionId,
        createdAt: episode.startedAt,
        mergedAt: merged ? Date.now() : null,
        headSha: head,
        worktreeHeadSha: head,
      }]]), new Set());
    };
    observe("pending");
    h.adoptPr({ key, url, number });
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.listEvents(runId).some(e => e.kind === "inspector_gate_entered"), "no gate");
    await observeCleanInspectorReview(h, number, head, Date.now());
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "initial run did not complete");

    const { client, cfg } = configurePublicationForeman(t, h);
    await h.restartDaemon();

    // Bypass the completed-PR latch and auto-supersede so this test exercises the legacy
    // recoverMergedDuplicate fallback path end to end.
    const disableLatch = t.mock.method(WorkflowStore.prototype, "completedPullRequestRun", () => null);
    const disableSupersede = t.mock.method(WorkflowStore.prototype, "completedPullRequestSupersededBy", () => null);
    const disableWorkerLatch = t.mock.method(client, "workflowRuns", async () => []);
    try {
      // Turn 1 (pending CI): renews the publication handoff on Run 1.
      const ciStarted = Date.now() - 100;
      h.runActionTurn();
      observe("pending");
      {
        const heldAt = performance.now();
        const clock = t.mock.method(performance, "now", () => heldAt);
        try {
          const s = h.registry.getSession(h.sessionId)!;
          assert.equal(await processPromptedWrapup(client, cfg, s, [s], h.registry.getQueue(h.sessionId), new Set()), true);
        } finally {
          clock.mock.restore();
        }
      }
      const handoff = h.store.listEvents(runId).findLast(event => event.kind === "workflow_completion_claimed");
      assert.ok(handoff);

      // Turn 2 (passing CI, reproducing legacy missed publication lookup): starts a duplicate run.
      await new Promise<void>(resolve => setTimeout(resolve, 10));
      h.runActionTurn();
      observe("passing");
      {
        const missing = t.mock.method(WorkflowStore.prototype, "acceptedPublication", () => null);
        try {
          const s = h.registry.getSession(h.sessionId)!;
          assert.equal(await processPromptedWrapup(client, cfg, s, [s], h.registry.getQueue(h.sessionId), new Set()), true);
        } finally {
          missing.mock.restore();
        }
      }

      const bindingId = h.store.getRun(runId)!.bindingId;
      const latest = h.store.latestRunForBinding(bindingId)!;
      assert.notEqual(latest.id, runId, "duplicate run started");
      assert.ok(handoff.timestamp < latest.startedAt);
      await waitFor(() => h.store.listDeliveries(latest.id).some(d => d.kind === "session_action" && d.state === "delivered"), "duplicate PR action");
      const dupPacket = h.store.listDeliveries(latest.id).find(d => d.kind === "session_action")!;
      h.reportPrompt(dupPacket.payload);
      h.runActionTurn();

      const { updateInspectorPr } = await import("../src/server/db.ts");
      const mergeTime = Date.now();
      observe("passing", true);
      updateInspectorPr(key, { state: "closed", observedState: "MERGED", observedAt: mergeTime, mergedAt: mergeTime }, mergeTime);
      h.registry.inspectionUpdated(key, head, "MERGED", mergeTime);
      h.runActionTurn();
      await h.manager.sweepSessionActions(SETTLED());
      await waitFor(() => h.store.getRun(latest.id)?.currentPhase === "inspector_pr_closed", "duplicate held after merge");

      const tasks = new TaskManager(h.registry, {
        mergedPublicationCoversCheckout: async () => true,
      });
      t.after(() => tasks.stop());
      h.reportIdle();
      assert.equal(h.registry.getTask(taskId)?.status, "running");

      const recheck = async (requestId: string) => {
        assert.equal(h.manager.recheckInspector(latest.id, requestId).ok, true);
        await h.settle();
      };
      const baseCheck = {
        __typename: "CheckRun",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        startedAt: new Date(ciStarted).toISOString(),
        completedAt: new Date(latest.startedAt - 1).toISOString(),
      };
      const makeRecord = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
        state: "MERGED",
        headRefName: "feature",
        headRefOid: head,
        mergedAt: new Date(latest.startedAt + 1000).toISOString(),
        isDraft: false,
        reviewDecision: "APPROVED",
        reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        commits: {
          nodes: [{
            commit: {
              oid: head,
              statusCheckRollup: {
                state: "SUCCESS",
                contexts: { pageInfo: { hasNextPage: false }, nodes: [baseCheck] },
              },
            },
          }],
        },
        ...overrides,
      });
      const ciHistory = (nodes: Array<Record<string, unknown>>, rollupState = "SUCCESS", hasNextPage = false, commitOid = head): Record<string, unknown> =>
        makeRecord({
          commits: {
            nodes: [{
              commit: {
                oid: commitOid,
                statusCheckRollup: {
                  state: rollupState,
                  contexts: { pageInfo: { hasNextPage }, nodes },
                },
              },
            }],
          },
        });
      const assertHeld = (label: string) => {
        const held = h.store.getRun(latest.id);
        assert.equal(held?.status, "blocked", `${label}: stays blocked`);
        assert.equal(held?.currentPhase, "inspector_pr_closed", `${label}: stays inspector_pr_closed`);
        assert.equal(h.registry.getTask(taskId)?.status, "running", `${label}: task stays running`);
        assert.equal(h.store.listEvents(latest.id).some(e => e.kind === "duplicate_publication_recovered"), false);
      };

      await t.test("holds when green CI belongs to another commit", async () => {
        writeFileSync(githubRecordPath, JSON.stringify(ciHistory([baseCheck], "SUCCESS", false, h.full("other-commit"))));
        await recheck("wrong-commit");
        assertHeld("wrong commit");
      });

      await t.test("holds with FAILURE rollup, paginated/NEUTRAL/SKIPPED/IN_PROGRESS/neutral-after-success CI histories", async () => {
        const earlier = { ...baseCheck, completedAt: new Date(latest.startedAt - 2).toISOString() };
        const cases: Array<[string, Record<string, unknown>]> = [
          ["failure-rollup", ciHistory([baseCheck], "FAILURE")],
          ["paginated", ciHistory([baseCheck], "SUCCESS", true)],
          ["neutral", ciHistory([{ ...baseCheck, conclusion: "NEUTRAL" }])],
          ["skipped", ciHistory([{ ...baseCheck, conclusion: "SKIPPED" }])],
          ["in-progress", ciHistory([{ ...earlier, status: "IN_PROGRESS" }, baseCheck])],
          ["neutral-after-success", ciHistory([earlier, { ...baseCheck, conclusion: "NEUTRAL" }])],
        ];
        for (const [label, record] of cases) {
          writeFileSync(githubRecordPath, JSON.stringify(record));
          await recheck(`invalid-ci-${label}`);
          assertHeld(label);
        }
      });

      await t.test("holds when successful CI starts 1 ms after handoff or finishes 1 ms after duplicate claim", async () => {
        for (const [label, timing] of [
          ["starts-after-handoff", { startedAt: new Date(handoff.timestamp + 1).toISOString() }],
          ["finishes-after-claim", { completedAt: new Date(latest.startedAt + 1).toISOString() }],
        ] as const) {
          const history = ciHistory([{ ...baseCheck, ...timing }]);
          assert.ok(mergedCiWitness(history), "GitHub supplied a valid green witness");
          writeFileSync(githubRecordPath, JSON.stringify(history));
          await recheck(label);
          assertHeld(label);
        }
      });

      await t.test("holds when a late human decision lands in the transcript during the recovery probe", async () => {
        const transcriptPath = join(home, "late-recovery-decision.jsonl");
        writeFileSync(transcriptPath, "");
        h.reportIdle(transcriptPath);
        writeFileSync(githubRecordPath, JSON.stringify(makeRecord()));
        let appended = false;
        afterProbe = () => {
          afterProbe = undefined;
          appendFileSync(transcriptPath, JSON.stringify({
            type: "user",
            uuid: "late-human-instruction",
            timestamp: new Date().toISOString(),
            message: { role: "user", content: "Wait for my audit before closing." },
          }) + "\n");
          appended = true;
        };
        await recheck("late-human-decision");
        assert.equal(appended, true, "transcript changed while the recovery probe was outstanding");
        assertHeld("late human decision");
        // Restore clean transcript before testing the merge-offset and inclusive CI boundaries.
        writeFileSync(transcriptPath, "");
        h.reportIdle(transcriptPath);
      });

      await t.test("enforces merge-offset boundaries (-1 ms, 0 ms held; +1 ms at inclusive CI bounds recovers and settles)", async () => {
        const inclusiveCheck = {
          ...baseCheck,
          startedAt: new Date(handoff.timestamp).toISOString(),
          completedAt: new Date(latest.startedAt).toISOString(),
        };
        const recoveryEvents = () => h.store.listEvents(latest.id).filter(e => e.kind === "duplicate_publication_recovered");
        for (const [offset, timing] of [[-1, "1 ms before"], [0, "at"], [1, "1 ms after"]] as const) {
          const mergedAt = latest.startedAt + offset;
          const check: Record<string, unknown> = offset <= 0
            ? { ...baseCheck, startedAt: new Date(handoff.timestamp).toISOString(), completedAt: new Date(latest.startedAt - 2).toISOString() }
            : inclusiveCheck;
          const history: Record<string, unknown> = { ...ciHistory([check]), mergedAt: new Date(mergedAt).toISOString() };
          assert.equal(mergedCiWitness(history)?.mergedAt, mergedAt, `valid witness ${timing} duplicate claim`);
          writeFileSync(githubRecordPath, JSON.stringify(history));
          await recheck(`merge-offset-${offset}`);
          if (offset <= 0) {
            assertHeld(`merge ${timing} duplicate claim`);
          } else {
            assert.equal(h.store.getRun(latest.id)?.status, "completed");
            const events = recoveryEvents();
            assert.equal(events.length, 1);
            assert.partialDeepStrictEqual(events[0]!.payload, {
              acceptedRunId: runId,
              handoffAt: handoff.timestamp,
              startedAt: handoff.timestamp,
              finishedAt: latest.startedAt,
              mergedAt,
            });
            await waitFor(() => h.registry.getTask(taskId)?.status === "done", "recovered merged task did not settle");
          }
        }
      });
    } finally {
      disableWorkerLatch.mock.restore();
      disableSupersede.mock.restore();
      disableLatch.mock.restore();
    }
  } finally {
    await h.stop();
  }
});
