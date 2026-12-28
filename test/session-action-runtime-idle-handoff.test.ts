// Foreman's final idle handoff after a publication or an Inspector-only repair, and publication CI across restart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolvedSessionIntent } from "../src/shared/goal.ts";
import { promptedCompletionClaim } from "../src/server/foreman/workflow-claim.ts";
import { forgetInjections, recordInjection } from "../src/server/injections.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import {
  home,
  processPromptedWrapup,
  sessionMessages,
  LocalArtifactChangedError,
  WorkflowInspectorGateStateSchema,
  WorkflowStore,
  FULL_COMMIT,
  SETTLED,
  discovered,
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
        next === "human instruction" || next === "checkout revision unavailable" ? [] : ["/repo"],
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

const ciScenarios = ["unchanged", "changed checkout", "new intent", "failing CI", "stale pending poll", "independent cycle",
  "legacy recovery", "legacy human decision", "legacy message id collision", "same-tree head race", "legacy late decision",
  "legacy accepted PR action without CI consent", "pending then green without accepted CI consent",
  "skipped poll before first handoff", "legacy recovery with an accepted check budget epoch",
  "legacy recovery with a gap in claim generations", "legacy recovery with overridden duplicate evidence readiness",
  "legacy recovery after explicit Run again", "legacy recovery with a disabled node on the accepted review",
  "legacy recovery after an accepted full repair round", "legacy recovery with task reassignment during the probe",
  "pending first observed during the checkout probe", "same tree on a different commit before the first CI handoff",
  "legacy recovery at both inclusive CI boundaries", "legacy recovery at the duplicate claim and merge boundary"] as const;
for (const [index, scenario] of ciScenarios.entries()) {
  test(`Foreman publication CI across restart: ${scenario}`, async t => {
    const legacy = scenario.startsWith("legacy");
    const acceptedBudgetEpoch = scenario === "legacy recovery with an accepted check budget epoch";
    const acceptedDisabledNode = scenario === "legacy recovery with a disabled node on the accepted review";
    const acceptedRepairRound = scenario === "legacy recovery after an accepted full repair round";
    const claimGap = scenario === "legacy recovery with a gap in claim generations";
    const overrideDuplicateReadiness = scenario === "legacy recovery with overridden duplicate evidence readiness";
    const pendingWithoutConsent = scenario === "pending then green without accepted CI consent";
    const skippedBeforeHandoff = scenario === "skipped poll before first handoff";
    const pendingCannotRenew = pendingWithoutConsent || skippedBeforeHandoff;
    const noPriorConsent = scenario === "legacy accepted PR action without CI consent" || pendingWithoutConsent;
    let trackCi = !noPriorConsent;
    const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
    const { enabled, mode, repoAllowlist } = getInspectorConfig();
    setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: ["/repo"] });
    t.after(() => setInspectorConfig({ enabled, mode, repoAllowlist }));
    const { mergedCiWitness } = await import("../src/server/inspector/github.ts");
    const { reobserveInspectorPr } = await import("../src/server/inspector/worker.ts");
    const number = 1970 + index;
    const githubRecordPath = join(home, "publication-ci-record.json");
    const fakeGh = join(home, "publication-ci-gh");
    if (legacy) {
      const previous = process.env.MISSION_GH_BIN;
      writeFileSync(fakeGh, `#!${process.execPath}
if (!process.argv.includes("graphql") || !process.argv.includes("number=${number}")) process.exit(2);
const pullRequest = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(githubRecordPath)}, "utf8"));
process.stdout.write(JSON.stringify({ data: { repository: { pullRequest } } }));
`);
      chmodSync(fakeGh, 0o755);
      process.env.MISSION_GH_BIN = fakeGh;
      t.after(() => {
        if (previous === undefined) delete process.env.MISSION_GH_BIN;
        else process.env.MISSION_GH_BIN = previous;
      });
    }
    const { humanTranscriptDecisions, readWorkflowIntentSnapshot } = await import("../src/server/workflows/context.ts");
    const { toMessage } = await import("../src/server/harness/claude/transcript.ts");
    const { freezeWorkflowRunIntent } = await import("../src/server/workflows/intent-fingerprint.ts");
    let afterProbe: (() => void) | undefined;
    let historicalMessage: { id: string; text: string } | null = null;
    let replayLegacyCapture = false;
    const h: Harness = await harness(`ci-publication-${scenario.replaceAll(" ", "-")}`, { pullRequest: true, inspector: true,
      clientMessageIds: legacy,
      resumptionPolicy: acceptedRepairRound ? "auto" : "manual",
      afterEvidenceProbe: () => afterProbe?.(),
      onInject: (text, id) => {
        if (legacy && !noPriorConsent && !historicalMessage) {
          assert.ok(id);
          historicalMessage = { id, text };
        }
      },
      // The old capture included its own delivered PR packet as a human decision. A human
      // repeating the exact text has a different message id and must retain the closed hold.
      readIntentSnapshot: (...args) => {
        const intent = readWorkflowIntentSnapshot(...args);
        if (!replayLegacyCapture || !intent || !historicalMessage) return intent;
        const message = toMessage({ type: "user", uuid: scenario === "legacy human decision" ? "operator-message" : historicalMessage.id,
          message: { role: "user", content: scenario === "legacy message id collision" ? "Also update the export format." : historicalMessage.text } });
        assert.ok(message);
        return freezeWorkflowRunIntent({ ...intent, decisions: [...intent.decisions, ...humanTranscriptDecisions([message])] });
      },
      reobservePullRequest: prKey => reobserveInspectorPr(h.registry, prKey),
      probeEvidence: true, trackCiFailures: () => trackCi, evidenceReadinessPolicy: legacy && !overrideDuplicateReadiness ? "off" : "criterion_mapped_v1" });
    try {
      const taskId = `task-${h.sessionId}`;
      if (legacy && !noPriorConsent) {
        // Before the packet formatter changed, the daemon persisted and sent three newlines
        // between these contracts. Replay those bytes through delivery and Claude's reader.
        const prepare = h.store.prepareDelivery.bind(h.store);
        t.mock.method(h.store, "prepareDelivery", (input: Parameters<typeof prepare>[0], now?: number) => {
          if (input.kind !== "session_action") return prepare(input, now);
          const payload = input.payload.replace("\n\n## Pull request creation policy", "\n\n\n## Pull request creation policy");
          assert.notEqual(payload, input.payload);
          return prepare({ ...input, payload, payloadSha256: createHash("sha256").update(payload).digest("hex") }, now);
        });
      }
      h.registry.upsertTask(mkTask({ id: taskId, kind: "bugfix", status: "running", sessionId: h.sessionId, branch: "feature",
        worktreePath: "/repo", dispatchedAt: Date.now(), workflowId: h.store.getWorkflowVersionById(h.versionId)!.workflowId }));
      h.registry.bindTaskToWorkEpisode(taskId, h.sessionId);
      const runId = await runToAction(h, true, "intent:1:1");
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no publication");
      const publication = h.store.listDeliveries(runId).find(d => d.state === "delivered")!;
      assert.equal(publication.payload.includes("## Workflow pull request CI follow-through"), trackCi);
      trackCi = true; // Later packets cannot grant CI consent to this earlier delivery.
      h.reportPrompt(publication.payload);
      h.head.sha = "published";
      if (acceptedRepairRound) h.contentTree.oid = h.full("unreviewed-publication");
      h.runActionTurn();
      const url = `https://github.com/owner/repo/pull/${number}`;
      const observe = (checks: "pending" | "passing" | "failing" | null, merged = false) => {
        const episode = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
        h.registry.reconcilePrs(new Map([[h.sessionId, {
          url, number, state: merged ? "merged" : "open", branch: "feature", checks,
          episodeId: episode.episodeId, agentSessionId: episode.agentSessionId, createdAt: episode.startedAt,
          mergedAt: merged ? Date.now() : null, headSha: h.full(h.head.sha), worktreeHeadSha: h.full(h.head.sha),
        }]]), new Set());
      };
      h.adoptPr({ key: `owner/repo#${number}`, url, number });
      await h.manager.sweepSessionActions(SETTLED());
      await waitFor(() => h.store.listEvents(runId).some(e => e.kind === "inspector_gate_entered"), "no gate");
      if (acceptedBudgetEpoch) h.store.setRunCheckBudgetEpoch(runId, 1);
      if (acceptedDisabledNode) {
        // Toggle after the Persona passed, so its verdict still qualifies independently.
        assert.ok(h.manager.setNodesDisabled(runId, {
          requestId: "disable-accepted-reviewer", nodeIds: ["upstream"], disabled: true,
        }).ok);
      }
      await observeCleanInspectorReview(h, number, h.full(h.head.sha), Date.now());
      if (acceptedRepairRound) {
        await waitFor(() => h.store.getRun(runId)?.currentPhase === "inspector_reviewed_tree_changed",
          "the first publication should require a fresh full review");
        h.head.sha = "repaired";
        h.contentTree.oid = h.full("repaired-tree");
        h.adopted[0]!.observedHeadOid = h.full(h.head.sha);
        observe(null);
        historicalMessage = null; // The next delivered PR packet belongs to the repaired publication.
        h.runActionTurn();
        await h.manager.sweepResumptions(SETTLED());
        const repair = h.store.latestSubmission(runId)!;
        assert.equal(repair.round, 2);
        assert.equal(repair.mode, "full_workflow");
        assert.equal(repair.triggerSource, "session");
        const repairPacket = () => h.store.listDeliveries(runId).find(d =>
          d.submissionId === repair.id && d.kind === "session_action" && d.state === "delivered");
        await waitFor(() => !!repairPacket(), "the repair round did not publish");
        h.reportPrompt(repairPacket()!.payload);
        h.runActionTurn();
        await h.manager.sweepSessionActions(SETTLED());
        await waitFor(() => h.store.listEvents(runId).filter(e => e.kind === "inspector_gate_entered").length === 2,
          "the repaired publication did not reach Inspector");
        await observeCleanInspectorReview(h, number, h.full(h.head.sha), Date.now());
      }
      await waitFor(() => h.store.getRun(runId)?.status === "completed", "no clean review");
      const submissions = h.store.listSubmissions(runId).map(s => s.id);
      const { client, cfg, claims } = configurePublicationForeman(t, h);
      const turns = legacy || pendingCannotRenew ? ["pending", "passing"] as const : ["pending", "pending", "passing"] as const;
      const ciStarted = Date.now();
      for (const checks of turns) {
        const stale = scenario === "stale pending poll" && claims.length === 1;
        if (!stale) await h.restartDaemon();
        if (claimGap && checks === "passing") h.runActionTurn(); // This generation settles without a Foreman claim.
        h.runActionTurn();
        const observedChecks = legacy && checks === "pending" ? null
          : checks === "passing" && scenario === "failing CI" ? "failing" : checks;
        if (checks === "passing" && scenario === "changed checkout") h.contentTree.oid = h.full("another-tree");
        if (checks === "passing" && scenario === "same-tree head race") {
          afterProbe = () => { h.head.sha = "other-commit-with-identical-tree"; afterProbe = undefined; };
        }
        const pendingDuringProbe = scenario === "pending first observed during the checkout probe" && claims.length === 0;
        if (pendingDuringProbe) {
          observe(null);
          afterProbe = () => { afterProbe = undefined; observe("pending"); };
        } else if (!stale) observe(observedChecks);
        if (skippedBeforeHandoff && checks === "pending") {
          assert.equal(h.registry.prObservationFor(h.sessionId)?.checks, "pending");
          h.registry.reconcilePrs(new Map(), new Set([h.sessionId]));
        }
        const changedBeforeFirstHandoff = scenario === "same tree on a different commit before the first CI handoff";
        if (changedBeforeFirstHandoff) {
          // The pending poll still names the accepted head. Keep the content probe's
          // abbreviated capture unchanged so only the full checkout OID distinguishes it.
          assert.equal(claims.length, 0);
          assert.equal(h.registry.prObservationFor(h.sessionId)?.headSha, h.full(h.head.sha));
          h.captureHead.sha = h.head.sha;
          h.head.sha += "-other";
          assert.notEqual(h.full(h.head.sha), h.registry.prObservationFor(h.sessionId)?.headSha);
        }
        const ciFinished = Date.now();
        if (checks === "passing" && scenario === "new intent") {
          const objective = "Document the new API before publication.";
          seedGoal(h.registry, h.sessionId, { objective, text: objective, prompt: objective, focus: objective,
            relationship: "amend", rationale: "Additional requirement", objectiveVersion: 2, promptRevision: 2,
            resolvedPromptRevision: 2, pendingPrompts: [], source: "heuristic" }, Date.now());
        }
        const session = h.registry.getSession(h.sessionId)!;
        assert.equal(session.prChecks, pendingDuringProbe ? null : observedChecks);
        if (scenario === "legacy recovery" && checks === "passing") {
          const acceptedAt = h.store.getRun(runId)!.completedAt!;
          const swept = h.store.runRetention({
            mode: "age-only", completedRunsBefore: acceptedAt, rawEvidenceBefore: acceptedAt,
            maxCompletedRuns: 1000, now: Date.now(),
          });
          assert.ok(!swept.compactedRunIds.includes(runId), "keep accepted evidence before the duplicate exists");
          assert.ok(!swept.deletedRunIds.includes(runId), "keep the consumed handoff until the next claim");
        }
        const evaluate = () => processPromptedWrapup(client, cfg, session, [session], h.registry.getQueue(h.sessionId), new Set());
        replayLegacyCapture = legacy && checks === "passing";
        if (checks === "passing" && scenario === "legacy recovery after explicit Run again") {
          const again = h.manager.enqueueSubmit(h.store.getRun(runId)!.bindingId, { requestId: "operator-run-again" });
          assert.ok(again.ok);
          assert.notEqual(again.value.run.id, runId);
          assert.equal(again.value.run.triggerSource, "manual");
        } else {
          // The claim's checkout comparison has a 500 ms synchronous wall-clock budget, and a
          // stall past it correctly earns a fresh review. A loaded full run stalled this process
          // that long and turned the pending turn into a new run. Hold the clock so the
          // scenario, not the machine's load, decides. The budget's own tests are in
          // session-action-runtime-readback.test.ts.
          const heldAt = performance.now();
          const clock = t.mock.method(performance, "now", () => heldAt);
          // Reproduce the old daemon's missing publication lookup only for the duplicate
          // claim. The original run and its proof must remain intact for Check again.
          const missing = replayLegacyCapture ? t.mock.method(WorkflowStore.prototype, "acceptedPublication", () => null) : null;
          try {
            const evaluations = checks === "passing" && scenario === "unchanged"
              ? await Promise.all([evaluate(), evaluate()]) : [await evaluate()];
            assert.ok(evaluations.some(Boolean), `Foreman evaluated the ${checks} turn`);
          } finally {
            missing?.mock.restore();
            clock.mock.restore();
          }
        }
        if (checks === "passing" && scenario === "new intent") {
          assert.equal(h.registry.getQueue(h.sessionId)?.promptedDecision?.outcome, "held");
          assert.equal(claims.at(-1)?.expectedIntent.promptRevision, 1, "excluded evidence could not authorize a new claim");
          return;
        }
        if (changedBeforeFirstHandoff) {
          const latest = h.store.latestRunForBinding(h.store.getRun(runId)!.bindingId)!;
          assert.notEqual(latest.id, runId, "a different commit must start a fresh review on the first pending turn");
          assert.ok(h.store.publicationHandoffTree(runId, claims[0]!.expectedWorkCycle.generation), "the accepted handoff was spent");
          await waitFor(() => h.store.latestSubmission(latest.id)?.status === "waiting_for_evidence_readiness", "new review needs evidence");
          return;
        }
        if (observedChecks === "pending") {
          const receipt = h.store.listEvents(runId).filter(e => e.kind === "workflow_completion_claimed").at(-1)!;
          assert.equal(Object.hasOwn(receipt.payload as object, "pendingCi"), !stale && !pendingCannotRenew);
        }
        const latest = h.store.latestRunForBinding(h.store.getRun(runId)!.bindingId)!;
        if (checks === "passing" && (scenario === "changed checkout" || scenario === "same-tree head race")) {
          assert.notEqual(latest.id, runId);
          await waitFor(() => h.store.latestSubmission(latest.id)?.status === "waiting_for_evidence_readiness", "new review needs evidence");
          return;
        }
        if (legacy && checks === "passing") {
          assert.notEqual(latest.id, runId, "the second review must be distinct from the accepted publication");
          const acceptedAt = h.store.getRun(runId)!.completedAt!;
          const sweepAccepted = (rawEvidenceBefore: number) => h.store.runRetention({
            mode: "age-only", completedRunsBefore: acceptedAt, rawEvidenceBefore,
            maxCompletedRuns: 1000, now: Date.now(),
          });
          if (scenario === "legacy recovery") {
            assert.ok(!sweepAccepted(0).deletedRunIds.includes(runId), "the duplicate can still need the accepted review");
          }
          if (claimGap) {
            assert.equal(claims.length, 2);
            assert.equal(claims[1]!.expectedWorkCycle.generation, claims[0]!.expectedWorkCycle.generation + 2);
          }
          if (overrideDuplicateReadiness) {
            await waitFor(() => h.store.latestSubmission(latest.id)?.status === "waiting_for_evidence_readiness", "no duplicate preflight hold");
            const root = h.store.latestSubmission(latest.id)!;
            assert.equal(h.manager.overrideEvidenceReadiness(latest.id, root.id, "continue-duplicate-review",
              "Continue this review with the recorded evidence gap.", true).ok, true);
            assert.equal(h.store.getSubmission(root.id)?.readiness?.status, "overridden");
          }
          await waitFor(() => h.store.listDeliveries(latest.id).some(d => d.kind === "session_action" && d.state === "delivered"), "duplicate PR action");
          const packet = h.store.listDeliveries(latest.id).find(d => d.kind === "session_action")!;
          h.reportPrompt(packet.payload);
          h.runActionTurn();
          observe("passing", true);
          const { updateInspectorPr } = await import("../src/server/db.ts");
          const key = `owner/repo#${number}`;
          const now = Date.now();
          updateInspectorPr(key, { state: "closed", observedState: "MERGED", observedAt: now, mergedAt: now }, now);
          h.registry.inspectionUpdated(key, h.full(h.head.sha), "MERGED", now);
          h.runActionTurn();
          await h.manager.sweepSessionActions(SETTLED());
          await waitFor(() => h.store.getRun(latest.id)?.currentPhase === "inspector_pr_closed", "duplicate held after merge");
          if (scenario === "legacy recovery") {
            const sweep = sweepAccepted(acceptedAt);
            assert.ok(!sweep.compactedRunIds.includes(runId), "preserve the accepted publication evidence for recovery");
            assert.ok(!sweep.deletedRunIds.includes(runId));
          }
          assert.equal(h.registry.getTask(taskId)?.status, "running");
          await h.restartDaemon();
          h.reportIdle();
          assert.equal(h.registry.getTask(taskId)?.status, "running", "restart preserves the held task");
          const recheck = async (requestId: string) => {
            assert.equal(h.manager.recheckInspector(latest.id, requestId).ok, true);
            await h.settle();
          };
          writeFileSync(githubRecordPath, JSON.stringify({ state: "MERGED", headRefName: "feature", headRefOid: h.full(h.head.sha), isDraft: false }));
          await recheck("missing-ci-history");
          assert.equal(h.store.getRun(latest.id)?.currentPhase, "inspector_pr_closed");
          const head = h.full(h.head.sha);
          const githubRecord = {
            state: "MERGED", headRefName: "feature", headRefOid: head, mergedAt: new Date(now).toISOString(),
            isDraft: false, reviewDecision: "APPROVED", reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
            commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { state: "SUCCESS",
              contexts: { pageInfo: { hasNextPage: false }, nodes: [{ __typename: "CheckRun", status: "COMPLETED",
                conclusion: "SUCCESS", startedAt: new Date(ciStarted).toISOString(), completedAt: new Date(ciFinished).toISOString() }] } } } }] },
          };
          const ci = mergedCiWitness(githubRecord);
          assert.ok(ci);
          writeFileSync(githubRecordPath, JSON.stringify(githubRecord));
          if (scenario === "legacy recovery at the duplicate claim and merge boundary") {
            // CI must already be green for even the earliest merge in this replay.
            const check = githubRecord.commits.nodes[0]!.commit.statusCheckRollup.contexts.nodes[0]!;
            check.completedAt = new Date(latest.startedAt - 1).toISOString();
            const recoveryEvents = () => h.store.listEvents(latest.id).filter(event => event.kind === "duplicate_publication_recovered");
            for (const [offset, timing] of [[-1, "1 ms before"], [0, "at"], [1, "1 ms after"]] as const) {
              await t.test(`Check again with a merge ${timing} the duplicate claim`, async () => {
                const mergedAt = latest.startedAt + offset;
                const history = { ...githubRecord, mergedAt: new Date(mergedAt).toISOString() };
                assert.equal(mergedCiWitness(history)?.mergedAt, mergedAt, "each merge has a valid green CI witness");
                writeFileSync(githubRecordPath, JSON.stringify(history));
                await recheck(`merge-offset-${offset}`);
                const run = h.store.getRun(latest.id);
                if (offset <= 0) {
                  assert.equal(run?.status, "blocked");
                  assert.equal(run.currentPhase, "inspector_pr_closed");
                  assert.equal(h.registry.getTask(taskId)?.status, "running");
                  assert.deepEqual(recoveryEvents(), []);
                  return;
                }
                assert.equal(run?.status, "completed");
                await waitFor(() => h.registry.getTask(taskId)?.status === "done", "recovered merged task did not settle");
                const events = recoveryEvents();
                assert.equal(events.length, 1);
                assert.partialDeepStrictEqual(events[0]!.payload, { acceptedRunId: runId, mergedAt });
              });
            }
            return;
          }
          if (scenario === "legacy recovery at both inclusive CI boundaries") {
            const handoff = h.store.listEvents(runId).findLast(event => event.kind === "workflow_completion_claimed");
            assert.ok(handoff && handoff.timestamp < latest.startedAt);
            const check = githubRecord.commits.nodes[0]!.commit.statusCheckRollup.contexts.nodes[0]!;
            check.startedAt = new Date(handoff.timestamp).toISOString();
            check.completedAt = new Date(latest.startedAt).toISOString();
            writeFileSync(githubRecordPath, JSON.stringify(githubRecord));
            await recheck("inclusive-ci-interval");
            assert.equal(h.store.getRun(latest.id)?.status, "completed");
            const audit = h.store.listEvents(latest.id).find(event => event.kind === "duplicate_publication_recovered");
            assert.partialDeepStrictEqual(audit?.payload, { handoffAt: handoff.timestamp,
              startedAt: handoff.timestamp, finishedAt: latest.startedAt });
            await waitFor(() => h.registry.getTask(taskId)?.status === "done", "recovered merged task did not settle");
            return;
          }
          if (noPriorConsent) {
            assert.ok(packet.payload.includes("## Workflow pull request CI follow-through"));
            assert.equal(latest.intent?.fingerprint, h.store.getRun(runId)?.intent?.fingerprint);
            await recheck("no-ci-contract-on-accepted-publication");
            const held = h.store.getRun(latest.id);
            assert.equal(held?.status, "blocked");
            assert.equal(held.currentPhase, "inspector_pr_closed");
            assert.equal(h.registry.getTask(taskId)?.status, "running");
            return;
          }
          assert.notEqual(latest.intent?.fingerprint, h.store.getRun(runId)?.intent?.fingerprint);
          if (scenario === "legacy recovery with task reassignment during the probe") {
            const newOwner = "replacement-task-session";
            h.registry.applyDiscovery([discovered(h.sessionId), discovered(newOwner)]);
            assert.ok(h.registry.getSession(newOwner));
            const task = h.registry.getTask(taskId)!;
            assert.equal(task.sessionId, h.sessionId);
            const requestId = "task-reassigned-during-probe";
            const heldResults = () => h.store.listEvents(latest.id)
              .filter(e => e.kind === "duplicate_publication_recovery_held").map(e => e.payload);
            afterProbe = () => {
              afterProbe = undefined;
              assert.deepEqual(heldResults(), []);
              h.registry.upsertTask({ ...task, sessionId: newOwner, updatedAt: Date.now() });
            };
            await recheck(requestId);
            assert.deepEqual(heldResults(), [{ prKey: key, requestId }]);
            const reassigned = h.registry.getTask(taskId);
            assert.equal(reassigned?.sessionId, newOwner);
            assert.equal(reassigned.status, "running");
            const held = h.store.getRun(latest.id);
            assert.equal(held?.status, "blocked");
            assert.equal(held.currentPhase, "inspector_pr_closed");
            assert.equal(h.store.listEvents(latest.id).some(e => e.kind === "duplicate_publication_recovered"), false);
            return;
          }
          if (scenario === "legacy late decision") {
            const path = join(home, "late-recovery-instruction.jsonl");
            writeFileSync(path, "");
            h.reportIdle(path);
            const before = h.registry.getGoal(h.sessionId)!;
            let appended = false;
            afterProbe = () => {
              appendFileSync(path, JSON.stringify({ type: "user", uuid: "late-human-instruction",
                timestamp: new Date().toISOString(), message: { role: "user", content: "Wait for my audit before closing." } }) + "\n");
              appended = true;
              afterProbe = undefined;
            };
            await recheck("decision-after-proof-read");
            assert.ok(appended, "the transcript changed while the recovery probe was outstanding");
            const goal = h.registry.getGoal(h.sessionId)!;
            assert.deepEqual([goal.objectiveVersion, goal.promptRevision], [before.objectiveVersion, before.promptRevision]);
            assert.equal(h.store.getRun(latest.id)?.currentPhase, "inspector_pr_closed");
            assert.equal(h.registry.getTask(taskId)?.status, "running");
            return;
          }
          if (scenario !== "legacy recovery") {
            await recheck(scenario);
            const held = h.store.getRun(latest.id);
            assert.equal(held?.status, "blocked");
            assert.equal(held.currentPhase, "inspector_pr_closed");
            assert.equal(h.registry.getTask(taskId)?.status, "running");
            if (scenario === "legacy recovery after explicit Run again") assert.equal(held.triggerSource, "manual");
            if (acceptedBudgetEpoch) {
              assert.equal(h.store.getRun(runId)?.checkBudgetEpochRound, 1);
              assert.equal(held.checkBudgetEpochRound, null);
            }
            if (acceptedDisabledNode) {
              assert.deepEqual(h.store.getRun(runId)?.disabledNodeIds, ["upstream"]);
              assert.deepEqual(held.disabledNodeIds, []);
            }
            return;
          }
          await t.test("recovery proof requires a Foreman trigger even with matching automatic claim receipts", async () => {
            // A real Run again also has a manual submission and lacks a Foreman start receipt.
            // Keep those independent checks satisfied to exercise the run trigger on its own.
            const { duplicatePublicationProof } = await import("../src/server/workflows/duplicate-publication.ts");
            const closed = h.store.getRun(latest.id)!;
            const binding = h.store.getBinding(closed.bindingId)!;
            assert.ok(duplicatePublicationProof(h.store, closed, binding, h.sessionId, key, ci));
            const manual = { ...closed, triggerSource: "manual" as const };
            assert.ok(!duplicatePublicationProof(h.store, manual, binding, h.sessionId, key, ci),
              "a manual trigger cannot reuse an automatic review");
            // Editable intent, phase 3: the proof compares the intent each run reviews now, so an
            // intent applied to the duplicate after it started is read, and a different version is
            // no duplicate of the accepted review.
            const { freezeWorkflowRunIntent } = await import("../src/server/workflows/intent-fingerprint.ts");
            const { openDb } = await import("../src/server/db.ts");
            const source = closed.intent!.intentSource!;
            const { fingerprint: _fingerprint, ...input } = closed.intent!;
            const adopted = h.store.adoptRunIntent(closed.id, {
              intent: freezeWorkflowRunIntent({ ...input, intentSource: { ...source, objectiveVersion: source.objectiveVersion + 1 } }),
              changeId: null, actor: "human", surface: "browser",
            });
            assert.equal(adopted.ok, true);
            const adoptedRun = h.store.getRun(closed.id)!;
            assert.equal(adoptedRun.intent?.intentSource?.objectiveVersion, source.objectiveVersion + 1);
            assert.ok(!duplicatePublicationProof(h.store, adoptedRun, binding, h.sessionId, key, ci),
              "a review of a later intent is not a duplicate of the accepted one");
            openDb().prepare("DELETE FROM workflow_run_intent_adoptions WHERE run_id = ?").run(closed.id);
            assert.ok(duplicatePublicationProof(h.store, h.store.getRun(closed.id)!, binding, h.sessionId, key, ci));
          });
          const thread = { id: "review-thread", isResolved: false, path: "src/card.ts", comments: { nodes: [{
            id: "review-comment", url: url + "#discussion_r1", body: "Please address this finding.",
            updatedAt: new Date(now).toISOString(), author: { __typename: "User", login: "reviewer" },
          }] } };
          for (const [hold, review] of [
            ["changes requested", { reviewDecision: "CHANGES_REQUESTED" }],
            ["an unresolved GitHub thread", { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [thread] } }],
          ] as const) {
            await t.test(`Check again keeps the duplicate blocked with ${hold}`, async () => {
              writeFileSync(githubRecordPath, JSON.stringify({ ...githubRecord, ...review }));
              await recheck(hold);
              const held = h.store.getRun(latest.id);
              assert.equal(held?.status, "blocked");
              assert.equal(held.currentPhase, "inspector_pr_closed");
              assert.equal(h.registry.getTask(taskId)?.status, "running");
            });
          }
          const commit = githubRecord.commits.nodes[0]!.commit;
          await t.test("Check again keeps the duplicate blocked when green CI belongs to another commit", async () => {
            commit.oid = h.full("other-commit");
            assert.notEqual(commit.oid, githubRecord.headRefOid);
            writeFileSync(githubRecordPath, JSON.stringify(githubRecord));
            await recheck("wrong-check-commit");
            const held = h.store.getRun(latest.id);
            assert.equal(held?.status, "blocked");
            assert.equal(held.currentPhase, "inspector_pr_closed");
            assert.equal(h.registry.getTask(taskId)?.status, "running");
          });
          commit.oid = head;
          const rollup = commit.statusCheckRollup;
          await t.test("Check again keeps the duplicate blocked and the merged task running with a FAILURE rollup", async () => {
            rollup.state = "FAILURE";
            writeFileSync(githubRecordPath, JSON.stringify(githubRecord));
            await recheck("failed-rollup");
            const held = h.store.getRun(latest.id);
            assert.equal(held?.status, "blocked");
            assert.equal(held.currentPhase, "inspector_pr_closed");
            assert.equal(h.registry.getTask(taskId)?.status, "running");
          });
          rollup.state = "SUCCESS";
          const contexts = rollup.contexts;
          const finalCheck = contexts.nodes[0]!;
          for (const invalid of ["paginated", "NEUTRAL", "SKIPPED"]) {
            await t.test(`Check again keeps the merged task running with ${invalid} final CI history`, async () => {
              contexts.pageInfo.hasNextPage = invalid === "paginated";
              finalCheck.conclusion = invalid === "paginated" ? "SUCCESS" : invalid;
              writeFileSync(githubRecordPath, JSON.stringify(githubRecord));
              await recheck(invalid);
              assert.equal(h.store.getRun(latest.id)?.currentPhase, "inspector_pr_closed");
              assert.equal(h.registry.getTask(taskId)?.status, "running");
            });
          }
          contexts.pageInfo.hasNextPage = false;
          finalCheck.conclusion = "SUCCESS";
          const missingWait = { ...finalCheck, completedAt: new Date(ciStarted - 1).toISOString(),
            startedAt: new Date(ciStarted - 1000).toISOString() };
          const ciHistory = (...nodes: (typeof finalCheck)[]) => ({ ...githubRecord, commits: { nodes: [{ commit: { oid: head,
            statusCheckRollup: { state: "SUCCESS", contexts: { pageInfo: { hasNextPage: false }, nodes } } } }] } });
          const earlierCheck = { ...finalCheck, completedAt: new Date(ciFinished - 1).toISOString() };
          await t.test("Check again holds the merged duplicate when one check is IN_PROGRESS", async () => {
            // Keep the rollup, conclusions and timestamps eligible to isolate the status of the non-final check.
            const history = ciHistory({ ...earlierCheck, status: "IN_PROGRESS" }, finalCheck);
            writeFileSync(githubRecordPath, JSON.stringify(history));
            await recheck("incomplete-check-run");
            const held = h.store.getRun(latest.id);
            assert.equal(held?.status, "blocked");
            assert.equal(held.currentPhase, "inspector_pr_closed");
            assert.equal(h.registry.getTask(taskId)?.status, "running");
          });
          await t.test("Check again keeps the duplicate blocked when SUCCESS finishes before NEUTRAL", async () => {
            const history = ciHistory(earlierCheck, { ...finalCheck, conclusion: "NEUTRAL" });
            writeFileSync(githubRecordPath, JSON.stringify(history));
            await recheck("neutral-after-success");
            const held = h.store.getRun(latest.id);
            assert.equal(held?.status, "blocked");
            assert.equal(held.currentPhase, "inspector_pr_closed");
            assert.equal(h.registry.getTask(taskId)?.status, "running");
          });
          writeFileSync(githubRecordPath, JSON.stringify(ciHistory(missingWait)));
          await recheck("green-without-overlap");
          assert.equal(h.store.getRun(latest.id)?.currentPhase, "inspector_pr_closed");
          const handoff = h.store.listEvents(runId).findLast(event => event.kind === "workflow_completion_claimed");
          assert.ok(handoff);
          for (const [boundary, timing] of [
            ["starts 1 ms after the handoff", { startedAt: new Date(handoff.timestamp + 1).toISOString() }],
            ["finishes 1 ms after the duplicate claim", { completedAt: new Date(latest.startedAt + 1).toISOString() }],
          ] as const) {
            await t.test(`Check again holds the duplicate when successful CI ${boundary}`, async () => {
              const history = ciHistory({ ...finalCheck, ...timing });
              assert.ok(mergedCiWitness(history), "GitHub supplied a valid green witness for the merged head");
              writeFileSync(githubRecordPath, JSON.stringify(history));
              await recheck(boundary);
              const held = h.store.getRun(latest.id);
              assert.equal(held?.status, "blocked");
              assert.equal(held.currentPhase, "inspector_pr_closed");
              assert.equal(h.registry.getTask(taskId)?.status, "running");
            });
          }
          writeFileSync(githubRecordPath, JSON.stringify(githubRecord));
          const { upsertInspectorComment } = await import("../src/server/db.ts");
          const finding = { id: "post-publication-finding", prKey: key, fingerprint: "open-finding", path: "src/card.ts",
            line: 4, title: "Review required", body: "Resolve this finding", severity: "major" as const,
            round: 1, replies: 0, answeredCommentId: null, createdAt: now, updatedAt: now, githubUrl: url, postedAt: now };
          upsertInspectorComment({ ...finding, status: "open" });
          await recheck("open-inspector-finding");
          assert.equal(h.store.getRun(latest.id)?.currentPhase, "inspector_pr_closed");
          upsertInspectorComment({ ...finding, status: "resolved", replies: 1, updatedAt: Date.now() });
          const tree = h.contentTree.oid;
          h.contentTree.oid = h.full("edited");
          await recheck("changed-checkout");
          assert.equal(h.store.getRun(latest.id)?.currentPhase, "inspector_pr_closed");
          h.contentTree.oid = tree;
          assert.ok(h.registry.reportBlocker(h.sessionId, { kind: "dependency", reason: "Release signoff still pending",
            waitingOn: "Release owner", resumeWhen: "Approved", referenceUrl: null, details: null }).ok);
          await recheck("still-incomplete");
          assert.equal(h.registry.getTask(taskId)?.status, "running");
          assert.equal(h.store.getRun(latest.id)?.currentPhase, "inspector_pr_closed");
          h.registry.clearBlocker(h.sessionId, "operator", "Approved");
          // The latest check now succeeded and is listed first in GitHub's response.
          writeFileSync(githubRecordPath, JSON.stringify(ciHistory(finalCheck, { ...earlierCheck, conclusion: "NEUTRAL" })));
          await t.test("Check again preserves an operator review directive on the merged duplicate", async () => {
            const nodeId = "upstream";
            const feedback = "Review the release checklist before closing this task.";
            assert.ok(h.manager.setPersonaDirective(latest.id, { nodeId, feedback, requestId: "hold-for-review" }).ok);
            await recheck("active-persona-directive");
            const held = h.store.getRun(latest.id);
            assert.equal(held?.status, "blocked");
            assert.equal(held.currentPhase, "inspector_pr_closed");
            assert.equal(h.registry.getTask(taskId)?.status, "running");
            assert.equal(held.personaDirectives?.find(d => d.nodeId === nodeId)?.feedback, feedback);
            assert.ok(h.manager.removePersonaDirective(latest.id, { nodeId, requestId: "release-review-hold" }).ok);
          });
          await t.test("Check again keeps the duplicate blocked when an Inbox-dismissed question is still pending", async () => {
            const { dismissAttentionItems } = await import("../src/server/attention-dismissals.ts");
            const { questionOccurrence, reviewDismissalId } = await import("../src/shared/inbox/index.ts");
            const { reportBucket } = await import("../src/shared/session.ts");
            const reviewId = `dismissed-wrapup-hold-${h.sessionId}`;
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
            assert.equal(
              dismissAttentionItems([{ itemId: reviewDismissalId(reviewId), occurrence: questionOccurrence(asked), basis: 0 }], Date.now()).stored,
              true,
            );
            h.registry.emitAttentionDismissalsChanged();
            assert.equal(h.registry.getSession(h.sessionId)?.openQuestions, 0);
            assert.equal(reportBucket(h.registry.getSession(h.sessionId)!), "idle");
            await recheck("dismissed-pending-question");
            const held = h.store.getRun(latest.id);
            assert.equal(held?.status, "blocked");
            assert.equal(held.currentPhase, "inspector_pr_closed");
            assert.equal(h.registry.getTask(taskId)?.status, "running");
            assert.equal(h.store.listEvents(latest.id).some(e => e.kind === "duplicate_publication_recovered"), false);
            h.registry.upsertReview({ ...asked, status: "answered", response: "Confirmed", resolvedAt: Date.now(), resolvedBy: "human" });
          });
          // A filed plan form the operator snoozed: in neither session count, so the session is
          // idle and not needs-you, but its agent is stopped on an unapproved plan, so the merged
          // duplicate is not recovered (which would complete the task) until the plan is settled.
          // The recovery below, with the plan taken back, is the unheld control.
          const { ReviewManager } = await import("../src/server/reviews.ts");
          const snoozePlan = () => {
            const reviews = new ReviewManager(h.registry);
            const plan = reviews.create(h.sessionId, "plan-decisions", "Release plan", "# Release plan", [
              { id: "q", question: "Ship now?", options: [{ id: "a", label: "Yes" }, { id: "b", label: "Wait" }] },
            ], { waitMode: "message" });
            reviews.snooze(plan.id, 60 * 60_000, { mode: "hold" });
            assert.equal(h.registry.getSession(h.sessionId)?.pendingReviews, 0, "a snoozed plan is not amber");
            assert.equal(h.registry.getSession(h.sessionId)?.snoozedPlanForms, 1);
            return () => { reviews.withdrawQuestion(h.sessionId, plan.id, "The scope changed."); };
          };
          const recovered = () => h.store.listEvents(latest.id).some(e => e.kind === "duplicate_publication_recovered");
          await t.test("Check again keeps the duplicate blocked while the session holds a snoozed plan form", async () => {
            const takeBack = snoozePlan();
            await recheck("snoozed-plan-before-check");
            const held = h.store.getRun(latest.id);
            assert.equal(held?.status, "blocked");
            assert.equal(held.currentPhase, "inspector_pr_closed");
            assert.equal(h.registry.getTask(taskId)?.status, "running");
            assert.equal(recovered(), false);
            takeBack();
            assert.equal(h.registry.getSession(h.sessionId)?.snoozedPlanForms, 0);
          });
          await t.test("Check again keeps the duplicate blocked when a plan form is snoozed during the recovery probe", async () => {
            // The first eligibility read passes on an unheld session; the plan is snoozed while the
            // repository is probed, so only the fresh read inside the recovery can refuse it.
            let takeBack: (() => void) | undefined;
            let snoozedDuringProbe = false;
            afterProbe = () => {
              afterProbe = undefined;
              snoozedDuringProbe = true;
              takeBack = snoozePlan();
            };
            await recheck("snoozed-plan-during-probe");
            assert.ok(snoozedDuringProbe, "the first eligibility read passed and the recovery reached its probe");
            const held = h.store.getRun(latest.id);
            assert.equal(held?.status, "blocked");
            assert.equal(held.currentPhase, "inspector_pr_closed");
            assert.equal(h.registry.getTask(taskId)?.status, "running");
            assert.equal(recovered(), false);
            takeBack!();
            assert.equal(h.registry.getSession(h.sessionId)?.snoozedPlanForms, 0);
          });
          await Promise.all([recheck("recover-a"), recheck("recover-b")]);
          assert.equal(h.store.getRun(latest.id)?.status, "completed");
          assert.equal(h.store.listEvents(latest.id).filter(e => e.kind === "duplicate_publication_recovered").length, 1);
          await waitFor(() => h.registry.getTask(taskId)?.status === "done", "recovered task did not settle");
          if (scenario === "legacy recovery") {
            assert.ok(sweepAccepted(acceptedAt).deletedRunIds.includes(runId), "recovery releases the predecessor");
          }
          return;
        }
        assert.equal(h.store.latestRunForBinding(h.store.getRun(runId)!.bindingId)?.id, runId, `${checks} started another workflow`);
        assert.deepEqual(h.store.listSubmissions(runId).map(s => s.id), submissions);
      }
      assert.equal(new Set(claims.map(claim => claim.expectedWorkCycle.generation)).size, turns.length);
      if (scenario === "independent cycle") {
        h.runActionTurn();
        const session = h.registry.getSession(h.sessionId)!;
        await processPromptedWrapup(client, cfg, session, [session], h.registry.getQueue(h.sessionId), new Set());
        assert.equal(h.store.latestRunForBinding(h.store.getRun(runId)!.bindingId)?.id, runId);
        assert.deepEqual(h.store.listSubmissions(runId).map(s => s.id), submissions);
        assert.equal(h.registry.getQueue(h.sessionId)?.promptedConsumedGeneration, session.workCycle!.generation);
        return;
      }
      observe("passing", true);
      await waitFor(() => h.registry.getTask(taskId)?.status === "done", "the accepted merged task did not settle");
    } finally { await h.stop(); }
  });
}
