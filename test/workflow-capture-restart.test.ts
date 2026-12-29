import assert from "node:assert/strict";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import {
  fallbackWorkflowContext, harness, home, openDb, passingRunner, readWorkflowContextRaw,
  setWorkflowPolicy, waitFor, WorkflowManager, WorkflowContextSnapshotSchema,
} from "./helpers/evidence-preflight-harness.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";

ensureNativeStateLockAddon();

async function interrupt(t: TestContext, id: string, foreman = false) {
  const cwd = join(realpathSync(home), id);
  seedGitRepo(cwd, { files: { README: "base" } });
  writeFileSync(join(cwd, "README"), "submitted edits");
  setWorkflowPolicy({ liveEnabled: true, repoAllowlist: [cwd] });
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let compacting = false;
  const { registry, store, binding, manager } = await harness(t, id, undefined, {
    cwd, readContextRaw: readWorkflowContextRaw, evidenceReadinessPolicy: "off",
    compactContext: async raw => {
      compacting = true;
      await hold;
      return fallbackWorkflowContext(raw, null);
    },
  });
  registry.getSession(id)!.state = "idle";
  if (foreman) {
    const db = openDb();
    db.prepare("UPDATE workflow_bindings SET trigger_mode = 'foreman_complete' WHERE id = ?").run(binding.id);
    db.prepare("INSERT INTO foreman_queues (note_key, cwd, updated_at) VALUES (?, ?, 10)").run(binding.noteKey, cwd);
    db.prepare(`INSERT INTO foreman_queue_items
      (id, note_key, seq, intent, state, round, base_sha, transcript_anchor, gaps, send_attempts,
       verify_failures, last_verdict, revision, created_at, updated_at, sent_at, completed_at)
      VALUES (?, ?, 0, 'work', 'verified', 1, 'base', 1, '[]', 1, 0, 'complete', 1, 1, 2, 1, 2)`)
      .run(id, binding.noteKey);
  }
  const claim = (owner: InstanceType<typeof WorkflowManager>) => owner.claimCompletion(id, {
    completionKind: "drain", marker: "d".repeat(64), expectedWorkCycle: null,
    summary: "done", evidenceFingerprint: "fp", expectedIntent: null,
  });
  const capture = foreman ? claim(manager) : manager.submit(binding.id, { requestId: id });
  t.after(async () => { release(); await capture; });
  await waitFor(() => compacting, "capture never reached compaction", 15_000);
  const run = store.activeRunForBinding(binding.id)!;
  const submission = store.latestSubmission(run.id)!;
  assert.equal(submission.status, "capturing");
  assert.equal(submission.triggerSource, foreman ? "foreman" : "manual");
  const { evidence } = WorkflowContextSnapshotSchema.parse(submission.context);
  assert.equal(evidence.headOid, gitIn(cwd, "rev-parse", "HEAD"));
  assert.ok(evidence.contentTreeOid);
  await manager.stop();
  const start = (options: ConstructorParameters<typeof WorkflowManager>[2] = {}) => {
    const owner = new WorkflowManager(registry, store, {
      compactContext: async raw => fallbackWorkflowContext(raw, null),
      engine: { runnerFor: () => passingRunner }, ...options,
    });
    t.after(() => owner.stop());
    owner.start();
    return owner;
  };
  const restart = async (...args: Parameters<typeof start>) => {
    const owner = start(...args);
    await owner.settleBackgroundWork();
    return owner;
  };
  return { store, cwd, start, restart, claim, submission, runId: run.id,
    events: () => store.listEvents(run.id).map(event => event.kind) };
}

test("restart resumes the Foreman capture on its original reservation without spending a round", async t => {
  const { restart, store, runId, submission, events } = await interrupt(t, "foreman-restart", true);
  await restart();
  await waitFor(() => store.getRun(runId)?.status === "completed", "review did not complete");
  const submissions = store.listSubmissions(runId);
  assert.equal(submissions.length, 1);
  const [only] = submissions;
  assert.partialDeepStrictEqual(only, { id: submission.id, round: 1, segment: 0, triggerKey: submission.triggerKey });
  assert.deepEqual(only!.evidence, submission.evidence);
  assert.equal(events().filter(kind => kind === "capture_auto_resumed").length, 1);
  assert.equal(events().filter(kind => kind === "capture_resumed").length, 1);
});

for (const [change, reason] of [
  ["head", /HEAD changed/],
  ["tree", /Working tree changed/],
  ["unreadable", /Cannot verify/],
  ["missing", /Missing saved/],
] as const) test(`restart leaves a blocked reason for ${change} checkout identity`, async t => {
  const { restart, store, cwd, runId, submission, events } = await interrupt(t, "restart-" + change);
  if (change === "head") gitIn(cwd, "commit", "--allow-empty", "-qm", "new HEAD");
  if (change === "tree") writeFileSync(join(cwd, "README"), "changed during downtime");
  if (change === "missing") store.updateSubmissionCapture(submission.id, { context: {}, evidence: {} }, Date.now());
  const owner = await restart(change === "unreadable" ? { readPublishedCheckout: async () => { throw new Error("Git unavailable"); } } : {});
  await owner.sweepResumptions();
  assert.equal(store.getRun(runId)?.status, "blocked");
  assert.equal(store.getRun(runId)?.currentPhase, "capture_interrupted");
  assert.match(store.runSummary(runId)?.captureRestartRefusal ?? "", reason);
  assert.equal(store.getSubmission(submission.id)?.status, "failed");
  assert.equal(store.listSubmissions(runId).length, 1);
  assert.ok(!events().includes("capture_resumed"));
});

for (const change of ["none", "head", "tree"]) test(`restart rechecks a snapshot without publication (change: ${change})`, async t => {
  const { restart, store, cwd, runId, submission, events } = await interrupt(t, "legacy-" + change);
  const { workflowJson } = await import("../src/server/workflows/store.ts");
  const snapshot = WorkflowContextSnapshotSchema.parse(submission.context);
  delete snapshot.evidence.publication;
  store.updateSubmissionCapture(submission.id, {
    context: workflowJson(snapshot), evidence: workflowJson(snapshot.evidence),
  });
  await restart({ readContextRaw: async (...args) => {
    if (change === "head") gitIn(cwd, "commit", "--allow-empty", "-qm", "new HEAD");
    if (change === "tree") writeFileSync(join(cwd, "README"), "changed after probe");
    return readWorkflowContextRaw(...args);
  } });
  assert.ok(events().includes("capture_auto_resumed"));
  assert.equal(store.listSubmissions(runId).length, 1);
  if (change === "none") {
    await waitFor(() => store.getRun(runId)?.status === "completed", "unchanged capture did not complete");
    return;
  }
  assert.equal(store.getRun(runId)?.currentPhase, "stale_capture");
  assert.equal(store.getRun(runId)?.status, "blocked");
  assert.ok(!events().includes("submission_captured"));
  assert.equal(store.getSubmission(submission.id)?.status, "failed");
  assert.deepEqual(store.getSubmission(submission.id)?.evidence, snapshot.evidence);
});

test("a second restart mid-resume cannot resume the same reservation twice", async t => {
  const { start, restart, store, runId, events } = await interrupt(t, "twice");
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  let reading = false;
  const first = start({ readContextRaw: async (...args) => {
    reading = true;
    await hold;
    return readWorkflowContextRaw(...args);
  } });
  try {
    await waitFor(() => reading, "the first recovery did not reach recapture");
    assert.equal(store.getRun(runId)?.status, "capturing");
    await restart();
  } finally {
    release();
    await first.settleBackgroundWork();
  }
  assert.equal(store.getRun(runId)?.currentPhase, "capture_interrupted");
  assert.equal(events().filter(kind => kind === "capture_resumed").length, 1);
  assert.equal(events().filter(kind => kind === "capture_auto_resumed").length, 1);
});

test("cancellation during the restart probe wins over recovery", async t => {
  const { restart, store, runId, events } = await interrupt(t, "cancel");
  const { captureWorktreeTree } = await import("../src/server/git/worktree-tree.ts");
  await restart({ readPublishedCheckout: async (...args) => {
    const result = await captureWorktreeTree(...args);
    store.cancelRun(runId, "Operator cancelled");
    return result;
  } });
  assert.equal(store.getRun(runId)?.status, "cancelled");
  assert.ok(!events().includes("capture_resumed"));
});

test("a repeated Foreman claim and later restart cannot reopen a refused capture", async t => {
  const { restart, claim, store, cwd, runId, events } = await interrupt(t, "replay", true);
  writeFileSync(join(cwd, "README"), "other changes");
  const owner = await restart();
  assert.equal(store.runSummary(runId)?.captureRestartRefusal, "Working tree changed");
  writeFileSync(join(cwd, "README"), "submitted edits");
  assert.partialDeepStrictEqual(await claim(owner), { claimed: true, state: "already_claimed" });
  await owner.stop();
  await restart();
  assert.equal(store.getRun(runId)?.status, "blocked");
  assert.ok(!events().includes("capture_resumed"));
});

test("a manual retry that wins the restart probe keeps exclusive ownership", async t => {
  const { restart, store, runId, submission, events } = await interrupt(t, "race");
  const { captureWorktreeTree } = await import("../src/server/git/worktree-tree.ts");
  await restart({ readPublishedCheckout: async (...args) => {
    const result = await captureWorktreeTree(...args);
    assert.ok(store.resumeCapture(runId, submission.id, ["capture_interrupted"]));
    return result;
  } });
  assert.equal(store.getRun(runId)?.status, "capturing");
  assert.equal(events().filter(kind => kind === "capture_resumed").length, 1);
  assert.ok(!events().includes("capture_auto_resumed"));
  store.cancelRun(runId, "End manual capture");
});
