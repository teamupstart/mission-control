// Shipping continuations held to the accepted tree, historical publication reuse and proof retry.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkTask } from "./helpers/session-fixture.ts";
import {
  home,
  Registry,
  sessionMessages,
  WorkflowStore,
  getWorkflowPolicy,
  setWorkflowPolicy,
  PersonaVerdictSchema,
  WorkflowContextSnapshotSchema,
  WorkflowInspectorGateStateSchema,
  SETTLED,
  discovered,
  waitFor,
  type HarnessOptions,
  harness,
  runToAction,
  waitingAttempt,
  waitingActionAttemptId,
  observeCleanInspectorReview,
} from "./helpers/session-action-harness.ts";

for (const { parentProof, childProof, changed, number, disableInspector = false, findingsPolicy, autoResumption = false } of [
  { parentProof: "publication", childProof: "publication", changed: false, number: 71 },
  { parentProof: "publication", childProof: "publication", changed: true, number: 72 },
  { parentProof: "legacy", childProof: "publication", changed: false, number: 73 },
  { parentProof: "legacy", childProof: "publication", changed: true, number: 74 },
  { parentProof: "missing", childProof: "publication", changed: false, number: 75 },
  { parentProof: "legacy", childProof: "legacy", changed: false, number: 76 },
  { parentProof: "legacy", childProof: "legacy", changed: true, number: 77 },
  { parentProof: "missing", childProof: "legacy", changed: false, number: 78 },
  { parentProof: "legacy", childProof: "missing", changed: false, number: 79 },
  { parentProof: "publication", childProof: "publication", changed: true, number: 80, disableInspector: true },
  ...(["restart_workflow", "inspector_only"] as const).map((findingsPolicy, i) => ({
    parentProof: "publication", childProof: "publication", changed: true, number: 81 + i, findingsPolicy, disableInspector: false,
    autoResumption: false,
  })),
  { parentProof: "publication", childProof: "publication", changed: true, number: 83, autoResumption: true },
]) {
  test(`Inspector holds a shipping continuation to its parent's accepted tree: parent=${parentProof}, child=${childProof}, changed=${changed}, disabled=${disableInspector}, findings=${findingsPolicy}, auto=${autoResumption}`, async (t) => {
    const { updateInspectorPr, upsertInspectorComment } = await import("../src/server/db.ts");
    const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
    setInspectorConfig({ enabled: true });
    const options: HarnessOptions = {
      pullRequest: true, localReport: parentProof === "publication", inspector: true, maxRepairRounds: 3, probeEvidence: true,
      omitContentTree: parentProof === "missing", inspectorFindingsPolicy: findingsPolicy,
      resumptionPolicy: findingsPolicy || autoResumption ? "auto" : "manual",
    };
    const h = await harness(`publication-inspector-${parentProof}-${childProof}-${changed}-${disableInspector}-${findingsPolicy}-${autoResumption}`, options);
    try {
      const runId = await runToAction(h);
      await waitFor(() => h.store.listDeliveries(runId).some((delivery) => delivery.state === "delivered"), "no PR packet");
      const parent = h.store.listSubmissions(runId)[0]!;
      const parentEvidence = WorkflowContextSnapshotSchema.parse(parent.context).evidence;
      assert.equal(parentEvidence.publication !== undefined, parentProof === "publication");
      assert.equal(parentEvidence.contentTreeOid != null, parentProof !== "missing");
      // Some children were already captured before the upgrade; others get publication proof.
      // Both must honor the immutable parent review, even when the packaging result is clean.
      options.localReport = childProof === "publication";
      options.omitContentTree = childProof === "missing";
      if (changed) h.contentTree.oid = h.full("omitted-required-file");
      h.head.sha = "packaged";
      h.runActionTurn();
      const key = `owner/repo#${number}`;
      const url = `https://github.com/owner/repo/pull/${number}`;
      h.adoptPr({ atHead: h.head.sha, key, url, number });
      await h.manager.sweepSessionActions(SETTLED());
      await waitFor(() => h.store.getRun(runId)?.gateState != null, "the Inspector gate never started");
      let child = h.store.latestSubmission(runId)!;
      assert.equal(child.parentSubmissionId, parent.id);
      const childEvidence = WorkflowContextSnapshotSchema.parse(child.context).evidence;
      assert.equal(childEvidence.publication !== undefined, childProof === "publication");
      assert.equal(childEvidence.contentTreeOid != null, childProof !== "missing");
      const now = Date.now();
      const head = h.full(h.head.sha);
      await observeCleanInspectorReview(h, number, head, now);
      const mustWait = changed || parentProof === "missing" || childProof === "missing";
      await waitFor(() => ["waiting_for_session", "completed"].includes(h.store.getRun(runId)?.status ?? ""),
        "the Inspector gate never decided the publication proof");
      assert.equal(h.store.getRun(runId)?.status, mustWait ? "waiting_for_session" : "completed",
        mustWait ? "shipping escaped the accepted parent proof" : "matching accepted content prevented completion");
      if (mustWait) assert.equal(
        WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState).waitReason,
        changed ? "reviewed_tree_changed" : "working_tree_not_pushed",
      );
      if (changed) {
        const gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
        assert.deepEqual(gate.reviewedContent, {
          submissionId: parent.id,
          headSha: parentEvidence.headSha,
          treeOid: parentEvidence.publication?.treeOid ?? parentEvidence.contentTreeOid,
          publishedTreeOid: h.contentTree.oid,
        });
        h.registry.inspectionUpdated(key, head, "OPEN", now + 1);
        await waitFor(() => WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState)
          .lastObservedAt === now + 1, "a second observation must update the persisted reviewed-tree gate");
        // A persisted hold from an older build is reclassified on the next observation.
        h.store.setRunState(runId, "waiting_for_session", "inspector_working_tree_not_pushed",
          { ...gate, waitReason: "working_tree_not_pushed" }, now);
        // Another observation of the same pushed head cannot spend or bypass review.
        h.registry.inspectionUpdated(key, head, "OPEN", now + 2);
        await waitFor(() => WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState)
          .waitReason === "reviewed_tree_changed", "the historical publication hold must be reclassified");
        assert.equal(h.store.latestSubmission(runId)?.id, child.id);
        assert.equal(h.store.getRun(runId)?.status, "waiting_for_session");
        assert.equal(WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState).waitReason,
          "reviewed_tree_changed");
        if (autoResumption) {
          assert.equal(h.store.listDeliveries(runId).filter((delivery) => delivery.kind === "inspector_feedback").length, 0);
          h.runActionTurn();
          await h.manager.sweepResumptions(SETTLED());
          assert.equal(h.store.latestSubmission(runId)?.id, child.id,
            "an unrelated settled turn must not spend a round on the operator-owned reviewed-tree hold");
          assert.equal(h.store.getRun(runId)?.currentPhase, "inspector_reviewed_tree_changed");
          const withheld = h.store.listEvents(runId).filter((event) => event.kind === "resumption_withheld").at(-1);
          assert.deepEqual(withheld?.payload, {
            submissionId: child.id, round: child.round, reason: "repository_unchanged",
          });
          assert.equal(h.store.listEvents(runId).some((event) => event.kind === "resumption_started"), false);
        }
        if (findingsPolicy) {
          upsertInspectorComment({
            id: `unposted-${number}`, prKey: key, fingerprint: `unposted-${number}`,
            path: "src/edge.ts", line: 15, title: "Unposted finding on the published head",
            body: "This draft has not reached GitHub.", severity: "major",
            round: 7, status: "drafted", replies: 0, answeredCommentId: null, createdAt: now, updatedAt: now,
            githubUrl: null, postedAt: null,
          });
          const deliveriesBeforeDraft = h.injected.length;
          h.registry.inspectionUpdated(key, head, "OPEN", now + 3);
          await h.settle();
          assert.equal(h.store.listDeliveries(runId).filter((d) => d.kind === "inspector_feedback").length, 0,
            "an unposted current-head finding must not prepare a feedback packet across the reviewed-tree hold");
          assert.equal(h.injected.length, deliveriesBeforeDraft, "unposted feedback must not reach the owning session");
          assert.equal(WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState).waitReason,
            "reviewed_tree_changed");
          upsertInspectorComment({
            id: `posted-${number}`, prKey: key, fingerprint: `posted-${number}`,
            path: "src/edge.ts", line: 12, title: "Posted finding on the published head",
            body: "Verify the Go toolchain behavior and reply to this thread.", severity: "major",
            round: 7, status: "open", replies: 0, answeredCommentId: null, createdAt: now, updatedAt: now,
            githubUrl: `${url}#discussion_r1576`, postedAt: now,
          });
          updateInspectorPr(key, { headSha: h.full("older-review") }, now);
          h.registry.inspectionUpdated(key, head, "OPEN", now + 4);
          await waitFor(() => WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState)
            .lastObservedAt === now + 4, "the stale-review observation did not settle");
          assert.equal(h.store.listDeliveries(runId).filter((d) => d.kind === "inspector_feedback").length, 0,
            "a previous head's review must not deliver findings as current");
          updateInspectorPr(key, { headSha: head }, now);
          h.registry.inspectionUpdated(key, head, "OPEN", now + 5);
          await waitFor(() => h.store.listDeliveries(runId).some((d) => d.kind === "inspector_feedback"),
            "the published-tree hold swallowed the current-head finding");
          await waitFor(() => h.store.listDeliveries(runId).some((d) => d.kind === "inspector_feedback" && d.state === "delivered"),
            "the current-head finding never reached the session");
          const packet = h.store.listDeliveries(runId).find((d) => d.kind === "inspector_feedback")!;
          assert.match(packet.payload, /Posted finding on the published head/);
          assert.doesNotMatch(packet.payload, /Unposted finding on the published head/);
          assert.ok(packet.payload.includes(`${url}#discussion_r1576`));
          assert.match(packet.payload, /fresh full workflow review/);
          assert.doesNotMatch(packet.payload, /permits bypassing Personas/);
          assert.ok(h.injected.includes(packet.payload));
          const findingGate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
          assert.deepEqual(findingGate.findingFingerprints, [`posted-${number}`]);
          assert.deepEqual(findingGate.reviewedContent, gate.reviewedContent);
          assert.equal(h.store.getRun(runId)?.status, "waiting_for_session", "publication mismatch forbids Inspector-only bypass");
          assert.ok(packet.deliveredAt !== null);
          assert.ok((h.registry.getSession(h.sessionId)?.lastActivity ?? 0) <= packet.deliveredAt);
          await h.manager.sweepResumptions(SETTLED());
          assert.equal(h.store.latestSubmission(runId)?.id, child.id,
            "idle from before feedback delivery must not start the fresh review before the session acts");
          assert.equal(h.store.listDeliveries(runId).filter((d) => d.kind === "inspector_feedback").length, 1);
          // Resolving by reply on the same head must not complete the old review or send twice.
          upsertInspectorComment({
            id: `posted-${number}`, prKey: key, fingerprint: `posted-${number}`,
            path: "src/edge.ts", line: 12, title: "Posted finding on the published head",
            body: "Verified and withdrawn", severity: "major", round: 7, status: "resolved",
            replies: 1, answeredCommentId: null, createdAt: now, updatedAt: now + 5,
          });
          h.registry.inspectionUpdated(key, head, "OPEN", now + 6);
          // Parked findings do not advance lastObservedAt. Wait for the observation even
          // if it has already finished by the time the harness reaches this barrier.
          await h.settle();
          assert.equal(h.store.getRun(runId)?.status, "waiting_for_session");
          assert.equal(h.store.listDeliveries(runId).filter((d) => d.kind === "inspector_feedback").length, 1);
        }
        // Make reuse eligibility explicit rather than relying on the machine default.
        const previousPolicy = getWorkflowPolicy();
        t.after(() => setWorkflowPolicy(previousPolicy));
        setWorkflowPolicy({ ...previousPolicy, skipPassedJudges: true });
        assert.equal(getWorkflowPolicy().skipPassedJudges, true);
        const earned = h.store.listAttempts(parent.id).find((attempt) => attempt.nodeId === "upstream");
        assert.ok(earned);
        assert.equal(earned.state, "completed");
        assert.notEqual(earned.runner, null, "the earlier pass must come from an executed reviewer");
        assert.equal(PersonaVerdictSchema.parse(earned.verdict).verdict, "pass");
        assert.equal(h.store.priorPassedJudge(runId, "upstream", child.round + 1)?.id, earned.id,
          "the earlier pass must be eligible before the fresh published-head review boundary");
        if (disableInspector) {
          setInspectorConfig({ enabled: false });
          t.after(() => setInspectorConfig({ enabled: true }));
          h.registry.inspectionUpdated(key, head, "OPEN", now + 3);
          await waitFor(() => h.store.getRun(runId)?.currentPhase === "inspector_disabled",
            "disabling Inspector must replace the visible hold reason");
          assert.deepEqual(WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState).reviewedContent,
            gate.reviewedContent, "disabling Inspector must retain the outstanding review obligation");
        }
        if (parentProof === "legacy" && childProof === "publication") {
          // Preview grants retain round_limit, with the review obligation carried in its gate.
          h.store.updateBinding(h.store.getRun(runId)!.bindingId, { deliveryMode: "preview" }, now);
          // Place the same captured publication at the exhausted budget boundary.
          h.store.setRunState(runId, "running", "persona_review", null, now);
          const exhausted = h.store.createRepairSubmission({
            id: `exhausted-${number}`, runId, round: 4, triggerSource: "manual",
            triggerKey: `exhausted-${number}`, context: {}, evidence: {}, now,
          });
          child = h.store.updateSubmissionCapture(exhausted.submission.id, {
            context: child.context, evidence: child.evidence, fingerprint: child.evidenceFingerprint,
            repositoryFingerprint: child.repositoryFingerprint ?? undefined, status: "running",
          }, now);
          h.store.setRunState(runId, "waiting_for_session", "inspector_reviewed_tree_changed", { ...gate }, now);
          h.store.blockForRoundLimit(h.store.getRun(runId)!, now);
          const granted = h.manager.grantRepairRounds(runId, { requestId: "review-budget", rounds: 1 });
          assert.equal(granted.ok, true, JSON.stringify(granted));
          assert.equal(h.store.getRun(runId)?.currentPhase, "round_limit");
        }
        const result = parentProof === "legacy" && childProof === "legacy"
          ? await (async () => {
            const run = h.store.getRun(runId)!;
            const binding = h.store.getBinding(run.bindingId)!;
            const claimed = h.store.claimForemanCompletion({
              binding, completionKind: "drain", marker: "published-head-review",
              expectedWorkCycle: null, expectedIntent: null, retireGuard: false,
              summary: "Review the published head", evidenceFingerprint: "published-head",
              runId, submissionId: `foreman-published-${number}`, intent: run.intent!, now: now + 3,
            });
            assert.equal(claimed.result.claimed, true);
            assert.equal(claimed.created, true);
            assert.equal(h.store.priorPassedJudge(runId, "upstream", child.round + 1), null,
              "Foreman must record the same pass-reuse boundary as manual review");
            // Exercise the capture method used by manager.claimCompletion, including its
            // unchanged check; no manual allowUnchanged flag reaches this path.
            return (h.manager as unknown as {
              captureAndActivate: (...args: unknown[]) => Promise<{ ok: boolean }>;
            }).captureAndActivate(binding, claimed.run, claimed.submission, claimed.previousFingerprint);
          })()
          : findingsPolicy ? await (async () => {
            // The agent answered and resolved the thread without another edit or push.
            h.runActionTurn();
            await h.manager.sweepResumptions(SETTLED());
            const freshSubmission = h.store.latestSubmission(runId)!;
            assert.equal(freshSubmission.round, child.round + 1,
              "an unchanged published tree still needs its outstanding full review");
            assert.equal(freshSubmission.triggerSource, "session");
            assert.equal(h.store.submissionAllowsUnchangedReview(freshSubmission.id), true);
            assert.equal(h.store.priorPassedJudge(runId, "upstream", freshSubmission.round), null);
            assert.equal(h.head.sha, "packaged", "automatic review must not require another push");
            return { ok: true };
          })() : await h.manager.resubmit(runId, {
            requestId: `fresh-published-${number}`, resubmitUnchanged: false,
          });
        assert.equal(result.ok, true, JSON.stringify(result));
        await waitFor(() => h.store.listSubmissions(runId).some((submission) =>
          submission.round === child.round + 1
          && h.store.listAttemptsForRun(runId).some((attempt) => attempt.submissionId === submission.id
            && attempt.nodeId === "upstream" && attempt.state === "completed")),
        "fresh published-head review must finish the Persona without another edit or push");
        const fresh = h.store.listAttemptsForRun(runId).find((attempt) =>
          attempt.nodeId === "upstream" && attempt.id !== earned.id && attempt.state === "completed");
        assert.ok(fresh);
        assert.notEqual(fresh.runner, null,
          "reuse is enabled, but the fresh published-head review must execute instead of reusing the earlier pass");
      }
    } finally {
      await h.stop();
    }
  });
}

for (const changed of [false, true]) {
  test(`a plan's previously merged PR ${changed ? "does not cover new work" : "satisfies a later Pull Request action"}`, async () => {
    const { adoptInspectorPr } = await import("../src/server/db.ts");
    const h = await harness(`old-merge-${changed}`, { pullRequest: true, realLedger: true });
    try {
      h.repository.root = `/repo/old-merge-${changed}`;
      h.registry.upsertTask(mkTask({ id: `plan-${changed}`, kind: "plan", status: "running", sessionId: h.sessionId }));
      const head = h.full(h.head.sha);
      const key = `owner/repo#${changed ? 1571 : 1570}`;
      h.commitTrees.set(head, h.contentTree.oid);
      const url = `https://github.com/owner/repo/pull/${changed ? 1571 : 1570}`;
      adoptInspectorPr({ key, url, owner: "owner", repo: "repo", number: changed ? 1571 : 1570,
        repoRoot: h.repository.root, cwd: "/repo", sessionId: h.sessionId, source: "hook", state: "closed",
        headSha: head, reviewPosture: "live", round: 1, lastReviewedAt: 1, lastError: null,
        failCount: 0, lastFailKind: null, nextAttemptAt: null, lastAttemptSha: head,
        mergedAt: 1, mergeBlock: null, observedHeadSha: head, observedState: "MERGED", observedAt: 1,
        headRefName: "feature", title: "Published plan", adoptedAt: 1, updatedAt: 1 });
      const runId = await runToAction(h, true);
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no PR action packet");
      const attemptId = waitingActionAttemptId(h, runId);
      const delivery = h.store.listDeliveries(runId).find(d => d.state === "delivered")!;
      assert.ok(h.injected.includes(delivery.payload), "the session received the action packet");
      if (changed) h.contentTree.oid = h.full("unpublished-plan");
      h.reportPrompt(delivery.payload);
      const report = `The plan is already published through merged pull request ${url}. Nothing remains to publish; no new pull request is needed.`;
      const transcriptPath = join(home, `${h.sessionId}-response.jsonl`);
      writeFileSync(transcriptPath, [
        { type: "user", uuid: "pull-request-packet", timestamp: new Date(delivery.deliveredAt!).toISOString(),
          message: { role: "user", content: delivery.payload } },
        { type: "assistant", uuid: "publication-report", timestamp: new Date().toISOString(),
          message: { role: "assistant", content: [{ type: "text", text: report }] } },
      ].map(record => `${JSON.stringify(record)}\n`).join(""));
      h.reportIdle(transcriptPath);
      const located = sessionMessages(h.registry.getSession(h.sessionId)!);
      assert.ok(located, "the Stop hook attached the session's response transcript");
      const response = located.read.window(located.path, 12, 68).messages.at(-1)!;
      assert.equal(response.role, "assistant");
      assert.equal(response.text, report);
      assert.ok(response.ts > delivery.deliveredAt!, "the report follows action delivery");
      await h.manager.sweepSessionActions(SETTLED());
      if (changed) {
        await waitFor(() => h.store.getRun(runId)?.currentPhase === "session_action_blocked",
          "unpublished continuation content must block historical publication");
        assert.match(JSON.stringify(h.store.getAttempt(attemptId)), /published_content_changed/);
      } else {
        await waitFor(() => h.store.getRun(runId)?.status === "completed", "old merge stranded the run");
        const attempt = h.store.getAttempt(attemptId)!;
        assert.match(JSON.stringify(attempt), /Already published through merged pull request/);
        assert.match(JSON.stringify(attempt), /1570/);
        assert.equal(h.store.listDeliveries(runId).length, 1);
        assert.equal(h.store.runSummary(runId)?.actionWait, null);
        const [parent, continuation] = h.store.listSubmissions(runId);
        assert.ok(parent && continuation);
        assert.equal(WorkflowContextSnapshotSchema.parse(parent.context).evidence.transcript.length, 0,
          "the prompted completion preceded the action response");
        assert.ok(WorkflowContextSnapshotSchema.parse(continuation.context).evidence.transcript
          .some(message => message.role === "assistant" && message.content === report),
        "the continuation captures the session's post-delivery no-publication report");
      }
    } finally { await h.stop(); }
  });
}

for (const repeatPacket of [false, true]) test(`workflow delivery owns only its consumed prompt, human repeats packet=${repeatPacket}`, async () => {
  const { forgetInjections } = await import("../src/server/injections.ts");
  const h = await harness(`prompt-receipt-${repeatPacket}`, { pullRequest: true });
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no delivered action");
    const delivery = h.store.listDeliveries(runId).find(d => d.state === "delivered")!;
    h.reportPrompt(delivery.payload);
    h.reportIdle();
    const episode = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
    assert.ok(episode.promptedAt);
    const restored = new WorkflowStore();
    const revision = h.registry.getGoal(h.sessionId)?.promptRevision ?? null;
    forgetInjections(h.sessionId);
    assert.equal(restored.deliveredActionOwnsPrompt(runId, h.sessionId, episode.episodeId, episode.promptedAt, revision), true,
      "the exact receipt survives loss of in-memory authorship and a store restart");
    assert.equal(restored.deliveredActionOwnsPrompt(runId, "other-session", episode.episodeId, episode.promptedAt, revision), false);
    h.reportPrompt(repeatPacket ? delivery.payload : "Now also handle X", episode.promptedAt);
    h.reportIdle();
    const followUp = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
    assert.equal(restored.deliveredActionOwnsPrompt(runId, h.sessionId, followUp.episodeId, followUp.promptedAt!,
      h.registry.getGoal(h.sessionId)?.promptRevision ?? null), false,
      "a later operator prompt cannot borrow the workflow's receipt");
  } finally { await h.stop(); }
});

for (const restart of [false, true]) for (const humanFollowUp of [false, true]) {
  test(`cancelled workflow settles only its own post-merge turn: restart=${restart}, human follow-up=${humanFollowUp}`, async () => {
    const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
    const { setShippingConfig } = await import("../src/server/shipping/config.ts");
    setShippingConfig({ closeSessionAfterMerge: false });
    const h = await harness(`settle-receipt-${restart}-${humanFollowUp}`, { pullRequest: true });
    const deps = { resetWouldDestroyWork: async () => null, kill: async () => ({ ok: true as const }),
      mergedPublicationCoversCheckout: async () => true };
    let tasks = new TaskManager(h.registry, deps);
    try {
      const taskId = `task-${h.sessionId}`;
      h.registry.upsertTask(mkTask({ id: taskId, kind: "plan", status: "running", sessionId: h.sessionId,
        worktreePath: null }));
      h.registry.bindTaskToWorkEpisode(taskId, h.sessionId);
      const runId = await runToAction(h);
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no delivered action");
      const delivery = h.store.listDeliveries(runId).find(d => d.state === "delivered")!;
      const before = h.registry.recordedWorkEpisodeForSession(h.sessionId)!;
      h.registry.reconcilePrs(new Map([[h.sessionId, {
        url: "https://github.com/owner/repo/pull/1570", number: 1570, state: "merged" as const,
        checks: "passing" as const, branch: "feature", agentSessionId: `agent-${h.sessionId}`,
        episodeId: before.episodeId, createdAt: before.startedAt, mergedAt: Date.now(),
        headSha: h.full(h.head.sha), worktreeHeadSha: h.full(h.head.sha),
      }]]), new Set());
      h.reportPrompt(delivery.payload);
      assert.notEqual(h.registry.recordedWorkEpisodeForSession(h.sessionId)?.episodeId, before.episodeId);
      h.reportIdle();
      if (humanFollowUp) { h.reportPrompt("Now also handle X"); h.reportIdle(); }
      if (restart) await tasks.stop();
      assert.equal(h.manager.cancel(runId, `cancel-${h.sessionId}`).ok, true);
      if (restart) tasks = new TaskManager(h.registry, deps);
      if (humanFollowUp) {
        for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(h.registry.getTask(taskId)?.status, "running");
      } else {
        await waitFor(() => h.registry.getTask(taskId)?.status === "done", "workflow-owned merged task did not settle");
      }
    } finally { await tasks.stop(); await h.stop(); }
  });
}

test("historical merge lookup bounds Git concurrency and reaches a later page's matching publication", async () => {
  const { adoptInspectorPr } = await import("../src/server/db.ts");
  let active = 0;
  let peak = 0;
  const lookedUp = new Set<string>();
  const h = await harness("paged-historical-merges", { pullRequest: true, realLedger: true,
    resolveCommitTree: async (_root, oid) => {
      active++;
      peak = Math.max(peak, active);
      lookedUp.add(oid);
      await new Promise<void>(resolve => setImmediate(resolve));
      active--;
      return oid === h.full("historical-54") ? h.contentTree.oid : h.full("different-content");
    },
  });
  h.repository.branch = "paged-historical-merges";
  try {
    for (let i = 0; i < 55; i++) {
      adoptInspectorPr({ key: `paged/repo#${100 + i}`, owner: "paged", repo: "repo", number: 100 + i,
        url: `https://github.com/paged/repo/pull/${100 + i}`, sessionId: h.sessionId,
        repoRoot: h.repository.root, cwd: h.repository.root, headRefName: h.repository.branch,
        source: "hook", state: "closed", observedState: "MERGED", headSha: null,
        reviewPosture: "live", round: 1, lastReviewedAt: 1, lastError: null, failCount: 0,
        lastFailKind: null, nextAttemptAt: null, lastAttemptSha: null, mergedAt: 1,
        mergeBlock: null, title: "Historical publication", updatedAt: 1,
        observedHeadSha: h.full(`historical-${i}`), adoptedAt: 1, observedAt: 1 });
    }
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no action delivery");
    const attemptId = waitingActionAttemptId(h, runId);
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "later-page publication was lost");
    assert.ok(Array.from({ length: 55 }, (_, i) => h.full(`historical-${i}`))
      .every(oid => lookedUp.has(oid)), "every historical candidate remains eligible");
    assert.equal(peak, 1, "one action must not burst Git processes for its entire history");
    assert.match(JSON.stringify(h.store.getAttempt(attemptId)), /paged\/repo\/pull\/154/);
  } finally { await h.stop(); }
});

for (const proof of ["known", "unknown", "missing-review"] as const) {
  test(`historical publication tree reuse: ${proof}`, async (t) => {
    const { adoptInspectorPr, retargetInspectorPrCheckout } = await import("../src/server/db.ts");
    const warnings: string[] = [];
    t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args.join(" ")));
    const candidate = "a".repeat(40);
    let reads = 0;
    const h = await harness(`tree-cache-${proof}`, { pullRequest: true, realLedger: true,
      omitContentTree: proof === "missing-review",
      resolveCommitTree: async (_root, oid) => {
        if (oid !== candidate) return h.contentTree.oid;
        reads++;
        if (proof === "unknown") {
          if (reads === 1) throw Object.assign(new Error("private checkout detail"), { code: "ENOENT" });
          return h.contentTree.oid;
        }
        return h.full("different-tree");
      },
    });
    h.repository.branch = `tree-cache-${proof}`;
    const key = `cache-${proof}/repo#1`;
    try {
      adoptInspectorPr({ key, owner: `cache-${proof}`, repo: "repo", number: 1,
        url: `https://github.com/cache-${proof}/repo/pull/1`, sessionId: h.sessionId,
        repoRoot: h.repository.root, cwd: h.repository.root, headRefName: h.repository.branch,
        source: "hook", state: "closed", observedState: "MERGED", headSha: candidate,
        reviewPosture: "live", round: 1, lastReviewedAt: 1, lastError: null, failCount: 0,
        lastFailKind: null, nextAttemptAt: null, lastAttemptSha: null, mergedAt: 1,
        mergeBlock: null, title: "Cached publication", updatedAt: 1,
        observedHeadSha: candidate, adoptedAt: 1, observedAt: 1 });
      const runId = await runToAction(h);
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no action delivery");
      h.runActionTurn();
      const firstProofRead = SETTLED();
      await h.manager.sweepSessionActions(firstProofRead);
      assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
      if (proof === "missing-review") {
        await h.manager.sweepSessionActions(firstProofRead + 60_000);
        assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");
      }
      await h.manager.sweepSessionActions(SETTLED());
      assert.equal(reads, proof === "missing-review" ? 0 : 1);
      const failures = warnings.filter(line => line.includes("event=session_action_publication_tree_unavailable"));
      assert.equal(failures.length, proof === "unknown" ? 1 : 0, "failed lookups log once during their cooldown");
      if (proof === "unknown") {
        assert.ok(failures[0]?.includes(`call=${key}`));
        assert.match(failures[0]!, /error=ENOENT/);
        assert.doesNotMatch(failures[0]!, /private checkout detail/);
        await h.manager.sweepSessionActions(SETTLED() + 60_001);
        await waitFor(() => h.store.getRun(runId)?.status === "completed", "unknown tree must retry after it becomes available");
        assert.equal(reads, 2, "missing objects retry after their cooldown, not every sweep");
      } else if (proof === "known") {
        h.repository.root = "/different-checkout";
        assert.equal(retargetInspectorPrCheckout(key, h.repository.root, h.repository.root, Date.now()), true);
        await h.manager.sweepSessionActions(SETTLED());
        assert.equal(reads, 2, "the immutable tree cache is scoped to repository identity");
      }
    } finally { await h.stop(); }
  });
}

test("missing publication cooldown survives more candidates than the successful-tree cache holds", async () => {
  const { adoptInspectorPr } = await import("../src/server/db.ts");
  const candidates = new Set<string>();
  let reads = 0;
  let available = false;
  const h = await harness("missing-tree-overflow", { pullRequest: true, realLedger: true,
    resolveCommitTree: async (_root, oid) => {
      if (!candidates.has(oid)) return h.contentTree.oid;
      reads++;
      if (available && oid === h.full("missing-256")) return h.contentTree.oid;
      throw new Error("commit has not been fetched");
    },
  });
  h.repository.branch = "missing-tree-overflow";
  try {
    for (let i = 0; i < 257; i++) {
      candidates.add(h.full(`missing-${i}`));
      adoptInspectorPr({ key: `missing-overflow/repo#${1000 + i}`, owner: "missing-overflow", repo: "repo", number: 1000 + i,
        url: `https://github.com/missing-overflow/repo/pull/${1000 + i}`, sessionId: h.sessionId,
        repoRoot: h.repository.root, cwd: h.repository.root, headRefName: h.repository.branch,
        source: "hook", state: "closed", observedState: "MERGED", headSha: null,
        reviewPosture: "live", round: 1, lastReviewedAt: 1, lastError: null, failCount: 0,
        lastFailKind: null, nextAttemptAt: null, lastAttemptSha: null, mergedAt: 1,
        mergeBlock: null, title: "Unavailable publication", updatedAt: 1,
        observedHeadSha: h.full(`missing-${i}`), adoptedAt: 1, observedAt: 1 });
    }
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no action delivery");
    h.runActionTurn();
    const now = SETTLED();
    await h.manager.sweepSessionActions(now);
    assert.equal(reads, 257);
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
    await h.manager.sweepSessionActions(now + 1);
    assert.equal(reads, 257, "all missing heads retain their cooldown across the next scan");
    available = true;
    await h.manager.sweepSessionActions(now + 60_001);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "the last candidate must retry after expiry");
    assert.equal(reads, 514, "expired misses retry, including the candidate beyond cache capacity");
  } finally { await h.stop(); }
});

test("Inspector signals during a sweep leave one publication lookup and one continuation", async (t) => {
  const { adoptInspectorPr } = await import("../src/server/db.ts");
  const candidate = "b".repeat(40);
  const root = "/repo/pending-publication";
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let treeReads = 0;
  let identityReads = 0;
  const errors = t.mock.method(console, "error");
  const options: HarnessOptions = { pullRequest: true, realLedger: true, resumptionSettleMs: 0,
    readRepositoryId: async value => { if (value === root) identityReads++; return value; },
    resolveCommitTree: async (_root, oid) => {
      if (oid === candidate) { treeReads++; await gate; }
      return h.contentTree.oid;
    },
  };
  const h = await harness("pending-publication", options);
  h.repository.root = root;
  h.repository.branch = "pending-publication";
  const key = "pending/repo#1";
  try {
    adoptInspectorPr({ key, owner: "pending", repo: "repo", number: 1,
      url: "https://github.com/pending/repo/pull/1", sessionId: h.sessionId,
      repoRoot: root, cwd: root, headRefName: h.repository.branch,
      source: "hook", state: "closed", observedState: "MERGED", headSha: candidate,
      reviewPosture: "live", round: 1, lastReviewedAt: 1, lastError: null, failCount: 0,
      lastFailKind: null, nextAttemptAt: null, lastAttemptSha: null, mergedAt: 1,
      mergeBlock: null, title: "Pending publication", updatedAt: 1,
      observedHeadSha: candidate, adoptedAt: 1, observedAt: 1 });
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no action delivery");
    h.runActionTurn();
    const sweep = h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => treeReads === 1, "the periodic sweep did not start its lookup");
    h.registry.inspectionUpdated(key, candidate, "MERGED");
    for (let i = 0; i < 5; i++) await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(identityReads, 1, "the Inspector signal must leave the active sweep in charge");
    assert.equal(treeReads, 1);
    const attempt = waitingAttempt(h, runId)!;
    options.beforeReadContext = async () => {
      // Also observe after reservation, while the sweep still holds the capture lock.
      h.registry.inspectionUpdated(key, candidate, "MERGED");
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    release();
    await sweep;
    await h.settle();
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "publication proof did not complete the action");
    assert.equal(h.store.getAttempt(attempt.id)?.state, "completed");
    const submissions = h.store.listSubmissions(runId);
    assert.equal(submissions.length, 2);
    const child = submissions[1]!;
    assert.equal(child.continuationNodeAttemptId, attempt.id);
    assert.deepEqual(h.store.listReceipts(child.id).filter(r => r.edgeId === "e-act").map(r => r.sourceAttemptId), [attempt.id]);
    assert.equal(h.store.listEvents(runId).filter(e => e.kind === "session_action_completed").length, 1);
    assert.doesNotMatch(errors.mock.calls.map(c => c.arguments.join(" ")).join("\n"), /session_action_continuation_failed/);
  } finally { release(); await h.stop(); }
});

test("a capture rejection during an Inspector signal releases the reserved child for retry", async (t) => {
  const { adoptInspectorPr } = await import("../src/server/db.ts");
  const options: HarnessOptions = { pullRequest: true, realLedger: true, resumptionSettleMs: 0 };
  const h = await harness("shared-capture-retry", options);
  h.repository.root = "/repo/shared-capture-retry";
  h.repository.branch = "shared-capture-retry";
  const errors = t.mock.method(console, "error");
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no action delivery");
    const attempt = waitingAttempt(h, runId)!;
    const key = "retry/repo#1";
    const head = h.full(h.head.sha);
    const now = Date.now();
    adoptInspectorPr({ key, owner: "retry", repo: "repo", number: 1,
      url: "https://github.com/retry/repo/pull/1", sessionId: h.sessionId,
      repoRoot: h.repository.root, cwd: h.repository.root, headRefName: h.repository.branch,
      source: "hook", state: "open", observedState: "OPEN", headSha: head,
      reviewPosture: "live", round: 1, lastReviewedAt: null, lastError: null, failCount: 0,
      lastFailKind: null, nextAttemptAt: null, lastAttemptSha: null, mergedAt: null,
      mergeBlock: null, title: "Shared capture retry", updatedAt: now,
      observedHeadSha: head, adoptedAt: now, observedAt: now });
    h.runActionTurn();

    // Lose access to the run while reading evidence, including in the capture error handler.
    // The overlapping Inspector signal should leave one failed capture to retry.
    const reservations = t.mock.method(h.store, "reserveSessionActionContinuation");
    options.beforeReadContext = async () => {
      h.registry.inspectionUpdated(key, head, "OPEN");
      await new Promise<void>(resolve => setImmediate(resolve));
      t.mock.method(h.store, "getRun", () => {
        throw new DOMException("Run temporarily unreadable", "NotReadableError");
      });
    };
    await h.manager.sweepSessionActions(SETTLED());
    await h.settle();
    assert.equal(reservations.mock.callCount(), 1);
    const observerErrors = errors.mock.calls.filter(c => c.arguments.join(" ").includes(
      `event=session_action_observe_failed call=${attempt.id} error=NotReadableError`,
    ));
    assert.equal(observerErrors.length, 1, "the sole observer must report the rejected capture");

    t.mock.restoreAll();
    delete options.beforeReadContext;
    const reserved = h.store.latestSubmission(runId)!;
    assert.equal(reserved.status, "capturing");
    assert.equal(reserved.continuationNodeAttemptId, attempt.id);
    assert.equal(h.store.listReceipts(reserved.id).length, 0);
    await h.manager.sweepSessionActions(SETTLED());

    assert.equal(h.store.getRun(runId)?.status, "completed");
    assert.equal(h.store.getAttempt(attempt.id)?.state, "completed");
    assert.deepEqual(h.store.listSubmissions(runId).map(s => s.id), [attempt.submissionId, reserved.id]);
    assert.deepEqual(h.store.listReceipts(reserved.id).filter(r => r.edgeId === "e-act").map(r => r.sourceAttemptId), [attempt.id]);
    assert.equal(h.store.listEvents(runId).filter(e => e.kind === "session_action_completed").length, 1);
  } finally {
    t.mock.restoreAll();
    await h.stop();
  }
});

test("a failed continuation activation rolls back the parent action and its receipts", async () => {
  const { openDb } = await import("../src/server/db.ts");
  const h = await harness("atomic-continuation", {});
  const db = openDb();
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no action delivery");
    const parent = waitingAttempt(h, runId)!;
    db.exec(`CREATE TEMP TRIGGER reject_continuation_activation BEFORE UPDATE ON workflow_runs
      WHEN NEW.current_phase='activating' BEGIN SELECT RAISE(ABORT, 'interrupted activation'); END`);
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    const child = h.store.latestSubmission(runId)!;
    assert.equal(child.continuationNodeAttemptId, parent.id);
    assert.equal(h.store.getAttempt(parent.id)?.state, "waiting");
    assert.deepEqual(h.store.listReceipts(child.id), []);
    assert.ok(!h.store.listEvents(runId).some(e => e.kind === "session_action_completed"));
  } finally {
    db.exec("DROP TRIGGER IF EXISTS reject_continuation_activation");
    await h.stop();
  }
});

test("cancelling a session action during continuation capture reports the conflict", async (t) => {
  const options: HarnessOptions = {};
  const h = await harness("cancel-continuation-capture", options);
  const errors = t.mock.method(console, "error");
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no action delivery");
    const attempt = waitingAttempt(h, runId)!;
    options.beforeReadContext = () => { h.manager.cancel(runId, "cancel-during-capture"); };
    h.runActionTurn();
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.getRun(runId)?.status, "cancelled");
    assert.ok(errors.mock.calls.some(c => c.arguments.join(" ").includes(
      `event=session_action_continuation_failed call=${attempt.id} error=conflict`,
    )));
    assert.equal(h.store.listEvents(runId).some(e => e.kind === "session_action_completed"), false);
  } finally { await h.stop(); }
});

for (const timing of ["before settlement", "during readback", "during capture"] as const) {
  test(`a required evidence blocker ${timing} holds the same PR action until verification`, async t => {
    const options: HarnessOptions = { pullRequest: true };
    const h = await harness(`publication-blocker-${timing.replaceAll(" ", "-")}`, options);
    t.after(() => h.stop());
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "action not sent");
    const report = () => {
      assert.ok(h.registry.reportBlocker(h.sessionId, { kind: "dependency", reason: "Required attachment upload failed",
        waitingOn: "GitHub", resumeWhen: "Rendered proof verified", referenceUrl: null, details: null }).ok);
    };
    h.runActionTurn();
    h.adoptPr();
    if (timing === "before settlement") report();
    if (timing === "during readback") {
      const read = h.manager.pullRequestWriting.readback;
      t.mock.method(h.manager.pullRequestWriting, "readback", async (...args: Parameters<typeof read>) => {
        report();
        return read(...args);
      }, { times: 1 });
    }
    if (timing === "during capture") options.beforeReadContext = report;
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
    assert.ok(!h.store.listEvents(runId).some(e => e.kind === "session_action_completed"));
    delete options.beforeReadContext;
    assert.ok(h.registry.clearBlocker(h.sessionId, "operator"));
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "verified PR did not resume");
    assert.equal(h.injected.length, 1);
    assert.equal(h.store.listSubmissions(runId).length, 2);
  });
}

for (const proof of ["verified", "missing-base", "missing-tree"] as const) test(`an unchanged PR action releases sibling feedback with ${proof} proof`, async () => {
  const options: HarnessOptions = { pullRequest: true, unchangedRepository: true,
    unchangedRepositoryProblem: proof === "missing-base" ? "The default base could not be resolved." : undefined };
  const h = await harness(`no-change-queue-${proof}`, options);
  try {
    h.registry.upsertTask(mkTask({ id: h.sessionId, sessionId: h.sessionId, status: "running",
      repoRoot: "/repo", worktreePath: "/repo", branch: "feature", provider: "git",
      extraRepos: [{ repoRoot: "/sibling", worktreePath: "/sibling", branch: "feature", provider: "git",
        worktreeLeaseId: null, baseSha: h.full("base"), prUrl: null, prState: null, mergedAt: null }] }));
    h.registry.bindTaskToWorkEpisode(h.sessionId, h.sessionId);
    // The sibling's own review starts only after the primary is waiting for publication.
    h.registry.recordWorktreeHeads(new Map([["/repo", h.full(h.head.sha)], ["/sibling", h.full("base")]]));
    h.captureHead.sha = h.full(h.head.sha);
    h.repository.branch = null;
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "action not sent");
    const attempt = waitingAttempt(h, runId)!;
    const parent = h.store.latestSubmission(runId)!;
    if (proof === "missing-tree") {
      // Simulate a historical capture that omitted accepted-tree proof.
      const { openDb } = await import("../src/server/db.ts");
      openDb().prepare("UPDATE workflow_submissions SET context_json = json_remove(context_json, '$.evidence.contentTreeOid') WHERE id = ?").run(parent.id);
    }
    const binding = h.store.getBinding(h.store.getRun(runId)!.bindingId)!;
    const sibling = h.store.insertBinding({ ...binding, id: `no-change-sibling-${proof}`, sessionId: h.sessionId, repoRoot: "/sibling",
      sessionCwd: "/sibling", sessionRepoRoot: "/sibling", now: Date.now() });
    h.setVerdict(() => "fail");
    const submitted = await h.manager.submit(sibling.id, { requestId: "sibling-feedback" });
    assert.ok(submitted.ok, JSON.stringify(submitted));
    const siblingRun = submitted.value.run.id;
    await waitFor(() => h.store.listDeliveries(siblingRun).length > 0, "sibling feedback not prepared");
    const packet = h.store.listDeliveries(siblingRun)[0]!;
    assert.equal(h.store.getDelivery(packet.id)?.state, "prepared");
    assert.equal(h.store.conversationDeliveryHold(packet)?.runId, runId);
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.getAttempt(attempt.id)?.state, "waiting", "pre-pickup idle is not completion");
    h.runActionTurn();
    const firstProofRead = SETTLED();
    await h.manager.sweepSessionActions(firstProofRead);
    if (proof !== "verified") {
      assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_proof");
      await h.manager.sweepSessionActions(firstProofRead + 15_000);
      await h.manager.stop();
      h.manager.start();
      await h.manager.sweepSessionActions(firstProofRead + 59_999);
      const state = h.store.sessionActionState(h.store.getAttempt(attempt.id)!);
      assert.equal(state?.wait, "awaiting_proof", "a transient read must retain its grace period across restart");
      assert.equal(state?.settledAt, firstProofRead, "later sweeps must not reset the retry deadline");
      await h.manager.sweepSessionActions(firstProofRead + 60_000);
    }
    await h.settle();
    assert.equal(h.store.getAttempt(attempt.id)?.state, proof === "verified" ? "completed" : "error");
    if (proof === "verified") {
      assert.equal((h.store.getAttempt(attempt.id)!.output as { expectation: { kind: string } }).expectation.kind, "no_change");
    } else {
      assert.ok(h.store.runSummary(runId)?.recovery?.operations.includes("resubmit"));
      const detail = h.store.sessionActionState(h.store.getAttempt(attempt.id)!)?.blocked?.detail;
      assert.match(detail ?? "", proof === "missing-base" ? /default base/ : /accepted content tree/);
    }
    assert.equal(h.store.latestSubmission(runId)?.round, parent.round);
    assert.equal(h.store.conversationDeliveryHold(packet), null);
    assert.equal(h.store.getDelivery(packet.id)?.state, "delivered");
    await h.manager.sweepSessionActions(SETTLED());
    assert.equal(h.store.listSubmissions(runId).length, proof === "verified" ? 2 : 1, "no duplicate continuation");
  } finally { await h.stop(); }
});

test("proof retry starts on a new failure, resets on recovery, and allows a delayed PR adoption", async () => {
  const options: HarnessOptions = { pullRequest: true };
  const h = await harness("transient-pr-proof", options);
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "action not sent");
    const attempt = waitingAttempt(h, runId)!;
    h.runActionTurn();
    const first = SETTLED();
    await h.manager.sweepSessionActions(first);
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");
    options.unchangedRepositoryProblem = "Git timed out";
    await h.manager.sweepSessionActions(first + 120_000);
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_proof", "an old settled turn gets a fresh read retry window");
    options.unchangedRepositoryProblem = undefined;
    await h.manager.sweepSessionActions(first + 120_001);
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");
    options.unchangedRepositoryProblem = "HEAD changed while reading";
    await h.manager.sweepSessionActions(first + 240_000);
    assert.equal(h.store.sessionActionState(h.store.getAttempt(attempt.id)!)?.settledAt, first + 240_000);
    h.adoptPr();
    await h.manager.sweepSessionActions(first + 240_001);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "late adoption did not complete during proof retry");
    assert.equal(h.injected.length, 1, "retry must never repeat the action instruction");
  } finally { await h.stop(); }
});

test("known changed detached work completes after adoption arrives on a later sweep", async () => {
  const h = await harness("detached-changed-pr", { pullRequest: true });
  try {
    h.repository.branch = null;
    h.head.sha = "detached-ahead";
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "action not sent");
    h.runActionTurn();
    const now = SETTLED();
    await h.manager.sweepSessionActions(now);
    await h.manager.sweepSessionActions(now + 120_000);
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_pull_request");
    h.adoptPr();
    await h.manager.sweepSessionActions(now + 120_001);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "late detached adoption did not complete");
    assert.equal(h.store.listSubmissions(runId).length, 2);
    assert.equal(h.injected.length, 1);
  } finally { await h.stop(); }
});

for (const changed of [false, true]) test(`missing accepted-tree proof allows late adoption with known changed work=${changed}`, async () => {
  const options: HarnessOptions = { pullRequest: true, omitContentTree: true };
  const h = await harness(`missing-accepted-tree-adoption-${changed}`, options);
  try {
    h.repository.branch = null;
    h.head.sha = "detached-ahead";
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "action not sent");
    options.unchangedRepository = !changed;
    h.runActionTurn();
    const now = SETTLED();
    await h.manager.sweepSessionActions(now);
    const later = now + (changed ? 120_000 : 59_999);
    await h.manager.sweepSessionActions(later);
    assert.equal(h.store.runSummary(runId)?.actionWait, changed ? "awaiting_pull_request" : "awaiting_proof");
    h.adoptPr();
    await h.manager.sweepSessionActions(later);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "late adoption with missing accepted tree did not complete");
    assert.equal(h.store.listSubmissions(runId).length, 2);
    assert.equal(h.injected.length, 1);
  } finally { await h.stop(); }
});

test("clean checkout returned to base completes when adoption arrives on a later sweep", async () => {
  const options: HarnessOptions = { pullRequest: true };
  const h = await harness("returned-to-base-adoption", options);
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "action not sent");
    // Publication can finish before its adoption hook arrives, with the checkout back on main.
    h.repository.branch = "main";
    options.unchangedRepository = true;
    h.head.sha = "base-head";
    h.contentTree.oid = h.full("base-tree");
    h.runActionTurn();
    const now = SETTLED();
    await h.manager.sweepSessionActions(now);
    await h.manager.sweepSessionActions(now + 59_999);
    assert.equal(h.store.runSummary(runId)?.actionWait, "awaiting_proof");
    h.adoptPr();
    await h.manager.sweepSessionActions(now + 59_999);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "late adoption after checkout returned to base did not complete");
    assert.equal(h.store.listSubmissions(runId).length, 2);
    assert.equal(h.injected.length, 1);
  } finally { await h.stop(); }
});

test("a short active turn between sweeps resets proof retry without replacing pickup", async (t) => {
  const h = await harness("short-proof-retry", { pullRequest: true, resumptionSettleMs: 0,
    unchangedRepositoryProblem: "Git timed out" });
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "action not sent");
    let clock = Date.now() + 1_000;
    t.mock.method(Date, "now", () => clock++);
    h.runActionTurn();
    const first = clock;
    await h.manager.sweepSessionActions(first);
    const attemptId = waitingAttempt(h, runId)!.id;
    const initial = h.store.sessionActionState(h.store.getAttempt(attemptId)!)!;
    assert.equal(initial.wait, "awaiting_proof");
    clock = first + 60_001;
    h.runActionTurn(); // Both lifecycle events occur before the next sweep.
    const afterActivity = h.store.sessionActionState(h.store.getAttempt(attemptId)!)!;
    assert.equal(afterActivity.wait, "working");
    assert.equal(afterActivity.settledAt, null);
    assert.deepEqual(afterActivity.anchor, initial.anchor);
    assert.equal(afterActivity.pickedUpAt, initial.pickedUpAt);
    const restarted = clock;
    await h.manager.sweepSessionActions(restarted);
    await h.manager.sweepSessionActions(restarted + 59_999);
    const retried = h.store.sessionActionState(h.store.getAttempt(attemptId)!)!;
    assert.equal(retried.wait, "awaiting_proof");
    assert.equal(retried.settledAt, restarted, "idle sweeps retain the new deadline");
    assert.equal(h.store.listEvents(runId).filter(e => e.kind === "session_action_picked_up").length, 1);
    await h.manager.sweepSessionActions(restarted + 60_000);
    assert.equal(h.store.getRun(runId)?.status, "blocked", "a new turn must not remove the retry bound");
    assert.equal(h.injected.length, 1);
  } finally { await h.stop(); }
});

for (const publication of ["none", "adopted", "candidate"]) test(`Inspector completion policy handles no-change continuation with PR=${publication}`, async () => {
  const h = await harness(`no-change-inspector-${publication}`, { pullRequest: true, unchangedRepository: true, inspector: true });
  try {
    h.captureHead.sha = h.full(h.head.sha);
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "action not sent");
    h.runActionTurn();
    if (publication === "adopted") h.adoptPr();
    if (publication === "candidate") {
      h.registry.applyHook({ agent: "claude", event: "PostToolUse", sessionId: `agent-${h.sessionId}`,
        cwd: "/repo", transcriptPath: null, env: { tmuxPane: `%${h.sessionId.length}` },
        prUrl: "https://github.com/owner/repo/pull/8", prCreated: true });
      h.reportIdle();
      assert.equal(h.registry.getSession(h.sessionId)?.prUrl, "https://github.com/owner/repo/pull/8");
    }
    await h.manager.sweepSessionActions(SETTLED());
    await h.settle();
    if (publication === "adopted") {
      assert.equal(h.store.getRun(runId)?.status, "blocked");
      assert.equal(h.store.listSubmissions(runId).length, 1);
      assert.equal(h.store.listEvents(runId).some(e => e.kind === "inspector_gate_entered"), false);
      return;
    }
    // A session URL alone cannot turn a verified unchanged checkout into a publication.
    assert.equal(h.store.getRun(runId)?.status, "completed");
    assert.equal(h.store.listEvents(runId).some(e => e.kind === "inspector_gate_entered"), false);
    assert.equal(h.store.listSubmissions(runId).length, 2);
  } finally { await h.stop(); }
});

for (const retryAge of [null, 5_000, 60_000]) test(`activity during proof read discards a stale sweep: retry age ${retryAge}`, async (t) => {
  let hold: { started: () => void; released: Promise<void> } | null = null;
  let release: (() => void) | undefined;
  let pending: Promise<void> | undefined;
  const h = await harness(`concurrent-proof-${retryAge}`, { pullRequest: true, resumptionSettleMs: 0,
    readUnchangedRepository: async () => {
      if (hold) { hold.started(); await hold.released; }
      throw new Error("Git timed out");
    } });
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "action not sent");
    let clock = Date.now() + 1_000;
    t.mock.method(Date, "now", () => clock++);
    h.runActionTurn();
    const first = clock;
    if (retryAge !== null) await h.manager.sweepSessionActions(first);
    const attemptId = waitingAttempt(h, runId)!.id;
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    hold = { started, released: new Promise<void>(resolve => { release = resolve; }) };
    clock = first + (retryAge ?? 0);
    pending = h.manager.sweepSessionActions(clock);
    await reading;
    h.runActionTurn(); // This whole turn occurs while the earlier observation is awaiting Git.
    const restarted = clock;
    release!();
    await pending;
    const state = h.store.sessionActionState(h.store.getAttempt(attemptId)!)!;
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
    assert.equal(state.wait, "working", "stale proof must not overwrite newer lifecycle state");
    assert.equal(state.settledAt, null);
    hold = null;
    await h.manager.sweepSessionActions(restarted);
    const retry = h.store.sessionActionState(h.store.getAttempt(attemptId)!)!;
    assert.equal(retry.wait, "awaiting_proof");
    assert.equal(retry.settledAt, restarted);
    await h.manager.sweepSessionActions(restarted + 60_000);
    assert.equal(h.store.getRun(runId)?.status, "blocked");
  } finally { release?.(); await pending; await h.stop(); }
});

/**
 * A filed plan form the operator snoozed: in neither session count, so the session is idle and not
 * needs-you, but its agent is stopped on an unapproved plan, so the action waits for the operator.
 * Withdrawn, the hold goes with it.
 */
async function snoozePlanForm(registry: unknown, sessionId: string): Promise<() => void> {
  const { ReviewManager } = await import("../src/server/reviews.ts");
  const reviews = new ReviewManager(registry as ConstructorParameters<typeof ReviewManager>[0]);
  const plan = reviews.create(sessionId, "plan-decisions", "Repair plan", "# Repair plan", [
    { id: "q", question: "Which fix?", options: [{ id: "a", label: "Retry" }, { id: "b", label: "Rewrite" }] },
  ], { waitMode: "message" });
  reviews.snooze(plan.id, 60 * 60_000, { mode: "hold" });
  return () => { reviews.withdrawQuestion(sessionId, plan.id, "The scope changed."); };
}

for (const prompt of ["pane", "review", "snoozed-plan"] as const) for (const outcome of ["complete", "block"] as const) {
  test(`${prompt} prompt during proof read prevents ${outcome} until the operator answers`, async () => {
    let hold: { started: () => void; released: Promise<void> } | null = null;
    let release: (() => void) | undefined;
    let pending: Promise<void> | undefined;
    const h = await harness(`proof-prompt-${prompt}-${outcome}`, { pullRequest: true,
      readUnchangedRepository: async () => {
        if (hold) { hold.started(); await hold.released; }
        if (outcome === "block") throw new Error("Git timed out");
        return null;
      } });
    let takeBack: (() => void) | null = null;
    const setPrompt = async (open: boolean) => {
      if (prompt === "snoozed-plan") {
        if (open) takeBack = await snoozePlanForm(h.registry, h.sessionId);
        else takeBack?.();
        return;
      }
      if (prompt === "pane") {
        h.registry.applyDiscovery([{ ...discovered(h.sessionId), paneDialog: open ? {
          prompt: "Continue?", options: [{ number: 1, label: "Yes" }], highlighted: 1,
        } : null }]);
      } else {
        h.registry.upsertReview({ id: `question-${h.sessionId}`, sessionId: h.sessionId,
          kind: "input", title: "Continue?", body: "Continue?", status: open ? "pending" : "answered",
          response: open ? null : "Yes", createdAt: 1, resolvedAt: open ? null : 2 });
      }
    };
    try {
      const runId = await runToAction(h);
      await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "action not sent");
      h.runActionTurn();
      const first = SETTLED();
      if (outcome === "block") await h.manager.sweepSessionActions(first);
      else h.adoptPr();
      const attemptId = waitingAttempt(h, runId)!.id;
      const before = h.registry.getSession(h.sessionId)!;
      let started!: () => void;
      const reading = new Promise<void>(resolve => { started = resolve; });
      hold = { started, released: new Promise<void>(resolve => { release = resolve; }) };
      pending = h.manager.sweepSessionActions(first + 60_000);
      await reading;
      await setPrompt(true);
      const asking = h.registry.getSession(h.sessionId)!;
      assert.equal(asking.state, before.state);
      assert.equal(asking.lastActivity, before.lastActivity, "operator gates can change without lifecycle activity");
      release!();
      await pending;
      assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
      assert.equal(h.store.sessionActionState(h.store.getAttempt(attemptId)!)?.wait, "needs_operator");
      assert.equal(h.store.listSubmissions(runId).length, 1, "no continuation can capture through the operator gate");
      hold = null;
      await setPrompt(false);
      h.adoptPr();
      await h.manager.sweepSessionActions(first + 60_001);
      await waitFor(() => h.store.getRun(runId)?.status === "completed", "answering the prompt should allow publication to complete");
      assert.equal(h.injected.length, 1);
    } finally { release?.(); await pending; await h.stop(); }
  });
}

test("an Inbox-dismissed pending question keeps a session action waiting on needs_operator before and during proof recheck", async () => {
  const { dismissAttentionItems } = await import("../src/server/attention-dismissals.ts");
  const { questionOccurrence, reviewDismissalId } = await import("../src/shared/inbox/index.ts");
  const { reportBucket } = await import("../src/shared/session.ts");
  let hold: { started: () => void; released: Promise<void> } | null = null;
  let release: (() => void) | undefined;
  let pending: Promise<void> | undefined;
  let probeCalls = 0;
  let onBeforeReadContext: (() => Promise<void>) | null = null;
  const h = await harness("proof-prompt-dismissed-question", {
    pullRequest: true,
    readUnchangedRepository: async () => {
      probeCalls += 1;
      if (hold) { hold.started(); await hold.released; }
      return null;
    },
    beforeReadContext: async () => {
      if (onBeforeReadContext) await onBeforeReadContext();
    },
  });
  const asked = (id: string) => ({
    id,
    sessionId: h.sessionId,
    kind: "input" as const,
    title: "Confirm PR base?",
    body: "Confirm PR base?",
    status: "pending" as const,
    response: null,
    snoozable: true,
    waitMode: "message" as const,
    snooze: null,
    createdAt: 1,
    resolvedAt: null,
  });
  const dismissInInbox = (review: ReturnType<typeof asked>) => {
    h.registry.upsertReview(review);
    assert.equal(h.registry.getSession(h.sessionId)?.openQuestions, 1);
    assert.equal(
      dismissAttentionItems([{ itemId: reviewDismissalId(review.id), occurrence: questionOccurrence(review), basis: 0 }], Date.now()).stored,
      true,
    );
    h.registry.emitAttentionDismissalsChanged();
    assert.equal(h.registry.getSession(h.sessionId)?.openQuestions, 0);
    assert.equal(reportBucket(h.registry.getSession(h.sessionId)!), "idle");
  };
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "action not sent");
    h.runActionTurn();
    h.adoptPr();
    const first = SETTLED();
    const attemptId = waitingAttempt(h, runId)!.id;

    // (1) Dismissed pending question present before observeSessionAction checks the session.
    const q1 = asked(`dismissed-before-${h.sessionId}`);
    dismissInInbox(q1);
    probeCalls = 0;
    await h.manager.sweepSessionActions(first);
    assert.equal(probeCalls, 0, "pre-probe guard must return before invoking the repository probe");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
    assert.equal(h.store.sessionActionState(h.store.getAttempt(attemptId)!)?.wait, "needs_operator");
    assert.equal(h.store.listSubmissions(runId).length, 1);

    // (2) Dismissed pending question arrives while the async proof read is in flight (final recheck).
    h.registry.upsertReview({ ...q1, status: "answered", response: "main", resolvedAt: 2, resolvedBy: "human" });
    const q2 = asked(`dismissed-mid-${h.sessionId}`);
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    hold = { started, released: new Promise<void>(resolve => { release = resolve; }) };
    pending = h.manager.sweepSessionActions(first + 60_000);
    await reading;
    dismissInInbox(q2);
    release!();
    await pending;
    assert.equal(probeCalls, 1, "second sweep entered the repository probe and was caught by the post-probe recheck");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
    assert.equal(h.store.sessionActionState(h.store.getAttempt(attemptId)!)?.wait, "needs_operator");
    assert.equal(h.store.listSubmissions(runId).length, 1, "no continuation can capture while dismissed question is pending");

    // (3) Dismissed pending question arrives during continuation capture before sealing.
    hold = null;
    h.registry.upsertReview({ ...q2, status: "answered", response: "main", resolvedAt: 3, resolvedBy: "human" });
    const q3 = asked(`dismissed-capture-${h.sessionId}`);
    let injectedDuringCapture = false;
    onBeforeReadContext = async () => {
      if (injectedDuringCapture) return;
      injectedDuringCapture = true;
      dismissInInbox(q3);
    };
    await h.manager.sweepSessionActions(first + 60_001);
    assert.equal(injectedDuringCapture, true, "continuation capture ran before the seal guard");
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action", "pre-seal guard must hold the action instead of activating");
    assert.equal(h.store.sessionActionState(h.store.getAttempt(attemptId)!)?.wait, "needs_operator");
    assert.equal(h.store.getAttempt(attemptId)?.state, "waiting");

    // Answering q3 lifts the hold and lets the reserved continuation re-enter capture and seal,
    // including when the reserved child submission remained in `capturing` across the hold.
    const reservedChildId = h.store.sessionActionState(h.store.getAttempt(attemptId)!)?.continuationSubmissionId;
    assert.ok(reservedChildId, "hold kept the reserved continuation submission");
    h.store.setSubmissionState(reservedChildId, "capturing", first + 60_001);
    onBeforeReadContext = null;
    h.registry.upsertReview({ ...q3, status: "answered", response: "main", resolvedAt: 4, resolvedBy: "human" });
    await h.manager.sweepSessionActions(first + 60_002);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "answering the question should allow publication to re-enter capture and complete");
  } finally { release?.(); await pending; await h.stop(); }
});

test("a plan form snoozed before the sweep holds a settled action for the operator without reading the repository; taken back, it completes", async () => {
  let reads = 0;
  const h = await harness("action-snoozed-plan-before", { pullRequest: true, readUnchangedRepository: async () => { reads++; return null; } });
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "action not sent");
    h.runActionTurn();
    h.adoptPr();
    const takeBack = await snoozePlanForm(h.registry, h.sessionId);
    const held = h.registry.getSession(h.sessionId)!;
    assert.equal(held.pendingReviews, 0, "a snoozed plan is not amber");
    assert.equal(held.snoozedPlanForms, 1);
    const first = SETTLED();
    const readsBefore = reads;
    await h.manager.sweepSessionActions(first);
    const attemptId = waitingAttempt(h, runId)!.id;
    assert.equal(h.store.getRun(runId)?.status, "waiting_for_action");
    assert.equal(h.store.sessionActionState(h.store.getAttempt(attemptId)!)?.wait, "needs_operator");
    // Held at the first check: the action stops before any proof is read off the checkout.
    assert.equal(reads, readsBefore, "the held action read the repository");
    assert.equal(h.store.listSubmissions(runId).length, 1, "no continuation is captured around the unapproved plan");

    // Control: the same settled action, with the plan taken back, goes on to complete.
    takeBack();
    assert.equal(h.registry.getSession(h.sessionId)?.snoozedPlanForms, 0);
    await h.manager.sweepSessionActions(first + 60_000);
    await waitFor(() => h.store.getRun(runId)?.status === "completed", "the unheld action should complete");
  } finally { await h.stop(); }
});

// ---- a pull request that merged before its publication reached the Inspector gate ------------
//
// Observed live: the author's pull request merged while the workflow's Pull Request action was
// still settling. GitHub Inspector's sweep read it MERGED and retired the row, so it never reads it
// again; the action then completed with its merged-state warning and entered the Inspector gate,
// which waited for a fresh observation nothing would ever supply. This drives that whole order
// through the real Inspector worker and the real publication follow-through, with GitHub scripted.
test("a pull request merged before publication reaches its Inspector gate holds the run, never completes it", async (t) => {
  const { chmodSync, existsSync, mkdirSync } = await import("node:fs");
  const { adoptInspectorPr, getInspectorPr, loadOpenInspectorPrs } = await import("../src/server/db.ts");
  const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
  const { reobserveInspectorPr, startInspector } = await import("../src/server/inspector/worker.ts");
  const number = 1785;
  const key = `owner/repo#${number}`;
  const url = `https://github.com/owner/repo/pull/${number}`;
  const checkout = join(home, "merged-before-gate-checkout");
  mkdirSync(checkout, { recursive: true });
  const github = join(home, "merged-before-gate-github.json");
  const reads = join(home, "merged-before-gate-reads");
  const gh = join(home, "merged-before-gate-gh");
  writeFileSync(gh, `#!${process.execPath}
const fs = require("node:fs");
if (!process.argv.includes("graphql") || !process.argv.includes("number=${number}")) process.exit(2);
fs.appendFileSync(${JSON.stringify(reads)}, "read\\n");
const pr = JSON.parse(fs.readFileSync(${JSON.stringify(github)}, "utf8"));
process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: {
  state: pr.state, headRefOid: pr.head, headRefName: "feature", baseRefName: "main", isDraft: false,
  title: "The voice picker",
  reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  reviews: { nodes: [], pageInfo: { hasPreviousPage: false, startCursor: null } },
} } } }));
`);
  chmodSync(gh, 0o755);
  const priorGh = process.env.MISSION_GH_BIN;
  process.env.MISSION_GH_BIN = gh;
  const { enabled, mode, repoAllowlist } = getInspectorConfig();
  setInspectorConfig({ enabled: true, mode: "live", repoAllowlist: ["/repo"] });
  t.after(() => {
    if (priorGh === undefined) delete process.env.MISSION_GH_BIN;
    else process.env.MISSION_GH_BIN = priorGh;
    setInspectorConfig({ enabled, mode, repoAllowlist });
  });
  const githubReads = () => existsSync(reads) ? readFileSync(reads, "utf8").split("\n").filter(Boolean).length : 0;

  let registryOf: () => InstanceType<typeof Registry> = () => { throw new Error("no harness yet"); };
  const h = await harness("merged-before-gate", {
    pullRequest: true, inspector: true, realLedger: true,
    reobservePullRequest: (prKey) => reobserveInspectorPr(registryOf(), prKey),
  });
  registryOf = () => h.registry;
  try {
    const runId = await runToAction(h);
    await waitFor(() => h.store.listDeliveries(runId).some(d => d.state === "delivered"), "no PR action packet");
    // A head no other test in this file publishes, so only this pull request can prove it.
    h.head.sha = "voice-picker";
    const head = h.full(h.head.sha);
    h.commitTrees.set(head, h.contentTree.oid);
    // The action turn opens the pull request, and GitHub Inspector adopts it.
    h.reportWorking();
    const adoptedAt = Date.now();
    adoptInspectorPr({ key, url, owner: "owner", repo: "repo", number, repoRoot: "/repo", cwd: checkout,
      sessionId: h.sessionId, source: "hook", state: "open", headSha: head, reviewPosture: "live", round: 1,
      lastReviewedAt: adoptedAt, lastError: null, failCount: 0, lastFailKind: null, nextAttemptAt: null,
      lastAttemptSha: head, mergedAt: null, mergeBlock: null, observedHeadSha: head, observedState: "OPEN",
      observedAt: adoptedAt, headRefName: "feature", title: "The voice picker", adoptedAt, updatedAt: adoptedAt });
    h.registry.applyHook({ agent: "claude", event: "PostToolUse", sessionId: `agent-${h.sessionId}`, cwd: "/repo",
      transcriptPath: null, env: { tmuxPane: `%${h.sessionId.length}` }, prUrl: url, prCreated: true });
    h.reportIdle();

    // It merges before the action settles. The real sweep reads MERGED and retires the row.
    writeFileSync(github, JSON.stringify({ state: "MERGED", head }));
    const stopInspector = startInspector(h.registry, { workflowGate: (prKey) => h.manager.mergeGate(prKey) });
    try {
      await waitFor(() => getInspectorPr(key)?.state === "closed", "the sweep did not retire the merged pull request");
    } finally { stopInspector(); }
    const retired = getInspectorPr(key)!;
    assert.equal(retired.observedState, "MERGED");
    assert.equal(loadOpenInspectorPrs().some((pr) => pr.key === key), false, "the sweep will not read it again");
    const sweepReads = githubReads();
    assert.ok(sweepReads >= 1);

    // The publication follow-through completes the action and opens the gate afterwards.
    await h.manager.sweepSessionActions(SETTLED());
    await waitFor(() => h.store.listEvents(runId).some(event => event.kind === "inspector_gate_entered"),
      "publication must reach the Inspector gate");
    const action = h.store.getAttempt(waitingActionAttemptId(h, runId))!;
    assert.equal(action.state, "completed");
    assert.equal(action.verdict, null, "the merged-state warning is never a verdict");
    const warnings = (action.output as { warnings?: Array<{ detail: string }> }).warnings ?? [];
    assert.ok(warnings.some(warning => /merged/i.test(warning.detail)), JSON.stringify(warnings));
    await h.settle();
    const gate = WorkflowInspectorGateStateSchema.parse(h.store.getRun(runId)?.gateState);
    assert.ok(retired.observedAt! < gate.enteredAt, "the closure preceded gate entry, as in the live case");

    // Held as the ordinary closed-PR block, with nothing invented and nothing passed.
    const held = () => {
      const run = h.store.getRun(runId)!;
      assert.equal(`${run.status}/${run.currentPhase}`, "blocked/inspector_pr_closed");
      const state = WorkflowInspectorGateStateSchema.parse(run.gateState);
      assert.equal(state.prKey, key);
      assert.equal(state.lastObservedAt, null);
      assert.equal(state.waitReason, "pr_closed");
      const events = h.store.listEvents(runId);
      assert.equal(events.filter(event => event.kind === "inspector_pr_closed").length, 1);
      assert.equal(events.filter(event => event.kind === "inspector_gate_clean").length, 0);
      assert.equal(h.store.runSummary(runId)?.round, 1, "no repair round was spent");
    };
    held();
    const closed = h.store.listEvents(runId).find(event => event.kind === "inspector_pr_closed")!;
    assert.deepEqual(closed.payload, {
      prKey: key, source: "retired_ledger", observedState: "MERGED", observedHeadSha: head,
      closedAt: retired.observedAt, closedBeforeGateEntry: true,
    });
    const submissions = h.store.listSubmissions(runId).length;

    // A restart neither releases nor repeats it.
    await h.restartWorkflowManager();
    await h.settle();
    held();
    assert.equal(h.store.listSubmissions(runId).length, submissions);

    // Recheck asks GitHub, which still says merged: the hold stays and the row stays retired.
    assert.equal(h.manager.recheckInspector(runId, "merged-recheck").ok, true);
    await waitFor(() => githubReads() > sweepReads, "Recheck did not read GitHub");
    await h.settle();
    held();
    assert.equal(getInspectorPr(key)?.state, "closed");
    assert.equal(h.store.getRun(runId)?.status, "blocked", "a merge never completes the workflow");
    assert.equal(h.injected.length, 1, "nothing more was typed into the session");
  } finally {
    await h.stop();
  }
});
