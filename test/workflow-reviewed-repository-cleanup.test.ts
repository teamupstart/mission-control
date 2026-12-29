import { shareWorkflowUnit } from "./helpers/workflow-ownership.ts";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import { inflateSync } from "node:zlib";
import type { ProviderLaunch } from "./helpers/local-inspector-accounting-fixture.ts";
import { deferred } from "./helpers/deferred.ts";
import { settleRepositoryArtifacts } from "./helpers/repository-artifacts.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("reviewed-snapshot-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");
after(async () => {
  await settleRepositoryArtifacts();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
const { seed, capture, repository, localExecutor, enableLocalInspector, audit, clean, usage, context, graph } =
  await import("./helpers/local-inspector-accounting-fixture.ts");
const { recoveryFromFrozenEvidence } = await import("../src/server/workflows/evidence-recovery.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { WorkflowEngine } = await import("../src/server/workflows/engine.ts");
const { Registry } = await import("../src/server/registry.ts");
const { getWorkflowPolicy, setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { WorkflowRepositoryArtifactService } = await import("../src/server/workflows/repository-artifact/service.ts");
const { WorkflowCommandArtifactService } = await import("../src/server/workflows/command-artifacts.ts");
const { WorkflowCheckOutcomeSchema, WorkflowContextSnapshotSchema } = await import("../src/shared/protocol.ts");
const { createRepositoryReader } = await import("../src/server/workflows/persona-workload/reader.ts");
const { renumberStoredDevice } = await import("./helpers/renumbered-device.ts");

async function submittedText(launch: ProviderLaunch, signal: AbortSignal) {
  const prefix = "REPOSITORY_MCP_DESCRIPTOR=";
  const path = launch.mcp.args.find(arg => arg.startsWith(prefix))!.slice(prefix.length);
  const descriptor = JSON.parse(readFileSync(path, "utf8"));
  const reader = createRepositoryReader({ ...descriptor, signal: signal, audit: async () => {} });
  const read = await reader.query("read", { path: "submitted.txt" });
  assert.equal(read.status, "ok");
  return read.items[0]!.text!;
}

async function until(condition: () => boolean) {
  const deadline = Date.now() + 15_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "workflow transition timed out");
    await setTimeout(10);
  }
}

test("the registered workflow reset releases its final snapshot and byte charge before retention", async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const store = seed("reset-snapshot", source.repo);
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const baseline = service.status().bytes;
  await capture(store, "submission-reset-snapshot", source);
  const snapshot = service.activeSnapshot("submission-reset-snapshot")!;
  const path = join(home, "workflow-repositories", "digests", snapshot.digest);
  assert.ok(existsSync(path));
  assert.equal(service.status().bytes, baseline + snapshot.artifact.byteCount);

  const registry = new Registry();
  new WorkflowManager(registry, store);
  assert.equal(registry.workflowResetBlocker("note-reset-snapshot"), null);
  registry.clearWorkflowState("note-reset-snapshot");
  assert.equal(store.getRun("run-reset-snapshot"), null);
  await until(() => !existsSync(path) && service.status().bytes === baseline);
  assert.equal(service.artifacts().some(row => row.digest === snapshot.digest), false);
  assert.equal(readFileSync(join(source.repo, "submitted.txt"), "utf8"), "submitted\n");
});

test("the registered workflow reset keeps the digest readable and charged until its last reader lease settles", async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const store = seed("reset-reader", source.repo);
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const registry = new Registry();
  new WorkflowManager(registry, store);
  const baseline = service.status().bytes;
  const submission = "submission-reset-reader";
  await capture(store, submission, source);
  const snapshot = service.activeSnapshot(submission)!;
  const request = { ...snapshot, attemptId: "reset-reader", workloadId: "reset-reader" };
  service.setActiveRequestLookup(() => request);
  const lease = await service.materialize(request, t.signal);
  try {
    assert.equal(registry.workflowResetBlocker("note-reset-reader"), null);
    registry.clearWorkflowState("note-reset-reader");
    await setImmediate(); // Let reset's scheduled cleanup observe the live reader.
    assert.equal(store.getRun("run-reset-reader"), null);
    assert.equal(store.hasActiveRepositoryClaim(submission), false);
    const oid = execFileSync("git", ["-C", source.repo, "rev-parse", "HEAD:submitted.txt"], { encoding: "utf8" }).trim();
    const blob = readFileSync(join(home, "workflow-repositories", "digests", snapshot.digest, oid));
    assert.equal(blob.toString(), "blob 10\0submitted\n");
    assert.deepEqual(inflateSync(readFileSync(join(lease.objectDirectory, "objects", oid.slice(0, 2), oid.slice(2)))), blob);
    assert.equal(service.status().bytes, baseline + snapshot.artifact.byteCount);
  } finally {
    await lease.release();
    service.setActiveRequestLookup(undefined);
  }
  await until(() => !existsSync(join(home, "workflow-repositories", "digests", snapshot.digest)) && service.status().bytes === baseline);
});

test("Inspector pass promptly releases this run, and re-run and rebind readers see their current checkout", async t => {
  enableLocalInspector();
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  setWorkflowPolicy({ checksEnabled: true, repoAllowlist: [source.repo] });
  const single = { nodes: graph.nodes.filter(n => n.id !== "inspect-again"),
    edges: graph.edges.filter(e => e.source !== "inspect-again" && e.target !== "inspect-again")
      .concat({ id: "passed", source: "inspect", sourcePort: "pass", target: "end", targetPort: "terminal" }) };
  const store = seed("review", source.repo, single);
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const id = "submission-review";
  await capture(store, id, source);
  const first = service.activeSnapshot(id)!;
  const path = join(home, "workflow-repositories", "digests", first.digest);
  seed("other", source.repo, single);
  await capture(store, "submission-other", source);
  assert.equal(service.activeSnapshot("submission-other")?.digest, first.digest);
  const request = { ...first, attemptId: "reader", workloadId: "reader" };
  service.setActiveRequestLookup(() => request);
  const lease = await service.materialize(request, new AbortController().signal);
  const registry = new Registry();
  registry.applyDiscovery([{ syntheticId: "session-review", agentSessionId: "note-review", agent: "claude", name: "work", nameSource: "process",
    cwd: source.repo, gitBranch: "feature", gitRoot: source.repo, repoRoot: source.repo, pid: 42, tty: "tty1",
    terminals: [], startedAt: 1 }]);
  const seen: string[] = [];
  const contents: string[] = [];
  const checkouts = new Map([[source.repo, source]]);
  const manager = new WorkflowManager(registry, store, {
    readIntentSnapshot: () => store.getRun("run-review")!.intent!,
    readContextRaw: async (_registry, binding) => {
      const checkout = checkouts.get(binding.sessionCwd!)!;
      const next = { ...context, evidence: { ...context.evidence, headSha: checkout.head, reviewCommit: checkout.head,
        contentTreeOid: checkout.tree } };
      return { raw: next, context: next, repositoryCapture: { checkout: checkout.repo, sourceBase: checkout.base },
        boundary: { noteKey: binding.noteKey, sessionId: binding.sessionId!, headSha: checkout.head, transcriptPath: null,
          transcriptSize: 0, repositoryFingerprint: checkout.head } };
    },
    compactContext: async raw => ({ ...context, evidence: raw.evidence }),
    boundaryChanged: async () => false,
    engine: { repositoryExecutor: localExecutor(store, async launch => {
      seen.push(launch.request.artifact.digest);
      contents.push(await submittedText(launch, t.signal));
      await audit(launch);
      return { verdict: clean, usage };
    }) },
  });
  // Start just the engine. Neither the startup nor hourly retention sweep runs in this test.
  manager.engine.start();
  t.after(() => manager.engine.stop());
  manager.engine.activateSubmission(id);
  await until(() => store.getRun("run-review")?.status === "completed");
  assert.equal(service.activeSnapshot(id), null);
  assert.equal(service.activeSnapshot("submission-other")?.digest, first.digest);
  assert.ok(existsSync(path));
  const outcome = WorkflowCheckOutcomeSchema.parse(store.latestAttemptForNode(id, "inspect")?.output);
  assert.equal(outcome.localInspector?.status, "passed");
  assert.equal(outcome.localInspector.publicationTree, source.tree);
  assert.equal(outcome.localInspector.mergeBase, source.base);
  const summary = store.runDetail("run-review")!.repositoryReview?.snapshot;
  assert.equal(summary?.digest, first.digest);
  const queries = store.repositoryQueries("run-review", 0, 20)?.items;
  assert.equal(queries?.length, 1);
  assert.equal(queries?.[0]?.audit.snapshotDigest, first.digest);
  await service.release("submission-other");
  await service.reconcile();
  assert.ok(existsSync(path));
  assert.ok(existsSync(lease.objectDirectory));
  await lease.release();
  await until(() => !service.artifacts().some(a => a.digest === first.digest));
  assert.deepEqual(store.runDetail("run-review")!.repositoryReview?.snapshot, { ...summary, state: "released" });
  assert.deepEqual(store.repositoryQueries("run-review", 0, 20)?.items, queries);
  assert.equal(service.status().bytes, 0);
  assert.equal(existsSync(path), false);
  assert.equal(readFileSync(join(source.repo, "submitted.txt"), "utf8"), "submitted\n");
  writeFileSync(join(source.repo, "submitted.txt"), "new submission\n");
  const git = (...args: string[]) => execFileSync("git", ["-C", source.repo, ...args], { encoding: "utf8" }).trim();
  git("add", "submitted.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-qm", "fresh review");
  source.head = git("rev-parse", "HEAD");
  source.tree = git("rev-parse", "HEAD^{tree}");
  const release = store.releaseUnusedRepositoryClaims.bind(store);
  let cleanupFailure = false;
  t.mock.method(store, "releaseUnusedRepositoryClaims", (runId: string) => {
    if (!cleanupFailure) {
      cleanupFailure = true;
      throw new Error("injected cleanup transaction failure");
    }
    release(runId);
  });
  const rerun = await manager.submit("binding-review", { requestId: "review-again" });
  assert.ok(cleanupFailure);
  assert.ok(rerun.ok, JSON.stringify(rerun));
  await until(() => seen.length === 2);
  assert.equal(seen[0], first.digest);
  assert.notEqual(seen[1], first.digest);
  await until(() => !service.artifacts().length);
  const reviewed = store.latestAttemptForNode(rerun.value.submission.id, "inspect");
  assert.equal(WorkflowCheckOutcomeSchema.parse(reviewed?.output).localInspector?.publicationTree, source.tree);

  const second = repository();
  t.after(() => rmSync(second.repo, { recursive: true, force: true }));
  writeFileSync(join(second.repo, "submitted.txt"), "rebound checkout\n");
  const secondGit = (...args: string[]) => execFileSync("git", ["-C", second.repo, ...args], { encoding: "utf8" }).trim();
  secondGit("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-qam", "distinct checkout");
  second.head = secondGit("rev-parse", "HEAD");
  second.tree = secondGit("rev-parse", "HEAD^{tree}");
  checkouts.set(second.repo, second);
  setWorkflowPolicy({ checksEnabled: true, repoAllowlist: [source.repo, second.repo] });
  assert.ok(manager.archiveBinding("binding-review").ok);
  registry.applyDiscovery([{ syntheticId: "session-rebound", agent: "claude", name: "second checkout", nameSource: "process",
    cwd: second.repo, gitBranch: "feature", gitRoot: second.repo, repoRoot: second.repo, terminals: [], pid: 43, tty: "ttys-rebound",
    startedAt: 2 }]);
  const rebound = manager.createBinding({ workflowVersionId: "version-review", sessionId: "session-rebound" });
  assert.ok(rebound.ok, JSON.stringify(rebound));
  assert.equal(rebound.value.sessionCwd, second.repo);
  const submitted = await manager.submit(rebound.value.id, { requestId: "review-rebound-checkout" });
  assert.ok(submitted.ok, JSON.stringify(submitted));
  await until(() => store.getRun(submitted.value.run.id)?.status === "completed");
  assert.notEqual(seen[2], seen[1]);
  assert.deepEqual(contents, ["submitted", "new submission", "rebound checkout"]);
  const last = store.latestAttemptForNode(submitted.value.submission.id, "inspect");
  assert.equal(WorkflowCheckOutcomeSchema.parse(last?.output).localInspector?.publicationTree, second.tree);
  assert.notEqual(second.tree, source.tree);
});

test("recovery retains a failed Inspector, an older waiting reader and a downstream reader, then reclaims both rounds idempotently", async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const reader = { id: "reader", kind: "persona" as const, position: { x: 400, y: 0 },
    persona: { sourcePersonaId: "reader", sourceRevision: 1, name: "Reader", description: "", guidanceMarkdown: "Review.",
      runner: null, model: null, repositoryAccess: "read" as const } };
  const custom = { nodes: graph.nodes.filter(n => n.id !== "inspect-again").concat(reader),
    edges: graph.edges.map(e => ({ ...e, source: e.source === "inspect-again" ? "reader" : e.source,
      target: e.target === "inspect-again" ? "reader" : e.target })) };
  const id = "submission-recovery", runId = "run-recovery";
  const store = seed("recovery", source.repo, custom);
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  await capture(store, id, source);
  const original = service.activeSnapshot(id)!;
  const outcome = (status: "passed" | "failed") => ({
    status, slot: "inspector", exitCode: 0, command: null, output: "", truncatedBytes: 0, note: status,
    localInspector: { status, publicationTree: source.tree, baseRef: "origin/main", mergeBase: source.base,
      blockingSeverity: "major", findingCount: 0 },
  });
  store.insertAttempt({ id: "failed-review", submissionId: id, nodeId: "inspect", attempt: 1, state: "running",
    persona: null, inputFingerprint: "before", now: 3 });
  store.finishAttempt("failed-review", { state: "completed", output: outcome("failed") });
  await service.reconcile();
  assert.equal(service.activeSnapshot(id)?.digest, original.digest);

  store.insertAttempt({ id: "waiting-review", submissionId: id, nodeId: "inspect", attempt: 2, state: "queued",
    persona: null, inputFingerprint: "before", now: Date.now() });
  store.setSubmissionState(id, "waiting_for_session");
  const child = "repaired-round";
  store.createRepairSubmission({ id: child, runId, round: 2, triggerKey: child,
    triggerSource: "manual", context: {}, evidence: {}, now: Date.now() });
  writeFileSync(join(source.repo, "repair.txt"), "repair\n");
  await capture(store, child, source);
  const repaired = service.activeSnapshot(child)!;
  assert.notEqual(repaired.digest, original.digest);
  store.insertAttempt({ id: "passed-review", submissionId: child, nodeId: "inspect", attempt: 1,
    state: "running", persona: null, inputFingerprint: "after", now: Date.now() });
  store.finishAttemptWithReceipts("passed-review", { verdict: { verdict: "pass" }, output: outcome("passed"),
    receipts: [{ edgeId: "again", payload: { outcome: "pass" } }] });
  // Normal writes reserve waiting for session actions. Model a persisted waiting reader
  // directly: maintenance must preserve its claim without trying to resume that attempt.
  store.transact(db => db.prepare("UPDATE workflow_node_attempts SET state='waiting' WHERE id=?").run("waiting-review"));
  // Crash boundary: the pass and its outgoing receipt exist, but no reader attempt has been queued.
  await service.reconcile();
  assert.equal(service.activeSnapshot(id)?.digest, original.digest, "the older waiting Inspector still owns its snapshot");
  assert.ok(await service.verify(original, new AbortController().signal));
  store.finishAttempt("waiting-review", { state: "cancelled" });
  await service.reconcile();
  assert.equal(service.activeSnapshot(id), null);
  assert.equal(existsSync(join(home, "workflow-repositories", "digests", original.digest)), false);
  assert.equal(service.activeSnapshot(child)?.digest, repaired.digest);
  store.insertAttempt({ id: "reading", submissionId: child, nodeId: "reader", attempt: 1, state: "running",
    persona: reader.persona, inputFingerprint: "after", now: Date.now() });
  await service.reconcile();
  assert.equal(service.activeSnapshot(child)?.digest, repaired.digest);
  store.finishAttemptWithReceipts("reading", { verdict: { verdict: "pass" }, output: {},
    receipts: [{ edgeId: "end", payload: { outcome: "pass" } }] });
  // An older daemon may have opened the next round before restart. Its new claim is
  // outside the recorded pass, even when it belongs to this same run.
  store.setSubmissionState(child, "completed");
  const next = "later-round";
  store.createRepairSubmission({ id: next, runId, round: 3, triggerKey: next, triggerSource: "manual",
    context: {}, evidence: {}, now: Date.now() });
  writeFileSync(join(source.repo, "repair.txt"), "later submission\n");
  await capture(store, next, source);
  const newest = service.activeSnapshot(next)!;
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    await WorkflowRepositoryArtifactService.forRoot(new WorkflowStore()).reconcile();
  `]);
  assert.equal(service.activeSnapshot(child), null);
  assert.equal(existsSync(join(home, "workflow-repositories", "digests", repaired.digest)), false);
  assert.deepEqual(await service.reconcile(), { deleted: 0, orphans: 0 });
  assert.deepEqual(store.latestAttemptForNode(child, "inspect")?.output, outcome("passed"));
  assert.equal(service.activeSnapshot(next)?.digest, newest.digest);
});

function markEvidenceReady(store: ReturnType<typeof seed>, id: string) {
  const submission = store.getSubmission(id)!;
  store.updateSubmissionCapture(id, { context: submission.context, evidence: submission.evidence,
    readiness: { evaluatorVersion: "criterion_mapped_v1", status: "ready", criteria: [],
      gapCodes: [], warningCodes: [], unavailableReason: null } });
}

async function parkAfterEvidenceDecision(t: TestContext, name: string, inspectorStatus: "passed" | "skipped",
  basis: "coverage_registration" | "substantive" = "coverage_registration") {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const reviewer = { sourcePersonaId: "reviewer", sourceRevision: 1, name: "Reviewer",
    description: "", guidanceMarkdown: "Review.", runner: null, model: null, repositoryAccess: "none" as const };
  const store = seed(name, source.repo, {
    nodes: graph.nodes.map(node => node.id === "inspect-again" ? { id: node.id, position: node.position,
      kind: "persona", persona: reviewer } : node),
    edges: graph.edges,
  });
  const parent = `submission-${name}`, runId = `run-${name}`;
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const baseline = service.status().bytes;
  await capture(store, parent, source);
  store.setRunState(runId, "running", "persona_review", null);
  const original = service.activeSnapshot(parent)!;
  markEvidenceReady(store, parent);
  const inspector = store.insertAttempt({ id: `${name}-pass`, submissionId: parent, nodeId: "inspect",
    attempt: 1, state: "running", persona: null, inputFingerprint: "frozen", now: Date.now() });
  store.finishAttemptWithReceipts(inspector.id, { verdict: { verdict: "pass" },
    output: { status: inspectorStatus, slot: "inspector", exitCode: 0, command: null, output: "", truncatedBytes: 0,
      note: inspectorStatus, localInspector: { status: inspectorStatus, publicationTree: source.tree, baseRef: "origin/main",
        mergeBase: source.base, blockingSeverity: "major", findingCount: 0 } },
    receipts: [{ edgeId: "again", payload: { outcome: "pass" } }] });
  await service.reconcile();
  assert.equal(service.activeSnapshot(parent)?.digest, original.digest, "evidence Persona has yet to decide");
  const feedback = store.insertAttempt({ id: `${name}-feedback`, submissionId: parent, nodeId: "inspect-again",
    attempt: 1, state: "running", persona: reviewer, inputFingerprint: "frozen", now: Date.now() });
  const change = basis === "substantive"
    ? { title: "Correct the submitted file", rationale: "The submitted value is incorrect" }
    : { title: "Register proof", rationale: "Missing coverage" };
  store.finishAttemptWithReceipts(feedback.id, { verdict: { verdict: "fail", summary: change.title,
    requestedChanges: [{ basis, ...change,
      evidence: [{ kind: "goal", quote: "Review" }] }], confidence: 1 }, output: {},
    receipts: [{ edgeId: "repair-again", payload: { outcome: "fail" } }] });
  // For a recoverable verdict, also reconcile in the gap before its return to Session.
  if (basis === "coverage_registration") await service.reconcile();
  store.setSubmissionState(parent, "waiting_for_session");
  if (basis === "coverage_registration") {
    await service.reconcile();
    assert.equal(service.activeSnapshot(parent)?.digest, original.digest, "the run has yet to publish its return phase");
  }
  store.setRunState(runId, "waiting_for_session", "persona_feedback", { outcome: "fail", requestedChanges: [] });
  assert.equal(service.activeSnapshot(parent)?.digest, original.digest);
  await service.reconcile();
  writeFileSync(join(source.repo, "submitted.txt"), "author repair\n");
  return { store, service, original, source, parent, runId, baseline };
}

async function readClaimedFile(service: ReturnType<typeof WorkflowRepositoryArtifactService.forRoot>, id: string, signal: AbortSignal) {
  const snapshot = service.activeSnapshot(id);
  assert.ok(snapshot);
  const request = { ...snapshot, workloadId: id, attemptId: id };
  service.setActiveRequestLookup(() => request);
  try {
    const lease = await service.materialize(request, signal);
    try {
      const reader = createRepositoryReader({ view: lease.descriptor, objectDirectory: lease.objectDirectory,
        gitBinary: "git", workloadId: id, attemptId: id, budgets: {}, signal, audit: async () => {} });
      const read = await reader.query("read", { path: "submitted.txt" });
      assert.equal(read.status, "ok");
      return read.items[0]?.text;
    } finally {
      await lease.release();
    }
  } finally {
    service.setActiveRequestLookup(undefined);
  }
}

test("a substantive failure on ready evidence releases the snapshot and byte charge while parked for repairs", async t => {
  const { store, service, original, parent, runId, baseline } =
    await parkAfterEvidenceDecision(t, "substantive-feedback", "passed", "substantive");
  assert.equal(store.getRun(runId)?.status, "waiting_for_session");
  assert.equal(store.getSubmission(parent)?.status, "waiting_for_session");
  assert.equal(recoveryFromFrozenEvidence(store, store.getRun(runId)!, store.getSubmission(parent)!), null);
  assert.equal(service.activeSnapshot(parent), null);
  assert.equal(existsSync(join(home, "workflow-repositories", "digests", original.digest)), false);
  assert.equal(service.status().bytes, baseline);
});

test("a late coverage verdict from a cancelled Persona cannot reopen a parked round's evidence recovery", async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const reviewers = ["substantive", "late"].map(id => ({
    id, kind: "persona" as const, position: { x: 400, y: 0 },
    persona: { sourcePersonaId: id, sourceRevision: 1, name: id, description: "",
      guidanceMarkdown: "Review.", runner: null, model: null, repositoryAccess: "none" as const },
  }));
  const store = seed("late-audit", source.repo, {
    nodes: [...graph.nodes.filter(n => n.id !== "inspect-again"), ...reviewers],
    edges: [
      { id: "repair", source: "inspect", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      { id: "reviewed", source: "inspect", sourcePort: "pass", target: "end", targetPort: "terminal" },
      ...reviewers.flatMap(({ id }) => [
        { id: `start-${id}`, source: "session", sourcePort: "submitted" as const, target: id, targetPort: "activate" as const },
        { id: `pass-${id}`, source: id, sourcePort: "pass" as const, target: "inspect", targetPort: "activate" as const },
        { id: `return-${id}`, source: id, sourcePort: "fail" as const, target: "session", targetPort: "return_for_changes" as const },
      ]),
    ],
  });
  const id = "submission-late-audit", runId = "run-late-audit";
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const baseline = service.status().bytes;
  await capture(store, id, source);
  markEvidenceReady(store, id);
  const manager = new WorkflowManager(new Registry(), store);
  manager.engine.activateSubmission(id);
  const first = store.latestAttemptForNode(id, "substantive")!;
  const late = store.latestAttemptForNode(id, "late")!;
  assert.ok(store.claimAttempt(first.id, "codex", null));
  assert.ok(store.claimAttempt(late.id, "codex", null));
  const failure = (basis: "substantive" | "coverage_registration") => ({ verdict: "fail", summary: basis,
    requestedChanges: [{ basis, title: basis, rationale: basis, evidence: [{ kind: "goal", quote: "Review" }] }], confidence: 1 });
  store.finishAttemptWithReceipts(first.id, { verdict: failure("substantive"), output: {},
    receipts: [{ edgeId: "return-substantive", payload: { outcome: "fail" } }] });
  manager.engine.activateSubmission(id);
  assert.equal(store.getSubmission(id)?.status, "waiting_for_session");
  assert.equal(store.getAttempt(late.id)?.state, "running");
  await service.reconcile();
  assert.equal(service.activeSnapshot(id), null);
  assert.equal(service.status().bytes, baseline);
  const verdict = failure("coverage_registration");
  store.finishAttempt(late.id, { state: "cancelled", verdict, error: "Audit-only result after the submission stopped" });
  assert.deepEqual(store.getAttempt(late.id)?.verdict, verdict);
  assert.equal(recoveryFromFrozenEvidence(store, store.getRun(runId)!, store.getSubmission(id)!), null);
});

async function captureWithMissingCoverage(t: TestContext, name: string, mappingFailed: boolean) {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const store = seed(name, source.repo);
  const id = `submission-${name}`;
  const baseline = WorkflowRepositoryArtifactService.forRoot(store).status().bytes;
  await capture(store, id, source);
  const submission = store.getSubmission(id)!;
  const frozen = WorkflowContextSnapshotSchema.parse(submission.context);
  const criterion = { id: "submitted-file", text: "Review the submitted file", material: true, suggestedProofClass: null };
  const { workflowJson } = await import("../src/server/workflows/store.ts");
  if (mappingFailed) {
    frozen.reconciliation = { version: 1, status: "failed", method: "semantic", fingerprint: "f".repeat(64),
      attempts: 2, cause: "transport", error: "Mapping provider unavailable" };
  }
  store.updateSubmissionCapture(id, { evidence: submission.evidence,
    context: workflowJson({ ...frozen, canonicalCriteria: [criterion] }),
    readiness: { evaluatorVersion: "criterion_mapped_v1", status: "gaps", criteria: [{
      criterionId: criterion.id, criterion: criterion.text, material: true, matchedClientCriterionId: null,
      authorProofClass: null, suggestedProofClass: null, links: [], gaps: ["missing_coverage"], warnings: [],
    }], gapCodes: ["missing_coverage"], warningCodes: [], unavailableReason: null },
  });
  return { store, source, id, baseline };
}

for (const mappingFailed of [true, false]) test(mappingFailed
  ? "a parked submission with failed criterion mapping retains its readable original digest"
  : "missing coverage without a mapping failure releases the parked round's snapshot and byte charge", async t => {
  const { store, source, id, baseline } = await captureWithMissingCoverage(t, `parked-mapping-${mappingFailed}`, mappingFailed);
  await verifyParkedRecoveryInput(t, store, source.repo, id, baseline, mappingFailed ? "mapping" : null);
});

async function prepareReattachment(t: TestContext, name: string, delivery: "confirmed" | "uncertain" | "none",
  confirmation?: Promise<void>) {
  const parked = delivery === "none" ? "failed" : "waiting_for_session";
  const runId = `run-${name}`, id = `submission-${name}`;
  const { store, source, baseline } = delivery === "confirmed"
    ? await parkAfterEvidenceDecision(t, name, "passed")
    : await captureWithMissingCoverage(t, name, true);
  enableLocalInspector();
  const previousPolicy = getWorkflowPolicy();
  setWorkflowPolicy({ checksEnabled: true, liveEnabled: true, repoAllowlist: [source.repo] });
  t.after(() => { setWorkflowPolicy(previousPolicy); });
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const original = service.activeSnapshot(id)!;
  const registry = new Registry();
  registry.applyDiscovery([name, `${name}-replacement`].map((session, index) => ({
    syntheticId: `session-${session}`, agent: "claude", name: session, nameSource: "process",
    cwd: source.repo, gitBranch: "feature", gitRoot: source.repo, repoRoot: source.repo, pid: 42 + index,
    tty: `tty${index}`, terminals: [], startedAt: 1,
  })));
  const manager = new WorkflowManager(registry, store, {
    compactContext: async raw => ({ ...context, evidence: raw.evidence }),
    inject: async (session, payload) => {
      assert.equal(session.id, `session-${name}-replacement`);
      assert.equal(payload, "Repair the submission");
      await confirmation;
      return { ok: delivery === "confirmed", pasted: true, submitVerified: delivery === "confirmed" };
    },
  });
  store.setSubmissionState(id, parked);
  if (parked === "failed") {
    store.setRunState(runId, "blocked", "evidence_reconciliation_error", { submissionId: id, error: "Mapping failed" });
  } else {
    store.setRunState(runId, "waiting_for_session", "persona_feedback", { outcome: "fail", requestedChanges: [] });
  }
  await service.reconcile();
  const before = manager.run(runId);
  assert.ok(before.kind === "found");
  const recovery = delivery === "confirmed" ? "review" : "mapping";
  assert.equal(before.detail.evidenceRecovery?.kind, recovery);
  assert.equal(await readClaimedFile(service, id, t.signal), "submitted");

  shareWorkflowUnit(store, `binding-${name}`, `session-${name}-replacement`);
  const packetId = `feedback-${name}`;
  if (delivery !== "none") {
    store.prepareDelivery({ id: packetId, runId, submissionId: id, kind: "persona_feedback",
      sessionId: `session-${name}`, noteKey: `note-${name}`, payload: "Repair the submission", payloadSha256: "a".repeat(64) });
    store.orphanBinding(`binding-${name}`, "session_disappeared");
  }
  async function reattach() {
    assert.equal(manager.reattach(`binding-${name}`, `session-${name}-replacement`).ok, true);
    const after = manager.run(runId);
    assert.ok(after.kind === "found");
    assert.equal(after.detail.run.currentPhase, "reattached_resubmit_required");
    assert.equal(after.detail.evidenceRecovery, null);
    assert.equal(store.hasActiveRepositoryClaim(id), false);
    await until(() => !existsSync(join(home, "workflow-repositories", "digests", original.digest)) && service.status().bytes === baseline);
    return after.detail.run;
  }
  return { store, source, id, runId, manager, service, original, baseline, reattach, recovery, packetId };
}

test("reconciliation releases a parked snapshot when only the saved reattachment event requires a fresh round", async t => {
  const name = "reattachment-event-cleanup";
  const { store, manager, service, original, baseline, id, runId, packetId } = await prepareReattachment(t, name, "uncertain");
  // Reattachment commits, but its immediate cleanup fails before releasing the claim.
  t.mock.method(store, "releaseUnusedRepositoryClaims", () => { throw new Error("interrupt reattachment cleanup"); }, { times: 1 });
  const rebound = manager.reattach(`binding-${name}`, `session-${name}-replacement`);
  assert.ok(rebound.ok);
  const held = store.getDelivery(packetId)!;
  assert.equal(held.state, "refused");
  assert.equal(held.deliveredAt, null);

  // Replay the persisted state of an older daemon that overwrote the phase with feedback.
  const parked = store.setRunState(runId, "waiting_for_session", "persona_feedback", { deliveryId: packetId });
  assert.equal(parked.currentPhase, "persona_feedback");
  assert.deepEqual(store.currentRoundReattachment(runId), { priorNoteKey: held.noteKey, noteKey: rebound.value.noteKey });
  const submission = store.getSubmission(id)!;
  assert.equal(submission.status, "waiting_for_session");
  assert.equal(recoveryFromFrozenEvidence(store, parked, submission)?.kind, "mapping");
  assert.equal(service.activeSnapshot(id)?.digest, original.digest);
  assert.equal(service.status().bytes, baseline + original.artifact.byteCount);

  await service.reconcile();
  assert.equal(store.hasActiveRepositoryClaim(id), false, "reconciliation must release the parked claim");
  assert.equal(existsSync(join(home, "workflow-repositories", "digests", original.digest)), false);
  assert.equal(service.status().bytes, baseline);
  const reconciled = store.getRun(runId)!;
  assert.equal(reconciled.status, "waiting_for_session");
  assert.equal(reconciled.currentPhase, "persona_feedback");
  assert.deepEqual(store.listDeliveries(runId), [held]);
  assert.deepEqual(store.listSubmissions(runId).map(row => row.id), [id]);
});

test("reattaching a failed submission cancels its scheduled repository retry and reclaims the digest before resubmission", async t => {
  const { store, id, runId, service, original, reattach } = await prepareReattachment(t, "reattached-failed-retry", "none");
  const retryAt = Date.now() + 60_000;
  const reader = store.insertAttempt({ id: "reattach-reader", submissionId: id, nodeId: "inspect", attempt: 1,
    state: "retry_wait", retryAt, persona: null, inputFingerprint: "scheduled", now: Date.now() });
  await service.reconcile();
  assert.equal(store.getAttempt(reader.id)?.retryAt, retryAt);
  assert.equal(store.getAttempt(reader.id)?.state, "retry_wait");
  assert.equal(service.activeSnapshot(id)?.digest, original.digest);
  const run = await reattach();
  assert.equal(store.getAttempt(reader.id)?.state, "cancelled");
  assert.equal(store.getAttempt(reader.id)?.retryAt, null);
  assert.equal(store.getSubmission(id)?.status, "failed");
  assert.equal(run.status, "waiting_for_session");
  assert.equal(store.latestSubmissionIdentity(runId)?.id, id);
});

for (const delivery of ["confirmed", "uncertain"] as const) test(delivery === "confirmed"
  ? "confirmed feedback restores the resubmission phase from the reattachment event and leaves the old claim released"
  : "operator resolution of uncertain feedback restores the resubmission phase from the reattachment event and leaves the old claim released", async t => {
  const name = `reattached-feedback-${delivery}`;
  const { store, source, id, runId, manager, service, original, reattach, recovery, packetId } = await prepareReattachment(t, name, delivery);
  const after = await reattach();
  async function replayOldFeedbackPhase() {
    // Older daemons could persist the feedback phase after the binding was reattached.
    store.setRunState(runId, "waiting_for_session", "persona_feedback", { deliveryId: packetId });
    const replayed = manager.run(runId);
    assert.ok(replayed.kind === "found");
    assert.equal(replayed.detail.run.currentPhase, "persona_feedback");
    assert.deepEqual(store.currentRoundReattachment(runId), after.gateState);
    assert.equal(replayed.detail.evidenceRecovery, null);
    assert.equal((await manager.recoverEvidence(runId, id, "recover-old")).ok, false);
    assert.equal(store.reserveEvidenceRecovery({ id: `stale-child-${name}`, runId, parentId: id,
      requestId: "stale-reservation", reason: recovery, now: Date.now() }), null);
    assert.equal(store.listSubmissions(runId).length, 1);
  }

  if (delivery === "confirmed") await replayOldFeedbackPhase();
  const binding = store.getBinding(`binding-${name}`)!;
  const retried = await manager.retryDelivery(packetId, { requestId: "confirm-new-target",
    expectedSessionId: binding.sessionId!, expectedNoteKey: binding.noteKey });
  assert.ok(retried.ok);
  assert.equal(retried.value.state, delivery === "confirmed" ? "delivered" : "uncertain");
  if (delivery === "uncertain") {
    await replayOldFeedbackPhase();
    const pending = store.getDelivery(packetId)!;
    assert.equal(pending.state, "uncertain");
    assert.equal(pending.deliveredAt, null);
    const resolved = await manager.resolveDelivery(packetId, { requestId: "resolve-feedback", resolution: "mark_delivered" });
    assert.ok(resolved.ok);
  }
  const receipt = store.getDelivery(packetId)!;
  assert.equal(receipt.submissionId, store.latestSubmissionIdentity(runId)?.id);
  assert.equal(receipt.state, "delivered");
  assert.ok(receipt.deliveredAt);
  const delivered = manager.run(runId);
  assert.ok(delivered.kind === "found");
  assert.equal(delivered.detail.evidenceRecovery, null);
  assert.equal(delivered.detail.run.status, "waiting_for_session");
  assert.equal(delivered.detail.run.currentPhase, "reattached_resubmit_required");
  assert.deepEqual(delivered.detail.run.gateState, after.gateState);
  assert.equal(store.hasActiveRepositoryClaim(id), false);

  writeFileSync(join(source.repo, "submitted.txt"), "replacement checkout\n");
  const fresh = await manager.resubmit(runId, { requestId: `fresh-${name}`, resubmitUnchanged: true });
  assert.ok(fresh.ok, JSON.stringify(fresh));
  assert.equal(fresh.value.submission.round, 2);
  assert.equal(fresh.value.submission.segment, 0);
  assert.equal(store.currentRoundReattachment(runId), null);
  const snapshot = service.activeSnapshot(fresh.value.submission.id);
  assert.ok(snapshot);
  assert.notEqual(snapshot.digest, original.digest);
  assert.equal(await readClaimedFile(service, fresh.value.submission.id, t.signal), "replacement checkout");
  store.cancelRun(runId, "test complete");
  await service.reconcile();
});

for (const delivery of ["confirmed", "uncertain"] as const) test(delivery === "confirmed"
  ? "confirming old feedback after a fresh review starts records delivery and preserves the new round and snapshot"
  : "operator resolution of uncertain old feedback records delivery and preserves the new round and snapshot", async t => {
  const name = `late-feedback-after-resubmission-${delivery}`;
  const confirmation = delivery === "confirmed" ? deferred() : null;
  const { store, source, id, runId, manager, service, original, reattach, packetId } =
    await prepareReattachment(t, name, delivery, confirmation?.promise);
  await reattach();
  const binding = store.getBinding(`binding-${name}`)!;
  const pending = manager.retryDelivery(packetId, { requestId: "delayed-confirmation",
    expectedSessionId: binding.sessionId!, expectedNoteKey: binding.noteKey });
  if (confirmation) {
    t.after(async () => { confirmation.resolve(); await pending; });
    await until(() => store.getDelivery(packetId)?.state === "sending");
  } else {
    const retried = await pending;
    assert.ok(retried.ok);
    assert.equal(retried.value.state, "uncertain");
  }

  writeFileSync(join(source.repo, "submitted.txt"), "fresh review\n");
  const fresh = await manager.resubmit(runId, { requestId: "start-fresh", resubmitUnchanged: true });
  assert.ok(fresh.ok, JSON.stringify(fresh));
  const submission = fresh.value.submission;
  assert.equal(submission.round, 2);
  assert.equal(store.currentRoundReattachment(runId), null);
  const before = store.getRun(runId)!;
  assert.equal(before.status, "running");
  const snapshot = service.activeSnapshot(submission.id)!;
  assert.notEqual(snapshot.digest, original.digest);

  if (confirmation) {
    confirmation.resolve();
    assert.ok((await pending).ok);
  } else {
    const packet = store.getDelivery(packetId)!;
    const currentBinding = store.getBinding(before.bindingId)!;
    assert.equal(packet.state, "uncertain");
    assert.equal(packet.sessionId, currentBinding.sessionId);
    assert.equal(packet.noteKey, currentBinding.noteKey);
    const resolved = await manager.resolveDelivery(packetId, { requestId: "resolve-old-feedback", resolution: "mark_delivered" });
    assert.ok(resolved.ok);
  }
  const receipt = store.getDelivery(packetId)!;
  assert.equal(receipt.submissionId, id);
  assert.equal(receipt.state, "delivered");
  assert.ok(receipt.deliveredAt);
  const after = store.getRun(runId)!;
  assert.equal(after.status, before.status);
  assert.equal(after.currentPhase, before.currentPhase);
  assert.equal(store.latestSubmissionIdentity(runId)?.id, submission.id);
  await service.reconcile();
  assert.equal(service.activeSnapshot(submission.id)?.digest, snapshot.digest);
  assert.equal(await readClaimedFile(service, submission.id, t.signal), "fresh review");
  store.cancelRun(runId, "test complete");
  await service.reconcile();
});

test("an Inspector-only round clears the reattachment cutoff and retains its readable PR head during review", async t => {
  const name = "reattached-bypass";
  const { store, source, id, runId, service, reattach } = await prepareReattachment(t, name, "none");
  store.transact(db => db.prepare("UPDATE workflow_versions SET completion_policy_json=? WHERE id=?")
    .run(JSON.stringify({ kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait" }), `version-${name}`));
  await reattach();
  const git = (...args: string[]) => execFileSync("git", ["-C", source.repo, ...args], { encoding: "utf8" }).trim();
  const remote = tempDir("inspector-pr-remote-");
  t.after(() => rmSync(remote, { recursive: true, force: true }));
  git("init", "--bare", "-q", remote);
  writeFileSync(join(source.repo, "submitted.txt"), "inspector repair\n");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-qam", "inspector repair");
  git("push", "-q", remote, "HEAD:refs/heads/repair");
  const head = git("-C", remote, "rev-parse", "refs/heads/repair");
  const gate = { prKey: "owner/repo#44", prUrl: "https://github.com/owner/repo/pull/44",
    targetHeadSha: source.head, failedHeadSha: source.head, enteredAt: 2, lastObservedAt: 3,
    observedHeadSha: head, reviewPosture: "live" as const, waitReason: "findings" as const, findingFingerprints: ["finding"] };
  store.setRunState(runId, "waiting_for_new_head", "inspector_findings", gate);
  assert.ok(store.currentRoundReattachment(runId));
  const round = store.createInspectorOnlySubmission({ id: "bypass-reattached", runId, triggerKey: `inspector:${runId}:${head}`,
    newHeadSha: head, failedHeadSha: source.head, priorFindingFingerprints: gate.findingFingerprints,
    bypassReason: "Inspector-only repair", expectedState: gate, state: { ...gate, targetHeadSha: head, waitReason: "review_pending" },
    now: Date.now() });
  assert.ok(round);
  assert.equal(round.submission.round, 2);
  assert.equal(round.submission.mode, "inspector_only");

  // GitHub Inspector reads its pinned commit while the checkout can keep changing.
  writeFileSync(join(source.repo, "submitted.txt"), "unreviewed edit\n");
  await service.reconcile();
  assert.equal(store.currentRoundReattachment(runId), null);
  const run = store.getRun(runId)!;
  assert.equal(run.status, "waiting_for_inspector");
  assert.equal(run.currentPhase, "inspector_review");
  const pending = store.latestSubmission(runId)!;
  assert.equal(pending.prHeadSha, head);
  assert.equal(git("-C", remote, "show", `${pending.prHeadSha}:submitted.txt`), "inspector repair");
  assert.equal(service.activeSnapshot(pending.id), null);
  assert.equal(service.activeSnapshot(id), null);
});

test("failure to record the reattachment cutoff rolls back the binding, delivery hold and run phase and retains the recoverable snapshot", async t => {
  const name = "reattachment-rollback";
  const { store, manager, source, service, original, runId, id, packetId } = await prepareReattachment(t, name, "none");
  const binding = store.getBinding(`binding-${name}`)!;
  const replacement = `session-${name}-replacement`;
  const { delivery } = store.prepareDelivery({ id: packetId, runId, submissionId: id, kind: "persona_feedback",
    sessionId: binding.sessionId!, noteKey: binding.noteKey, payload: "Repair the submission", payloadSha256: "a".repeat(64) });
  const run = store.getRun(runId)!;
  const events = store.listEvents(runId);
  const append = store.appendEvent.bind(store);
  t.mock.method(store, "appendEvent", (...args: Parameters<typeof append>) => {
    if (args[1] === "binding_reattached") {
      assert.equal(store.getBinding(binding.id)?.sessionId, replacement);
      assert.equal(store.getDelivery(packetId)?.error, "reattach_confirmation_required");
      assert.equal(store.getRun(runId)?.currentPhase, "reattached_resubmit_required");
      throw new Error("injected cutoff write failure");
    }
    return append(...args);
  });
  assert.throws(() => manager.reattach(binding.id, replacement), /injected cutoff write failure/);
  assert.deepEqual(store.getBinding(binding.id), binding);
  assert.deepEqual(store.getDelivery(packetId), delivery);
  assert.deepEqual(store.getRun(runId), run);
  assert.deepEqual(store.listEvents(runId), events);
  assert.equal(store.currentRoundReattachment(runId), null);
  writeFileSync(join(source.repo, "submitted.txt"), "changed after rollback\n");
  await service.reconcile();
  const after = manager.run(runId);
  assert.ok(after.kind === "found");
  assert.equal(after.detail.evidenceRecovery?.kind, "mapping");
  assert.equal(service.activeSnapshot(id)?.digest, original.digest);
  assert.equal(await readClaimedFile(service, id, t.signal), "submitted");
  store.cancelRun(runId, "test complete");
  await service.reconcile();
});

async function verifyParkedRecoveryInput(t: TestContext, store: ReturnType<typeof seed>, checkout: string,
  id: string, baseline: number, recovery: "mapping" | "publication" | "selection" | null) {
  const runId = store.getSubmission(id)!.runId;
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const original = service.activeSnapshot(id)!;
  assert.equal(service.status().bytes, baseline + original.artifact.byteCount);
  store.setSubmissionState(id, "waiting_for_session");
  store.setRunState(runId, "waiting_for_session", "persona_feedback", { outcome: "fail", requestedChanges: [] });
  writeFileSync(join(checkout, "submitted.txt"), "changed during repairs\n");
  await service.reconcile();
  const run = store.getRun(runId)!;
  const parked = store.getSubmission(id)!;
  assert.equal(run.status, "waiting_for_session");
  assert.equal(parked.status, "waiting_for_session");
  assert.equal(recoveryFromFrozenEvidence(store, run, parked)?.kind ?? null, recovery);
  if (recovery) {
    assert.equal(service.activeSnapshot(id)?.digest, original.digest);
    assert.equal(await readClaimedFile(service, id, t.signal), "submitted");
  } else {
    assert.equal(service.activeSnapshot(id), null);
    assert.equal(existsSync(join(home, "workflow-repositories", "digests", original.digest)), false);
    assert.equal(service.status().bytes, baseline);
  }
  store.cancelRun(runId, "test complete");
  await service.reconcile();
}

for (const pending of [true, false]) test(pending
  ? "a parked round awaiting publication classification retains its readable original digest"
  : "an unclassified criterion releases its snapshot while parked without a pending Pull Request action", async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const name = `parked-publication-${pending}`;
  const store = seed(name, source.repo, pending ? {
    nodes: [...graph.nodes.filter(n => n.id !== "inspect-again"),
      { id: "pr", kind: "session_action", position: { x: 400, y: 0 }, action: {
        sourceSessionActionId: "builtin:pull-request", sourceRevision: 1, name: "Pull Request",
        description: "", promptMarkdown: "Open the pull request", requiredSkillId: null,
        completion: { kind: "pull_request" },
      } }],
    edges: [...graph.edges.filter(edge => edge.target === "inspect" || edge.id === "repair"),
      { id: "publish", source: "inspect", sourcePort: "pass", target: "pr", targetPort: "activate" },
      { id: "end", source: "pr", sourcePort: "complete", target: "end", targetPort: "terminal" }],
  } : graph);
  const id = `submission-${name}`, runId = `run-${name}`;
  const baseline = WorkflowRepositoryArtifactService.forRoot(store).status().bytes;
  await capture(store, id, source);
  // Both graphs have the same pre-classification criterion without fulfillment timing.
  const text = "Open the pull request";
  store.freezeRunCriteria(runId, { intentFingerprint: store.getRun(runId)!.intent!.fingerprint,
    constraints: [], acceptanceCriteria: [text],
    canonicalCriteria: [{ id: "publish", text, material: true, suggestedProofClass: null }],
    compaction: { status: "model", runner: "claude", model: "fixture", error: null },
    compactedFromSubmissionId: id, compactedAt: Date.now() });
  await verifyParkedRecoveryInput(t, store, source.repo, id, baseline, pending ? "publication" : null);
});

for (const resolves of [true, false]) test(resolves
  ? "a parked round with recoverable ambiguous inherited coverage retains its readable original digest"
  : "an unresolved inherited selection releases its snapshot and byte charge while parked", async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const { WorkflowStore, workflowJson } = await import("../src/server/workflows/store.ts");
  const { stageAgentWorkflowEvidence, captureSubmissionTextArtifacts, inheritSubmissionEvidence } =
    await import("../src/server/workflows/images.ts");
  const name = `parked-selection-${resolves}`, parent = `submission-${name}`, runId = `run-${name}`;
  const criterion = { id: "submitted-file", text: "Review the submitted file", material: true, suggestedProofClass: null };
  const candidates = ["file-review", "other-review"];
  await stageAgentWorkflowEvidence({ store: new WorkflowStore(), noteKey: `note-${name}`, fallbackRoot: source.repo,
    task: { repoRoot: source.repo, worktreePath: source.repo, baseSha: source.base, extraRepos: [] },
    images: [], commandOutputs: [{ kind: "command", clientItemId: "proof", command: "check-file", exitCode: 0,
      output: "passed", caption: "Submitted file check", repositoryScope: "all" }],
    coverage: candidates.map(clientCriterionId => ({ clientCriterionId, criterion: criterion.text,
      proofClass: "focused_execution", repositoryScope: "all", links: [{ clientItemId: "proof", role: "execution" }] })),
  });
  const store = seed(name, source.repo);
  await captureSubmissionTextArtifacts(store, parent);
  const mappings = (ids: string[]) => [{ criterionId: criterion.id, matchedClientCriterionIds: ids }];
  const parentChoices = resolves ? ["file-review"] : candidates;
  const childMappings = mappings(resolves ? candidates : []);
  const reviewContext = { ...context, canonicalCriteria: [criterion] };
  store.updateSubmissionCapture(parent, { evidence: workflowJson(context.evidence),
    context: workflowJson({ ...reviewContext, criterionMappings: mappings(parentChoices) }), status: "waiting_for_session" });
  const id = `${name}-round-2`;
  const round = store.createRepairSubmission({ id, runId, round: 2, triggerKey: id, triggerSource: "manual",
    context: {}, evidence: {}, now: Date.now() });
  await inheritSubmissionEvidence(store, round.submission);
  assert.deepEqual(store.listSubmissionCoverage(id).map(c => [c.clientCriterionId, c.inheritedFromSubmissionId]).sort(),
    candidates.map(candidate => [candidate, parent]));
  const baseline = WorkflowRepositoryArtifactService.forRoot(store).status().bytes;
  await capture(store, id, source);
  const frozen = store.getSubmission(id)!;
  // The old evaluator recorded ambiguity. Replay carries the parent's selection.
  // a child with no matching mapping cannot use either competing declaration.
  store.updateSubmissionCapture(id, { evidence: frozen.evidence,
    context: workflowJson({ ...WorkflowContextSnapshotSchema.parse(frozen.context), canonicalCriteria: [criterion],
      criterionMappings: childMappings }),
    readiness: { evaluatorVersion: "criterion_mapped_v1", status: "gaps", gapCodes: ["ambiguous_mapping"],
      warningCodes: [], unavailableReason: null, criteria: [{ criterionId: criterion.id, criterion: criterion.text,
        material: true, matchedClientCriterionId: null, authorProofClass: null, suggestedProofClass: null,
        links: [], gaps: ["ambiguous_mapping"], warnings: [] }] },
  });
  const { submissionCoverageSelection } = await import("../src/server/workflows/coverage-selection.ts");
  const selection = submissionCoverageSelection(store, store.getSubmission(id)!);
  assert.ok(selection);
  assert.deepEqual(selection.criteria, mappings(parentChoices));
  if (!resolves) {
    const { evaluateWorkflowEvidenceReadiness } = await import("../src/shared/workflow.ts");
    const replay = evaluateWorkflowEvidenceReadiness({ canonicalCriteria: [criterion], criterionMappings: childMappings,
      coverage: store.listSubmissionCoverage(id), evidence: store.submissionFrozenEvidenceIdentities(id), selection });
    assert.deepEqual(replay.criteria[0]?.contestedClientCriterionIds, candidates);
    assert.ok(replay.warningCodes.includes("ambiguous_mapping"));
    assert.equal(replay.criteria[0]?.matchedClientCriterionId, null);
  }
  await verifyParkedRecoveryInput(t, store, source.repo, id, baseline, resolves ? "selection" : null);
});

test("Inspector pass protects a pending evidence decision and its recovery child reads the original digest after capture retry", async t => {
  const { store, service, parent, runId, original } = await parkAfterEvidenceDecision(t, "recover-return", "passed");
  assert.equal(service.activeSnapshot(parent)?.digest, original.digest);
  const child = "recovered-feedback";
  assert.ok(store.reserveEvidenceRecovery({ id: child, runId, parentId: parent, reason: "review",
    requestId: child, now: Date.now() }));
  await service.reconcile();
  // Interrupt before inheritance, when only the parent can supply the child's input.
  store.setSubmissionState(child, "failed");
  store.setRunState(runId, "blocked", "capture_interrupted", { error: "Restart" });
  await service.reconcile();
  assert.equal(await readClaimedFile(service, parent, t.signal), "submitted");
  assert.ok(store.resumeCapture(runId, child, ["capture_interrupted"]));
  assert.equal(store.inheritRepositoryClaim(child), original.digest);
  const frozen = store.getSubmission(parent)!;
  store.commitRepositoryCaptureActivation({ submissionId: child, digest: original.digest, capture: {
    context: frozen.context, evidence: frozen.evidence, readiness: frozen.readiness ?? null,
    fingerprint: frozen.evidenceFingerprint, repositoryFingerprint: frozen.repositoryFingerprint!,
  } });
  assert.equal(await readClaimedFile(service, child, t.signal), "submitted");
  store.cancelRun(runId, "test complete");
  await service.reconcile();
  assert.equal(service.artifacts().some(row => row.digest === original.digest), false);
});

test("a fresh round releases the previously recoverable claim while preserving its scheduled reader and readable snapshot", async t => {
  // No Inspector pass can reclaim this claim. Starting round two supersedes it.
  const { store, service, source, original, parent, runId, baseline } =
    await parkAfterEvidenceDecision(t, "fresh-after-recovery", "skipped");
  assert.equal(service.activeSnapshot(parent)?.digest, original.digest);
  const id = "fresh-instead-of-recovery";
  store.createRepairSubmission({ id, runId, round: 2, triggerKey: id, triggerSource: "manual",
    context: {}, evidence: {}, now: Date.now() });
  await capture(store, id, source);
  store.setRunState(runId, "running", "persona_review", null);
  const fresh = service.activeSnapshot(id)!;
  assert.notEqual(fresh.digest, original.digest);
  const now = Date.now();
  const retryAt = now + 60_000;
  const reader = store.insertAttempt({ id: "fresh-inspector-retry", submissionId: id, nodeId: "inspect",
    attempt: 1, state: "retry_wait", retryAt, persona: null, inputFingerprint: "fresh", now });
  assert.equal(service.activeSnapshot(parent)?.digest, original.digest);
  await service.reconcile();
  assert.equal(service.activeSnapshot(parent), null);
  assert.equal(existsSync(join(home, "workflow-repositories", "digests", original.digest)), false);
  assert.equal(service.status().bytes, baseline + fresh.artifact.byteCount);
  assert.equal(store.getRun(runId)?.status, "running");
  assert.equal(store.getSubmission(id)?.status, "running");
  const scheduled = store.getAttempt(reader.id)!;
  assert.equal(scheduled.state, "retry_wait");
  assert.equal(scheduled.retryAt, retryAt);
  assert.equal(service.activeSnapshot(id)?.digest, fresh.digest);
  assert.equal(await readClaimedFile(service, id, t.signal), "author repair");
  store.cancelRun(runId, "test complete");
  await service.reconcile();
});

test("a pass on one of two mutually exclusive Inspector branches reclaims the snapshot when the final downstream reader finishes before End", async t => {
  enableLocalInspector();
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: false }));
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  setWorkflowPolicy({ checksEnabled: true, repoAllowlist: [source.repo] });
  const id = "submission-branches", runId = "run-branches";
  const store = seed("branches", source.repo, {
    nodes: [
      ...graph.nodes,
      { id: "reader", kind: "persona", position: { x: 400, y: 0 }, persona: {
        sourcePersonaId: "reader", sourceRevision: 1, name: "Reader", description: "", guidanceMarkdown: "Review.",
        runner: "codex", model: "gpt-5.6-sol", repositoryAccess: "read",
      } },
      { id: "route", kind: "check", slot: "test", position: { x: 100, y: 0 } },
      { id: "tail", kind: "check", slot: "lint", position: { x: 500, y: 0 } },
    ],
    edges: [
      { id: "start", source: "session", sourcePort: "submitted", target: "route", targetPort: "activate" },
      { id: "selected", source: "route", sourcePort: "pass", target: "inspect", targetPort: "activate" },
      { id: "alternate", source: "route", sourcePort: "fail", target: "inspect-again", targetPort: "activate" },
      { id: "selected-reader", source: "inspect", sourcePort: "pass", target: "reader", targetPort: "activate" },
      { id: "reader-repair", source: "reader", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      { id: "reader-pass", source: "reader", sourcePort: "pass", target: "tail", targetPort: "activate" },
      { id: "selected-end", source: "tail", sourcePort: "pass", target: "end", targetPort: "terminal" },
      ...graph.edges.filter(e => e.sourcePort === "fail" || e.source === "inspect-again"),
    ],
  });
  await capture(store, id, source);
  markEvidenceReady(store, id);
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const digest = service.activeSnapshot(id)!.digest;
  const tail = deferred();
  const finishReader = deferred();
  let reading = false;
  const manager = new WorkflowManager(new Registry(), store, {
    engine: { checkSchedule: async run => {
      if (store.latestAttemptForNode(id, "tail")) await tail.promise;
      return run();
    }, repositoryExecutor: localExecutor(store, async launch => {
      await audit(launch);
      if (launch.request.accounting.purpose === "persona_review") {
        reading = true;
        await finishReader.promise;
        return { verdict: { verdict: "pass", summary: "Reviewed", approvalDetails: { reason: "Verified", evidence: [] }, confidence: 1 }, usage };
      }
      return { verdict: clean, usage };
    }) },
  });
  manager.engine.start();
  t.after(() => { finishReader.resolve(); tail.resolve(); return manager.engine.stop(); });
  manager.engine.activateSubmission(id);
  await until(() => reading);
  assert.equal(store.latestAttemptForNode(id, "reader")?.state, "running");
  assert.equal(service.activeSnapshot(id)?.digest, digest);
  assert.ok(existsSync(join(home, "workflow-repositories", "digests", digest)));
  finishReader.resolve();
  await until(() => !!store.latestAttemptForNode(id, "tail"));
  assert.equal(store.latestAttemptForNode(id, "reader")?.state, "completed");
  const passed = store.latestAttemptForNode(id, "inspect");
  assert.equal(WorkflowCheckOutcomeSchema.parse(passed?.output).localInspector?.status, "passed");
  assert.equal(store.latestAttemptForNode(id, "inspect-again"), null);
  const version = store.getWorkflowVersionById("version-branches")!;
  assert.equal(store.localReviewState(runId, version).kind, "pending", "publication still requires every Inspector");
  assert.equal(store.hasActiveRepositoryClaim(id), false, "the unselected Inspector cannot consume this snapshot");
  await until(() => !service.artifacts().some(row => row.digest === digest));
  assert.equal(existsSync(join(home, "workflow-repositories", "digests", digest)), false);
  assert.equal(store.getSubmission(id)?.status, "running");
  tail.resolve();
  await until(() => store.getRun(runId)?.status === "completed");
});

test("consecutive Local Inspector failures with ready evidence release distinct snapshots while idle awaiting repair", async t => {
  enableLocalInspector();
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  setWorkflowPolicy({ checksEnabled: true, repoAllowlist: [source.repo] });
  const store = seed("changes", source.repo);
  const runId = "run-changes";
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const baseline = service.status().bytes;
  const seen: string[] = [];
  const contents: string[] = [];
  const manager = new WorkflowManager(new Registry(), store, {
    commandArtifacts: new WorkflowCommandArtifactService(),
    engine: { repositoryExecutor: localExecutor(store, async launch => {
      seen.push(launch.request.artifact.digest);
      contents.push(await submittedText(launch, t.signal));
      await audit(launch);
      return { verdict: { summary: "Changes required", findings: [{ path: "submitted.txt", line: 1,
        severity: "major", title: "Missing check", body: "Review this change." }] }, usage };
    }) },
  });
  manager.engine.start();
  t.after(() => manager.engine.stop());
  for (const round of [1, 2]) {
    const id = round === 1 ? "submission-changes" : "changes-round-2";
    if (round === 2) {
      writeFileSync(join(source.repo, "submitted.txt"), "repair applied\n");
      const git = (...args: string[]) => execFileSync("git", ["-C", source.repo, ...args], { encoding: "utf8" }).trim();
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
        "commit", "-qam", "repair");
      source.head = git("rev-parse", "HEAD");
      source.tree = git("rev-parse", "HEAD^{tree}");
      store.createRepairSubmission({ id, runId, round, triggerKey: id, triggerSource: "manual",
        context: {}, evidence: {}, now: Date.now() });
    }
    await capture(store, id, source);
    markEvidenceReady(store, id);
    const snapshot = service.activeSnapshot(id)!;
    assert.equal(service.status().bytes, baseline + snapshot.artifact.byteCount);
    const evidence = store.getSubmission(id)!.evidence;
    manager.engine.activateSubmission(id);
    await until(() => store.getRun(runId)?.status === "waiting_for_session");
    assert.equal(recoveryFromFrozenEvidence(store, store.getRun(runId)!, store.getSubmission(id)!), null);
    assert.equal(service.activeSnapshot(id), null);
    await until(() => service.status().bytes === baseline);
    assert.equal(existsSync(join(home, "workflow-repositories", "digests", snapshot.digest)), false);
    assert.equal(seen[round - 1], snapshot.digest);
    assert.equal(store.repositoryQueries(runId, 0, 20)?.items.at(-1)?.audit.snapshotDigest, snapshot.digest);
    const attempt = store.latestAttemptForNode(id, "inspect")!;
    const review = WorkflowCheckOutcomeSchema.parse(attempt.output).localInspector!;
    assert.equal(review.status, "failed");
    assert.equal(review.findingCount, 1);
    assert.equal(review.publicationTree, source.tree);
    assert.equal(review.mergeBase, source.base);
    assert.match(JSON.stringify(attempt.output), /Missing check/);
    assert.deepEqual(store.getSubmission(id)?.evidence, evidence);
    t.diagnostic(`Round ${round}, digest ${snapshot.digest}, captured ${snapshot.artifact.byteCount} bytes, retained above baseline while parked ${service.status().bytes - baseline} bytes`);
  }
  assert.equal(new Set(seen).size, 2);
  assert.deepEqual(contents, ["submitted", "repair applied"]);
});

test("a failed Local Inspector routed to a completed End releases its snapshot and preserves its verdict", async t => {
  enableLocalInspector();
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  setWorkflowPolicy({ checksEnabled: true, repoAllowlist: [source.repo] });
  const store = seed("fail-to-end", source.repo, {
    nodes: [...graph.nodes.filter(n => n.id !== "inspect-again"), { id: "tail", kind: "check", slot: "lint", position: { x: 400, y: 0 } }],
    edges: [graph.edges[0]!,
      { id: "failed-review", source: "inspect", sourcePort: "fail", target: "tail", targetPort: "activate" },
      { id: "complete", source: "tail", sourcePort: "pass", target: "end", targetPort: "terminal" }],
  });
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const id = "submission-fail-to-end";
  await capture(store, id, source);
  const original = service.activeSnapshot(id)!;
  const manager = new WorkflowManager(new Registry(), store, {
    commandArtifacts: new WorkflowCommandArtifactService(),
    engine: { repositoryExecutor: localExecutor(store, async launch => {
      await audit(launch);
      return { verdict: { summary: "Blocking finding", findings: [{ path: "submitted.txt", line: 1,
        severity: "major", title: "Missing check", body: "Review this change." }] }, usage };
    }) },
  });
  manager.engine.start();
  t.after(() => manager.engine.stop());
  manager.engine.activateSubmission(id);
  await until(() => store.getRun("run-fail-to-end")?.status === "completed");
  assert.equal(WorkflowCheckOutcomeSchema.parse(store.latestAttemptForNode(id, "inspect")?.output).localInspector?.status, "failed");
  assert.ok(store.listReceipts(id).some(r => r.edgeId === "failed-review"));
  assert.ok(store.listReceipts(id).some(r => r.edgeId === "complete"));
  assert.equal(service.activeSnapshot(id), null);
  await until(() => !service.artifacts().some(row => row.digest === original.digest));
  assert.match(JSON.stringify(store.latestAttemptForNode(id, "inspect")?.output), /Missing check/);
});

test("completion with Local Inspector disabled releases every round before retention and respects shared claims and leases", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  applyFeatureFlagIntent({ kind: "flag", id: "local-inspector-opt-in", enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "persona-repository-access", enabled: false }));
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const reader = { id: "reader", kind: "persona" as const, position: { x: 400, y: 0 }, persona: {
    sourcePersonaId: "reader", sourceRevision: 1, name: "Reader", description: "", guidanceMarkdown: "Review.",
    runner: "codex" as const, model: "gpt-5.6-sol", repositoryAccess: "read" as const,
  } };
  const version = {
    nodes: [...graph.nodes.filter(n => n.id !== "inspect-again"), reader],
    edges: graph.edges.map(e => ({ ...e, source: e.source === "inspect-again" ? "reader" : e.source,
      target: e.target === "inspect-again" ? "reader" : e.target })),
  };
  const runId = "run-inspector-off", first = "submission-inspector-off", last = "inspector-off-round-2";
  const other = "submission-shared-off";
  const { WorkflowStore } = await import("../src/server/workflows/store.ts");
  const store = new WorkflowStore();
  const finish = deferred();
  let reading = false;
  const manager = new WorkflowManager(new Registry(), store, {
    engine: { repositoryExecutor: localExecutor(store, async launch => {
      assert.equal(launch.request.accounting.purpose, "persona_review");
      await audit(launch);
      if (launch.request.submissionId === last) { reading = true; await finish.promise; }
      return { verdict: { verdict: "pass", summary: "Reviewed", approvalDetails: { reason: "Verified", evidence: [] }, confidence: 1 }, usage };
    }) },
  });
  manager.engine.start(); // Neither manager startup nor the retention timer is involved.
  t.after(() => { finish.resolve(); return manager.engine.stop(); });
  seed("inspector-off", source.repo, version);
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  await capture(store, first, source, false);
  const shared = service.activeSnapshot(first)!;
  seed("shared-off", source.repo, version);
  await capture(store, other, source, false);
  assert.equal(service.activeSnapshot(other)?.digest, shared.digest);
  const request = { ...shared, attemptId: "existing-reader", workloadId: "existing-reader" };
  service.setActiveRequestLookup(() => request);
  const lease = await service.materialize(request, new AbortController().signal);
  store.setSubmissionState(first, "waiting_for_session");
  await service.reconcile();
  assert.equal(service.activeSnapshot(first), null);
  assert.equal(service.activeSnapshot(other)?.digest, shared.digest);
  assert.ok(existsSync(lease.objectDirectory));
  store.createRepairSubmission({ id: last, runId, round: 2, triggerKey: last, triggerSource: "manual",
    context: {}, evidence: {}, now: Date.now() });
  writeFileSync(join(source.repo, "submitted.txt"), "repaired\n");
  await capture(store, last, source, false);
  const current = service.activeSnapshot(last)!;
  const evidence = store.getSubmission(last)!.evidence;
  assert.notEqual(current.digest, shared.digest);
  const digestPath = (digest: string) => join(home, "workflow-repositories", "digests", digest);
  manager.engine.activateSubmission(last);
  await until(() => reading);
  assert.equal(store.latestAttemptForNode(last, "reader")?.state, "running");
  assert.equal(WorkflowCheckOutcomeSchema.parse(store.latestAttemptForNode(last, "inspect")?.output).status, "skipped");
  assert.equal(service.activeSnapshot(last)?.digest, current.digest);
  finish.resolve();
  await until(() => store.getRun(runId)?.status === "completed");
  assert.equal(service.activeSnapshot(first), null);
  assert.equal(service.activeSnapshot(last), null);
  await until(() => !service.artifacts().some(a => a.digest === current.digest));
  assert.equal(existsSync(digestPath(current.digest)), false);
  assert.equal(service.activeSnapshot(other)?.digest, shared.digest);
  assert.ok(existsSync(digestPath(shared.digest)));
  assert.equal(store.getRun(runId)?.evidencePrunedAt, null);
  assert.deepEqual(store.getSubmission(last)?.evidence, evidence);
  assert.equal(store.latestAttemptForNode(last, "reader")?.state, "completed");
  assert.equal(readFileSync(join(source.repo, "submitted.txt"), "utf8"), "repaired\n");

  manager.engine.activateSubmission(other);
  await until(() => store.getRun("run-shared-off")?.status === "completed");
  assert.equal(service.activeSnapshot(other), null);
  assert.equal(service.artifacts().find(a => a.digest === shared.digest)?.state, "cleanup_pending");
  assert.ok(existsSync(digestPath(shared.digest)) && existsSync(lease.objectDirectory));
  await lease.release();
  await until(() => !service.artifacts().some(a => a.digest === shared.digest));
  assert.equal(existsSync(digestPath(shared.digest)), false);
});

for (const state of ["queued", "retry_wait", "running"] as const) test(`a parallel return for changes releases the parked round after its ${state} sibling Inspector settles`, async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const name = `parallel-return-${state}`, id = `submission-${name}`, runId = `run-${name}`;
  const store = seed(name, source.repo, {
    nodes: graph.nodes,
    edges: [...graph.edges.filter(edge => edge.id !== "again"),
      { id: "parallel", source: "session", sourcePort: "submitted", target: "inspect-again", targetPort: "activate" },
      { id: "passed", source: "inspect", sourcePort: "pass", target: "end", targetPort: "terminal" }],
  });
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const baseline = service.status().bytes;
  await capture(store, id, source);
  const original = service.activeSnapshot(id)!;
  const manager = new WorkflowManager(new Registry(), store);
  manager.engine.activateSubmission(id);
  const reviewer = store.latestAttemptForNode(id, "inspect")!;
  const sibling = store.latestAttemptForNode(id, "inspect-again")!;
  assert.ok(store.claimAttempt(reviewer.id, null, null));
  if (state !== "queued") assert.ok(store.claimAttempt(sibling.id, null, null));
  if (state === "retry_wait") store.finishAttempt(sibling.id, { state, retryAt: Date.now() + 60_000 });
  assert.equal(store.getAttempt(sibling.id)?.state, state);
  const feedback = { outcome: "fail", requestedChanges: ["Correct the submitted file"] };
  store.finishAttemptWithReceipts(reviewer.id, { verdict: { verdict: "fail" }, output: {},
    receipts: [{ edgeId: "repair", payload: feedback }] });
  if (state !== "running") {
    // Replay a daemon stop after the return was persisted but before the engine cancelled its sibling.
    store.setSubmissionState(id, "waiting_for_session");
    store.setRunState(runId, "waiting_for_session", "persona_feedback", feedback);
  } else {
    manager.engine.activateSubmission(id);
  }
  assert.equal(store.getRun(runId)?.status, "waiting_for_session");
  writeFileSync(join(source.repo, "submitted.txt"), "author repair\n");
  await service.reconcile();
  if (state === "running") {
    assert.equal(store.getAttempt(sibling.id)?.state, "running");
    assert.equal(service.activeSnapshot(id)?.digest, original.digest);
    assert.equal(await readClaimedFile(service, id, t.signal), "submitted");
    assert.equal(service.status().bytes, baseline + original.artifact.byteCount);
    store.finishAttempt(sibling.id, { state: "cancelled", error: "Review returned for changes" });
    await service.reconcile();
  } else {
    const cancelled = store.getAttempt(sibling.id)!;
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelled.retryAt, null);
    if (state === "queued") assert.equal(cancelled.startedAt, null);
  }
  assert.equal(service.activeSnapshot(id), null);
  assert.equal(existsSync(join(home, "workflow-repositories", "digests", original.digest)), false);
  assert.equal(service.status().bytes, baseline);
  assert.equal(store.latestSubmission(runId)?.id, id);
  assert.equal(store.getSubmission(id)?.status, "waiting_for_session");
  assert.equal(store.getRun(runId)?.status, "waiting_for_session");
});

for (const [state, gate] of [["queued", false], ["queued", true], ["retry_wait", true]] as const) test(`a branch reaching End cancels a ${state} sibling Inspector and releases its snapshot (GitHub Inspector gate: ${gate})`, async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const name = `${state}-at-end-${gate}`;
  const store = seed(name, source.repo, { nodes: graph.nodes, edges: [...graph.edges,
    { id: "parallel-end", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" }] });
  if (gate) store.transact(db => db.prepare("UPDATE workflow_versions SET completion_policy_json=? WHERE id=?")
    .run(JSON.stringify({ kind: "inspector", onFindings: "restart_workflow", missingPrAction: "wait" }), `version-${name}`));
  const id = `submission-${name}`;
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const baseline = service.status().bytes;
  await capture(store, id, source);
  const digest = service.activeSnapshot(id)!.digest;
  if (state === "retry_wait") {
    const retryAt = Date.now() + 60_000;
    const retry = store.insertAttempt({ id: `${name}-retry`, submissionId: id, nodeId: "inspect", attempt: 2,
      state, retryAt, persona: null, inputFingerprint: "scheduled", now: Date.now() });
    assert.equal(retry.retryAt, retryAt);
  }
  const manager = new WorkflowManager(new Registry(), store);
  manager.engine.activateSubmission(id);
  assert.equal(store.getSubmission(id)?.status, "completed");
  assert.equal(store.getRun(`run-${name}`)?.status, gate ? "waiting_for_pr" : "completed");
  const reader = store.latestAttemptForNode(id, "inspect")!;
  assert.equal(reader.startedAt, null);
  assert.equal(reader.state, "cancelled");
  assert.equal(reader.error, gate ? "submission_completed" : "run_completed");
  assert.equal(reader.retryAt, null);
  assert.equal(service.activeSnapshot(id), null);
  await until(() => !existsSync(join(home, "workflow-repositories", "digests", digest)) && service.status().bytes === baseline);
  assert.equal(store.getRun(`run-${name}`)?.status, gate ? "waiting_for_pr" : "completed");
});

test("an Inspector claim that declines still reports a failed End settlement", async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const name = "failed-async-end-settlement";
  const store = seed(name, source.repo, { ...graph, edges: [...graph.edges,
    { id: "parallel-end", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" }] });
  store.transact(db => db.prepare("UPDATE workflow_versions SET completion_policy_json=? WHERE id=?")
    .run(JSON.stringify({ kind: "inspector", onFindings: "restart_workflow", missingPrAction: "wait" }), `version-${name}`));
  const id = `submission-${name}`, runId = `run-${name}`;
  await capture(store, id, source);
  const writeState = store.setRunState.bind(store);
  t.mock.method(store, "setRunState", (...args: Parameters<typeof store.setRunState>) => {
    if (args[1] === "completed") throw new Error("Fixture completion write failed");
    return writeState(...args);
  });
  const engine = new WorkflowEngine(store, () => {}, { onSubmissionSucceeded: async () => false });
  t.after(() => engine.stop());
  engine.activateSubmission(id);
  await until(() => store.getRun(runId)?.status === "blocked");
  assert.equal(store.getRun(runId)?.currentPhase, "inspector_gate_context_invalid");
  assert.equal(store.getSubmission(id)?.status, "running", "the completion transaction rolled back");
});

for (const terminal of ["completed", "failed"] as const) test(`a ${terminal} run cancels the older last reader in retry_wait and reclaims its snapshot and charge`, async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const name = `last-retry-${terminal}`;
  const store = seed(name, source.repo);
  const runId = `run-${name}`, older = `submission-${name}`, latest = `${name}-round-2`, reader = `${name}-reader`;
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const baseline = service.status().bytes;
  await capture(store, older, source);
  const snapshot = service.activeSnapshot(older)!;
  const path = join(home, "workflow-repositories", "digests", snapshot.digest);
  assert.equal(service.status().bytes, baseline + snapshot.artifact.byteCount);
  const retryAt = Date.now() + 60_000;
  store.insertAttempt({ id: reader, submissionId: older, nodeId: "inspect", attempt: 1,
    state: "retry_wait", retryAt, persona: null, inputFingerprint: "retry", now: Date.now() });
  assert.equal(store.getAttempt(reader)?.retryAt, retryAt);
  store.setSubmissionState(older, "waiting_for_session");
  store.createRepairSubmission({ id: latest, runId, round: 2, triggerKey: latest, triggerSource: "manual",
    context: {}, evidence: {}, now: Date.now() });
  writeFileSync(join(source.repo, "later.txt"), "new round\n");
  await capture(store, latest, source, false);
  assert.notEqual(service.activeSnapshot(latest)?.digest, snapshot.digest);
  assert.ok(existsSync(path));
  assert.ok(await service.verify(snapshot, new AbortController().signal));
  // Replay a terminal commit before reconciliation saw either round finish.
  store.setSubmissionState(latest, terminal);
  const passed = terminal === "completed";
  store.setRunState(runId, terminal, passed ? "complete" : "failed_outcome", { outcome: passed ? "pass" : "fail" });
  assert.equal(store.getAttempt(reader)?.state, "retry_wait");
  await service.reconcile();
  const settled = store.getAttempt(reader)!;
  assert.equal(settled.state, "cancelled");
  assert.equal(settled.error, `run_${terminal}`);
  assert.equal(settled.retryAt, null);
  assert.equal(service.activeSnapshot(older), null);
  await until(() => !existsSync(path) && service.status().bytes === baseline);
  assert.equal(store.getRun(runId)?.evidencePrunedAt, null);
});

test("completion of a newer round keeps an older waiting Inspector readable until its attempt settles", async t => {
  enableLocalInspector();
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  setWorkflowPolicy({ checksEnabled: true, repoAllowlist: [source.repo] });
  const first = "submission-older-wait", last = "older-wait-round-2", runId = "run-older-wait";
  const store = seed("older-wait", source.repo);
  await capture(store, first, source);
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const original = service.activeSnapshot(first)!;
  const settle = deferred();
  let waiting = false;
  const manager = new WorkflowManager(new Registry(), store, {
    engine: { checkSchedule: run => run(), stackDiffBase: async () => {
      // The Inspector is awaiting its comparison, before it can acquire a reader lease.
      waiting = true;
      await settle.promise;
      throw new Error("Pending comparison cancelled after run completion");
    } },
  });
  manager.engine.start();
  t.after(() => { settle.resolve(); return manager.engine.stop(); });
  manager.engine.activateSubmission(first);
  await until(() => waiting);
  const attempt = store.latestAttemptForNode(first, "inspect")!;
  assert.equal(attempt.state, "running");
  store.setSubmissionState(first, "waiting_for_session");
  store.createRepairSubmission({ id: last, runId, round: 2, triggerKey: last, triggerSource: "manual",
    context: {}, evidence: {}, now: Date.now() });
  writeFileSync(join(source.repo, "repair.txt"), "new round\n");
  await capture(store, last, source, false);
  const current = service.activeSnapshot(last)!;
  assert.notEqual(current.digest, original.digest);
  store.insertAttempt({ id: "undispatched-retry", submissionId: first, nodeId: "inspect-again", attempt: 1,
    state: "retry_wait", persona: null, inputFingerprint: "scheduled", now: Date.now() });
  // Replay the persisted waiting state while the original engine attempt is still outstanding.
  store.transact(db => db.prepare("UPDATE workflow_node_attempts SET state='waiting' WHERE id=?").run(attempt.id));
  manager.engine.activateSubmission(last);
  await until(() => store.getRun(runId)?.status === "completed");
  assert.equal(store.transact(db => db.prepare("SELECT state FROM workflow_node_attempts WHERE id=?").get(attempt.id)?.state), "waiting");
  assert.equal(store.getAttempt("undispatched-retry")?.state, "cancelled");
  assert.equal(service.activeSnapshot(first)?.digest, original.digest);
  assert.ok(await service.verify(original, new AbortController().signal));
  assert.equal(service.activeSnapshot(last), null);
  await until(() => !service.artifacts().some(row => row.digest === current.digest));
  settle.resolve();
  await until(() => !service.artifacts().some(row => row.digest === original.digest));
  assert.equal(store.getAttempt(attempt.id)?.state, "cancelled");
  assert.equal(service.activeSnapshot(first), null);
  assert.equal(existsSync(join(home, "workflow-repositories", "digests", original.digest)), false);
  assert.equal(store.getRun(runId)?.status, "completed");
});

test("evidence pruning retains an older waiting repository reader and releases the settled submission", async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const runId = "run-prune", older = "submission-prune", settled = "prune-round-2";
  const store = seed("prune", source.repo);
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  await capture(store, older, source);
  const held = service.activeSnapshot(older)!;
  store.insertAttempt({ id: "prune-reader", submissionId: older, nodeId: "inspect", attempt: 1,
    state: "running", persona: null, inputFingerprint: "pending", now: 3 });
  // Replay the older persisted waiting Inspector, before it acquired a reader lease.
  store.transact(db => db.prepare("UPDATE workflow_node_attempts SET state='waiting' WHERE id='prune-reader'").run());
  store.setSubmissionState(older, "waiting_for_session");
  store.createRepairSubmission({ id: settled, runId, round: 2, triggerKey: settled,
    triggerSource: "manual", context: {}, evidence: {}, now: 4 });
  writeFileSync(join(source.repo, "later.txt"), "settled submission\n");
  await capture(store, settled, source);
  const released = service.activeSnapshot(settled)!;
  assert.notEqual(released.digest, held.digest);
  store.setSubmissionState(settled, "completed");
  store.setRunState(runId, "completed", "complete", null, 6);
  assert.ok(store.hasActiveRepositoryClaim(older) && store.hasActiveRepositoryClaim(settled));
  const pruned = store.runRetention({ mode: "legacy", rawEvidenceBefore: 7, completedRunsBefore: 0, maxCompletedRuns: 100, now: 8 });
  assert.ok(pruned.compactedRunIds.includes(runId));
  assert.equal(store.getRun(runId)?.evidencePrunedAt, 8);
  assert.equal(store.transact(db => db.prepare("SELECT state FROM workflow_node_attempts WHERE id='prune-reader'").get()?.state), "waiting");
  assert.equal(service.activeSnapshot(settled), null);
  assert.equal(service.activeSnapshot(older)?.digest, held.digest);
  await service.reconcile();
  assert.ok(await service.verify(held, t.signal));
  assert.equal(existsSync(join(home, "workflow-repositories", "digests", released.digest)), false);
  store.finishAttempt("prune-reader", { state: "cancelled" });
  await service.reconcile();
  assert.equal(existsSync(join(home, "workflow-repositories", "digests", held.digest)), false);
});

test("startup reclaims parked, completed and failed rounds without an Inspector node", async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const version = { nodes: graph.nodes.filter(n => n.kind !== "check"),
    edges: [{ id: "done", source: "session", sourcePort: "submitted" as const, target: "end", targetPort: "terminal" as const }] };
  const store = seed("completed-before-restart", source.repo, version);
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const completed = "submission-completed-before-restart", failed = "submission-failed-before-restart";
  await capture(store, completed, source, false);
  const old = service.activeSnapshot(completed)!;
  writeFileSync(join(source.repo, "submitted.txt"), "different\n");
  seed("failed-before-restart", source.repo, version);
  await capture(store, failed, source, false);
  const failedSnapshot = service.activeSnapshot(failed)!;
  seed("parked-before-restart", source.repo, version);
  const parked = "submission-parked-before-restart";
  await capture(store, parked, source, false);
  store.setSubmissionState(parked, "waiting_for_session");
  store.setRunState("run-parked-before-restart", "waiting_for_session", "persona_feedback", { outcome: "fail", requestedChanges: [] });
  store.setSubmissionState(failed, "failed");
  store.setRunState("run-failed-before-restart", "failed", "failed_outcome", { outcome: "fail" });
  store.setSubmissionState(completed, "completed");
  store.setRunState("run-completed-before-restart", "completed", "complete", { outcome: "pass", completionPolicy: "none" });
  // Reopen a database stopped after the completion commit and before its run notification.
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    await WorkflowRepositoryArtifactService.forRoot(new WorkflowStore()).reconcile("startup");
  `]);
  assert.equal(service.activeSnapshot(completed), null);
  assert.equal(service.artifacts().some(a => a.digest === old.digest), false);
  assert.equal(existsSync(join(home, "workflow-repositories", "digests", old.digest)), false);
  assert.equal(store.getRun("run-completed-before-restart")?.evidencePrunedAt, null);
  assert.equal(service.activeSnapshot(parked), null);
  assert.equal(service.activeSnapshot(failed), null);
  assert.equal(existsSync(join(home, "workflow-repositories", "digests", failedSnapshot.digest)), false);
  assert.equal((await service.reconcile()).deleted, 0);
});

test("startup after a reboot deletes every snapshot whose runs have all finished and keeps the rest", async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const names = ["completed", "cancelled", "open", "shared-finished", "shared-open"] as const;
  const store = seed("reboot-completed", source.repo);
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const baseline = service.status().bytes;
  const snapshots = new Map<string, NonNullable<ReturnType<typeof service.activeSnapshot>>>();
  for (const name of names) {
    if (name !== "completed") seed(`reboot-${name}`, source.repo);
    // The two shared runs submit the same content, so they hold one digest.
    writeFileSync(join(source.repo, "submitted.txt"), `${name.split("-")[0]} content\n`);
    await capture(store, `submission-reboot-${name}`, source, false);
    snapshots.set(name, service.activeSnapshot(`submission-reboot-${name}`)!);
  }
  assert.equal(snapshots.get("shared-finished")!.digest, snapshots.get("shared-open")!.digest);
  for (const [name, status] of [["completed", "completed"], ["cancelled", "cancelled"], ["shared-finished", "completed"]] as const) {
    store.setSubmissionState(`submission-reboot-${name}`, status);
    store.setRunState(`run-reboot-${name}`, status, status === "completed" ? "complete" : "binding_archived", null);
    assert.ok(store.hasActiveRepositoryClaim(`submission-reboot-${name}`), "the daemon stopped before releasing the claim");
  }
  const digests = join(home, "workflow-repositories", "digests");
  const present = (name: string) => existsSync(join(digests, snapshots.get(name)!.digest));
  store.transact(db => renumberStoredDevice(db, join(home, "workflow-repositories")));

  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    await WorkflowRepositoryArtifactService.forRoot(new WorkflowStore()).reconcile("startup");
  `]);
  assert.deepEqual(names.filter(present), ["open", "shared-finished", "shared-open"]);
  assert.equal(service.activeSnapshot("submission-reboot-completed"), null);
  assert.equal(service.activeSnapshot("submission-reboot-cancelled"), null);
  assert.ok(await service.verify(snapshots.get("open")!, t.signal));
  assert.ok(await service.verify(snapshots.get("shared-open")!, t.signal));

  // The hourly sweep releases a run that finished without its own cleanup, with no restart.
  for (const name of ["open", "shared-open"]) {
    store.setSubmissionState(`submission-reboot-${name}`, "completed");
    store.setRunState(`run-reboot-${name}`, "completed", "complete", null);
  }
  await service.reconcile();
  assert.deepEqual(names.filter(present), []);
  assert.equal(service.status().bytes, baseline);
});
