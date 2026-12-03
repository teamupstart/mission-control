import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import { inflateSync } from "node:zlib";
import { deferred } from "./helpers/deferred.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("reviewed-snapshot-");
process.env.MISSION_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));
const { seed, capture, repository, localExecutor, enableLocalInspector, audit, clean, usage, context, graph } =
  await import("./helpers/local-inspector-accounting-fixture.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { Registry } = await import("../src/server/registry.ts");
const { setWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { WorkflowRepositoryArtifactService } = await import("../src/server/workflows/repository-artifact/service.ts");
const { WorkflowCheckOutcomeSchema } = await import("../src/shared/protocol.ts");
const { createRepositoryReader } = await import("../src/server/workflows/persona-workload/reader.ts");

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
  registry.applyDiscovery([{ syntheticId: "session-review", agent: "claude", name: "work", nameSource: "process",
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
      const prefix = "REPOSITORY_MCP_DESCRIPTOR=";
      const path = launch.mcp.args.find(arg => arg.startsWith(prefix))!.slice(prefix.length);
      const descriptor = JSON.parse(readFileSync(path, "utf8"));
      const reader = createRepositoryReader({ ...descriptor, signal: t.signal, audit: async () => {} });
      const read = await reader.query("read", { path: "submitted.txt" });
      assert.equal(read.status, "ok");
      contents.push(read.items[0]!.text!);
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

test("a failed Local Inspector routed to a completed End keeps its snapshot through restart", async t => {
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
  const { WorkflowCommandArtifactService } = await import("../src/server/workflows/command-artifacts.ts");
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
  assert.equal(service.activeSnapshot(id)?.digest, original.digest);
  execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { WorkflowStore } from "./src/server/workflows/store.ts";
    import { WorkflowRepositoryArtifactService } from "./src/server/workflows/repository-artifact/service.ts";
    await WorkflowRepositoryArtifactService.forRoot(new WorkflowStore()).reconcile("startup");
  `]);
  assert.equal(service.activeSnapshot(id)?.digest, original.digest);
  assert.ok(await service.verify(original, new AbortController().signal));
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

test("completion cancels the older last reader in retry_wait and promptly removes its snapshot and charge", async t => {
  const source = repository();
  t.after(() => rmSync(source.repo, { recursive: true, force: true }));
  const store = seed("last-retry", source.repo);
  const runId = "run-last-retry", older = "submission-last-retry", latest = "last-retry-round-2";
  const service = WorkflowRepositoryArtifactService.forRoot(store);
  const baseline = service.status().bytes;
  await capture(store, older, source);
  const snapshot = service.activeSnapshot(older)!;
  const path = join(home, "workflow-repositories", "digests", snapshot.digest);
  assert.equal(service.status().bytes, baseline + snapshot.artifact.byteCount);
  const retryAt = Date.now() + 60_000;
  store.insertAttempt({ id: "last-retry-reader", submissionId: older, nodeId: "inspect", attempt: 1,
    state: "retry_wait", retryAt, persona: null, inputFingerprint: "retry", now: Date.now() });
  assert.equal(store.getAttempt("last-retry-reader")?.retryAt, retryAt);
  store.setSubmissionState(older, "waiting_for_session");
  store.createRepairSubmission({ id: latest, runId, round: 2, triggerKey: latest, triggerSource: "manual",
    context: {}, evidence: {}, now: Date.now() });
  writeFileSync(join(source.repo, "later.txt"), "new round\n");
  await capture(store, latest, source, false);
  assert.notEqual(service.activeSnapshot(latest)?.digest, snapshot.digest);
  assert.ok(existsSync(path));
  assert.ok(await service.verify(snapshot, new AbortController().signal));
  const manager = new WorkflowManager(new Registry(), store);
  manager.engine.start();
  t.after(() => manager.engine.stop());
  manager.engine.activateSubmission(latest);
  await until(() => store.getRun(runId)?.status === "completed");
  const settled = store.getAttempt("last-retry-reader")!;
  assert.equal(settled.state, "cancelled");
  assert.equal(settled.error, "run_completed");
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
  const pruned = store.runRetention({ rawEvidenceBefore: 7, completedRunsBefore: 0, maxCompletedRuns: 100, now: 8 });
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

test("startup promptly reclaims a completed run without an Inspector node and retains a failed run", async t => {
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
  const retained = service.activeSnapshot(failed)!;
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
  assert.equal(service.activeSnapshot(failed)?.digest, retained.digest);
  assert.ok(await service.verify(retained, new AbortController().signal));
  assert.equal((await service.reconcile()).deleted, 0);
});
