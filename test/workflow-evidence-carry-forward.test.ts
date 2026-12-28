import { shareWorkflowUnit } from "./helpers/workflow-ownership.ts";
import { execFileSync } from "node:child_process";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { seedGitRepo } from "./helpers/git-fixture.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import type { WorkflowContextSnapshot, WorkflowEvidenceImage, WorkflowEvidenceTextArtifact } from "../src/shared/workflow.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-workflow-carry-forward-");
process.env.MISSION_HOME = join(home, "state");

const { closeDb, openDb, upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
const { WorkflowStore, workflowJson } = await import("../src/server/workflows/store.ts");
const { BUILTIN_WORKFLOWS } = await import("../src/server/workflows/builtin-workflows.ts");
const {
  stageAgentWorkflowEvidence,
  captureSubmissionImages,
  captureSubmissionTextArtifacts,
  inheritSubmissionEvidence,
  WorkflowImageEvidenceError,
  WORKFLOW_EVIDENCE_DIR,
} = await import("../src/server/workflows/images.ts");
const { workflowRepositoryFingerprint, reconcileWorkflowCriterionMappings } = await import("../src/server/workflows/context.ts");
const { evaluateWorkflowEvidenceReadiness, WORKFLOW_EVIDENCE_COVERAGE_LIMITS } = await import("../src/shared/workflow.ts");
const { frozenPersonaCitations } = await import("../src/server/workflows/persona-citations.ts");
const { ModelReplyMiss } = await import("../src/server/llm/structured.ts");
const { parsePersonaVerdictReply } = await import("../src/server/workflows/verdict.ts");
const { buildPersonaPrompt } = await import("../src/server/workflows/prompt.ts");
const { WorkflowContextSnapshotSchema } = await import("../src/shared/protocol.ts");

openDb();
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const VERSION_ID = BUILTIN_WORKFLOWS[0]!.definition.currentVersionId!;

function sha(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Every retained body currently on disk, so a second copy of one is countable. */
function retainedBodies(): Array<{ path: string; bytes: number }> {
  const root = join(WORKFLOW_EVIDENCE_DIR, "retained");
  const found: Array<{ path: string; bytes: number }> = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) found.push({ path, bytes: statSync(path).size });
    }
  };
  if (existsSync(root)) walk(root);
  return found;
}

let ordinal = 0;
function fixture(checkout: string, store = new WorkflowStore()) {
  ordinal += 1;
  const noteKey = `carry-note-${ordinal}`;
  const binding = store.insertBinding({
    id: `carry-binding-${ordinal}`,
    workflowVersionId: VERSION_ID,
    noteKey,
    sessionId: `carry-session-${ordinal}`,
    sessionAgent: "codex",
    sessionName: "carry",
    sessionCwd: checkout,
    sessionRepoRoot: checkout,
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 5,
    now: 1,
  });
  return { store, noteKey, binding, runId: `carry-run-${ordinal}` };
}

function imageWrite(input: {
  id: string;
  clientItemId: string;
  root: string;
  locator: string;
  caption: string;
  bytes: Buffer;
}) {
  return {
    id: input.id,
    clientItemId: input.clientItemId,
    sourceKind: "agent" as const,
    sourceRoot: input.root,
    sourceLocator: input.locator,
    displayName: input.locator,
    caption: input.caption,
    repositoryScope: "all",
    mimeType: "image/png" as const,
    bytes: input.bytes.byteLength,
    sha256: sha(input.bytes),
  };
}

function logWrite(input: {
  id: string;
  clientItemId: string;
  root: string;
  locator: string;
  caption: string;
  body: string;
}) {
  return {
    id: input.id,
    clientItemId: input.clientItemId,
    sourceKind: "agent" as const,
    evidenceKind: "text" as const,
    sourceRoot: input.root,
    sourceLocator: input.locator,
    displayName: input.locator,
    caption: input.caption,
    repositoryScope: "all",
    mimeType: "text/plain" as const,
    bytes: Buffer.byteLength(input.body, "utf8"),
    sha256: sha(Buffer.from(input.body, "utf8")),
  };
}

function citationVerdict(manifest: WorkflowEvidenceTextArtifact[], cited: WorkflowEvidenceTextArtifact[]) {
  const reply = JSON.stringify({ verdict: "pass", summary: "Verified", confidence: 1,
    approvalDetails: { reason: "Checked the output", evidence: cited.map(item => ({
      kind: "artifact", path: item.id, quote: item.content.trim(),
    })) } });
  return parsePersonaVerdictReply(reply, frozenPersonaCitations({ artifacts: manifest }));
}

test("a repair rejects oversized and invalid UTF-8 replacements and keeps unavailable log evidence", async (t) => {
  const { WORKFLOW_TEXT_EVIDENCE_LIMITS } = await import("../src/shared/workflow.ts");
  const checkout = realpathSync(tempDir("mission-invalid-log-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const { store, noteKey, binding, runId } = fixture(checkout);
  const logs = ["oversized", "invalid", "gone"].map(name => {
    const body = "ok";
    const locator = name + ".log";
    writeFileSync(join(checkout, locator), body);
    return logWrite({ id: runId + name, clientItemId: name, root: checkout, locator, caption: name, body });
  });
  store.stageWorkflowEvidence(noteKey, logs, 1);
  const { submission } = store.createInitialSubmission(
    { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 2 },
    { id: runId + "-1", triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 2 },
  );
  const original = await captureSubmissionTextArtifacts(store, submission.id, 3);
  assert.equal(original.length, 3);
  writeFileSync(join(checkout, "oversized.log"), Buffer.alloc(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact + 1, "x"));
  writeFileSync(join(checkout, "invalid.log"), Buffer.from([0xff, 0xff]));
  rmSync(join(checkout, "gone.log"));
  const { submission: repair } = store.createRepairSubmission({ id: runId + "-2", runId, round: 2,
    triggerSource: "manual", triggerKey: runId + "-2", context: {}, evidence: {}, now: 4 });
  await inheritSubmissionEvidence(store, repair, 5);
  const manifest = store.listSubmissionTextArtifacts(repair.id);
  assert.deepEqual(manifest.map(item => item.displayName), ["gone.log"]);
  for (const item of original) {
    assert.equal(citationVerdict(manifest, [item]) instanceof ModelReplyMiss, item.displayName !== "gone.log", item.displayName);
  }
});

test("automatic report citations distinguish repositories, survive linked worktrees and preserve a legacy citation", async (t) => {
  const { captureWorkflowPublication } = await import("../src/server/workflows/publication.ts");
  const root = realpathSync(tempDir("mission-report-scope-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const one = join(root, "one");
  const two = join(root, "two");
  const linked = join(root, "linked");
  for (const repo of [one, two]) seedGitRepo(repo, { files: { "README": "scope fixture" } });
  execFileSync("git", ["-C", one, "worktree", "add", "--quiet", "--detach", linked]);
  const path = "docs/reports/result/proof.log";
  const { store, binding, runId } = fixture(one);
  async function capture(checkout: string) {
    mkdirSync(join(checkout, "docs/reports/result"), { recursive: true });
    writeFileSync(join(checkout, "docs/reports/result/report.html"), "<!doctype html><title>Report</title>");
    writeFileSync(join(checkout, path), "passed");
    const { artifacts } = await captureWorkflowPublication(checkout);
    const manifest = await captureSubmissionTextArtifacts(store, checkout, 1, artifacts);
    const log = manifest.find(item => item.displayName === path);
    assert.ok(log);
    return { artifacts, manifest, log };
  }
  const first = await capture(one);
  const other = await capture(two);
  const worktree = await capture(linked);
  assert.equal(first.log.sha256, other.log.sha256);
  assert.notEqual(first.log.id, other.log.id);
  assert.ok(citationVerdict(other.manifest, [first.log]) instanceof ModelReplyMiss);
  assert.ok(!(citationVerdict(worktree.manifest, [first.log]) instanceof ModelReplyMiss));
  const { submission } = store.createInitialSubmission(
    { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 2 },
    { id: runId + "-1", triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 2 },
  );
  const old = first.artifacts.map(item => ({ ...item, id: "local-report-" + sha(item.displayName) }));
  const legacy = await captureSubmissionTextArtifacts(store, submission.id, 3, old);
  assert.notEqual(legacy.find(item => item.displayName === path)!.id, first.log.id);
  await t.test("same-submission recapture of unchanged legacy reports preserves the frozen manifest and citations", async () => {
    const { artifacts } = await captureWorkflowPublication(one);
    assert.deepEqual(artifacts.map(item => [item.displayName, item.sha256]), old.map(item => [item.displayName, item.sha256]));
    const stored = store.listInheritableSubmissionEvidence(submission.id);
    assert.deepEqual(stored.map(row => row.stagingId), old.map(item => item.id));
    for (const [index, item] of artifacts.entries()) assert.notEqual(item.id, old[index]!.id);

    const recaptured = await captureSubmissionTextArtifacts(store, submission.id, 4, artifacts);
    assert.deepEqual(recaptured, legacy);
    assert.deepEqual(store.listInheritableSubmissionEvidence(submission.id), stored);
    const manifest = store.listSubmissionTextArtifacts(submission.id);
    assert.deepEqual(manifest, legacy);
    const verdict = citationVerdict(manifest, legacy);
    assert.ok(!(verdict instanceof ModelReplyMiss) && verdict.verdict === "pass");
    assert.deepEqual(verdict.approvalDetails.evidence,
      legacy.map(item => ({ kind: "artifact", path: item.id, quote: item.content })));
  });
  const { submission: repair } = store.createRepairSubmission({ id: runId + "-2", runId, round: 2,
    triggerSource: "manual", triggerKey: runId + "-2", context: {}, evidence: {}, now: 4 });
  const restaged = await captureSubmissionTextArtifacts(store, repair.id, 5, worktree.artifacts);
  assert.ok(!(citationVerdict(restaged, legacy) instanceof ModelReplyMiss));
  assert.deepEqual(store.listSubmissionTextArtifacts(submission.id), legacy);
});

test("text citations resolve against each repair manifest while the same outputs are retained", async (t) => {
  const checkout = realpathSync(tempDir("mission-carry-citations-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const { store, noteKey, binding, runId } = fixture(checkout);
  const outputs = ["node", "chromium"].map(tool => {
    const locator = tool + ".log";
    const body = tool + " tests passed\n";
    writeFileSync(join(checkout, locator), body);
    return logWrite({ id: tool, clientItemId: tool, root: checkout, locator, caption: tool, body });
  });
  store.stageWorkflowEvidence(noteKey, outputs, 2);
  const initial = store.createInitialSubmission(
    { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 3 },
    { id: runId + "-1", triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 3 },
  );
  const original = await captureSubmissionTextArtifacts(store, initial.submission.id, 3);
  assert.equal(original.length, 2);
  async function repair(round: number) {
    const id = runId + "-" + round;
    const { submission } = store.createRepairSubmission({ id, runId, round, triggerSource: "manual",
      triggerKey: id, context: {}, evidence: {}, now: round + 3 });
    await captureSubmissionTextArtifacts(store, id, round + 3);
    await inheritSubmissionEvidence(store, submission, round + 3);
    const manifest = store.listSubmissionTextArtifacts(id);
    const ids = new Set(manifest.map(item => item.id));
    assert.deepEqual(new Set(store.submissionFrozenEvidenceIdentities(id).map(item => item.evidenceId)), ids);
    return manifest;
  }

  for (const round of [2, 3, 4]) {
    if (round === 4) store.stageWorkflowEvidence(noteKey, outputs, 7);
    const manifest = await repair(round);
    const verdict = citationVerdict(manifest, original);
    assert.deepEqual(manifest.map(item => [item.id, item.content]), original.map(item => [item.id, item.content]));
    assert.ok(!(verdict instanceof ModelReplyMiss) && verdict.verdict === "pass");
    assert.deepEqual(verdict.approvalDetails.evidence.map(ref => ref.kind === "artifact" && ref.path), original.map(item => item.id));
  }

  // Both sources drift. Only the replacement Chromium output is registered.
  for (const output of outputs) writeFileSync(join(checkout, output.displayName), "failed\n");
  store.stageWorkflowEvidence(noteKey, [logWrite({ id: "replacement", clientItemId: "replacement",
    root: checkout, locator: "chromium.log", caption: "chromium", body: "failed\n" })], 8);
  const manifest = await repair(5);
  assert.deepEqual(manifest.map(item => item.displayName), ["chromium.log"]);
  for (const stale of original) {
    assert.ok(citationVerdict(manifest, [stale]) instanceof ModelReplyMiss, stale.displayName);
  }
  assert.ok(!(citationVerdict(manifest, manifest) instanceof ModelReplyMiss));
});

function upgradeLegacyTextManifests(db: DatabaseSync, version: 95 | 97 | 99 = 95) {
  // These schemas exposed each frozen row's primary key in its manifest.
  db.exec(`DROP INDEX idx_workflow_submission_text_citation;
    ALTER TABLE workflow_submission_text_artifacts DROP COLUMN citation_id;
    PRAGMA user_version = ${version}`);
  upgradeDatabaseToCurrentSchema(db);
}

for (const version of [null, 95, 97, 99] as const) {
  test(`${version ? "v" + version + " legacy" : "new"} command output citations resolve after inheritance and explicit restaging`, async (t) => {
    const db = new DatabaseSync(":memory:");
    t.after(() => db.close());
    upgradeDatabaseToCurrentSchema(db);
    const { store, noteKey, binding, runId } = fixture(home, new WorkflowStore(db));
    const stageOutputs = (now: number) => stageAgentWorkflowEvidence({
      store, noteKey, images: [], fallbackRoot: home, now,
      task: { repoRoot: home, worktreePath: home, baseSha: null, extraRepos: [] },
      commandOutputs: ["node", "chromium"].map(tool => ({
        kind: "command", clientItemId: tool, command: "npm run " + tool, exitCode: 0,
        output: tool + " tests passed", caption: tool, repositoryScope: "repo-01",
      })),
    });
    await stageOutputs(2);
    const { submission } = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 3 },
      { id: runId + "-1", triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 3 },
    );
    await captureSubmissionTextArtifacts(store, submission.id, 3);

    if (version) {
      // Each command's caption is its registered client item ID in this fixture.
      const legacyRows = db.prepare(
        "SELECT id, caption FROM workflow_submission_text_artifacts WHERE submission_id = ? ORDER BY ordinal",
      ).all(submission.id);
      upgradeLegacyTextManifests(db, version);
      const persisted = db.prepare("SELECT citation_id FROM workflow_submission_text_artifacts WHERE submission_id = ? ORDER BY ordinal").all(submission.id);
      assert.deepEqual(persisted.map(row => row.citation_id), legacyRows.map(row => row.id));
      assert.deepEqual(store.listSubmissionTextArtifacts(submission.id).map(item => item.id), legacyRows.map(row => row.id));
      assert.deepEqual(store.submissionFrozenEvidenceIdentities(submission.id), legacyRows.map(row => ({
        clientItemId: row.caption, evidenceId: row.id, repositoryScope: "repo-01",
      })));
    }
    const original = store.listSubmissionTextArtifacts(submission.id);
    assert.equal(original.length, 2);
    for (const round of [2, 3, 4]) {
      const now = round + 2;
      const id = runId + "-" + round;
      if (round === 3) await stageOutputs(now);
      const child = store.createRepairSubmission({ id, runId, round, triggerSource: "manual", triggerKey: id,
        context: {}, evidence: {}, now });
      const captured = await captureSubmissionTextArtifacts(store, id, now);
      assert.equal(captured.length, round === 3 ? 2 : 0);
      await inheritSubmissionEvidence(store, child.submission, now);
      const manifest = store.listSubmissionTextArtifacts(id);
      assert.deepEqual(manifest.map(item => [item.id, item.content]), original.map(item => [item.id, item.content]));
      assert.deepEqual(store.submissionFrozenEvidenceIdentities(id).map(item => item.evidenceId), manifest.map(item => item.id));
      assert.ok(!(citationVerdict(manifest, original) instanceof ModelReplyMiss));
      const mixed = [
        { ...manifest[0]!, content: "", availability: "pruned" as const, prunedAt: now },
        manifest[1]!,
      ];
      assert.ok(citationVerdict(mixed, [original[0]!]) instanceof ModelReplyMiss, "pruned citation is rejected");
      const retained = citationVerdict(mixed, [original[1]!]);
      assert.ok(!(retained instanceof ModelReplyMiss) && retained.verdict === "pass", "retained citation resolves");
      assert.deepEqual(retained.approvalDetails.evidence, [
        { kind: "artifact", path: original[1]!.id, quote: original[1]!.content.trim() },
      ]);
    }
  });
}

for (const [schema, boundary] of [
  ["current", "different staging identity"],
  ["legacy", "different staging identity"],
  ["legacy", "pruned source"],
  ["legacy", "matching row only in an older submission"],
  ["legacy", "matching row only in an earlier segment"],
] as const) {
  test(`${schema} citation is rejected after recapturing equal bytes with a ${boundary}`, async (t) => {
    const db = new DatabaseSync(":memory:");
    const checkout = realpathSync(tempDir("mission-legacy-citation-"));
    t.after(() => db.close());
    t.after(() => rmSync(checkout, { recursive: true, force: true }));
    upgradeDatabaseToCurrentSchema(db);
    const { store, noteKey, binding, runId } = fixture(checkout, new WorkflowStore(db));
    const body = "tests passed\n";
    const stage = (key: string, now: number) => {
      const locator = key + ".log";
      writeFileSync(join(checkout, locator), body);
      store.stageWorkflowEvidence(noteKey, [logWrite({
        id: key, clientItemId: key, root: checkout, locator, caption: "Test result", body,
      })], now);
    };
    stage("original", 1);
    const { submission } = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 2 },
      { id: runId + "-1", triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 2 },
    );
    await captureSubmissionTextArtifacts(store, submission.id, 2);
    if (schema === "legacy") upgradeLegacyTextManifests(db);
    const original = store.listSubmissionTextArtifacts(submission.id);
    assert.equal(original.length, 1);

    const repair = (round: number, now = 2 * round) => store.createRepairSubmission({
      id: runId + "-" + round, runId, round, triggerSource: "manual", triggerKey: runId + "-" + round,
      context: {}, evidence: {}, now,
    }).submission;
    let source = submission;
    if (boundary === "pruned source") {
      db.prepare(`UPDATE workflow_submission_text_artifacts SET availability = 'pruned', content = '', pruned_at = 3
        WHERE submission_id = ?`).run(submission.id);
      stage("original", 3);
    } else if (boundary === "matching row only in an earlier segment") {
      const { action, attemptId } = reserveAction(store, submission.id, "session_turn");
      assert.deepEqual([action.round, action.segment], [submission.round, submission.segment + 1]);
      await captureSubmissionTextArtifacts(store, action.id, 5);
      await inheritSubmissionEvidence(store, action, 5);
      assert.ok(store.completeSessionActionContinuation({ attemptId, submissionId: action.id, receipts: [], now: 6 }));
      store.setSubmissionState(action.id, "completed", 6);
      assert.deepEqual(store.listSubmissionTextArtifacts(action.id), []);
      assert.deepEqual(store.listSubmissionTextArtifacts(submission.id), original);
      source = action;
      stage("original", 7);
    } else {
      // Drift keeps the original file out of the next manifest while its frozen row stays retained.
      writeFileSync(join(checkout, "original.log"), "tests failed\n");
      if (boundary === "different staging identity") {
        stage("replacement", 3);
      } else {
        source = repair(2);
        await captureSubmissionTextArtifacts(store, source.id, 4);
        await inheritSubmissionEvidence(store, source, 4);
        assert.deepEqual(store.listSubmissionTextArtifacts(source.id), []);
        assert.equal(store.listSubmissionTextArtifacts(submission.id)[0]!.availability, "retained");
        stage("original", 5);
      }
    }
    const child = repair(source.round + 1, 8);
    assert.equal(store.evidenceInheritanceSource(child)?.source.id, source.id);
    const captured = await captureSubmissionTextArtifacts(store, child.id, child.createdAt);
    assert.equal(captured.length, 1);
    if (boundary === "different staging identity") {
      assert.deepEqual(store.listReservedWorkflowEvidence(submission.id).map(item => item.id), ["original"]);
      assert.deepEqual(store.listReservedWorkflowEvidence(child.id).map(item => item.id), ["replacement"]);
    }
    await inheritSubmissionEvidence(store, child, child.createdAt);
    const manifest = store.listSubmissionTextArtifacts(child.id);
    assert.deepEqual(manifest, captured);
    assert.equal(manifest[0]!.sha256, original[0]!.sha256);
    assert.notEqual(manifest[0]!.id, original[0]!.id);
    assert.ok(citationVerdict(manifest, original) instanceof ModelReplyMiss);
    assert.ok(!(citationVerdict(manifest, captured) instanceof ModelReplyMiss));
  });
}

for (const change of ["changed bytes", "a renamed path"] as const) {
  test(`recapturing an untracked report with ${change} requires a fresh submission and preserves its frozen citation`, async (t) => {
    const { captureWorkflowPublication } = await import("../src/server/workflows/publication.ts");
    const root = realpathSync(tempDir("mission-report-recapture-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    seedGitRepo(root, { files: { "README.md": "Report fixture\n" } });
    const path = "docs/reports/result/report.html";
    mkdirSync(join(root, "docs/reports/result"), { recursive: true });
    const original = "<!doctype html><title>Run A</title>";
    writeFileSync(join(root, path), original);
    const { store, runId, binding } = fixture(root);
    const { submission } = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 1 },
      { id: runId + "-1", triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 1 },
    );
    const before = await captureWorkflowPublication(root);
    assert.equal(before.artifacts.length, 1);
    const frozen = await captureSubmissionTextArtifacts(store, submission.id, 2, before.artifacts);
    assert.equal(frozen.length, 1);
    assert.equal(frozen[0]!.content, original);

    const renamedPath = "docs/reports/renamed/report.html";
    if (change === "a renamed path") {
      mkdirSync(join(root, "docs/reports/renamed"), { recursive: true });
      renameSync(join(root, path), join(root, renamedPath));
    } else {
      writeFileSync(join(root, path), "<!doctype html><title>Run B</title>");
    }
    const after = await captureWorkflowPublication(root);
    assert.equal(after.publication.treeOid, before.publication.treeOid);
    assert.equal(after.artifacts.length, 1);
    const fresh = after.artifacts[0]!;
    assert.equal(fresh.bytes, frozen[0]!.bytes);
    if (change === "a renamed path") {
      assert.equal(fresh.displayName, renamedPath);
      assert.notEqual(fresh.id, before.artifacts[0]!.id);
      assert.equal(fresh.content, original);
      assert.equal(fresh.sha256, frozen[0]!.sha256);
    } else {
      assert.equal(fresh.displayName, path);
      assert.equal(fresh.id, before.artifacts[0]!.id);
      assert.notEqual(fresh.sha256, frozen[0]!.sha256);
    }
    await assert.rejects(captureSubmissionTextArtifacts(store, submission.id, 3, after.artifacts),
      { code: "artifact_changed", message: /Start a fresh submission/ });

    const manifest = store.listSubmissionTextArtifacts(submission.id);
    assert.deepEqual(manifest, frozen);
    const verdict = citationVerdict(manifest, frozen);
    assert.ok(!(verdict instanceof ModelReplyMiss) && verdict.verdict === "pass");
    assert.deepEqual(verdict.approvalDetails.evidence, [{ kind: "artifact", path: frozen[0]!.id, quote: original }]);
  });
}

test("a repair rejects the old citation after an auto-captured report is edited and committed", async (t) => {
  const { captureWorkflowPublication } = await import("../src/server/workflows/publication.ts");
  const root = realpathSync(tempDir("mission-report-repair-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  seedGitRepo(root, { files: { "README.md": "Report fixture\n" } });
  const path = "docs/reports/result/report.html";
  mkdirSync(join(root, "docs/reports/result"), { recursive: true });
  writeFileSync(join(root, path), "<!doctype html><title>Result</title><p>First result</p>");
  const unchangedPath = "docs/reports/control/report.html";
  mkdirSync(join(root, "docs/reports/control"), { recursive: true });
  writeFileSync(join(root, unchangedPath), "<!doctype html><title>Control</title><p>Unchanged</p>");
  const { store, runId, binding } = fixture(root);
  const { submission } = store.createInitialSubmission(
    { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 1 },
    { id: runId + "-1", triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 1 },
  );
  const before = await captureWorkflowPublication(root);
  const original = await captureSubmissionTextArtifacts(store, submission.id, 1, before.artifacts);
  assert.deepEqual(original.map(item => item.displayName).sort(), [unchangedPath, path]);
  const stale = original.find(item => item.displayName === path)!;
  const unchanged = original.find(item => item.displayName === unchangedPath)!;
  assert.ok(!(citationVerdict(original, original) instanceof ModelReplyMiss));

  const replacement = "<!doctype html><title>Result</title><p>Updated result</p>";
  writeFileSync(join(root, path), replacement);
  execFileSync("git", ["-C", root, "add", "-f", "--", path]);
  execFileSync("git", ["-C", root, "commit", "-qm", "Publish updated result"]);
  const after = await captureWorkflowPublication(root);
  assert.equal(execFileSync("git", ["-C", root, "show", after.publication.treeOid + ":" + path], { encoding: "utf8" }), replacement);
  assert.deepEqual(after.artifacts.map(item => item.displayName), [unchangedPath]);
  await assert.rejects(captureSubmissionTextArtifacts(store, submission.id, 2, after.artifacts),
    /Start a fresh submission/, "an interrupted capture cannot pair the new publication with old frozen rows");
  const { submission: repair } = store.createRepairSubmission({ id: runId + "-2", runId, round: 2,
    triggerSource: "manual", triggerKey: runId + "-2", context: {}, evidence: {}, now: 2 });
  await captureSubmissionTextArtifacts(store, repair.id, 2, after.artifacts);
  await inheritSubmissionEvidence(store, repair, 2);
  const manifest = store.listSubmissionTextArtifacts(repair.id);
  assert.ok(citationVerdict(manifest, [stale]) instanceof ModelReplyMiss);
  assert.ok(!(citationVerdict(manifest, [unchanged]) instanceof ModelReplyMiss));
  assert.deepEqual(manifest.map(item => item.id), [unchanged.id]);
  assert.deepEqual(store.listSubmissionTextArtifacts(submission.id), original);
});

function captureLocalResult(store: InstanceType<typeof WorkflowStore>, submissionId: string, content: string) {
  return captureSubmissionTextArtifacts(store, submissionId, 2, [{
    id: "same-local-artifact", ordinal: 0, displayName: "result.txt", caption: "Result", repositoryScope: "repo-01",
    mimeType: "text/plain", bytes: Buffer.byteLength(content), sha256: sha(content), content,
    availability: "retained", prunedAt: null, createdAt: 1,
  }]);
}

test("fresh registered command captures generate the same citation without a matching source row", async () => {
  const { store, noteKey, binding, runId } = fixture(home);
  async function captureCommand(suffix: string, now: number) {
    await stageAgentWorkflowEvidence({
      store, noteKey, images: [], fallbackRoot: home, now,
      task: { repoRoot: home, worktreePath: home, baseSha: null, extraRepos: [] },
      commandOutputs: [{ kind: "command", clientItemId: "node", command: "npm test", exitCode: 0,
        output: "tests passed", caption: "Node results", repositoryScope: "repo-01" }],
    });
    const id = runId + suffix;
    const { submission } = store.createInitialSubmission(
      { id, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: id, now },
      { id: id + "-1", triggerSource: "manual", triggerKey: id, context: {}, evidence: {}, now },
    );
    assert.equal(store.evidenceInheritanceSource(submission), null);
    const reserved = store.listReservedWorkflowEvidence(submission.id);
    assert.equal(reserved.length, 1);
    assert.equal(reserved[0]!.sourceKind, "command");
    await captureSubmissionTextArtifacts(store, submission.id, now);
    const manifest = store.listSubmissionTextArtifacts(submission.id);
    assert.equal(manifest.length, 1);
    store.setSubmissionState(submission.id, "completed", now);
    store.setRunState(id, "completed", "complete", null, now);
    return { stagingId: reserved[0]!.id, manifest };
  }
  const first = await captureCommand("-first", 2);
  const second = await captureCommand("-second", 3);
  assert.equal(second.stagingId, first.stagingId);
  assert.equal(second.manifest[0]!.sha256, first.manifest[0]!.sha256);
  assert.equal(second.manifest[0]!.id, first.manifest[0]!.id);
  const verdict = citationVerdict(second.manifest, first.manifest);
  assert.ok(!(verdict instanceof ModelReplyMiss) && verdict.verdict === "pass");
  assert.deepEqual(verdict.approvalDetails.evidence, [
    { kind: "artifact", path: first.manifest[0]!.id, quote: first.manifest[0]!.content.trim() },
  ]);
});

test("fresh local captures generate the same citation without a matching source row", async () => {
  async function captureInitialManifest() {
    const { store, binding, runId } = fixture(home);
    const { submission } = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 1 },
      { id: runId + "-1", triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 1 },
    );
    assert.equal(store.evidenceInheritanceSource(submission), null);
    await captureLocalResult(store, submission.id, "passed");
    return store.listSubmissionTextArtifacts(submission.id);
  }
  const first = await captureInitialManifest();
  const second = await captureInitialManifest();
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.equal(second[0]!.id, first[0]!.id);
  const verdict = citationVerdict(second, first);
  assert.ok(!(verdict instanceof ModelReplyMiss) && verdict.verdict === "pass");
  assert.deepEqual(verdict.approvalDetails.evidence, [{ kind: "artifact", path: first[0]!.id, quote: "passed" }]);
});

test("local artifact recapture preserves the original citation for identical bytes and rejects it for changed bytes", async () => {
  const { store, binding, runId } = fixture(home);
  const { submission } = store.createInitialSubmission(
    { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 1 },
    { id: runId + "-1", triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 1 },
  );
  const original = await captureLocalResult(store, submission.id, "passed");
  const child = store.createRepairSubmission({ id: runId + "-2", runId, round: 2, triggerSource: "manual",
    triggerKey: runId + "-2", context: {}, evidence: {}, now: 2 });
  const unchanged = await captureLocalResult(store, child.submission.id, "passed");
  assert.equal(unchanged[0]!.id, original[0]!.id);
  const verdict = citationVerdict(unchanged, original);
  assert.ok(!(verdict instanceof ModelReplyMiss) && verdict.verdict === "pass");
  assert.deepEqual(verdict.approvalDetails.evidence, [{ kind: "artifact", path: original[0]!.id, quote: "passed" }]);

  const next = store.createRepairSubmission({ id: runId + "-3", runId, round: 3, triggerSource: "manual",
    triggerKey: runId + "-3", context: {}, evidence: {}, now: 3 });
  const replacement = await captureLocalResult(store, next.submission.id, "failed");
  assert.notEqual(original[0]!.id, replacement[0]!.id);
  assert.ok(citationVerdict(replacement, original) instanceof ModelReplyMiss);
  assert.ok(!(citationVerdict(replacement, replacement) instanceof ModelReplyMiss));
});

test("a legacy row key and explicit citation cannot collide in the same submission", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  upgradeDatabaseToCurrentSchema(db);
  const store = new WorkflowStore(db);
  const submissionId = "citation-collision";
  store.finalizeSubmissionTextArtifacts(submissionId, ["first", "second"].map((name, ordinal) => ({
    stagingId: name, ordinal, displayName: name, caption: name, repositoryScope: "repo-01",
    mimeType: "text/plain", bytes: name.length, sha256: sha(name), content: name, createdAt: 1,
  })));
  // The interim citation schema kept legacy IDs implicit and stored explicit IDs on new captures.
  db.exec(`DROP INDEX idx_workflow_submission_text_citation;
    ALTER TABLE workflow_submission_text_artifacts DROP COLUMN citation_id;
    ALTER TABLE workflow_submission_text_artifacts ADD COLUMN citation_id TEXT;
    UPDATE workflow_submission_text_artifacts SET citation_id = 'second' WHERE ordinal = 1;
    CREATE UNIQUE INDEX idx_workflow_submission_text_citation
      ON workflow_submission_text_artifacts(submission_id, COALESCE(citation_id, id));
    PRAGMA user_version = 96;`);
  const firstKey = db.prepare("SELECT id FROM workflow_submission_text_artifacts WHERE ordinal = 0").get()!.id;
  upgradeDatabaseToCurrentSchema(db);
  const original = store.listSubmissionTextArtifacts(submissionId);
  assert.deepEqual(original.map(item => item.id), [firstKey, "second"]);
  upgradeDatabaseToCurrentSchema(db);
  assert.deepEqual(store.listSubmissionTextArtifacts(submissionId), original);
  const collide = db.prepare("UPDATE workflow_submission_text_artifacts SET citation_id = ? WHERE submission_id = ? AND ordinal = 1");
  assert.throws(() => collide.run(null, submissionId), /NOT NULL constraint failed: workflow_submission_text_artifacts.citation_id/);
  assert.throws(() => collide.run(original[0]!.id, submissionId), /UNIQUE constraint failed/);
  assert.deepEqual(store.listSubmissionTextArtifacts(submissionId), original);
  assert.ok(!(citationVerdict(original, original) instanceof ModelReplyMiss));
});

test("a preflight refinement carries its parent's evidence, including a source the agent has since deleted", async () => {
  const checkout = realpathSync(tempDir("mission-carry-preflight-"));
  try {
    writeFileSync(join(checkout, "screen.png"), PNG);
    const { store, noteKey, binding, runId } = fixture(checkout);
    store.stageWorkflowEvidence(
      noteKey,
      [imageWrite({
        id: "staged-screen",
        clientItemId: "screen",
        root: checkout,
        locator: "screen.png",
        caption: "The rendered panel the round proved",
        bytes: PNG,
      })],
      2,
      null,
      [{
        id: "staged-claim",
        clientCriterionId: "claim-round-1",
        criterion: "The panel renders",
        proofClass: "visual",
        repositoryScope: "all",
        sourceRoot: checkout,
        links: [{ clientItemId: "screen", role: "rendered_output" }],
      }],
    );
    const parent = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "carry-root", now: 3 },
      {
        id: "carry-parent",
        triggerSource: "manual",
        triggerKey: "carry-root",
        context: {},
        evidence: {},
        now: 3,
      },
    );
    assert.equal((await captureSubmissionImages(store, parent.submission.id, 3)).length, 1);
    store.updateSubmissionCapture(parent.submission.id, {
      context: {},
      evidence: {},
      fingerprint: "parent-identity",
      repositoryFingerprint: "tree-at-round-1",
      status: "running",
    }, 3);
    assert.deepEqual(
      store.listSubmissionCoverage(parent.submission.id).map((claim) => claim.clientCriterionId),
      ["claim-round-1"],
    );

    // The exact loss this phase exists to end: the gitignored capture is gone by the time the
    // mapping repair runs, so nothing that re-reads the source could recover it.
    rmSync(join(checkout, "screen.png"));

    store.setSubmissionState(parent.submission.id, "waiting_for_evidence_readiness", 4);
    store.setRunState(runId, "waiting_for_evidence_readiness", "evidence_readiness", {}, 4);
    store.stageWorkflowEvidence(
      noteKey,
      [],
      5,
      null,
      [{
        id: "staged-claim-repair",
        clientCriterionId: "claim-repair",
        criterion: "The panel renders under its canonical name",
        proofClass: "visual",
        repositoryScope: "all",
        sourceRoot: checkout,
        links: [],
      }],
    );
    const reserved = store.reserveEvidenceReadinessRefinement({
      id: "carry-child",
      runId,
      waitingSubmissionId: parent.submission.id,
      triggerKey: "carry-refinement",
      manualRetry: true,
      now: 5,
    });
    assert.equal(reserved.ok, true);
    if (!reserved.ok) return;

    await captureSubmissionImages(store, reserved.submission.id, 6);
    await captureSubmissionTextArtifacts(store, reserved.submission.id, 6);
    assert.deepEqual(
      store.listSubmissionImages(reserved.submission.id),
      [],
      "a mapping repair stages no new evidence, so on its own it starts with none",
    );

    assert.equal(await inheritSubmissionEvidence(store, reserved.submission, 6), 1);
    const carried = store.listSubmissionImages(reserved.submission.id);
    assert.equal(carried.length, 1);
    assert.equal(carried[0]?.sha256, sha(PNG));
    assert.equal(
      carried[0]?.inheritedFrom?.submissionId,
      parent.submission.id,
      "the carried row names where it came from",
    );
    assert.equal(carried[0]?.inheritedFrom?.round, 1);
    assert.equal(carried[0]?.inheritedFrom?.repositoryFingerprint, "tree-at-round-1");
    assert.deepEqual(
      store.submissionFrozenEvidenceIdentities(reserved.submission.id).map((item) => item.clientItemId),
      ["screen"],
      "the carried item resolves through the reservations the preflight and manifests read",
    );
    assert.deepEqual(
      store.listSubmissionCoverage(reserved.submission.id)
        .map((claim) => claim.clientCriterionId).sort(),
      ["claim-repair", "claim-round-1"],
      "the repair's own claim stands beside the carried one it did not replace",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("registering only the pieces a preflight named accumulates instead of replacing", async () => {
  // The evidence-gathering loop this phase exists to end: an author registers 3 of the 10 the
  // review needs, the preflight names the 7 that are missing, the author registers exactly
  // those 7 - and the submission used to hold 7, because reservation emptied the tray and the
  // first 3 were attached to the previous submission. The preflight then named the first 3 as
  // missing, and the two halves chased each other forever.
  const checkout = realpathSync(tempDir("mission-carry-partial-resubmit-"));
  try {
    const { store, noteKey, binding, runId } = fixture(checkout);
    const stage = (label: string, count: number, at: number) => {
      const writes = [];
      const coverage = [];
      for (let index = 0; index < count; index++) {
        const body = `${label} evidence ${index}\n`;
        writeFileSync(join(checkout, `${label}${index}.log`), body);
        writes.push(logWrite({
          id: `resubmit-${label}${index}`,
          clientItemId: `resubmit-${label}${index}`,
          root: checkout,
          locator: `${label}${index}.log`,
          caption: `${label} evidence ${index}`,
          body,
        }));
        coverage.push({
          id: `resubmit-claim-${label}${index}`,
          clientCriterionId: `criterion-${label}${index}`,
          criterion: `Criterion ${label} ${index}`,
          proofClass: "focused_execution" as const,
          repositoryScope: "all" as const,
          sourceRoot: checkout,
          links: [{ clientItemId: `resubmit-${label}${index}`, role: "execution" as const }],
        });
      }
      store.stageWorkflowEvidence(noteKey, writes, at, null, coverage);
    };

    stage("first", 3, 2);
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "resubmit-root", now: 3 },
      { id: "resubmit-1", triggerSource: "manual", triggerKey: "resubmit-root", context: {}, evidence: {}, now: 3 },
    );
    await captureSubmissionTextArtifacts(store, first.submission.id, 3);
    store.updateSubmissionCapture(first.submission.id, {
      context: {}, evidence: {}, fingerprint: "p1", repositoryFingerprint: "tree", status: "running",
    }, 3);
    assert.equal(store.listSubmissionTextArtifacts(first.submission.id).length, 3);

    // The preflight names the gaps and the author registers ONLY those.
    store.setSubmissionState(first.submission.id, "waiting_for_evidence_readiness", 4);
    store.setRunState(runId, "waiting_for_evidence_readiness", "evidence_readiness", {}, 4);
    stage("second", 7, 5);
    const child = store.reserveEvidenceReadinessRefinement({
      id: "resubmit-2",
      runId,
      waitingSubmissionId: first.submission.id,
      triggerKey: "resubmit-refinement",
      manualRetry: true,
      now: 5,
    });
    assert.equal(child.ok, true);
    if (!child.ok) return;
    await captureSubmissionTextArtifacts(store, child.submission.id, 6);
    await inheritSubmissionEvidence(store, child.submission, 6);

    assert.equal(
      store.listSubmissionTextArtifacts(child.submission.id).length,
      10,
      "all ten artifacts survive, including the first three already covered",
    );
    assert.equal(
      store.listSubmissionCoverage(child.submission.id).length,
      10,
      "and every coverage claim, which is what a preflight gap actually asks for",
    );
    const claims = store.listSubmissionCoverage(child.submission.id);
    const readiness = evaluateWorkflowEvidenceReadiness({
      canonicalCriteria: claims.map((claim) => ({
        id: claim.clientCriterionId,
        text: claim.criterion,
        material: true,
        suggestedProofClass: null,
      })),
      criterionMappings: claims.map((claim) => ({
        criterionId: claim.clientCriterionId,
        matchedClientCriterionIds: [claim.clientCriterionId],
      })),
      coverage: claims,
      evidence: store.submissionFrozenEvidenceIdentities(child.submission.id),
      unavailableReason: null,
      enforceCoverage: true,
    });
    assert.deepEqual(readiness.gapCodes, [], "repairing seven criteria does not unlink the first three");
    assert.ok(claims.every((claim) => claim.links.length === 1));
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a refinement child re-declaring a criterion keeps every link its parent proved for it", async () => {
  const checkout = realpathSync(tempDir("mission-carry-relink-"));
  try {
    writeFileSync(join(checkout, "panel.png"), Buffer.concat([PNG, Buffer.from("relink", "utf8")]));
    const shot = Buffer.concat([PNG, Buffer.from("relink", "utf8")]);
    const { store, noteKey, binding, runId } = fixture(checkout);
    store.stageWorkflowEvidence(
      noteKey,
      [imageWrite({
        id: "relink-shot",
        clientItemId: "panel",
        root: checkout,
        locator: "panel.png",
        caption: "The panel the parent round proved",
        bytes: shot,
      })],
      2,
      null,
      [{
        id: "relink-claim-parent",
        clientCriterionId: "claim-parent",
        criterion: "The panel renders",
        proofClass: "visual",
        repositoryScope: "all",
        sourceRoot: checkout,
        links: [{ clientItemId: "panel", role: "rendered_output" }],
      }],
    );
    const parent = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "relink-root", now: 3 },
      {
        id: "relink-parent",
        triggerSource: "manual",
        triggerKey: "relink-root",
        context: {},
        evidence: {},
        now: 3,
      },
    );
    await captureSubmissionImages(store, parent.submission.id, 3);
    store.updateSubmissionCapture(parent.submission.id, {
      context: {},
      evidence: {},
      fingerprint: "relink-identity",
      repositoryFingerprint: "tree-at-round-1",
      status: "running",
    }, 3);

    // The repair the preflight actually asks for: the SAME criterion, re-declared under a new
    // claim id, citing the execution the parent's claim was missing.
    writeFileSync(join(checkout, "run.log"), "the focused run that passed\n");
    store.setSubmissionState(parent.submission.id, "waiting_for_evidence_readiness", 4);
    store.setRunState(runId, "waiting_for_evidence_readiness", "evidence_readiness", {}, 4);
    store.stageWorkflowEvidence(
      noteKey,
      [logWrite({
        id: "relink-log",
        clientItemId: "run-log",
        root: checkout,
        locator: "run.log",
        caption: "The focused run behind the panel",
        body: "the focused run that passed\n",
      })],
      5,
      null,
      [{
        id: "relink-claim-child",
        clientCriterionId: "claim-child",
        criterion: "The panel renders",
        proofClass: "visual",
        repositoryScope: "all",
        sourceRoot: checkout,
        links: [{ clientItemId: "run-log", role: "execution" }],
      }],
    );
    const child = store.reserveEvidenceReadinessRefinement({
      id: "relink-child",
      runId,
      waitingSubmissionId: parent.submission.id,
      triggerKey: "relink-refinement",
      manualRetry: true,
      now: 5,
    });
    assert.equal(child.ok, true);
    if (!child.ok) return;
    await captureSubmissionImages(store, child.submission.id, 6);
    await captureSubmissionTextArtifacts(store, child.submission.id, 6);
    await inheritSubmissionEvidence(store, child.submission, 6);

    const claims = store.listSubmissionCoverage(child.submission.id);
    assert.deepEqual(
      claims.map((claim) => claim.clientCriterionId).sort(),
      ["claim-child", "claim-parent"],
      "the parent's claim is retained whole beside the child's, not collapsed into it",
    );
    const parentClaim = claims.find((claim) => claim.clientCriterionId === "claim-parent")!;
    const childClaim = claims.find((claim) => claim.clientCriterionId === "claim-child")!;
    assert.equal(
      parentClaim.inheritedFromSubmissionId,
      parent.submission.id,
      "and it says where it came from",
    );
    assert.equal(childClaim.inheritedFromSubmissionId ?? null, null);
    assert.deepEqual(
      parentClaim.links.map((link) => `${link.clientItemId}:${link.role}`),
      ["panel:rendered_output"],
      "each claim keeps its own proof class, scope and link set",
    );
    assert.deepEqual(
      childClaim.links.map((link) => `${link.clientItemId}:${link.role}`),
      ["run-log:execution"],
    );
    assert.equal(
      store.listSubmissionImages(child.submission.id)[0]?.inheritedFrom?.round,
      1,
      "the evidence the carried claim cites came with it",
    );

    // Retaining the ancestry must not read as the author asserting two things at once.
    const readiness = evaluateWorkflowEvidenceReadiness({
      canonicalCriteria: [{
        id: "c1",
        text: "The panel renders",
        material: true,
        suggestedProofClass: null,
      }],
      criterionMappings: [{
        criterionId: "c1",
        matchedClientCriterionIds: ["claim-child", "claim-parent"],
      }],
      coverage: claims,
      evidence: store.submissionFrozenEvidenceIdentities(child.submission.id),
      unavailableReason: null,
      enforceCoverage: true,
    });
    assert.equal(
      readiness.criteria[0]?.matchedClientCriterionId,
      "claim-child",
      "the claim the author declared here answers for the criterion",
    );
    assert.equal(readiness.gapCodes.includes("ambiguous_mapping"), false);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("when the cap binds, a carry gives up old ancestry before the parent's own captures", async () => {
  const checkout = realpathSync(tempDir("mission-carry-priority-"));
  try {
    const { WORKFLOW_TEXT_EVIDENCE_LIMITS } = await import("../src/shared/workflow.ts");
    const max = WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount;
    const { store, noteKey, binding, runId } = fixture(checkout);
    const stage = (label: string, count: number, at: number) => {
      const writes = [];
      for (let index = 0; index < count; index++) {
        const body = `${label} item ${index}\n`;
        writeFileSync(join(checkout, `${label}-${index}.log`), body);
        writes.push(logWrite({
          id: `${label}-${index}`,
          clientItemId: `${label}-${index}`,
          root: checkout,
          locator: `${label}-${index}.log`,
          caption: `${label} item ${index}`,
          body,
        }));
      }
      store.stageWorkflowEvidence(noteKey, writes, at);
    };

    // Leave four slots for the next round's own captures.
    stage("ancestry", max - 4, 2);
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "prio-root", now: 3 },
      { id: "prio-first", triggerSource: "manual", triggerKey: "prio-root", context: {}, evidence: {}, now: 3 },
    );
    await captureSubmissionTextArtifacts(store, first.submission.id, 3);
    store.updateSubmissionCapture(first.submission.id, {
      context: {}, evidence: {}, fingerprint: "prio-1", repositoryFingerprint: "tree-1", status: "running",
    }, 3);

    // Round 2 captures four of its own and fills the cap with round 1's ancestry.
    stage("captured", 4, 4);
    const second = store.createRepairSubmission({
      id: "prio-second", runId, round: 2, triggerSource: "manual",
      triggerKey: "prio-repair-1", context: {}, evidence: {}, now: 5,
    });
    await captureSubmissionTextArtifacts(store, second.submission.id, 5);
    await inheritSubmissionEvidence(store, second.submission, 5);
    store.updateSubmissionCapture(second.submission.id, {
      context: {}, evidence: {}, fingerprint: "prio-2", repositoryFingerprint: "tree-2", status: "running",
    }, 5);
    assert.equal(store.listSubmissionTextArtifacts(second.submission.id).length, max);

    // Round 3 stages two of its own, so the carry from round 2 must give up two items.
    stage("latest", 2, 6);
    const third = store.createRepairSubmission({
      id: "prio-third", runId, round: 3, triggerSource: "manual",
      triggerKey: "prio-repair-2", context: {}, evidence: {}, now: 7,
    });
    await captureSubmissionTextArtifacts(store, third.submission.id, 7);
    await inheritSubmissionEvidence(store, third.submission, 7);

    // Provenance follows the ORIGINAL capture in all three fields together. A record naming the
    // hand-off submission beside the origin round would contradict itself.
    for (const carried of store.listSubmissionTextArtifacts(third.submission.id)) {
      if (!carried.inheritedFrom) continue;
      if (carried.displayName.startsWith("ancestry-")) {
        assert.equal(
          carried.inheritedFrom.submissionId,
          first.submission.id,
          "two hops on, a carried item still names the submission that captured it",
        );
      }
    }
    const held = store.listSubmissionTextArtifacts(third.submission.id);
    assert.equal(held.length, max, "the cap still holds");
    const names = held.map((item) => item.displayName);
    for (let index = 0; index < 4; index++) {
      assert.equal(
        names.includes(`captured-${index}.log`),
        true,
        "every item the previous submission captured itself survives the carry",
      );
    }
    assert.equal(
      names.filter((name) => name.startsWith("ancestry-")).length,
      max - 6,
      "exactly two ancestry items are refused while the newest captures survive",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a parent at the coverage limit meeting a child with claims of its own stays readable", async () => {
  const checkout = realpathSync(tempDir("mission-carry-claimcap-"));
  try {
    const { WORKFLOW_EVIDENCE_COVERAGE_LIMITS } = await import("../src/shared/workflow.ts");
    const max = WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims;
    const { store, noteKey, binding, runId } = fixture(checkout);
    const claims = [];
    for (let index = 0; index < max; index++) {
      claims.push({
        id: `cap-claim-${index}`,
        clientCriterionId: `cap-criterion-${index}`,
        criterion: `Capped criterion ${index}`,
        proofClass: "focused_execution" as const,
        repositoryScope: "all" as const,
        sourceRoot: checkout,
        links: [],
      });
    }
    store.stageWorkflowEvidence(noteKey, [], 2, null, claims);
    const parent = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "cap-root", now: 3 },
      { id: "cap-parent", triggerSource: "manual", triggerKey: "cap-root", context: {}, evidence: {}, now: 3 },
    );
    store.updateSubmissionCapture(parent.submission.id, {
      context: {}, evidence: {}, fingerprint: "cap-1", repositoryFingerprint: "tree", status: "running",
    }, 3);
    assert.equal(store.listSubmissionCoverage(parent.submission.id).length, max, "the parent is at the cap");

    // The child declares one of its own, so the carry cannot fit every parent claim.
    store.setSubmissionState(parent.submission.id, "waiting_for_evidence_readiness", 4);
    store.setRunState(runId, "waiting_for_evidence_readiness", "evidence_readiness", {}, 4);
    const body = "the repair evidence\n";
    writeFileSync(join(checkout, "cap.log"), body);
    store.stageWorkflowEvidence(noteKey, [logWrite({
      id: "cap-evidence",
      clientItemId: "cap-evidence",
      root: checkout,
      locator: "cap.log",
      caption: "The repair evidence",
      body,
    })], 5, null, [{
      id: "cap-claim-own",
      clientCriterionId: "cap-criterion-own",
      criterion: "A criterion this segment declared itself",
      proofClass: "focused_execution" as const,
      repositoryScope: "all" as const,
      sourceRoot: checkout,
      links: [{ clientItemId: "cap-evidence", role: "execution" as const }],
    }]);
    const child = store.reserveEvidenceReadinessRefinement({
      id: "cap-child",
      runId,
      waitingSubmissionId: parent.submission.id,
      triggerKey: "cap-refinement",
      manualRetry: true,
      now: 5,
    });
    assert.equal(child.ok, true);
    if (!child.ok) return;
    await captureSubmissionTextArtifacts(store, child.submission.id, 6);
    await inheritSubmissionEvidence(store, child.submission, 6);

    // The bound is what a submission can hold, not a preference. Exceeding it would make this
    // read throw rather than return more coverage.
    const held = store.listSubmissionCoverage(child.submission.id);
    assert.equal(held.length, max, "the submission holds exactly what its schema admits");
    assert.equal(
      held.filter((claim) => !claim.inheritedFromSubmissionId).map((claim) => claim.clientCriterionId).length,
      1,
      "the claim this segment declared is kept",
    );
    assert.equal(held.filter((claim) => claim.inheritedFromSubmissionId).length, max - 1);
    // And what did not fit is recorded rather than passed over in silence.
    const truncation = store.listEvents(runId)
      .filter((event) => event.kind === "evidence_carry_truncated");
    assert.equal(truncation.length, 1);
    assert.equal((truncation[0]!.payload as { claims: number }).claims, 1);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("re-registering a criterion under the same id does not spend the carry budget", async () => {
  const checkout = realpathSync(tempDir("mission-carry-redeclare-"));
  try {
    const shared = 40;
    const { store, noteKey, binding, runId } = fixture(checkout);
    const stageClaims = (
      entries: ReadonlyArray<{ id: string; text: string }>,
      at: number,
    ) => {
      store.stageWorkflowEvidence(noteKey, [], at, null, entries.map((entry) => ({
        id: `redeclare-${entry.id}`,
        clientCriterionId: entry.id,
        criterion: entry.text,
        proofClass: "focused_execution" as const,
        repositoryScope: "all" as const,
        sourceRoot: checkout,
        links: [],
      })));
    };
    // "dup-" sorts ahead of "solo-", so if re-registered ids were charged to the budget they
    // would be charged FIRST and the distinct ancestry behind them would be what got refused.
    const parentClaims = [];
    for (let index = 0; index < shared; index++) {
      parentClaims.push({ id: `dup-${index}`, text: `Shared criterion ${index}` });
    }
    for (let index = 0; index < shared; index++) {
      parentClaims.push({ id: `solo-${index}`, text: `Parent-only criterion ${index}` });
    }
    stageClaims(parentClaims, 2);
    const parent = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "redeclare-root", now: 3 },
      { id: "redeclare-parent", triggerSource: "manual", triggerKey: "redeclare-root", context: {}, evidence: {}, now: 3 },
    );
    store.updateSubmissionCapture(parent.submission.id, {
      context: {}, evidence: {}, fingerprint: "rd-1", repositoryFingerprint: "tree", status: "running",
    }, 3);
    assert.equal(store.listSubmissionCoverage(parent.submission.id).length, shared * 2);

    // The child re-registers every shared id byte-identically, which re-staging returns to the
    // tray so this segment reserves them as its own, plus one genuinely new claim. The new one
    // is what moves the generation; an identical re-registration deliberately does not.
    store.setSubmissionState(parent.submission.id, "waiting_for_evidence_readiness", 4);
    store.setRunState(runId, "waiting_for_evidence_readiness", "evidence_readiness", {}, 4);
    stageClaims([
      ...Array.from({ length: shared }, (_unused, index) => ({
        id: `dup-${index}`,
        text: `Shared criterion ${index}`,
      })),
      { id: "fresh-0", text: "A criterion this segment raised for the first time" },
    ], 5);
    const child = store.reserveEvidenceReadinessRefinement({
      id: "redeclare-child",
      runId,
      waitingSubmissionId: parent.submission.id,
      triggerKey: "redeclare-refinement",
      manualRetry: true,
      now: 5,
    });
    assert.equal(child.ok, true);
    if (!child.ok) return;
    assert.equal(
      store.listSubmissionCoverage(child.submission.id).length,
      shared + 1,
      "the re-registered ids reached this segment alongside its new claim",
    );
    await inheritSubmissionEvidence(store, child.submission, 6);

    const held = store.listSubmissionCoverage(child.submission.id);
    assert.equal(
      held.filter((claim) => claim.clientCriterionId.startsWith("solo-")).length,
      shared,
      "distinct ancestry is not displaced by ids the segment merely re-registered",
    );
    assert.equal(held.length, shared * 2 + 1);
    assert.equal(
      held.find((claim) => claim.clientCriterionId === "dup-0")?.inheritedFromSubmissionId ?? null,
      null,
      "a re-registered id belongs to this segment, not to the carry",
    );
    assert.deepEqual(
      store.listEvents(runId).filter((event) => event.kind === "evidence_carry_truncated"),
      [],
      "nothing was refused, so nothing is reported as refused",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a three-level chain refuses the oldest ancestry, not the parent's own claims", async () => {
  const checkout = realpathSync(tempDir("mission-carry-chain-"));
  try {
    const { WORKFLOW_EVIDENCE_COVERAGE_LIMITS } = await import("../src/shared/workflow.ts");
    const max = WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims;
    const ancestry = Math.floor(max * 0.6);
    const declared = max - ancestry;
    const { store, noteKey, binding, runId } = fixture(checkout);
    const stageClaims = (label: string, count: number, at: number) => {
      const claims = [];
      for (let index = 0; index < count; index++) {
        claims.push({
          id: `chain-${label}-${index}`,
          clientCriterionId: `chain-${label}-${index}`,
          criterion: `Chain ${label} criterion ${index}`,
          proofClass: "focused_execution" as const,
          repositoryScope: "all" as const,
          sourceRoot: checkout,
          links: [],
        });
      }
      store.stageWorkflowEvidence(noteKey, [], at, null, claims);
    };

    // Level 1: the grandparent declares the ancestry the chain will eventually have to give up.
    stageClaims("grand", ancestry, 2);
    const grand = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "chain-root", now: 3 },
      { id: "chain-grand", triggerSource: "manual", triggerKey: "chain-root", context: {}, evidence: {}, now: 3 },
    );
    store.updateSubmissionCapture(grand.submission.id, {
      context: {}, evidence: {}, fingerprint: "chain-1", repositoryFingerprint: "tree", status: "running",
    }, 3);

    // Level 2: the parent declares its own AND carries the grandparent's, reaching the cap.
    store.setSubmissionState(grand.submission.id, "waiting_for_evidence_readiness", 4);
    store.setRunState(runId, "waiting_for_evidence_readiness", "evidence_readiness", {}, 4);
    stageClaims("parent", declared, 5);
    const parent = store.reserveEvidenceReadinessRefinement({
      id: "chain-parent", runId, waitingSubmissionId: grand.submission.id,
      triggerKey: "chain-refine-1", manualRetry: true, now: 5,
    });
    assert.equal(parent.ok, true);
    if (!parent.ok) return;
    await inheritSubmissionEvidence(store, parent.submission, 6);
    store.updateSubmissionCapture(parent.submission.id, {
      context: {}, evidence: {}, fingerprint: "chain-2", repositoryFingerprint: "tree", status: "running",
    }, 6);
    assert.equal(store.listSubmissionCoverage(parent.submission.id).length, max, "the parent is at the cap");

    // Level 3: the child declares a few of its own, so the carry must refuse that many.
    store.setSubmissionState(parent.submission.id, "waiting_for_evidence_readiness", 7);
    store.setRunState(runId, "waiting_for_evidence_readiness", "evidence_readiness", {}, 7);
    stageClaims("child", 5, 8);
    const child = store.reserveEvidenceReadinessRefinement({
      id: "chain-child", runId, waitingSubmissionId: parent.submission.id,
      triggerKey: "chain-refine-2", manualRetry: true, now: 8,
    });
    assert.equal(child.ok, true);
    if (!child.ok) return;
    await inheritSubmissionEvidence(store, child.submission, 9);

    const ids = new Set(store.listSubmissionCoverage(child.submission.id)
      .map((claim) => claim.clientCriterionId));
    assert.equal(ids.size, max, "the child holds exactly what its schema admits");
    for (let index = 0; index < declared; index++) {
      assert.equal(
        ids.has(`chain-parent-${index}`),
        true,
        "every claim the immediately preceding submission declared itself survives the carry",
      );
    }
    assert.equal(
      [...ids].filter((id) => id.startsWith("chain-grand-")).length,
      ancestry - 5,
      "and exactly the five oldest ancestry claims are what the cap refused",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a byte-capped carry stops at the first refusal instead of packing smaller ancestry in", async () => {
  const checkout = realpathSync(tempDir("mission-carry-bytecap-"));
  try {
    const { WORKFLOW_TEXT_EVIDENCE_LIMITS } = await import("../src/shared/workflow.ts");
    const kib = (n: number) => "x".repeat(n * 1024) + "\n";
    const { store, noteKey, binding, runId } = fixture(checkout);
    const stage = (label: string, sizes: readonly number[], at: number) => {
      const writes = sizes.map((size, index) => {
        const body = `${label}${index}` + kib(size);
        writeFileSync(join(checkout, `${label}${index}.log`), body);
        return logWrite({
          id: `bytecap-${label}${index}`,
          clientItemId: `bytecap-${label}${index}`,
          root: checkout,
          locator: `${label}${index}.log`,
          caption: `${label} item ${index}`,
          body,
        });
      });
      store.stageWorkflowEvidence(noteKey, writes, at);
    };

    // Grandparent proves one small thing, so the parent has ancestry to carry.
    stage("small", [5], 2);
    const grand = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "bytecap-root", now: 3 },
      { id: "bytecap-grand", triggerSource: "manual", triggerKey: "bytecap-root", context: {}, evidence: {}, now: 3 },
    );
    await captureSubmissionTextArtifacts(store, grand.submission.id, 3);
    store.updateSubmissionCapture(grand.submission.id, {
      context: {}, evidence: {}, fingerprint: "bc-1", repositoryFingerprint: "tree", status: "running",
    }, 3);

    // The parent captures one LARGE item of its own and carries the small ancestry behind it.
    store.setSubmissionState(grand.submission.id, "waiting_for_evidence_readiness", 4);
    store.setRunState(runId, "waiting_for_evidence_readiness", "evidence_readiness", {}, 4);
    stage("large", [60], 5);
    const parent = store.reserveEvidenceReadinessRefinement({
      id: "bytecap-parent", runId, waitingSubmissionId: grand.submission.id,
      triggerKey: "bytecap-refine-1", manualRetry: true, now: 5,
    });
    assert.equal(parent.ok, true);
    if (!parent.ok) return;
    await captureSubmissionTextArtifacts(store, parent.submission.id, 6);
    await inheritSubmissionEvidence(store, parent.submission, 6);
    store.updateSubmissionCapture(parent.submission.id, {
      context: {}, evidence: {}, fingerprint: "bc-2", repositoryFingerprint: "tree", status: "running",
    }, 6);
    assert.deepEqual(
      store.listSubmissionTextArtifacts(parent.submission.id).map((item) => item.displayName),
      ["large0.log", "small0.log"],
      "the parent holds its own large capture first, then the small ancestry",
    );

    // The child fills most of the byte budget itself, leaving room for the small ancestry but
    // not the large capture ahead of it. Greedy packing would take the older item and drop the
    // newer one; the rule is that the first refusal ends the carry.
    store.setSubmissionState(parent.submission.id, "waiting_for_evidence_readiness", 7);
    store.setRunState(runId, "waiting_for_evidence_readiness", "evidence_readiness", {}, 7);
    const ownCount = Math.floor(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes / (60 * 1024));
    assert.ok(ownCount + 2 <= WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount, "both ancestors fit the item-count limit");
    stage("own", Array.from({ length: ownCount }, () => 60), 8);
    const child = store.reserveEvidenceReadinessRefinement({
      id: "bytecap-child", runId, waitingSubmissionId: parent.submission.id,
      triggerKey: "bytecap-refine-2", manualRetry: true, now: 8,
    });
    assert.equal(child.ok, true);
    if (!child.ok) return;
    await captureSubmissionTextArtifacts(store, child.submission.id, 9);
    const ownBytes = store.listSubmissionTextArtifacts(child.submission.id)
      .reduce((sum, item) => sum + item.bytes, 0);
    const remaining = WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes - ownBytes;
    assert.equal(remaining > 6 * 1024 && remaining < 60 * 1024, true, "the small item fits and the large one does not");
    await inheritSubmissionEvidence(store, child.submission, 9);

    assert.deepEqual(
      store.listSubmissionTextArtifacts(child.submission.id)
        .filter((item) => item.inheritedFrom).map((item) => item.displayName),
      [],
      "the refusal of the parent's own capture ends the carry rather than admitting older ancestry",
    );
    const truncation = store.listEvents(runId)
      .filter((event) => event.kind === "evidence_carry_truncated").at(-1);
    assert.equal((truncation?.payload as { artifacts: number })?.artifacts, 2);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("two source records with identical bytes both carry, so neither claim loses its link", async () => {
  const checkout = realpathSync(tempDir("mission-carry-twins-"));
  try {
    // The exact shape captureSubmissionImages supports and the observed run produced: one
    // screenshot registered twice under two client ids. Both are frozen as distinct records
    // sharing one body, and a claim may cite either one specifically.
    const twin = Buffer.concat([PNG, Buffer.from("twins", "utf8")]);
    writeFileSync(join(checkout, "first.png"), twin);
    writeFileSync(join(checkout, "second.png"), twin);
    const { store, noteKey, binding, runId } = fixture(checkout);
    store.stageWorkflowEvidence(
      noteKey,
      [
        imageWrite({
          id: "twin-a", clientItemId: "shot-a", root: checkout, locator: "first.png",
          caption: "The panel, registered once", bytes: twin,
        }),
        imageWrite({
          id: "twin-b", clientItemId: "shot-b", root: checkout, locator: "second.png",
          caption: "The panel, registered again under another id", bytes: twin,
        }),
      ],
      2,
      null,
      [{
        id: "twin-claim",
        clientCriterionId: "claim-cites-second",
        criterion: "The panel renders",
        proofClass: "visual",
        repositoryScope: "all",
        sourceRoot: checkout,
        links: [{ clientItemId: "shot-b", role: "rendered_output" }],
      }],
    );
    const parent = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "twins-root", now: 3 },
      { id: "twins-parent", triggerSource: "manual", triggerKey: "twins-root", context: {}, evidence: {}, now: 3 },
    );
    assert.equal((await captureSubmissionImages(store, parent.submission.id, 3)).length, 2);
    store.updateSubmissionCapture(parent.submission.id, {
      context: {}, evidence: {}, fingerprint: "tw-1", repositoryFingerprint: "tree", status: "running",
    }, 3);

    store.setSubmissionState(parent.submission.id, "waiting_for_evidence_readiness", 4);
    store.setRunState(runId, "waiting_for_evidence_readiness", "evidence_readiness", {}, 4);
    const body = "the repair run\n";
    writeFileSync(join(checkout, "repair.log"), body);
    store.stageWorkflowEvidence(noteKey, [logWrite({
      id: "twin-repair", clientItemId: "repair", root: checkout, locator: "repair.log",
      caption: "The repair", body,
    })], 5);
    const child = store.reserveEvidenceReadinessRefinement({
      id: "twins-child", runId, waitingSubmissionId: parent.submission.id,
      triggerKey: "twins-refinement", manualRetry: true, now: 5,
    });
    assert.equal(child.ok, true);
    if (!child.ok) return;
    await captureSubmissionImages(store, child.submission.id, 6);
    await captureSubmissionTextArtifacts(store, child.submission.id, 6);
    await inheritSubmissionEvidence(store, child.submission, 6);

    assert.deepEqual(
      store.submissionFrozenEvidenceIdentities(child.submission.id)
        .map((item) => item.clientItemId).sort(),
      ["repair", "shot-a", "shot-b"],
      "both identical-byte records carry, so the id the claim cites still resolves",
    );
    const claim = store.listSubmissionCoverage(child.submission.id)
      .find((candidate) => candidate.clientCriterionId === "claim-cites-second");
    assert.deepEqual(
      claim?.links.map((link) => link.clientItemId),
      ["shot-b"],
      "and the parent's claim keeps the link it was frozen with",
    );
    // One digest is still one body: deduplication is about bytes on disk, not rows.
    const paths = new Set(store.submissionImageStorageRecords(child.submission.id)
      .map((record) => record.storageRelativePath));
    assert.equal(paths.size, 1, "the two records share the single retained body");
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a parent claim survives a link whose evidence the limit refused", async () => {
  const checkout = realpathSync(tempDir("mission-carry-partial-"));
  try {
    const { WORKFLOW_TEXT_EVIDENCE_LIMITS } = await import("../src/shared/workflow.ts");
    const max = WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount;
    const { store, noteKey, binding, runId } = fixture(checkout);
    const writes = [];
    for (let index = 0; index < max; index++) {
      const body = `partial round one item ${index}\n`;
      writeFileSync(join(checkout, `p${index}.log`), body);
      writes.push(logWrite({
        // Reservation breaks equal timestamps by id; preserve numeric order above nine items.
        id: `partial-${String(index).padStart(3, "0")}`,
        clientItemId: `partial-${index}`,
        root: checkout,
        locator: `p${index}.log`,
        caption: `Partial item ${index}`,
        body,
      }));
    }
    // One claim citing the newest item and the oldest, so the carry can keep only half of it.
    store.stageWorkflowEvidence(noteKey, writes, 2, null, [{
      id: "partial-claim",
      clientCriterionId: "claim-spanning",
      criterion: "The behavior is proven end to end",
      proofClass: "focused_execution",
      repositoryScope: "all",
      sourceRoot: checkout,
      links: [
        { clientItemId: "partial-0", role: "execution" },
        { clientItemId: `partial-${max - 1}`, role: "execution" },
      ],
    }]);
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "partial-root", now: 3 },
      {
        id: "partial-first",
        triggerSource: "manual",
        triggerKey: "partial-root",
        context: {},
        evidence: {},
        now: 3,
      },
    );
    await captureSubmissionTextArtifacts(store, first.submission.id, 3);
    store.updateSubmissionCapture(first.submission.id, {
      context: {},
      evidence: {},
      fingerprint: "partial-identity",
      repositoryFingerprint: "tree-at-round-1",
      status: "running",
    }, 3);

    const body = "partial round two item\n";
    writeFileSync(join(checkout, "p-new.log"), body);
    store.stageWorkflowEvidence(noteKey, [logWrite({
      id: "partial-new",
      clientItemId: "partial-new",
      root: checkout,
      locator: "p-new.log",
      caption: "Round two item",
      body,
    })], 4);
    const second = store.createRepairSubmission({
      id: "partial-second",
      runId,
      round: 2,
      triggerSource: "manual",
      triggerKey: "partial-repair",
      context: {},
      evidence: {},
      now: 5,
    });
    await captureSubmissionTextArtifacts(store, second.submission.id, 5);
    await inheritSubmissionEvidence(store, second.submission, 5);

    const carriedIds = new Set(store.listSubmissionTextArtifacts(second.submission.id)
      .map((item) => item.displayName));
    assert.equal(
      carriedIds.has(`p${max - 1}.log`),
      false,
      "the last of the parent's set is what the cap refused",
    );
    assert.equal(carriedIds.has("p0.log"), true);
    const claim = store.listSubmissionCoverage(second.submission.id)
      .find((candidate) => candidate.clientCriterionId === "claim-spanning");
    assert.notEqual(claim, undefined, "the parent's claim is retained rather than omitted with it");
    assert.deepEqual(
      claim!.links.map((link) => link.clientItemId),
      ["partial-0"],
      "keeping the links whose evidence came, and no link pointing at nothing",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a new repair round retains the parent's claim beside the one the author wrote today", async () => {
  const checkout = realpathSync(tempDir("mission-carry-round-relink-"));
  try {
    writeFileSync(join(checkout, "old.log"), "round one evidence\n");
    const { store, noteKey, binding, runId } = fixture(checkout);
    store.stageWorkflowEvidence(
      noteKey,
      [logWrite({
        id: "round-old",
        clientItemId: "old-log",
        root: checkout,
        locator: "old.log",
        caption: "Round one evidence",
        body: "round one evidence\n",
      })],
      2,
      null,
      [{
        id: "round-claim-1",
        clientCriterionId: "claim-round-1",
        criterion: "The behavior is proven",
        proofClass: "focused_execution",
        repositoryScope: "all",
        sourceRoot: checkout,
        links: [{ clientItemId: "old-log", role: "execution" }],
      }],
    );
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "round-root", now: 3 },
      {
        id: "round-first",
        triggerSource: "manual",
        triggerKey: "round-root",
        context: {},
        evidence: {},
        now: 3,
      },
    );
    await captureSubmissionTextArtifacts(store, first.submission.id, 3);
    store.updateSubmissionCapture(first.submission.id, {
      context: {},
      evidence: {},
      fingerprint: "round-identity",
      repositoryFingerprint: "tree-at-round-1",
      status: "running",
    }, 3);

    writeFileSync(join(checkout, "new.log"), "round two evidence\n");
    store.stageWorkflowEvidence(
      noteKey,
      [logWrite({
        id: "round-new",
        clientItemId: "new-log",
        root: checkout,
        locator: "new.log",
        caption: "Round two evidence",
        body: "round two evidence\n",
      })],
      4,
      null,
      [{
        id: "round-claim-2",
        clientCriterionId: "claim-round-2",
        criterion: "The behavior is proven",
        proofClass: "focused_execution",
        repositoryScope: "all",
        sourceRoot: checkout,
        links: [{ clientItemId: "new-log", role: "execution" }],
      }],
    );
    const second = store.createRepairSubmission({
      id: "round-second",
      runId,
      round: 2,
      triggerSource: "manual",
      triggerKey: "round-repair",
      context: {},
      evidence: {},
      now: 5,
    });
    await captureSubmissionTextArtifacts(store, second.submission.id, 5);
    await inheritSubmissionEvidence(store, second.submission, 5);

    const claims = store.listSubmissionCoverage(second.submission.id);
    assert.deepEqual(
      claims.map((claim) => claim.clientCriterionId).sort(),
      ["claim-round-1", "claim-round-2"],
    );
    const authored = claims.find((claim) => claim.clientCriterionId === "claim-round-2")!;
    const carriedClaim = claims.find((claim) => claim.clientCriterionId === "claim-round-1")!;
    assert.deepEqual(
      authored.links.map((link) => link.clientItemId),
      ["new-log"],
      "this round's claim cites only what this round chose to cite",
    );
    assert.deepEqual(
      carriedClaim.links.map((link) => link.clientItemId),
      ["old-log"],
      "and the carried claim still cites exactly what the parent froze",
    );
    assert.equal(carriedClaim.inheritedFromSubmissionId, first.submission.id);
    assert.deepEqual(
      store.listSubmissionTextArtifacts(second.submission.id).map((item) => item.displayName).sort(),
      ["new.log", "old.log"],
      "though the older evidence itself is still carried and marked, for the Persona to weigh",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("byte-identical evidence is frozen once and shared, and the shared body outlives its first run", async () => {
  const checkout = realpathSync(tempDir("mission-carry-dedupe-"));
  try {
    // Bytes unique to this test, so the body count it measures is its own: digest sharing is
    // global by design, and reusing the shared fixture PNG would measure an earlier test.
    const bytes = Buffer.concat([PNG, Buffer.from("dedupe-fixture", "utf8")]);
    writeFileSync(join(checkout, "first.png"), bytes);
    writeFileSync(join(checkout, "second.png"), bytes);
    const { store, noteKey, binding, runId } = fixture(checkout);
    const before = retainedBodies().length;
    store.stageWorkflowEvidence(noteKey, [
      imageWrite({
        id: "dedupe-a",
        clientItemId: "first",
        root: checkout,
        locator: "first.png",
        caption: "One name for these bytes",
        bytes,
      }),
      imageWrite({
        id: "dedupe-b",
        clientItemId: "second",
        root: checkout,
        locator: "second.png",
        caption: "Another name for the same bytes",
        bytes,
      }),
    ], 2);
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "dedupe-root", now: 3 },
      {
        id: "dedupe-submission",
        triggerSource: "manual",
        triggerKey: "dedupe-root",
        context: {},
        evidence: {},
        now: 3,
      },
    );
    const images = await captureSubmissionImages(store, first.submission.id, 3);
    assert.equal(images.length, 2, "both items are frozen as distinct evidence");
    assert.notEqual(images[0]!.id, images[1]!.id);
    assert.equal(
      retainedBodies().length - before,
      1,
      "one digest is one body, however many captions name it",
    );

    // A second run of the same conversation proving the same bytes again writes nothing.
    store.stageWorkflowEvidence(noteKey, [imageWrite({
      id: "dedupe-c",
      clientItemId: "third",
      root: checkout,
      locator: "first.png",
      caption: "A third round proving the same bytes",
      bytes,
    })], 5);
    const second = store.createInitialSubmission(
      {
        id: `${runId}-second`,
        binding,
        intent: FIXTURE_RUN_INTENT,
        triggerSource: "manual",
        triggerKey: "dedupe-second",
        now: 5,
      },
      {
        id: "dedupe-submission-second",
        triggerSource: "manual",
        triggerKey: "dedupe-second",
        context: {},
        evidence: {},
        now: 5,
      },
    );
    const reused = await captureSubmissionImages(store, second.submission.id, 5);
    assert.equal(reused.length, 1);
    assert.equal(
      retainedBodies().length - before,
      1,
      "a later run reuses the frozen body instead of copying it",
    );

    // Deleting the first run must leave the body the second run still reads.
    store.setSubmissionState(first.submission.id, "completed", 6);
    store.setRunState(runId, "completed", "complete", {}, 6);
    store.runRetention({
      mode: "legacy",
      rawEvidenceBefore: 0,
      completedRunsBefore: 7,
      maxCompletedRuns: 0,
      now: 8,
    });
    assert.equal(store.getRun(runId), null, "the first run is gone");
    assert.equal(
      store.workflowStatusCounts().pendingEvidenceImageCleanup,
      0,
      "a body another run still reads is never queued for deletion",
    );
    const body = store.submissionImageStorageRecords(second.submission.id)[0]!.storageRelativePath;
    assert.equal(existsSync(join(WORKFLOW_EVIDENCE_DIR, ...body.split("/"))), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("re-registering identical bytes attaches them to the next submission, while changed bytes still refuse", async () => {
  const checkout = realpathSync(tempDir("mission-carry-restage-"));
  try {
    writeFileSync(join(checkout, "shot.png"), PNG);
    const { store, noteKey, binding, runId } = fixture(checkout);
    const write = imageWrite({
      id: "restage-item",
      clientItemId: "shot",
      root: checkout,
      locator: "shot.png",
      caption: "Proof this round and the next",
      bytes: PNG,
    });
    store.stageWorkflowEvidence(noteKey, [write], 2);
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "restage-root", now: 3 },
      {
        id: "restage-first",
        triggerSource: "manual",
        triggerKey: "restage-root",
        context: {},
        evidence: {},
        now: 3,
      },
    );
    assert.equal(store.listReservedWorkflowEvidence(first.submission.id).length, 1);
    assert.deepEqual(
      store.listWorkflowEvidence(noteKey).images,
      [],
      "reservation empties the tray",
    );
    const generation = store.workflowEvidenceGeneration(noteKey, checkout);

    store.stageWorkflowEvidence(noteKey, [write], 4);
    assert.deepEqual(
      store.listWorkflowEvidence(noteKey).images.map((image) => image.clientItemId),
      ["shot"],
      "re-registering identical bytes returns them to the tray",
    );
    assert.equal(
      store.workflowEvidenceGeneration(noteKey, checkout),
      generation,
      "bytes that already existed are not new evidence about the work",
    );
    assert.equal(
      store.listReservedWorkflowEvidence(first.submission.id).length,
      1,
      "and the submission that already reserved them keeps them",
    );

    const next = store.createRepairSubmission({
      id: "restage-second",
      runId,
      round: 2,
      triggerSource: "manual",
      triggerKey: "restage-repair",
      context: {},
      evidence: {},
      now: 5,
    });
    assert.deepEqual(
      store.listReservedWorkflowEvidence(next.submission.id).map((item) => item.clientItemId),
      ["shot"],
      "the next submission reserves them without the author minting a new id",
    );

    // Genuinely different bytes under a reserved id are still refused: that is a claim about
    // this submission's frozen evidence, and it is immutable.
    assert.throws(
      () => store.stageWorkflowEvidence(noteKey, [{ ...write, caption: "A different claim entirely" }], 6),
      /already reserved/,
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a pruned row is not a reference that keeps a body alive", async () => {
  const checkout = realpathSync(tempDir("mission-carry-refcount-"));
  try {
    const bytes = Buffer.concat([PNG, Buffer.from("refcount", "utf8")]);
    writeFileSync(join(checkout, "ref.png"), bytes);
    const { store, noteKey, binding, runId } = fixture(checkout);
    store.stageWorkflowEvidence(noteKey, [imageWrite({
      id: "ref-a",
      clientItemId: "ref",
      root: checkout,
      locator: "ref.png",
      caption: "The body a later capture may share",
      bytes,
    })], 2);
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "ref-root", now: 3 },
      { id: "ref-sub", triggerSource: "manual", triggerKey: "ref-root", context: {}, evidence: {}, now: 3 },
    );
    await captureSubmissionImages(store, first.submission.id, 3);
    const path = store.submissionImageStorageRecords(first.submission.id)[0]!.storageRelativePath;
    assert.equal(store.imageStoragePathIsReferenced(path), true, "a retained row is a reference");

    // Pruning gives the body up. A row that named it no longer keeps it alive, which is what
    // the capture rollback path asks this question to decide.
    const captured = WorkflowContextSnapshotSchema.parse({
      primaryGoal: { rawPrompt: "Prove it", refined: null, sourceNoteKey: "note" },
      humanDecisions: [],
      constraints: [],
      acceptanceCriteria: [],
      priorPersonaFeedback: [],
      session: { agent: "codex", name: "work", cwd: checkout, branch: "feature" },
      evidence: {
        headSha: "abc",
        diffFingerprint: "diff",
        diff: "patch",
        diffTruncated: false,
        workingTreeDirty: false,
        workingTreeStatus: [],
        workingTreeStatusTruncated: false,
        transcript: [],
        transcriptAnchor: 1,
        transcriptTruncated: false,
        standards: [],
        standardsTruncated: false,
        images: store.listSubmissionImages(first.submission.id),
        stagedImageGeneration: 1,
      },
      compaction: { status: "fallback", runner: null, model: null, error: null },
    });
    store.updateSubmissionCapture(first.submission.id, {
      context: workflowJson(captured),
      evidence: workflowJson(captured.evidence),
      fingerprint: "ref-fingerprint",
      status: "running",
    }, 4);
    store.setSubmissionState(first.submission.id, "completed", 5);
    store.setRunState(runId, "completed", "complete", {}, 5);
    store.runRetention({ mode: "legacy", rawEvidenceBefore: 6, completedRunsBefore: 0, maxCompletedRuns: 100, now: 7 });
    assert.equal(store.listSubmissionImages(first.submission.id)[0]?.availability, "pruned");
    assert.equal(
      store.imageStoragePathIsReferenced(path),
      false,
      "a pruned row names a body already given up, so it cannot strand an orphan",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a half-written carry mark is refused rather than read as fresh evidence", async () => {
  const { parseWorkflowSubmissionImageRow, parseWorkflowSubmissionTextArtifactRow } =
    await import("../src/server/workflows/store.ts");
  const image = {
    id: "img_x", submission_id: "s1", staging_id: "g1", ordinal: 0,
    display_name: "shot.png", caption: "The panel renders", repository_scope: "all",
    mime_type: "image/png", bytes: PNG.byteLength, sha256: sha(PNG),
    storage_relative_path: "retained/s1/img_x.png", availability: "retained", pruned_at: null,
    inherited_from_submission_id: null, origin_round: null,
    origin_repository_fingerprint: null, created_at: 1,
  };
  assert.equal(parseWorkflowSubmissionImageRow(image).origin_round, null, "the ordinary row reads");
  assert.equal(
    parseWorkflowSubmissionImageRow({
      ...image, inherited_from_submission_id: "s0", origin_round: 1,
      origin_repository_fingerprint: null,
    }).origin_round,
    1,
    "a carry with no source fingerprint is legal: a failed capture has none to carry",
  );
  // Each of these would otherwise be read as evidence this submission captured itself, which is
  // the exact misrepresentation the mark exists to prevent.
  assert.throws(
    () => parseWorkflowSubmissionImageRow({ ...image, inherited_from_submission_id: "s0" }),
    /origin submission and its origin round/,
    "an origin submission with no origin round cannot be judged for staleness",
  );
  assert.throws(
    () => parseWorkflowSubmissionImageRow({ ...image, origin_round: 1 }),
    /origin submission and its origin round/,
    "an origin round with no origin submission describes a carry that did not happen",
  );
  assert.throws(
    () => parseWorkflowSubmissionImageRow({ ...image, origin_repository_fingerprint: "tree" }),
    /cannot carry an origin repository fingerprint/,
  );
  assert.throws(
    () => parseWorkflowSubmissionTextArtifactRow({
      id: "txt_x", citation_id: "txt_citation", submission_id: "s1", staging_id: "g1", ordinal: 0,
      display_name: "run.log", caption: "The focused run", repository_scope: "all",
      mime_type: "text/plain", bytes: 4, sha256: sha(Buffer.from("abcd")),
      content: "abcd", availability: "retained", pruned_at: null,
      inherited_from_submission_id: "s0", origin_round: null,
      origin_repository_fingerprint: null, created_at: 1,
    }),
    /origin submission and its origin round/,
    "text artifacts carry the same invariant",
  );
});

test("carried evidence does not defeat the unchanged-evidence refusal", () => {
  const evidenceContext = (images: WorkflowEvidenceImage[]): WorkflowContextSnapshot =>
    WorkflowContextSnapshotSchema.parse({
      primaryGoal: { rawPrompt: "Prove the panel", refined: null, sourceNoteKey: "note" },
      humanDecisions: [],
      constraints: [],
      acceptanceCriteria: [],
      priorPersonaFeedback: [],
      session: { agent: "codex", name: "work", cwd: "/repo", branch: "feature" },
      evidence: {
        headSha: "abc",
        diffFingerprint: "diff",
        diff: "patch",
        diffTruncated: false,
        workingTreeDirty: false,
        workingTreeStatus: [],
        workingTreeStatusTruncated: false,
        transcript: [],
        transcriptAnchor: 1,
        transcriptTruncated: false,
        standards: [],
        standardsTruncated: false,
        images,
        stagedImageGeneration: 4,
      },
      compaction: { status: "fallback", runner: null, model: null, error: null },
    });
  const image = (id: string, sha256: string): WorkflowEvidenceImage => ({
    id,
    ordinal: 0,
    displayName: "shot.png",
    caption: "The panel renders",
    repositoryScope: "all",
    mimeType: "image/png",
    bytes: PNG.byteLength,
    sha256,
    availability: "retained",
    prunedAt: null,
    createdAt: 1,
  });
  const digest = sha(PNG);
  // A carried row is a NEW row with a new id for the same bytes. Reading ids here would make
  // an untouched tree look changed and the refusal would stop firing.
  assert.equal(
    workflowRepositoryFingerprint(evidenceContext([image("img_round_one", digest)])),
    workflowRepositoryFingerprint(evidenceContext([image("img_round_two", digest)])),
  );
  assert.notEqual(
    workflowRepositoryFingerprint(evidenceContext([image("img_round_one", digest)])),
    workflowRepositoryFingerprint(evidenceContext([
      image("img_round_one", digest),
      { ...image("img_new", sha("different bytes")), ordinal: 1 },
    ])),
    "genuinely new evidence still reads as a change",
  );
});

test("the Persona manifest marks carried evidence with the round and tree it was captured against", () => {
  const persona = {
    id: "p",
    name: "Reviewer",
    guidanceMarkdown: "Review.",
    runner: "claude" as const,
    model: "fake",
    description: "",
    version: 1,
  };
  const base = {
    ordinal: 0,
    displayName: "shot.png",
    caption: "The panel renders",
    repositoryScope: "all" as const,
    mimeType: "image/png" as const,
    bytes: PNG.byteLength,
    sha256: sha(PNG),
    availability: "retained" as const,
    prunedAt: null,
    createdAt: 1,
  };
  const context = WorkflowContextSnapshotSchema.parse({
    primaryGoal: { rawPrompt: "Prove the panel", refined: null, sourceNoteKey: "note" },
    humanDecisions: [],
    constraints: [],
    acceptanceCriteria: [],
    priorPersonaFeedback: [],
    session: { agent: "codex", name: "work", cwd: "/repo", branch: "feature" },
    evidence: {
      headSha: "abc",
      diffFingerprint: "diff",
      diff: "patch",
      diffTruncated: false,
      workingTreeDirty: false,
      workingTreeStatus: [],
      workingTreeStatusTruncated: false,
      transcript: [],
      transcriptAnchor: 1,
      transcriptTruncated: false,
      standards: [],
      standardsTruncated: false,
      images: [
        { ...base, id: "img_fresh" },
        {
          ...base,
          id: "img_carried",
          ordinal: 1,
          inheritedFrom: {
            submissionId: "sub-round-1",
            round: 1,
            repositoryFingerprint: "tree-at-round-1",
          },
        },
      ],
      stagedImageGeneration: 1,
    },
    compaction: { status: "fallback", runner: null, model: null, error: null },
  });
  const prompt = buildPersonaPrompt(persona as never, context);
  const manifest = prompt.slice(prompt.indexOf("workflow-image-manifest"));
  assert.match(manifest, /"id": "img_carried"/);
  assert.match(manifest, /"capturedInRound": 1/);
  assert.match(manifest, /"capturedAtRepositoryFingerprint": "tree-at-round-1"/);
  assert.equal(
    (manifest.match(/capturedInRound/g) ?? []).length,
    1,
    "evidence this submission captured itself carries no mark at all",
  );
  assert.match(
    prompt,
    /carried forward rather than re-collected/,
    "and the contract explains what the mark means",
  );
});

test("a later round drops carried evidence whose source now reads differently, and keeps one that is gone", async () => {
  const checkout = realpathSync(tempDir("mission-carry-stale-"));
  try {
    writeFileSync(join(checkout, "stable.log"), "stable: the run that passed\n");
    writeFileSync(join(checkout, "edited.log"), "edited: the run that passed\n");
    writeFileSync(join(checkout, "removed.log"), "removed: the run that passed\n");
    const { store, noteKey, binding, runId } = fixture(checkout);
    store.stageWorkflowEvidence(noteKey, [
      logWrite({
        id: "stale-stable",
        clientItemId: "stable",
        root: checkout,
        locator: "stable.log",
        caption: "A log that still reads the same",
        body: "stable: the run that passed\n",
      }),
      logWrite({
        id: "stale-edited",
        clientItemId: "edited",
        root: checkout,
        locator: "edited.log",
        caption: "A log whose source has since changed",
        body: "edited: the run that passed\n",
      }),
      logWrite({
        id: "stale-removed",
        clientItemId: "removed",
        root: checkout,
        locator: "removed.log",
        caption: "A gitignored log the agent has since deleted",
        body: "removed: the run that passed\n",
      }),
    ], 2);
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "stale-root", now: 3 },
      {
        id: "stale-first",
        triggerSource: "manual",
        triggerKey: "stale-root",
        context: {},
        evidence: {},
        now: 3,
      },
    );
    assert.equal((await captureSubmissionTextArtifacts(store, first.submission.id, 3)).length, 3);
    store.updateSubmissionCapture(first.submission.id, {
      context: {},
      evidence: {},
      fingerprint: "stale-identity",
      repositoryFingerprint: "tree-at-round-1",
      status: "running",
    }, 3);

    writeFileSync(join(checkout, "edited.log"), "edited: the run that FAILED\n");
    rmSync(join(checkout, "removed.log"));

    const second = store.createRepairSubmission({
      id: "stale-second",
      runId,
      round: 2,
      triggerSource: "manual",
      triggerKey: "stale-repair",
      context: {},
      evidence: {},
      now: 4,
    });
    await captureSubmissionTextArtifacts(store, second.submission.id, 4);
    assert.equal(await inheritSubmissionEvidence(store, second.submission, 4), 2);
    assert.deepEqual(
      store.listSubmissionTextArtifacts(second.submission.id).map((item) => item.displayName).sort(),
      ["removed.log", "stable.log"],
      "a source that reads differently is dropped; one that no longer reads at all is kept",
    );
    for (const carried of store.listSubmissionTextArtifacts(second.submission.id)) {
      assert.equal(carried.inheritedFrom?.round, 1);
      assert.equal(carried.inheritedFrom?.repositoryFingerprint, "tree-at-round-1");
    }
    assert.deepEqual(
      store.listSubmissionTextArtifacts(second.submission.id).map((item) => item.content).sort(),
      ["removed: the run that passed\n", "stable: the run that passed\n"],
      "carried bytes are the original bytes, not a re-read",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a carry never exceeds the aggregate evidence limits it competes for", async () => {
  const checkout = realpathSync(tempDir("mission-carry-budget-"));
  try {
    const { WORKFLOW_TEXT_EVIDENCE_LIMITS } = await import("../src/shared/workflow.ts");
    const max = WORKFLOW_TEXT_EVIDENCE_LIMITS.maxCount;
    const { store, noteKey, binding, runId } = fixture(checkout);
    const stage = (round: number, count: number) => {
      const writes = [];
      for (let index = 0; index < count; index++) {
        const body = `round ${round} item ${index}\n`;
        writeFileSync(join(checkout, `r${round}-${index}.log`), body);
        writes.push(logWrite({
          id: `budget-${round}-${index}`,
          clientItemId: `budget-${round}-${index}`,
          root: checkout,
          locator: `r${round}-${index}.log`,
          caption: `Round ${round} item ${index}`,
          body,
        }));
      }
      store.stageWorkflowEvidence(noteKey, writes, 2 + round);
    };
    stage(1, max);
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "budget-root", now: 3 },
      {
        id: "budget-first",
        triggerSource: "manual",
        triggerKey: "budget-root",
        context: {},
        evidence: {},
        now: 3,
      },
    );
    assert.equal((await captureSubmissionTextArtifacts(store, first.submission.id, 3)).length, max);

    stage(2, 2);
    const second = store.createRepairSubmission({
      id: "budget-second",
      runId,
      round: 2,
      triggerSource: "manual",
      triggerKey: "budget-repair",
      context: {},
      evidence: {},
      now: 5,
    });
    await captureSubmissionTextArtifacts(store, second.submission.id, 5);
    await inheritSubmissionEvidence(store, second.submission, 5);
    const held = store.listSubmissionTextArtifacts(second.submission.id);
    assert.equal(held.length, max, "the limit holds whatever the previous round proved");
    assert.deepEqual(
      held.filter((item) => !item.inheritedFrom).map((item) => item.displayName),
      ["r2-0.log", "r2-1.log"],
      "this round's own evidence is never displaced by a carry",
    );
    assert.equal(
      held.filter((item) => item.inheritedFrom).length,
      max - 2,
      "and the carry fills exactly the room that is left",
    );
    // What the cap refused is recorded, so evidence never simply goes quiet.
    const truncation = store.listEvents(runId)
      .filter((event) => event.kind === "evidence_carry_truncated");
    assert.equal(truncation.length, 1);
    assert.deepEqual(
      { ...(truncation[0]!.payload as Record<string, unknown>), submissionId: undefined, sourceSubmissionId: undefined },
      { images: 0, artifacts: 2, claims: 0, submissionId: undefined, sourceSubmissionId: undefined },
      "naming exactly how much of the parent's set the limit refused",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

/*
 * The four below hold the boundary between "the same evidence" and "the same episode".
 *
 * A live session's evidence is stamped with the intent episode that registered it, and that
 * episode advances on every accepted prompt - including the workflow's own repair prompt. The
 * re-staging contract above is only worth anything if it survives that, so each of these passes
 * a real episode key rather than the `null` the older cases default to.
 */

test("identical bytes re-registered in a later episode return to the tray under the new stamp", () => {
  const checkout = realpathSync(tempDir("mission-carry-episode-"));
  try {
    writeFileSync(join(checkout, "round.png"), PNG);
    const { store, noteKey, binding, runId } = fixture(checkout);
    const write = imageWrite({
      id: "episode-item",
      clientItemId: "round-proof",
      root: checkout,
      locator: "round.png",
      caption: "Proof this round and the next",
      bytes: PNG,
    });
    store.stageWorkflowEvidence(noteKey, [write], 2, "intent:1:1");
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "episode-root", now: 3 },
      { id: "episode-first", triggerSource: "manual", triggerKey: "episode-root", context: {}, evidence: {}, now: 3 },
    );
    assert.equal(store.listReservedWorkflowEvidence(first.submission.id).length, 1);
    const generation = store.workflowEvidenceGeneration(noteKey, checkout);

    // The repair prompt that opens the next round is itself an accepted prompt, so the episode
    // has moved on by the time the agent presents the same proof again.
    store.stageWorkflowEvidence(noteKey, [write], 4, "intent:1:2");
    const staged = store.listWorkflowEvidence(noteKey).images;
    assert.deepEqual(
      staged.map((image) => image.clientItemId),
      ["round-proof"],
      "a new round does not make unchanged bytes unregisterable",
    );
    assert.equal(
      staged[0]?.episodeKey,
      "intent:1:2",
      "and the stamp moves, so the verifier for THIS episode admits it",
    );
    assert.equal(
      store.workflowEvidenceGeneration(noteKey, checkout),
      generation,
      "re-registering bytes that already exist is still not new evidence about the work",
    );
    assert.equal(
      store.listReservedWorkflowEvidence(first.submission.id).length,
      1,
      "and the submission that already reserved them keeps them",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("an unresolved intent returns evidence to the tray without erasing the stamp it has", () => {
  const checkout = realpathSync(tempDir("mission-carry-unresolved-"));
  try {
    writeFileSync(join(checkout, "unresolved.png"), PNG);
    const { store, noteKey, binding, runId } = fixture(checkout);
    const write = imageWrite({
      id: "unresolved-item",
      clientItemId: "unresolved-proof",
      root: checkout,
      locator: "unresolved.png",
      caption: "Captured while the intent still resolved",
      bytes: PNG,
    });
    store.stageWorkflowEvidence(noteKey, [write], 2, "intent:1:1");
    store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "unresolved-root", now: 3 },
      { id: "unresolved-first", triggerSource: "manual", triggerKey: "unresolved-root", context: {}, evidence: {}, now: 3 },
    );

    // A prompt has arrived and the refiner has not reconciled it yet, so the session's intent
    // does not resolve. That is an unknown episode, not the absence of one.
    store.stageWorkflowEvidence(noteKey, [write], 4, null);
    const staged = store.listWorkflowEvidence(noteKey).images;
    assert.deepEqual(staged.map((image) => image.clientItemId), ["unresolved-proof"]);
    assert.equal(
      staged[0]?.episodeKey,
      "intent:1:1",
      "provenance an unknown episode cannot improve on is left alone",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a coverage claim may link evidence an earlier submission already reserved", () => {
  const checkout = realpathSync(tempDir("mission-carry-linkreserved-"));
  try {
    const body = "\u2714 the suite this criterion rests on\n";
    writeFileSync(join(checkout, "suite.log"), body);
    const { store, noteKey, binding, runId } = fixture(checkout);
    store.stageWorkflowEvidence(noteKey, [logWrite({
      id: "link-item",
      clientItemId: "suite-run",
      root: checkout,
      locator: "suite.log",
      caption: "The suite this criterion rests on",
      body,
    })], 2, "intent:1:1");
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "link-root", now: 3 },
      { id: "link-first", triggerSource: "manual", triggerKey: "link-root", context: {}, evidence: {}, now: 3 },
    );
    assert.equal(store.listReservedWorkflowEvidence(first.submission.id).length, 1);
    assert.deepEqual(store.listWorkflowEvidence(noteKey).artifacts, [], "reservation empties the tray");

    // The criterion is worth claiming precisely because a previous round proved it. The item is
    // not re-registered here, and it does not need to be.
    store.stageWorkflowEvidence(noteKey, [], 4, "intent:1:2", [{
      id: "link-claim",
      clientCriterionId: "suite-passes",
      criterion: "The suite the change touches passes",
      proofClass: "focused_execution" as const,
      repositoryScope: "all" as const,
      sourceRoot: checkout,
      links: [{ clientItemId: "suite-run", role: "execution" as const }],
    }]);
    const coverage = store.listWorkflowEvidence(noteKey).coverage ?? [];
    assert.deepEqual(
      coverage.map((claim) => claim.clientCriterionId),
      ["suite-passes"],
      "a link resolves against evidence this conversation owns, reserved or not",
    );
    assert.deepEqual(
      coverage[0]?.links,
      [{ clientItemId: "suite-run", role: "execution" }],
      "and the link it was registered with survives intact",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("the store's deliberate refusals carry a code the evidence tool can relay", () => {
  const checkout = realpathSync(tempDir("mission-carry-refusalcode-"));
  try {
    writeFileSync(join(checkout, "coded.png"), PNG);
    const { store, noteKey, binding, runId } = fixture(checkout);
    const write = imageWrite({
      id: "coded-item",
      clientItemId: "coded-proof",
      root: checkout,
      locator: "coded.png",
      caption: "The claim this submission froze",
      bytes: PNG,
    });
    store.stageWorkflowEvidence(noteKey, [write], 2, "intent:1:1");
    store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "coded-root", now: 3 },
      { id: "coded-first", triggerSource: "manual", triggerKey: "coded-root", context: {}, evidence: {}, now: 3 },
    );

    // Changed bytes under a reserved id are still refused - that claim is frozen - but the
    // refusal now says which item and why, instead of arriving as an opaque 409.
    assert.throws(
      () => store.stageWorkflowEvidence(
        noteKey,
        [{ ...write, caption: "A different claim entirely" }],
        4,
        "intent:1:2",
      ),
      (error: unknown) => error instanceof WorkflowImageEvidenceError
        && error.code === "evidence_reserved"
        && error.status === 409
        && error.message.includes("coded-proof"),
    );
    assert.throws(
      () => store.stageWorkflowEvidence(noteKey, [], 5, "intent:1:2", [{
        id: "coded-claim",
        clientCriterionId: "never-proved",
        criterion: "A criterion whose proof was never registered",
        proofClass: "focused_execution" as const,
        repositoryScope: "all" as const,
        sourceRoot: checkout,
        links: [{ clientItemId: "no-such-item", role: "execution" as const }],
      }]),
      (error: unknown) => error instanceof WorkflowImageEvidenceError
        && error.code === "coverage_link_unknown"
        && error.message.includes("no-such-item"),
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("evidence removed by retention cannot wedge the claims that outlived it", () => {
  const checkout = realpathSync(tempDir("mission-carry-danglinglink-"));
  try {
    const body = "the proof a pruned round captured\n";
    writeFileSync(join(checkout, "pruned.log"), body);
    const { store, noteKey, binding, runId } = fixture(checkout);
    store.stageWorkflowEvidence(noteKey, [logWrite({
      id: "dangling-item",
      clientItemId: "pruned-proof",
      root: checkout,
      locator: "pruned.log",
      caption: "The proof a pruned round captured",
      body,
    })], 2, "intent:1:1");
    store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "dangling-root", now: 3 },
      { id: "dangling-first", triggerSource: "manual", triggerKey: "dangling-root", context: {}, evidence: {}, now: 3 },
    );
    store.stageWorkflowEvidence(noteKey, [], 4, "intent:1:2", [{
      id: "dangling-claim",
      clientCriterionId: "pruned-criterion",
      criterion: "A criterion whose proof retention later removed",
      proofClass: "focused_execution" as const,
      repositoryScope: "all" as const,
      sourceRoot: checkout,
      links: [{ clientItemId: "pruned-proof", role: "execution" as const }],
    }]);

    // Retention drops a reserved row once the submission holding it is gone. The claim it was
    // registered against is still staged, so its link now names nothing.
    store.setRunState(runId, "completed", "complete", {}, 5);
    store.runRetention({ mode: "legacy", rawEvidenceBefore: 6, completedRunsBefore: 6, maxCompletedRuns: 0, now: 7 });
    assert.deepEqual(
      openDb().prepare(
        `SELECT client_item_id FROM workflow_evidence_staging WHERE note_key = ?`,
      ).all(noteKey),
      [],
      "the row the claim links is gone from the table, not merely out of the tray",
    );

    // Unrelated work must not be held hostage to a repair only retention could make.
    writeFileSync(join(checkout, "later.log"), body);
    store.stageWorkflowEvidence(noteKey, [logWrite({
      id: "later-item",
      clientItemId: "later-proof",
      root: checkout,
      locator: "later.log",
      caption: "Evidence captured after the prune",
      body,
    })], 8, "intent:1:3");
    assert.deepEqual(
      store.listWorkflowEvidence(noteKey).artifacts.map((item) => item.clientItemId),
      ["later-proof"],
      "a later registration is not refused on a pruned round's behalf",
    );

    // A claim being registered NOW still has to name evidence that exists.
    assert.throws(
      () => store.stageWorkflowEvidence(noteKey, [], 9, "intent:1:3", [{
        id: "fresh-dangling-claim",
        clientCriterionId: "fresh-criterion",
        criterion: "A criterion registered now against nothing",
        proofClass: "focused_execution" as const,
        repositoryScope: "all" as const,
        sourceRoot: checkout,
        links: [{ clientItemId: "pruned-proof", role: "execution" as const }],
      }]),
      (error: unknown) => error instanceof WorkflowImageEvidenceError
        && error.code === "coverage_link_unknown",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("re-scoping an item does not wedge the untouched claims that link it", () => {
  const checkout = realpathSync(tempDir("mission-carry-scopedrift-"));
  try {
    const body = "the suite this criterion rests on\n";
    writeFileSync(join(checkout, "scoped.log"), body);
    const { store, noteKey } = fixture(checkout);
    const scoped = {
      ...logWrite({
        id: "scoped-item",
        clientItemId: "scoped-proof",
        root: checkout,
        locator: "scoped.log",
        caption: "The suite this criterion rests on",
        body,
      }),
      repositoryScope: "repo-01",
    };
    store.stageWorkflowEvidence(noteKey, [scoped], 2, "intent:1:1", [{
      id: "scoped-claim",
      clientCriterionId: "scoped-criterion",
      criterion: "The primary repository's suite passes",
      proofClass: "focused_execution" as const,
      repositoryScope: "repo-01" as const,
      sourceRoot: checkout,
      links: [{ clientItemId: "scoped-proof", role: "execution" as const }],
    }]);

    // A later call corrects the item's slot. The claim above is untouched, still staged, and
    // now points at evidence whose scope no longer matches its own - through nothing its author
    // did and nothing this caller can fix from here.
    store.stageWorkflowEvidence(
      noteKey,
      [{ ...scoped, caption: "Actually the second repository's suite", repositoryScope: "repo-02" }],
      3,
      "intent:1:1",
    );
    assert.deepEqual(
      store.listWorkflowEvidence(noteKey).artifacts.map((item) => item.repositoryScope),
      ["repo-02"],
      "the re-scope lands instead of being refused on an older claim's behalf",
    );
    assert.deepEqual(
      (store.listWorkflowEvidence(noteKey).coverage ?? []).map((claim) => claim.clientCriterionId),
      ["scoped-criterion"],
      "and the claim it drifted away from is carried, not destroyed",
    );

    // A claim registered NOW still answers for its links: this is the one moment its author can
    // choose a scope that matches.
    assert.throws(
      () => store.stageWorkflowEvidence(noteKey, [], 4, "intent:1:1", [{
        id: "fresh-scoped-claim",
        clientCriterionId: "fresh-scoped-criterion",
        criterion: "A criterion registered now against the wrong slot",
        proofClass: "focused_execution" as const,
        repositoryScope: "repo-01" as const,
        sourceRoot: checkout,
        links: [{ clientItemId: "scoped-proof", role: "execution" as const }],
      }]),
      (error: unknown) => error instanceof WorkflowImageEvidenceError
        && error.code === "coverage_link_scope",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a claim whose link drifted out of scope is left staged rather than frozen beside it", () => {
  const checkout = realpathSync(tempDir("mission-carry-frozenscope-"));
  try {
    const body = "the suite this criterion rests on\n";
    writeFileSync(join(checkout, "frozen-scope.log"), body);
    const { store, noteKey, binding, runId } = fixture(checkout);
    const scoped = {
      ...logWrite({
        id: "frozen-scope-item",
        clientItemId: "drifting-proof",
        root: checkout,
        locator: "frozen-scope.log",
        caption: "The suite this criterion rests on",
        body,
      }),
      repositoryScope: "repo-01",
    };
    store.stageWorkflowEvidence(noteKey, [scoped], 2, "intent:1:1", [
      {
        id: "drifting-claim",
        clientCriterionId: "drifting-criterion",
        criterion: "The primary repository's suite passes",
        proofClass: "focused_execution" as const,
        repositoryScope: "repo-01" as const,
        sourceRoot: checkout,
        links: [{ clientItemId: "drifting-proof", role: "execution" as const }],
      },
      {
        id: "intact-claim",
        clientCriterionId: "intact-criterion",
        criterion: "A criterion whose proof never moved",
        proofClass: "focused_execution" as const,
        repositoryScope: "all" as const,
        sourceRoot: checkout,
        links: [],
      },
    ]);
    store.stageWorkflowEvidence(
      noteKey,
      [{ ...scoped, caption: "Actually the second repository's suite", repositoryScope: "repo-02" }],
      3,
      "intent:1:1",
    );

    const submission = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "drift-root", now: 4 },
      { id: "drift-first", triggerSource: "manual", triggerKey: "drift-root", context: {}, evidence: {}, now: 4 },
    );
    assert.deepEqual(
      store.listSubmissionCoverage(submission.submission.id).map((claim) => claim.clientCriterionId),
      ["intact-criterion"],
      "a repo-01 claim is never frozen beside repo-02 evidence",
    );
    assert.deepEqual(
      (store.listWorkflowEvidence(noteKey).coverage ?? []).map((claim) => claim.clientCriterionId),
      ["drifting-criterion"],
      "and it stays in the tray, visible and repairable, rather than being destroyed",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

/**
 * The observed wedge, end to end.
 *
 * Round 1 proves a `visual` criterion one role short, so the preflight reports
 * `missing_execution`. The repair registers a replacement claim under a new criterion id -
 * using explicit replacement semantics - and that claim cites the command output round 1
 * already registered. Before the deferred freeze existed, freeze-time coherence ran against the
 * staged tray plus this submission's own reservations, the parent's command output belonged to
 * neither, and the replacement was dropped with no row, no event and no error. The criterion was
 * then answered by the carried incomplete claim for the rest of the run, and the author had no
 * surface that could tell it why.
 */
test("a replacement claim citing the parent's reserved proof is frozen, not silently dropped", async () => {
  const checkout = realpathSync(tempDir("mission-carry-deferred-"));
  try {
    const suite = "# both fix doors\nok 1 - trust door refusal\nok 2 - setup door refusal\n";
    writeFileSync(join(checkout, "refusal.png"), PNG);
    writeFileSync(join(checkout, "refusal-r2.png"), PNG);
    writeFileSync(join(checkout, "both-fix-doors.log"), suite);
    const { store, noteKey, binding, runId } = fixture(checkout);
    const criterionText = "Error message includes a direct link to Trust panel settings";
    const canonicalCriteria = [{
      id: "ac-trust-link",
      text: criterionText,
      material: true,
      suggestedProofClass: null,
    }];
    const readinessOf = (submissionId: string) => {
      const coverage = store.listSubmissionCoverage(submissionId);
      return evaluateWorkflowEvidenceReadiness({
        canonicalCriteria,
        criterionMappings: reconcileWorkflowCriterionMappings(canonicalCriteria, coverage),
        coverage,
        evidence: store.submissionFrozenEvidenceIdentities(submissionId),
      });
    };

    store.stageWorkflowEvidence(
      noteKey,
      [
        imageWrite({
          id: "r1-png",
          clientItemId: "refusal-with-door-png",
          root: checkout,
          locator: "refusal.png",
          caption: "The refusal carrying the inline Trust control",
          bytes: PNG,
        }),
        logWrite({
          id: "r1-log",
          clientItemId: "e2e-both-fix-doors",
          root: checkout,
          locator: "both-fix-doors.log",
          caption: "Both browser cases pass",
          body: suite,
        }),
      ],
      2,
      null,
      [{
        id: "r1-claim",
        clientCriterionId: "ac-error-message-includes-trust-link",
        criterion: criterionText,
        proofClass: "visual",
        repositoryScope: "all",
        sourceRoot: checkout,
        // One role short of `visual`, which is the gap the repair round exists to close.
        links: [{ clientItemId: "refusal-with-door-png", role: "rendered_output" }],
      }],
    );
    const parent = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "deferred-root", now: 3 },
      { id: "deferred-parent", triggerSource: "manual", triggerKey: "deferred-root", context: {}, evidence: {}, now: 3 },
    );
    await captureSubmissionImages(store, parent.submission.id, 3);
    await captureSubmissionTextArtifacts(store, parent.submission.id, 3);
    store.updateSubmissionCapture(parent.submission.id, {
      context: {},
      evidence: {},
      fingerprint: "deferred-parent-identity",
      repositoryFingerprint: "tree-at-round-1",
      status: "running",
    }, 3);
    assert.deepEqual(
      readinessOf(parent.submission.id).gapCodes,
      ["missing_execution"],
      "round 1 declares `visual` and links one of its two required roles",
    );

    store.setSubmissionState(parent.submission.id, "waiting_for_evidence_readiness", 4);
    store.setRunState(runId, "waiting_for_evidence_readiness", "evidence_readiness", {}, 4);

    // The repair the refusals leave open: a new evidence id for the re-taken screenshot, and a
    // new criterion id carrying both roles. The `execution` role cites round 1's registration,
    // which the author cannot re-register without re-running the suite.
    store.stageWorkflowEvidence(
      noteKey,
      [imageWrite({
        id: "r2-png",
        clientItemId: "trust-door-refusal-png-r2",
        root: checkout,
        locator: "refusal-r2.png",
        caption: "The refusal carrying the inline Trust control, re-taken",
        bytes: PNG,
      })],
      5,
      null,
      [{
        id: "r2-claim",
        criterionId: "ac-trust-link",
        clientCriterionId: "ac-error-message-includes-trust-link-v2",
        criterion: criterionText,
        proofClass: "visual",
        repositoryScope: "all",
        sourceRoot: checkout,
        links: [
          { clientItemId: "trust-door-refusal-png-r2", role: "rendered_output" },
          { clientItemId: "e2e-both-fix-doors", role: "execution" },
        ],
      }],
    );
    const reserved = store.reserveEvidenceReadinessRefinement({
      id: "deferred-child",
      runId,
      waitingSubmissionId: parent.submission.id,
      triggerKey: "deferred-refinement",
      manualRetry: true,
      now: 5,
    });
    assert.equal(reserved.ok, true);
    if (!reserved.ok) return;

    await captureSubmissionImages(store, reserved.submission.id, 6);
    await captureSubmissionTextArtifacts(store, reserved.submission.id, 6);
    assert.deepEqual(
      store.listSubmissionCoverage(reserved.submission.id).map((claim) => claim.clientCriterionId),
      [],
      "at freeze time the replacement's `execution` link is still reserved by the parent",
    );

    await inheritSubmissionEvidence(store, reserved.submission, 6);
    const deferred = store.freezeDeferredSubmissionCoverage({ submissionId: reserved.submission.id, now: 6 });
    assert.deepEqual(
      deferred.frozen,
      ["ac-error-message-includes-trust-link-v2"],
      "the carry made both links resolvable, so the replacement is frozen after it",
    );
    assert.deepEqual(deferred.unresolved, []);
    assert.equal(store.listSubmissionCoverage(reserved.submission.id).find(claim => claim.clientCriterionId.endsWith("-v2"))?.criterionId, "ac-trust-link");

    assert.deepEqual(
      store.listSubmissionCoverage(reserved.submission.id)
        .map((claim) => claim.clientCriterionId).sort(),
      ["ac-error-message-includes-trust-link", "ac-error-message-includes-trust-link-v2"],
      "the replacement stands beside the carried claim it supersedes",
    );
    assert.deepEqual(
      (store.listWorkflowEvidence(noteKey).coverage ?? []).map((claim) => claim.clientCriterionId),
      [],
      "and it has left the tray, so the tray no longer reads as an unregistered claim",
    );

    const readiness = readinessOf(reserved.submission.id);
    assert.deepEqual(readiness.gapCodes, [], "the repair closes the gap it was raised for");
    assert.equal(readiness.status, "ready");
    assert.equal(
      readiness.criteria[0]?.matchedClientCriterionId,
      "ac-error-message-includes-trust-link-v2",
      "the declared replacement answers for the criterion, not the carried original",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a claim the carry cannot rescue is reported as left staged rather than passed over", () => {
  const checkout = realpathSync(tempDir("mission-carry-leftstaged-"));
  try {
    const body = "the suite this criterion rests on\n";
    writeFileSync(join(checkout, "drift.log"), body);
    const { store, noteKey, binding, runId } = fixture(checkout);
    const scoped = {
      ...logWrite({
        id: "leftstaged-item",
        clientItemId: "drifting-proof",
        root: checkout,
        locator: "drift.log",
        caption: "The suite this criterion rests on",
        body,
      }),
      repositoryScope: "repo-01",
    };
    store.stageWorkflowEvidence(noteKey, [scoped], 2, null, [{
      id: "leftstaged-claim",
      clientCriterionId: "drifting-criterion",
      criterion: "The primary repository's suite passes",
      proofClass: "focused_execution" as const,
      repositoryScope: "repo-01" as const,
      sourceRoot: checkout,
      links: [{ clientItemId: "drifting-proof", role: "execution" as const }],
    }]);
    // Re-scoped by a later call, which is a drift no carry can undo: the bytes are now a
    // different repository's proof, so the claim is genuinely unprovable here.
    store.stageWorkflowEvidence(
      noteKey,
      [{ ...scoped, caption: "Actually the second repository's suite", repositoryScope: "repo-02" }],
      3,
      null,
    );
    const submission = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "leftstaged-root", now: 4 },
      { id: "leftstaged-first", triggerSource: "manual", triggerKey: "leftstaged-root", context: {}, evidence: {}, now: 4 },
    );

    const deferred = store.freezeDeferredSubmissionCoverage({ submissionId: submission.submission.id, now: 5 });
    assert.deepEqual(deferred.frozen, []);
    assert.deepEqual(
      deferred.unresolved,
      [{ clientCriterionId: "drifting-criterion", unresolvedLinks: ["drifting-proof"] }],
      "the refusal names the claim and the exact link that would not resolve",
    );
    const events = store.listEvents(runId).filter((event) => event.kind === "evidence_coverage_left_staged");
    assert.equal(events.length, 1, "the run log carries the refusal the author could not otherwise see");
    assert.deepEqual(events[0]?.payload, {
      submissionId: submission.submission.id,
      round: 1,
      segment: 0,
      claims: [{ clientCriterionId: "drifting-criterion", unresolvedLinks: ["drifting-proof"] }],
    });
    assert.deepEqual(
      store.listSubmissionCoverage(submission.submission.id).map((claim) => claim.clientCriterionId),
      [],
      "and the claim is still not frozen, because a repo-01 claim beside repo-02 bytes never may be",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("reserved evidence names its repair and reserved coverage can be updated", () => {
  const checkout = realpathSync(tempDir("mission-carry-refusals-"));
  try {
    writeFileSync(join(checkout, "shot.png"), PNG);
    const { store, noteKey, binding, runId } = fixture(checkout);
    const image = imageWrite({
      id: "refusal-item",
      clientItemId: "shot",
      root: checkout,
      locator: "shot.png",
      caption: "The panel as rendered",
      bytes: PNG,
    });
    store.stageWorkflowEvidence(noteKey, [image], 2, null, [{
      id: "refusal-claim",
      clientCriterionId: "panel-renders",
      criterion: "The panel renders",
      proofClass: "visual" as const,
      repositoryScope: "all" as const,
      sourceRoot: checkout,
      links: [{ clientItemId: "shot", role: "rendered_output" as const }],
    }]);
    store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "refusal-root", now: 3 },
      { id: "refusal-first", triggerSource: "manual", triggerKey: "refusal-root", context: {}, evidence: {}, now: 3 },
    );

    // Re-running the spec moved the bytes, which is the one thing an author cannot avoid when
    // the capture renders a path that changes per run.
    const moved = Buffer.concat([PNG, Buffer.from("re-taken")]);
    assert.throws(
      () => store.stageWorkflowEvidence(noteKey, [{ ...image, bytes: moved.byteLength, sha256: sha(moved) }], 4, null),
      (error: unknown) => {
        assert.ok(error instanceof WorkflowImageEvidenceError);
        assert.equal(error.code, "evidence_reserved");
        assert.match(error.message, /Register the new content under a new id/);
        assert.match(error.message, /same clientCriterionId/, "and names the mutable claim update");
        assert.match(error.message, /supersedes naming the old clientCriterionId/);
        return true;
      },
    );
    const updated = store.stageWorkflowEvidence(noteKey, [], 5, null, [{
        id: "refusal-claim",
        clientCriterionId: "panel-renders",
        criterion: "The panel renders",
        proofClass: "visual" as const,
        repositoryScope: "all" as const,
        sourceRoot: checkout,
        links: [
          { clientItemId: "shot", role: "rendered_output" as const },
          { clientItemId: "shot", role: "execution" as const },
        ],
      }]);
    assert.equal(updated.coverage?.[0]?.links.length, 2);

  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

/**
 * A capture can run twice for one submission - `capture_resumed` exists for exactly that - so the
 * deferred pass has to survive being re-asked, answer the same way, and not log the same refusal
 * twice. Its event id also carries a digest of what it reported, so a resume whose answer genuinely
 * moved appends a second line instead of tripping `appendEvent`'s replay-conflict guard and turning
 * a duplicated log line into a failed capture.
 */
test("the deferred pass is safe to re-run and logs one refusal, not one per attempt", () => {
  const checkout = realpathSync(tempDir("mission-carry-redeferred-"));
  try {
    const body = "the suite this criterion rests on\n";
    writeFileSync(join(checkout, "resume.log"), body);
    const { store, noteKey, binding, runId } = fixture(checkout);
    const scoped = {
      ...logWrite({
        id: "resume-item",
        clientItemId: "resume-proof",
        root: checkout,
        locator: "resume.log",
        caption: "The suite this criterion rests on",
        body,
      }),
      repositoryScope: "repo-01",
    };
    store.stageWorkflowEvidence(noteKey, [scoped], 2, null, [{
      id: "staged-resume-claim",
      clientCriterionId: "resume-criterion",
      criterion: "The primary repository's suite passes",
      proofClass: "focused_execution" as const,
      repositoryScope: "repo-01" as const,
      sourceRoot: checkout,
      links: [{ clientItemId: "resume-proof", role: "execution" as const }],
    }]);
    store.stageWorkflowEvidence(
      noteKey,
      [{ ...scoped, caption: "Actually the second repository's suite", repositoryScope: "repo-02" }],
      3,
      null,
    );
    const submission = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "resume-root", now: 4 },
      { id: "resume-first", triggerSource: "manual", triggerKey: "resume-root", context: {}, evidence: {}, now: 4 },
    );
    const id = submission.submission.id;

    const first = store.freezeDeferredSubmissionCoverage({ submissionId: id, now: 5 });
    assert.deepEqual(first.unresolved.map((row) => row.clientCriterionId), ["resume-criterion"]);
    const again = store.freezeDeferredSubmissionCoverage({ submissionId: id, now: 6 });
    assert.deepEqual(again, first, "re-asking an unchanged submission answers identically");
    const third = store.freezeDeferredSubmissionCoverage({ submissionId: id, now: 7 });
    assert.deepEqual(third, first);
    assert.equal(
      store.listEvents(runId).filter((event) => event.kind === "evidence_coverage_left_staged").length,
      1,
      "three captures of one submission are one refusal, because it is one refusal",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

/**
 * The event id digests the claims and the payload writes them, so the two have to be the SAME
 * value. Digesting a sorted set while writing the unsorted one reintroduces the failure the
 * digest exists to prevent: the same links in a different order collapse to one event id
 * carrying a different payload, which is what `appendEvent`'s replay-conflict guard refuses.
 */
test("the left-staged event writes the same normalized claims its id was digested from", () => {
  const checkout = realpathSync(tempDir("mission-carry-normalized-"));
  try {
    const body = "the suite this criterion rests on\n";
    writeFileSync(join(checkout, "zeta.log"), body);
    writeFileSync(join(checkout, "alpha.log"), body);
    const { store, noteKey, binding, runId } = fixture(checkout);
    const scoped = (id: string, locator: string, scope: string) => ({
      ...logWrite({
        id: `normalized-${id}`,
        clientItemId: id,
        root: checkout,
        locator,
        caption: `Proof from ${locator}`,
        body,
      }),
      repositoryScope: scope,
    });
    store.stageWorkflowEvidence(
      noteKey,
      [scoped("zeta-proof", "zeta.log", "repo-01"), scoped("alpha-proof", "alpha.log", "repo-01")],
      2,
      null,
      [{
        id: "normalized-claim",
        clientCriterionId: "normalized-criterion",
        criterion: "The panel renders and its suite passes",
        proofClass: "visual" as const,
        repositoryScope: "repo-01" as const,
        sourceRoot: checkout,
        // Registered zeta-first on purpose: the payload must not echo this order back.
        links: [
          { clientItemId: "zeta-proof", role: "rendered_output" as const },
          { clientItemId: "alpha-proof", role: "execution" as const },
        ],
      }],
    );
    store.stageWorkflowEvidence(
      noteKey,
      [scoped("zeta-proof", "zeta.log", "repo-02"), scoped("alpha-proof", "alpha.log", "repo-02")],
      3,
      null,
    );
    const submission = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "normalized-root", now: 4 },
      { id: "normalized-first", triggerSource: "manual", triggerKey: "normalized-root", context: {}, evidence: {}, now: 4 },
    );

    store.freezeDeferredSubmissionCoverage({ submissionId: submission.submission.id, now: 5 });
    const event = store.listEvents(runId)
      .find((row) => row.kind === "evidence_coverage_left_staged");
    assert.deepEqual(
      (event?.payload as { claims: Array<{ unresolvedLinks: string[] }> })?.claims,
      [{ clientCriterionId: "normalized-criterion", unresolvedLinks: ["alpha-proof", "zeta-proof"] }],
      "the payload carries the sorted set the event id was keyed on, not the registration order",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

/**
 * The deferred pass has a second reason to refuse, and it is not a link problem.
 *
 * A submission's coverage is read through a schema capped at `maxClaims`, so freezing past the cap
 * would not retain more proof - it would make the whole submission's coverage unreadable and lose
 * all of it. A claim refused for room is therefore reported with NO link named, because nothing
 * about its links was wrong, and the distinction is the whole value of the report: an author told
 * a link failed would go looking for evidence that is sitting right there.
 */
test("a claim refused for room is reported as room, not as a link that failed", () => {
  const checkout = realpathSync(tempDir("mission-carry-capped-"));
  try {
    const body = "the suite every criterion here rests on\n";
    writeFileSync(join(checkout, "capped.log"), body);
    const { store, noteKey, binding, runId } = fixture(checkout);
    const max = WORKFLOW_EVIDENCE_COVERAGE_LIMITS.maxClaims;

    // Exactly `maxClaims` claims plus the item a later one will cite, all frozen by the
    // submission's own reservation, leaving the deferred pass no room at all.
    store.stageWorkflowEvidence(
      noteKey,
      [logWrite({
        id: "capped-item",
        clientItemId: "capped-proof",
        root: checkout,
        locator: "capped.log",
        caption: "The suite every criterion here rests on",
        body,
      })],
      2,
      null,
      Array.from({ length: max }, (_unused, index) => ({
        id: `capped-claim-${index}`,
        clientCriterionId: `capped-criterion-${String(index).padStart(3, "0")}`,
        criterion: `Filler criterion ${index}`,
        proofClass: "focused_execution" as const,
        repositoryScope: "all" as const,
        sourceRoot: checkout,
        links: [],
      })),
    );
    const submission = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "capped-root", now: 3 },
      { id: "capped-first", triggerSource: "manual", triggerKey: "capped-root", context: {}, evidence: {}, now: 3 },
    );
    assert.equal(
      store.listSubmissionCoverage(submission.submission.id).length,
      max,
      "the submission starts exactly at the cap",
    );

    // Registered after the submission, so it is a candidate the deferred pass sees and the
    // reservation never did. Its link resolves perfectly well; there is simply nowhere to put it.
    store.stageWorkflowEvidence(noteKey, [], 4, null, [{
      id: "capped-overflow",
      clientCriterionId: "overflow-criterion",
      criterion: "One criterion more than the frozen record can hold",
      proofClass: "focused_execution" as const,
      repositoryScope: "all" as const,
      sourceRoot: checkout,
      links: [{ clientItemId: "capped-proof", role: "execution" as const }],
    }]);

    const deferred = store.freezeDeferredSubmissionCoverage({ submissionId: submission.submission.id, now: 5 });
    assert.deepEqual(deferred.frozen, [], "the cap is respected rather than exceeded");
    assert.deepEqual(
      deferred.unresolved,
      [{ clientCriterionId: "overflow-criterion", unresolvedLinks: [] }],
      "and the refusal names no link, because the links were never the problem",
    );
    assert.equal(
      store.listSubmissionCoverage(submission.submission.id).length,
      max,
      "the frozen record still parses, which is what the cap protects",
    );
    assert.deepEqual(
      (store.listWorkflowEvidence(noteKey).coverage ?? []).map((claim) => claim.clientCriterionId),
      ["overflow-criterion"],
      "the refused claim stays in the tray, visible and still registerable against a later round",
    );
    const event = store.listEvents(runId)
      .find((row) => row.kind === "evidence_coverage_left_staged");
    assert.deepEqual(
      (event?.payload as { claims: unknown })?.claims,
      [{ clientCriterionId: "overflow-criterion", unresolvedLinks: [] }],
      "and the run log says the same thing the caller was told",
    );
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

for (const operation of ["withdraw", "supersedes"] as const) {
  test(`conflicting claim mutation via ${operation} rejects atomically`, () => {
    const { store, noteKey, runId } = fixture(home);
    const original = { id: `${runId}-claim`, clientCriterionId: "existing", criterion: "Original description",
      proofClass: "focused_execution" as const, repositoryScope: "all" as const, sourceRoot: home, links: [] };
    const before = store.stageWorkflowEvidence(noteKey, [], 2, null, [original]);
    const updated = { ...original, criterion: "Changed description" };
    const replacement = { ...original, id: `${runId}-replacement`, clientCriterionId: "replacement", supersedes: ["existing"] };

    assert.throws(() => store.stageWorkflowEvidence(noteKey, [], 3, null,
      operation === "supersedes" ? [updated, replacement] : [updated],
      operation === "withdraw" ? ["existing"] : []),
    (error: unknown) => error instanceof WorkflowImageEvidenceError && error.code === "coverage_invalid");

    const after = new WorkflowStore().listWorkflowEvidence(noteKey);
    assert.equal(after.generation, before.generation, "a rejected mutation does not advance the generation");
    assert.deepEqual(after.coverage, before.coverage, "the existing claim stays staged unchanged and no replacement is added");
  });
}

test("a verified reattachment preserves history but cannot inherit images, logs or their coverage", async () => {
  const checkout = realpathSync(tempDir("mission-fresh-review-"));
  const { store, noteKey, binding, runId } = fixture(checkout);
  writeFileSync(join(checkout, "old.png"), PNG);
  writeFileSync(join(checkout, "old.log"), "passed");
  store.stageWorkflowEvidence(noteKey, [
    imageWrite({ id: "previous-screen", clientItemId: "screen", root: checkout, locator: "old.png", caption: "Panel", bytes: PNG }),
    logWrite({ id: "previous-log", clientItemId: "log", root: checkout, locator: "old.log", caption: "Test", body: "passed" }),
  ], 2, null, [{
    id: "previous-claim", clientCriterionId: "panel", criterion: "Panel renders", proofClass: "visual",
    repositoryScope: "all", sourceRoot: checkout, links: [{ clientItemId: "screen", role: "rendered_output" }],
  }]);
  const trigger = { triggerSource: "manual" as const, triggerKey: runId, now: 3 };
  const { submission } = store.createInitialSubmission({ id: runId, binding, intent: FIXTURE_RUN_INTENT, ...trigger },
    { id: runId + "-before", ...trigger, context: {}, evidence: {} });
  await captureSubmissionImages(store, submission.id, 3);
  await captureSubmissionTextArtifacts(store, submission.id, 3);
  store.orphanBinding(binding.id, "session_disappeared", 4);
  const replacement = noteKey + "-replacement";
  shareWorkflowUnit(store, binding.id, replacement);
  assert.ok(store.reattachBinding(binding.id, { ...binding, sessionId: replacement, noteKey: replacement }, 5));
  const fresh = store.createRepairSubmission({ id: runId + "-after", runId, round: 2,
    triggerSource: "manual", triggerKey: runId + "-after", context: {}, evidence: {}, now: 6 });
  const restarted = new WorkflowStore();
  assert.equal(await inheritSubmissionEvidence(restarted, fresh.submission, 7), 0);
  assert.equal(restarted.inheritSubmissionEvidence({ submissionId: fresh.submission.id, sourceSubmissionId: submission.id,
    stagingIds: ["previous-screen", "previous-log"], now: 8 }), 0);
  const counts = (id: string) => [restarted.listSubmissionImages(id).length,
    restarted.listSubmissionTextArtifacts(id).length, restarted.listSubmissionCoverage(id).length];
  assert.deepEqual(counts(submission.id), [1, 1, 1]);
  assert.deepEqual(counts(fresh.submission.id), [0, 0, 0]);
});

test("retired claim versions stay retired after reattachment to another conversation", async () => {
  const { store, noteKey, binding, runId } = fixture(home);
  const old = { id: `${runId}-old`, clientCriterionId: "claim", criterion: "The result works",
    proofClass: "focused_execution" as const, repositoryScope: "all" as const, sourceRoot: home, links: [] };
  store.stageWorkflowEvidence(noteKey, [], 2, null, [old]);
  const parent = store.createInitialSubmission(
    { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 3 },
    { id: `${runId}-parent`, triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 3 });
  store.stageWorkflowEvidence(noteKey, [], 4, null, [], ["claim"]);
  const newNote = `${noteKey}-reattached`;
  shareWorkflowUnit(store, binding.id, newNote);
  store.orphanBinding(binding.id, "session_disappeared", 4);
  assert.ok(store.reattachBinding(binding.id, { noteKey: newNote, sessionId: "reattached-session", sessionAgent: "codex",
    sessionName: "reattached", sessionCwd: home, sessionRepoRoot: home }, 5));
  store.resetForNoteKey(noteKey);
  const child = store.createRepairSubmission({ id: `${runId}-child`, runId, round: 2,
    triggerSource: "manual", triggerKey: `${runId}-child`, context: {}, evidence: {}, now: 6 });
  await inheritSubmissionEvidence(new WorkflowStore(), child.submission, 6);
  assert.deepEqual(store.listSubmissionCoverage(child.submission.id), [], "changing note keys cannot revive the retired version");
  store.stageWorkflowEvidence(newNote, [], 7, null, [{ ...old, id: `${runId}-fresh` }]);
  const fresh = store.createRepairSubmission({ id: `${runId}-fresh-round`, runId, round: 3,
    triggerSource: "manual", triggerKey: `${runId}-fresh-round`, context: {}, evidence: {}, now: 8 });
  const reserved = store.createRepairSubmission({ id: `${runId}-reserved`, runId, round: 4,
    triggerSource: "manual", triggerKey: `${runId}-reserved`, context: {}, evidence: {}, now: 8 });
  store.stageWorkflowEvidence(newNote, [], 9, null, [], ["claim"]);
  await inheritSubmissionEvidence(new WorkflowStore(), reserved.submission, 10);
  assert.equal(store.listSubmissionCoverage(reserved.submission.id).length, 1,
    "the fresh version survives the old withdrawal and later retirement cannot change a reserved snapshot");
  assert.equal(store.listSubmissionCoverage(fresh.submission.id).length, 1);
  const next = store.createRepairSubmission({ id: `${runId}-next`, runId, round: 5,
    triggerSource: "manual", triggerKey: `${runId}-next`, context: {}, evidence: {}, now: 11 });
  await inheritSubmissionEvidence(new WorkflowStore(), next.submission, 11);
  assert.deepEqual(store.listSubmissionCoverage(next.submission.id), []);
  assert.equal(store.listSubmissionCoverage(parent.submission.id).length, 1, "the original frozen packet stays intact");
  store.resetForNoteKey(newNote);
  assert.equal(openDb().prepare("SELECT COUNT(*) AS count FROM workflow_evidence_coverage_retirements WHERE note_key = ?")
    .get(noteKey)?.count, 0, "retained retirement history is removed once the reattached run is reset too");
});

for (const legacyVersion of [6, 7]) test(`v${legacyVersion} retirement migration preserves snapshot boundaries and is idempotent`, async () => {
  const db = new DatabaseSync(":memory:");
  try {
    upgradeDatabaseToCurrentSchema(db);
    const { store, noteKey, binding, runId } = fixture(home, new WorkflowStore(db));
    store.stageWorkflowEvidence(noteKey, [], 2, null, [{ id: `${runId}-old`, clientCriterionId: "claim", criterion: "Result",
      proofClass: "focused_execution", repositoryScope: "all", sourceRoot: home, links: [] }]);
    const parent = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 3 },
      { id: `${runId}-parent`, triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 3 });
    store.stageWorkflowEvidence(noteKey, [], 4, null, [], ["claim"]);
    const child = store.createRepairSubmission({ id: `${runId}-child`, runId, round: 2,
      triggerSource: "manual", triggerKey: `${runId}-child`, context: {}, evidence: {}, now: 5 });
    db.exec("ALTER TABLE workflow_evidence_coverage_retirements DROP COLUMN source_roots_json");
    if (legacyVersion === 6) db.exec(`DROP INDEX idx_workflow_coverage_retirement_sequence;
      DROP INDEX idx_workflow_submission_retirement_sequence;
      ALTER TABLE workflow_evidence_coverage_retirements DROP COLUMN sequence;
      ALTER TABLE workflow_evidence_coverage_retirements DROP COLUMN staging_ids_json;
      ALTER TABLE workflow_submissions DROP COLUMN coverage_retirement_sequence;`);
    db.exec(`PRAGMA user_version = ${legacyVersion}`);
    if (legacyVersion === 6) {
      db.exec(`CREATE TRIGGER refuse_retirement_upgrade BEFORE UPDATE ON workflow_evidence_coverage_retirements
      BEGIN SELECT RAISE(ABORT, 'interrupted retirement upgrade'); END;`);
      assert.throws(() => upgradeDatabaseToCurrentSchema(db), /interrupted retirement upgrade/);
      assert.equal(db.prepare("PRAGMA table_info(workflow_evidence_coverage_retirements)").all()
        .some(column => column.name === "sequence"), false, "an interrupted upgrade rolls back its schema changes too");
      db.exec("DROP TRIGGER refuse_retirement_upgrade");
    }
    upgradeDatabaseToCurrentSchema(db);
    const migrated = db.prepare("SELECT * FROM workflow_evidence_coverage_retirements").all();
    assert.equal(migrated[0]?.source_roots_json, null, "pre-upgrade withdrawals still apply to every receiving repository");
    upgradeDatabaseToCurrentSchema(db);
    assert.deepEqual(db.prepare("SELECT * FROM workflow_evidence_coverage_retirements").all(), migrated);
    assert.deepEqual([...store.retiredSubmissionCoverageIds(parent.submission.id, parent.submission.id)], []);
    assert.deepEqual([...store.retiredSubmissionCoverageIds(parent.submission.id, child.submission.id)], ["claim"]);
    await inheritSubmissionEvidence(store, child.submission, 6);
    assert.deepEqual(store.listSubmissionCoverage(child.submission.id), []);
    assert.equal(store.listSubmissionCoverage(parent.submission.id).length, 1);
  } finally { db.close(); }
});

test("v8 coverage staging migration preserves registrations and permits retained sibling versions", () => {
  const db = new DatabaseSync(":memory:");
  try {
    upgradeDatabaseToCurrentSchema(db);
    const { store, noteKey, binding, runId } = fixture(home, new WorkflowStore(db));
    store.stageWorkflowEvidence(noteKey, [], 2, null, [{ id: `${runId}-claim`, clientCriterionId: "claim",
      criterion: "The result works", proofClass: "focused_execution", repositoryScope: "all", sourceRoot: home, links: [] }]);
    store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 3 },
      { id: `${runId}-parent`, triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 3 });
    db.exec(`DROP INDEX idx_workflow_coverage_current;
      ALTER TABLE workflow_evidence_coverage_staging DROP COLUMN is_current;
      CREATE UNIQUE INDEX legacy_coverage_caller ON workflow_evidence_coverage_staging(note_key, client_criterion_id);
      PRAGMA user_version = 8;`);
    const old = db.prepare("SELECT * FROM workflow_evidence_coverage_staging").all();
    const frozen = store.listSubmissionCoverage(`${runId}-parent`);
    const exec = db.exec.bind(db);
    let interrupted = false;
    db.exec = (sql: string) => {
      const rename = sql.indexOf("ALTER TABLE workflow_evidence_coverage_staging_versioned RENAME");
      if (rename !== -1) {
        exec(sql.slice(0, rename));
        interrupted = true;
        throw new Error("interrupted coverage staging rebuild");
      }
      return exec(sql);
    };
    try {
      assert.throws(() => upgradeDatabaseToCurrentSchema(db), /interrupted coverage staging rebuild/);
    } finally { db.exec = exec; }
    assert.equal(interrupted, true, "the failure occurs after dropping the old table and before renaming its replacement");
    assert.deepEqual(db.prepare("SELECT * FROM workflow_evidence_coverage_staging").all(), old,
      "interruption rolls back the drop and preserves every staged registration");
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name = 'workflow_evidence_coverage_staging_versioned'").get(), undefined);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 8);
    upgradeDatabaseToCurrentSchema(db);
    assert.deepEqual(db.prepare("SELECT * FROM workflow_evidence_coverage_staging").all().map(row => ({ ...row })),
      old.map(row => ({ ...row, is_current: 1 })));
    const replacement = { id: `${runId}-new`, clientCriterionId: "claim", criterion: "Updated result",
      proofClass: "focused_execution" as const, repositoryScope: "repo-01" as const, sourceRoot: home, links: [] };
    store.stageWorkflowEvidence(noteKey, [], 4, null, [replacement]);
    const versions = db.prepare("SELECT * FROM workflow_evidence_coverage_staging ORDER BY generation").all();
    assert.deepEqual(versions.map(row => row.is_current), [0, 1]);
    assert.throws(() => db.exec(`INSERT INTO workflow_evidence_coverage_staging
      SELECT id || '-duplicate', note_key, client_criterion_id, criterion, criterion_id, proof_class,
        repository_scope, source_root, links_json, episode_key, generation, state, reserved_group_key,
        created_at, updated_at, 1 FROM workflow_evidence_coverage_staging WHERE is_current = 1`), /UNIQUE/,
    "only one mutable registration is allowed per caller id");
    upgradeDatabaseToCurrentSchema(db);
    assert.deepEqual(db.prepare("SELECT * FROM workflow_evidence_coverage_staging ORDER BY generation").all(), versions);
    assert.deepEqual(store.listSubmissionCoverage(`${runId}-parent`), frozen, "migration and replacement do not rewrite frozen history");
  } finally { db.close(); }
});

for (const sameId of [true, false]) for (const leadCaptured of [false, true]) for (const complete of [false, true]) {
  test(`${sameId ? "same-id" : "different-id"} scope narrowing preserves shared proof before the sibling's first capture (${leadCaptured ? "lead captured" : "neither captured"}, ${complete ? "complete" : "incomplete"} replacement)`, async () => {
    const checkout = realpathSync(tempDir("mission-pending-sibling-"));
    const siblingRoot = realpathSync(tempDir("mission-pending-sibling-root-"));
    try {
      const { store, noteKey, binding, runId } = fixture(checkout);
      const sibling = store.insertBinding({ ...binding, id: `${binding.id}-sibling`, noteKey,
        sessionId: `${runId}-sibling-session`, sessionAgent: "codex", sessionName: "sibling",
        sessionCwd: siblingRoot, sessionRepoRoot: siblingRoot, repoRoot: `${siblingRoot}-canonical`, now: 1 });
      writeFileSync(join(checkout, "proof.log"), "shared proof");
      const original = { id: `${runId}-original`, clientCriterionId: "claim", criterion: "The result works",
        criterionId: "canonical-x", proofClass: "focused_execution" as const, repositoryScope: "all" as const,
        sourceRoot: checkout, links: [{ clientItemId: "proof", role: "execution" as const }] };
      store.stageWorkflowEvidence(noteKey, [logWrite({ id: `${runId}-proof`, clientItemId: "proof", root: checkout,
        locator: "proof.log", caption: "Shared proof", body: "shared proof" })], 2, null, [original]);
      const initial = (targetBinding: typeof binding, targetRunId: string, now: number) => store.createInitialSubmission(
        { id: targetRunId, binding: targetBinding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: targetRunId, now },
        { id: `${targetRunId}-parent`, triggerSource: "manual", triggerKey: targetRunId,
          evidenceGroupKey: targetRunId, context: {}, evidence: {}, now });
      if (leadCaptured) {
        const parent = initial(binding, runId, 3);
        await captureSubmissionTextArtifacts(store, parent.submission.id, 3);
        store.updateSubmissionCapture(parent.submission.id, { context: {}, evidence: {}, fingerprint: "parent",
          repositoryFingerprint: "tree-1", status: "running" }, 3);
      }
      const replacement = { ...original, id: `${runId}-replacement`,
        clientCriterionId: sameId ? original.clientCriterionId : "replacement", repositoryScope: "repo-01" as const,
        links: complete ? original.links : [] };
      const siblingGeneration = store.workflowEvidenceGeneration(noteKey, siblingRoot);
      const changed = store.stageWorkflowEvidence(noteKey, [], 4, null, [replacement]);
      assert.equal(store.workflowEvidenceGeneration(noteKey, siblingRoot), siblingGeneration,
        "preserving a sibling's proof does not declare a material change there");
      assert.equal(store.stageWorkflowEvidence(noteKey, [], 5, null, [replacement]).generation, changed.generation);
      const siblingFirst = initial(sibling, `${runId}-sibling`, 6);
      await captureSubmissionTextArtifacts(store, siblingFirst.submission.id, 6);
      store.freezeDeferredSubmissionCoverage({ submissionId: siblingFirst.submission.id, now: 6 });
      const canonicalCriteria = [{ id: "canonical-x", text: "The result works", material: true, suggestedProofClass: null }];
      const readinessFor = (submissionId: string) => {
        const coverage = store.listSubmissionCoverage(submissionId);
        return evaluateWorkflowEvidenceReadiness({ canonicalCriteria,
          criterionMappings: reconcileWorkflowCriterionMappings(canonicalCriteria, coverage), coverage,
          evidence: store.submissionFrozenEvidenceIdentities(submissionId) });
      };
      assert.equal(readinessFor(siblingFirst.submission.id).status, "ready",
        "the sibling can still freeze the original shared claim without any ancestor to inherit");
      assert.deepEqual(store.listSubmissionCoverage(siblingFirst.submission.id).map(c => [c.clientCriterionId, c.links]),
        [["claim", original.links]], "preservation does not invent a caller claim id");
      const reservedGroup = () => openDb().prepare("SELECT reserved_group_key FROM workflow_evidence_staging WHERE note_key = ? AND client_item_id = 'proof'")
        .get(noteKey)?.reserved_group_key;
      assert.equal(reservedGroup(), leadCaptured ? runId : `${runId}-sibling`,
        "a sibling capture does not move an existing evidence reservation to its own group");
      const lead = leadCaptured ? store.createRepairSubmission({ id: `${runId}-second`, runId, round: 2,
        triggerSource: "manual", triggerKey: `${runId}-second`, evidenceGroupKey: runId, context: {}, evidence: {}, now: 7 })
        : initial(binding, runId, 7);
      await captureSubmissionTextArtifacts(store, lead.submission.id, 7);
      await inheritSubmissionEvidence(new WorkflowStore(), lead.submission, 7);
      store.freezeDeferredSubmissionCoverage({ submissionId: lead.submission.id, now: 7 });
      assert.deepEqual(readinessFor(lead.submission.id).criteria[0]?.gaps, complete ? [] : ["missing_execution"],
        "the replacement keeps access to shared proof while incomplete replacements still block");
      assert.equal(reservedGroup(), leadCaptured ? runId : `${runId}-sibling`,
        "the replacement can capture shared proof without stealing the sibling's reservation");
      // A later all-scope update must replace both the current and the retained versions.
      store.stageWorkflowEvidence(noteKey, [], 8, null, [{ ...replacement, repositoryScope: "all", links: [] }]);
      const next = store.createRepairSubmission({ id: `${runId}-sibling-next`, runId: `${runId}-sibling`, round: 2,
        triggerSource: "manual", triggerKey: `${runId}-sibling-next`, context: {}, evidence: {}, now: 9 });
      await inheritSubmissionEvidence(new WorkflowStore(), next.submission, 9);
      store.freezeDeferredSubmissionCoverage({ submissionId: next.submission.id, now: 9 });
      assert.deepEqual(readinessFor(next.submission.id).criteria[0]?.gaps, ["missing_execution"]);
      assert.equal(readinessFor(siblingFirst.submission.id).status, "ready", "the earlier frozen snapshot remains immutable");
      store.stageWorkflowEvidence(noteKey, [], 10, null, [], [replacement.clientCriterionId]);
      assert.deepEqual(store.listWorkflowEvidence(noteKey).coverage, [], "withdrawal removes every staged version of the caller id");
      const withdrawn = store.createRepairSubmission({ id: `${runId}-sibling-withdrawn`, runId: `${runId}-sibling`, round: 3,
        triggerSource: "manual", triggerKey: `${runId}-sibling-withdrawn`, context: {}, evidence: {}, now: 11 });
      await inheritSubmissionEvidence(new WorkflowStore(), withdrawn.submission, 11);
      store.freezeDeferredSubmissionCoverage({ submissionId: withdrawn.submission.id, now: 11 });
      assert.deepEqual(readinessFor(withdrawn.submission.id).criteria[0]?.gaps, ["missing_coverage"],
        "a withdrawn retained version cannot reappear through staging or inheritance");
    } finally { rmSync(checkout, { recursive: true, force: true }); rmSync(siblingRoot, { recursive: true, force: true }); }
  });
}

for (const replacementScope of ["repo-01", "all"] as const) for (const aliasBinding of [false, true]) {
  test(`same-id ${replacementScope} update cannot inherit its old proof when its new link cannot freeze (${aliasBinding ? "symlinked" : "physical"} binding)`, async () => {
    const checkout = realpathSync(tempDir("mission-same-id-update-"));
    const siblingRoot = realpathSync(tempDir("mission-same-id-sibling-"));
    const bindingRoot = aliasBinding ? `${checkout}-alias` : checkout;
    if (aliasBinding) symlinkSync(checkout, bindingRoot, "dir");
    try {
      const { store, noteKey, binding, runId } = fixture(bindingRoot);
      const sibling = store.insertBinding({ ...binding, id: `${binding.id}-sibling`, noteKey,
        sessionId: `${runId}-sibling-session`, sessionAgent: "codex", sessionName: "sibling",
        sessionCwd: siblingRoot, sessionRepoRoot: siblingRoot, repoRoot: `${siblingRoot}-canonical`, now: 1 });
      const canonicalCriteria = [{ id: "canonical-x", text: "The result works", material: true, suggestedProofClass: null }];
      const proof = (clientItemId: string, root = checkout) => {
        writeFileSync(join(root, `${clientItemId}.log`), clientItemId);
        return logWrite({ id: `${runId}-${clientItemId}`, clientItemId, root,
          locator: `${clientItemId}.log`, caption: clientItemId, body: clientItemId });
      };
      const original = { id: `${runId}-claim`, clientCriterionId: "claim", criterion: "The result works",
        criterionId: "canonical-x", proofClass: "focused_execution" as const, repositoryScope: "all" as const,
        sourceRoot: checkout, links: [{ clientItemId: "old-proof", role: "execution" as const }] };
      store.stageWorkflowEvidence(noteKey, [proof("old-proof")], 2, null, [original]);
      const receivers = [{ binding, runId }, { binding: sibling, runId: `${runId}-sibling` }];
      const readinessFor = (submissionId: string) => {
        const coverage = store.listSubmissionCoverage(submissionId);
        return evaluateWorkflowEvidenceReadiness({ canonicalCriteria,
          criterionMappings: reconcileWorkflowCriterionMappings(canonicalCriteria, coverage), coverage,
          evidence: store.submissionFrozenEvidenceIdentities(submissionId) });
      };
      for (const receiver of receivers) {
        const parent = store.createInitialSubmission(
          { id: receiver.runId, binding: receiver.binding, intent: FIXTURE_RUN_INTENT,
            triggerSource: "manual", triggerKey: receiver.runId, now: 3 },
          { id: `${receiver.runId}-parent`, triggerSource: "manual", triggerKey: receiver.runId,
            evidenceGroupKey: runId, context: {}, evidence: {}, now: 3 });
        await captureSubmissionTextArtifacts(store, parent.submission.id, 3);
        store.updateSubmissionCapture(parent.submission.id, { context: {}, evidence: {}, fingerprint: "parent",
          repositoryFingerprint: "tree-1", status: "running" }, 3);
        assert.equal(readinessFor(parent.submission.id).status, "ready");
      }
      const replacement = { ...original, repositoryScope: replacementScope,
        links: [{ clientItemId: "new-proof", role: "execution" as const }] };
      const newProof = proof("new-proof");
      const changed = store.stageWorkflowEvidence(noteKey, [newProof], 4, null, [replacement]);
      const version = () => (openDb().prepare("SELECT id FROM workflow_evidence_coverage_staging WHERE note_key = ? AND is_current = 1")
        .get(noteKey) as { id: string }).id;
      const replacementVersion = version();
      assert.equal(store.stageWorkflowEvidence(noteKey, [], 5, null, [replacement]).generation, changed.generation,
        "an identical update remains idempotent");
      assert.equal(version(), replacementVersion);
      // Evidence can change scope after registration, before the replacement is reserved.
      store.stageWorkflowEvidence(noteKey, [{ ...newProof, sourceRoot: siblingRoot, repositoryScope: "repo-02" }], 6);
      writeFileSync(join(siblingRoot, "new-proof.log"), "new-proof");
      for (const round of [2, 3]) for (const [index, receiver] of receivers.entries()) {
        const child = store.createRepairSubmission({ id: `${receiver.runId}-round-${round}`, runId: receiver.runId, round,
          triggerSource: "manual", triggerKey: `${receiver.runId}-round-${round}`, evidenceGroupKey: `${runId}-round-${round}`,
          context: {}, evidence: {}, now: 6 + round });
        await captureSubmissionTextArtifacts(store, child.submission.id, 6 + round);
        await inheritSubmissionEvidence(new WorkflowStore(), child.submission, 6 + round);
        const deferred = store.freezeDeferredSubmissionCoverage({ submissionId: child.submission.id, now: 6 + round });
        const replaced = index === 0 || replacementScope === "all";
        assert.equal(readinessFor(child.submission.id).status, replaced ? "gaps" : "ready",
          "a superseded complete claim cannot hide an updated claim whose proof cannot freeze");
        assert.deepEqual(store.listSubmissionCoverage(child.submission.id).map(c => c.links[0]?.clientItemId),
          replaced ? [] : ["old-proof"], "a scoped update preserves a sibling's shared frozen proof");
        if (replaced) assert.deepEqual(deferred.unresolved, [{ clientCriterionId: "claim", unresolvedLinks: ["new-proof"] }]);
        const parentId = `${receiver.runId}-parent`;
        assert.deepEqual([...store.retiredSubmissionCoverageIds(parentId, child.submission.id)], replaced ? ["claim"] : []);
        assert.deepEqual([...store.retiredSubmissionCoverageIds(parentId, parentId)], [], "historical cutoffs are immutable");
        assert.equal(readinessFor(parentId).status, "ready");
      }
      assert.notEqual(replacementVersion, original.id, "a changed same-id claim has its own registration version");
      assert.equal(store.listWorkflowEvidence(noteKey).coverage?.[0]?.clientCriterionId, "claim",
        "the unresolved update remains staged for repair");
      store.stageWorkflowEvidence(noteKey, [proof("fixed-proof")], 10, null,
        [{ ...replacement, links: [{ clientItemId: "fixed-proof", role: "execution" }] }]);
      const fixed = store.createRepairSubmission({ id: `${runId}-fixed`, runId, round: 4, triggerSource: "manual",
        triggerKey: `${runId}-fixed`, context: {}, evidence: {}, now: 11 });
      await captureSubmissionTextArtifacts(store, fixed.submission.id, 11);
      await inheritSubmissionEvidence(new WorkflowStore(), fixed.submission, 11);
      store.freezeDeferredSubmissionCoverage({ submissionId: fixed.submission.id, now: 11 });
      assert.equal(readinessFor(fixed.submission.id).status, "ready", "a later valid same-id update is not retired with its predecessor");
      assert.equal(store.listSubmissionCoverage(fixed.submission.id)[0]?.links[0]?.clientItemId, "fixed-proof");
      const withdrawn = store.stageWorkflowEvidence(noteKey, [], 12, null, [], ["claim"]);
      assert.equal(store.stageWorkflowEvidence(noteKey, [], 13, null, [], ["claim"]).generation, withdrawn.generation);
      const afterWithdrawal = store.createRepairSubmission({ id: `${runId}-withdrawn`, runId, round: 5, triggerSource: "manual",
        triggerKey: `${runId}-withdrawn`, context: {}, evidence: {}, now: 14 });
      await inheritSubmissionEvidence(new WorkflowStore(), afterWithdrawal.submission, 14);
      assert.equal(readinessFor(afterWithdrawal.submission.id).status, "gaps",
        "retiring the previous version does not make withdrawal of the current version a no-op");
    } finally {
      if (aliasBinding) rmSync(bindingRoot, { force: true });
      rmSync(checkout, { recursive: true, force: true }); rmSync(siblingRoot, { recursive: true, force: true });
    }
  });
}

for (const oldScope of ["repo-01", "all"] as const) for (const captured of [false, true]) {
  test(`scope-changing replacement from ${oldScope} ${captured ? "after capture" : "before capture"} cannot reuse stale proof`, async () => {
    const checkout = realpathSync(tempDir("mission-scope-replacement-"));
    const siblingRoot = realpathSync(tempDir("mission-scope-sibling-"));
    try {
      writeFileSync(join(checkout, "proof.log"), "old complete proof");
      const { store, noteKey, binding, runId } = fixture(checkout);
      const sibling = store.insertBinding({ ...binding, id: `${binding.id}-sibling`, noteKey,
        sessionId: `${runId}-session`, sessionAgent: "codex", sessionName: "sibling",
        sessionCwd: siblingRoot, sessionRepoRoot: siblingRoot, repoRoot: `${siblingRoot}-canonical`, now: 1 });
      const canonicalCriteria = [{ id: "canonical-x", text: "The result works", material: true, suggestedProofClass: null }];
      const old = { id: `${runId}-old`, clientCriterionId: "old", criterion: "The result works", criterionId: "canonical-x",
        proofClass: "focused_execution" as const, repositoryScope: oldScope, sourceRoot: checkout,
        links: [{ clientItemId: "proof", role: "execution" as const }] };
      store.stageWorkflowEvidence(noteKey, [logWrite({ id: `${runId}-proof`, clientItemId: "proof", root: checkout,
        locator: "proof.log", caption: "Old complete proof", body: "old complete proof" })], 2, null,
      oldScope === "all" ? [old] : [old, { ...old, id: `${runId}-old-sibling`, clientCriterionId: "old-sibling",
        repositoryScope: "repo-02", sourceRoot: siblingRoot }]);
      const receivers = [{ binding, runId }, { binding: sibling, runId: `${runId}-sibling` }];
      const initial = (receiver: typeof receivers[number], now: number) => store.createInitialSubmission(
        { id: receiver.runId, binding: receiver.binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: receiver.runId, now },
        { id: `${receiver.runId}-first`, triggerSource: "manual", triggerKey: receiver.runId,
          evidenceGroupKey: runId, context: {}, evidence: {}, now });
      if (captured) for (const receiver of receivers) {
        const parent = initial(receiver, 3);
        await captureSubmissionTextArtifacts(store, parent.submission.id, 3);
        store.updateSubmissionCapture(parent.submission.id, { context: {}, evidence: {}, fingerprint: "parent",
          repositoryFingerprint: "tree-1", status: "running" }, 3);
      }
      const siblingGeneration = store.workflowEvidenceGeneration(noteKey, siblingRoot);
      const replacement = { ...old, id: `${runId}-new`, clientCriterionId: "new",
        repositoryScope: oldScope === "all" ? "repo-01" as const : "all" as const, links: [] };
      const staged = store.stageWorkflowEvidence(noteKey, [], 4, null, [replacement]);
      if (oldScope === "all") assert.equal(store.workflowEvidenceGeneration(noteKey, siblingRoot), siblingGeneration,
        "narrowing a shared claim affects only the receiving repository");
      assert.equal(store.stageWorkflowEvidence(noteKey, [], 5, null, [replacement]).generation, staged.generation);
      for (const [index, receiver] of receivers.entries()) {
        const child = captured ? store.createRepairSubmission({ id: `${receiver.runId}-second`, runId: receiver.runId, round: 2,
          triggerSource: "manual", triggerKey: `${receiver.runId}-second`, evidenceGroupKey: `${runId}-second`,
          context: {}, evidence: {}, now: 6 }) : initial(receiver, 6);
        await captureSubmissionTextArtifacts(store, child.submission.id, 6);
        await inheritSubmissionEvidence(new WorkflowStore(), child.submission, 6);
        store.freezeDeferredSubmissionCoverage({ submissionId: child.submission.id, now: 6 });
        const coverage = store.listSubmissionCoverage(child.submission.id);
        const replaced = index === 0 || oldScope !== "all";
        if (captured) {
          const parentId = `${receiver.runId}-first`;
          assert.deepEqual([...store.retiredSubmissionCoverageIds(parentId, child.submission.id)],
            replaced ? [index === 0 || oldScope === "all" ? "old" : "old-sibling"] : [],
            "recovery from the older snapshot honors retirement only in the receiving repository");
          assert.deepEqual([...store.retiredSubmissionCoverageIds(parentId, parentId)], [], "the original reservation cutoff is immutable");
        }
        const readiness = evaluateWorkflowEvidenceReadiness({ canonicalCriteria,
          criterionMappings: reconcileWorkflowCriterionMappings(canonicalCriteria, coverage), coverage,
          evidence: store.submissionFrozenEvidenceIdentities(child.submission.id) });
        assert.equal(readiness.status, replaced ? "gaps" : "ready",
          `old complete proof cannot hide an incomplete replacement: receiver=${index} ${JSON.stringify(readiness)}`);
        assert.deepEqual(coverage.map(c => c.clientCriterionId), replaced ? ["new"] : ["old"]);
        assert.deepEqual(readiness.criteria[0]?.gaps, replaced ? ["missing_execution"] : []);
      }
      store.stageWorkflowEvidence(noteKey, [], 7, null, [], ["new"]);
      for (const [index, receiver] of receivers.entries()) {
        const next = store.createRepairSubmission({ id: `${receiver.runId}-withdrawn`, runId: receiver.runId, round: 3,
          triggerSource: "manual", triggerKey: `${receiver.runId}-withdrawn`, evidenceGroupKey: `${runId}-withdrawn`,
          context: {}, evidence: {}, now: 8 });
        await inheritSubmissionEvidence(new WorkflowStore(), next.submission, 8);
        store.freezeDeferredSubmissionCoverage({ submissionId: next.submission.id, now: 8 });
        assert.deepEqual(store.listSubmissionCoverage(next.submission.id).map(c => c.clientCriterionId),
          index === 1 && oldScope === "all" ? ["old"] : [], "withdrawing the replacement cannot revive its predecessor");
      }
      if (oldScope === "all") {
        store.stageWorkflowEvidence(noteKey, [], 9, null, [{ ...old, criterion: "Fresh complete proof" }]);
        const fresh = store.createRepairSubmission({ id: `${runId}-fresh`, runId, round: 4, triggerSource: "manual",
          triggerKey: `${runId}-fresh`, context: {}, evidence: {}, now: 10 });
        await inheritSubmissionEvidence(store, fresh.submission, 10);
        store.freezeDeferredSubmissionCoverage({ submissionId: fresh.submission.id, now: 10 });
        assert.equal(store.listSubmissionCoverage(fresh.submission.id)[0]?.criterion, "Fresh complete proof",
          "updating the retained sibling registration creates a fresh claim version");
      }
    } finally { rmSync(checkout, { recursive: true, force: true }); rmSync(siblingRoot, { recursive: true, force: true }); }
  });
}

for (const frozenOnly of [false, true]) test(`global withdrawal advances sibling generations for ${frozenOnly ? "frozen" : "staged"} prior shared versions`, () => {
  const { store, noteKey, binding, runId } = fixture(home);
  const siblingRoot = join(home, "withdrawal-sibling");
  const shared = { id: `${runId}-shared`, clientCriterionId: "claim", criterion: "Shared result",
    proofClass: "focused_execution" as const, repositoryScope: "all" as const, sourceRoot: home, links: [] };
  store.stageWorkflowEvidence(noteKey, [], 2, null, [shared]);
  if (frozenOnly) store.createInitialSubmission(
    { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 3 },
    { id: `${runId}-parent`, triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 3 });
  const siblingBefore = store.workflowEvidenceGeneration(noteKey, siblingRoot);
  store.stageWorkflowEvidence(noteKey, [], 4, null, [{ ...shared, repositoryScope: "repo-01" }]);
  assert.equal(store.workflowEvidenceGeneration(noteKey, siblingRoot), siblingBefore,
    "narrowing preserves the sibling's shared proof without waking it");
  if (frozenOnly) openDb().prepare("DELETE FROM workflow_evidence_coverage_staging WHERE note_key = ? AND is_current = 0").run(noteKey);
  const withdrawn = store.stageWorkflowEvidence(noteKey, [], 5, null, [], ["claim"]);
  assert.ok(withdrawn.generation > siblingBefore);
  assert.equal(store.workflowEvidenceGeneration(noteKey, siblingRoot), withdrawn.generation,
    "withdrawing every version also wakes siblings that lost the earlier shared proof");
  assert.equal(store.stageWorkflowEvidence(noteKey, [], 6, null, [], ["claim"]).generation, withdrawn.generation);
  store.stageWorkflowEvidence(noteKey, [], 7, null, [{ ...shared, id: `${runId}-fresh`, repositoryScope: "repo-01" }]);
  store.stageWorkflowEvidence(noteKey, [], 8, null, [], ["claim"]);
  assert.equal(store.workflowEvidenceGeneration(noteKey, siblingRoot), withdrawn.generation,
    "already globally retired shared history does not wake siblings for a later scoped claim");
});

test("withdrawing an unknown claim leaves evidence and repository generations unchanged", () => {
  const { store, noteKey, binding, runId } = fixture(home);
  const claim = { id: `${runId}-known`, clientCriterionId: "known", criterion: "The result works",
    proofClass: "focused_execution" as const, repositoryScope: "all" as const, sourceRoot: home, links: [] };
  store.stageWorkflowEvidence(noteKey, [], 2, null, [claim]);
  const before = store.listWorkflowEvidence(noteKey);
  const roots = [home, join(home, "sibling-checkout")];
  const generations = roots.map(root => store.workflowEvidenceGeneration(noteKey, root));
  assert.deepEqual(store.stageWorkflowEvidence(noteKey, [], 3, null, [], ["typo"]), before);
  assert.deepEqual(roots.map(root => store.workflowEvidenceGeneration(noteKey, root)), generations);
  assert.deepEqual(openDb().prepare("SELECT * FROM workflow_evidence_coverage_retirements WHERE note_key = ?").all(noteKey), []);

  const parent = store.createInitialSubmission(
    { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 4 },
    { id: `${runId}-parent`, triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 4 });
  openDb().prepare("DELETE FROM workflow_evidence_coverage_staging WHERE note_key = ?").run(noteKey);
  store.stageWorkflowEvidence(noteKey, [], 5, null, [], ["known"]);
  const child = store.createRepairSubmission({ id: `${runId}-child`, runId, round: 2,
    triggerSource: "manual", triggerKey: `${runId}-child`, context: {}, evidence: {}, now: 6 });
  assert.deepEqual([...store.retiredSubmissionCoverageIds(parent.submission.id, child.submission.id)], ["known"],
    "a frozen-only claim still exists and must be retired");
});

for (const scope of ["repo-01", "all"] as const) for (const operation of ["binding", "supersedes", "withdraw"] as const) {
  test(`${scope} claim retirement via ${operation} advances only the affected repository generations`, () => {
    const { store, noteKey, runId } = fixture(home);
    const siblingRoot = join(home, "sibling-checkout");
    const old = { id: `${runId}-old`, clientCriterionId: "old", criterion: "Original result", criterionId: "canonical-a",
      proofClass: "focused_execution" as const, repositoryScope: scope, sourceRoot: home, links: [] };
    const sibling = { ...old, id: `${runId}-sibling`, clientCriterionId: "sibling", criterionId: "canonical-b",
      repositoryScope: "repo-02" as const, sourceRoot: siblingRoot };
    store.stageWorkflowEvidence(noteKey, [], 2, null, [old, sibling]);
    const before = store.workflowEvidenceGeneration(noteKey, home);
    const siblingBefore = store.workflowEvidenceGeneration(noteKey, siblingRoot);
    const replacement = { ...old, id: `${runId}-new`, clientCriterionId: "new",
      ...(operation === "supersedes" ? { criterionId: undefined, supersedes: ["old"] } : {}) };
    const updated = store.stageWorkflowEvidence(noteKey, [], 3, null,
      operation === "withdraw" ? [] : [replacement], operation === "withdraw" ? ["old"] : []);
    assert.ok(updated.generation > before);
    assert.equal(store.workflowEvidenceGeneration(noteKey, home), updated.generation);
    assert.equal(store.workflowEvidenceGeneration(noteKey, siblingRoot), scope === "all" ? updated.generation : siblingBefore,
      "scoped retirement must not make a sibling run eligible for an unchanged-evidence retry");
    assert.equal(store.stageWorkflowEvidence(noteKey, [], 4, null,
      operation === "withdraw" ? [] : [replacement], operation === "withdraw" ? ["old"] : []).generation, updated.generation,
    "replaying the mutation does not advance any generation");
  });
}

for (const operation of ["binding", "supersedes", "withdraw"] as const) {
  test(`retired claims stay out of later Persona rounds after ${operation}`, async () => {
    const { store, noteKey, binding, runId } = fixture(home);
    const old = { id: `${runId}-old`, clientCriterionId: "old", criterion: "Old description",
      criterionId: "canonical-1", proofClass: "focused_execution" as const,
      repositoryScope: "all" as const, sourceRoot: home, links: [] };
    store.stageWorkflowEvidence(noteKey, [], 2, null, [old]);
    const parent = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 3 },
      { id: `${runId}-parent`, triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 3 });
    const replacement = { ...old, id: `${runId}-new`, clientCriterionId: "old-v2", criterion: "New description",
      ...(operation === "supersedes" ? { criterionId: undefined, supersedes: ["old"] } : {}) };
    const staged = store.stageWorkflowEvidence(noteKey, [], 4, null,
      operation === "withdraw" ? [] : [replacement], operation === "withdraw" ? ["old"] : []);
    assert.deepEqual(staged.coverage?.map(c => c.clientCriterionId), operation === "withdraw" ? [] : ["old-v2"]);
    store.setSubmissionState(parent.submission.id, "waiting_for_evidence_readiness", 5);
    store.setRunState(runId, "waiting_for_evidence_readiness", "evidence_readiness", {}, 5);
    const child = store.reserveEvidenceReadinessRefinement({ id: `${runId}-child`, runId,
      waitingSubmissionId: parent.submission.id, triggerKey: `${runId}-retry`, manualRetry: true, now: 6 });
    assert.equal(child.ok, true);
    if (!child.ok) return;
    if (operation === "withdraw") {
      assert.equal(store.stageWorkflowEvidence(noteKey, [], 7, null, [], ["old"]).generation, staged.generation,
        "repeated withdrawal is idempotent");
      store.stageWorkflowEvidence(noteKey, [], 8, null, [{ ...old, id: `${runId}-restaged` }]);
      store.stageWorkflowEvidence(noteKey, [], 9, null, [], ["old"]);
      // Later re-registration and withdrawal cannot erase the earlier snapshot's retirement.
    }
    await inheritSubmissionEvidence(store, child.submission, 7);
    assert.deepEqual(store.listSubmissionCoverage(child.submission.id).map(c => c.clientCriterionId),
      operation === "withdraw" ? [] : ["old-v2"]);
    assert.equal(store.listSubmissionCoverage(parent.submission.id)[0]?.clientCriterionId, "old", "history is immutable");
    // Repeat inheritance after restarting the store: retirement is durable, not an in-memory filter.
    await inheritSubmissionEvidence(new WorkflowStore(), child.submission, 8);
    assert.equal(store.listSubmissionCoverage(child.submission.id).some(c => c.clientCriterionId === "old"), false);
    const nextRound = store.createRepairSubmission({ id: `${runId}-next-round`, runId, round: 2,
      triggerSource: "manual", triggerKey: `${runId}-persona-repair`, context: {}, evidence: {}, now: 10 });
    await inheritSubmissionEvidence(store, nextRound.submission, 10);
    assert.deepEqual(store.listSubmissionCoverage(nextRound.submission.id).map(c => c.clientCriterionId),
      operation === "withdraw" ? [] : ["old-v2"], "a later Persona round cannot revive the retired claim");
  });
}

for (const failedCapture of [false, true]) test(`an id-bound replacement retires a semantic claim ${failedCapture ? "after image_changed" : "without supersedes"}`, async () => {
  const checkout = realpathSync(tempDir("mission-semantic-replacement-"));
  try {
    writeFileSync(join(checkout, "proof.log"), "focused checks passed");
    const { store, noteKey, binding, runId } = fixture(checkout);
    const canonicalCriteria = [{ id: "canonical-1", text: "The result is correct", material: true, suggestedProofClass: null }];
    const old = { id: `${runId}-old`, clientCriterionId: "old", criterion: "Focused proof of the result",
      proofClass: "focused_execution" as const, repositoryScope: "all" as const, sourceRoot: checkout,
      links: [{ clientItemId: "proof", role: "execution" as const }] };
    store.stageWorkflowEvidence(noteKey, [logWrite({ id: `${runId}-proof`, clientItemId: "proof", root: checkout,
      locator: "proof.log", caption: "Focused checks", body: "focused checks passed" })], 2, null, [old]);
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 3 },
      { id: `${runId}-first`, triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 3 });
    await captureSubmissionTextArtifacts(store, first.submission.id, 3);
    const context = WorkflowContextSnapshotSchema.parse({
      primaryGoal: { rawPrompt: "Prove the result", refined: null, sourceNoteKey: noteKey },
      humanDecisions: [], constraints: [], acceptanceCriteria: [], priorPersonaFeedback: [], canonicalCriteria,
      criterionMappings: [{ criterionId: "canonical-1", matchedClientCriterionIds: ["old"] }],
      session: { agent: "codex", name: "work", cwd: checkout, branch: "feature" },
      evidence: { headSha: "abc", diffFingerprint: "diff", diff: "patch", diffTruncated: false,
        workingTreeDirty: false, workingTreeStatus: [], workingTreeStatusTruncated: false,
        transcript: [], transcriptAnchor: 1, transcriptTruncated: false, standards: [], standardsTruncated: false },
      compaction: { status: "fallback", runner: null, model: null, error: null },
    });
    store.updateSubmissionCapture(first.submission.id, { context: workflowJson(context), evidence: {},
      fingerprint: "first", repositoryFingerprint: "tree-1", status: "running" }, 3);
    if (failedCapture) {
      writeFileSync(join(checkout, "image.png"), PNG);
      store.stageWorkflowEvidence(noteKey, [imageWrite({ id: `${runId}-image`, clientItemId: "image", root: checkout,
        locator: "image.png", caption: "Rendered result", bytes: PNG })], 4);
      const failed = store.createRepairSubmission({ id: `${runId}-failed`, runId, round: 2,
        triggerSource: "manual", triggerKey: `${runId}-image-repair`, context: {}, evidence: {}, now: 5 });
      const changed = Buffer.concat([PNG, Buffer.from("changed")]);
      writeFileSync(join(checkout, "image.png"), changed);
      await assert.rejects(captureSubmissionImages(store, failed.submission.id, 5),
        (error: unknown) => error instanceof WorkflowImageEvidenceError && error.code === "image_changed");
      store.failEvidencePreparation({ submissionId: failed.submission.id, kind: "capture", automatic: false,
        detail: { code: "image_changed", error: "Evidence image changed after it was staged" }, now: 6 });
      store.stageWorkflowEvidence(noteKey, [imageWrite({ id: `${runId}-image-v2`, clientItemId: "image-v2", root: checkout,
        locator: "image.png", caption: "Rendered result retaken", bytes: changed })], 7);
    }
    const replacement = { ...old, id: `${runId}-replacement`, clientCriterionId: "old-v2", criterionId: "canonical-1" };
    store.stageWorkflowEvidence(noteKey, [], 8, null, [replacement]);
    const repairRound = failedCapture ? 3 : 2;
    for (const round of [repairRound, repairRound + 1]) {
      const child = store.createRepairSubmission({ id: `${runId}-round-${round}`, runId, round,
        triggerSource: "manual", triggerKey: `${runId}-round-${round}`, context: {}, evidence: {}, now: 10 + round });
      await captureSubmissionImages(store, child.submission.id, 10 + round);
      await inheritSubmissionEvidence(new WorkflowStore(), child.submission, 10 + round);
      store.freezeDeferredSubmissionCoverage({ submissionId: child.submission.id, now: 10 + round });
      const coverage = store.listSubmissionCoverage(child.submission.id);
      assert.deepEqual(coverage.map(claim => claim.clientCriterionId), ["old-v2"], `round ${round} excludes the retired semantic claim`);
      const readiness = evaluateWorkflowEvidenceReadiness({ canonicalCriteria,
        criterionMappings: reconcileWorkflowCriterionMappings(canonicalCriteria, coverage), coverage,
        evidence: store.submissionFrozenEvidenceIdentities(child.submission.id) });
      assert.equal(readiness.status, "ready");
      assert.deepEqual(readiness.warningCodes, []);
    }
    assert.deepEqual(store.listSubmissionCoverage(first.submission.id).map(claim => claim.clientCriterionId), ["old"],
      "replacement preserves the immutable source snapshot");
  } finally { rmSync(checkout, { recursive: true, force: true }); }
});

for (const explicit of [false, true]) test(`a claim covering two criteria is ${explicit ? "fully retired by explicit supersedes" : "preserved when only one criterion is replaced"}`, async () => {
  const checkout = realpathSync(tempDir("mission-shared-claim-"));
  try {
    writeFileSync(join(checkout, "proof.log"), "both criteria passed");
    const { store, noteKey, binding, runId } = fixture(checkout);
    const canonicalCriteria = [
      { id: "canonical-a", text: "The owner accepts the change", material: true, suggestedProofClass: null },
      { id: "canonical-b", text: "Tests are required", material: true, suggestedProofClass: null },
    ];
    const old = { id: `${runId}-old`, clientCriterionId: "shared", criterion: "Tested owner acceptance",
      proofClass: "focused_execution" as const, repositoryScope: "all" as const, sourceRoot: checkout,
      links: [{ clientItemId: "proof", role: "execution" as const }] };
    store.stageWorkflowEvidence(noteKey, [logWrite({ id: `${runId}-proof`, clientItemId: "proof", root: checkout,
      locator: "proof.log", caption: "Both criteria", body: "both criteria passed" })], 2, null, [old]);
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 3 },
      { id: `${runId}-first`, triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 3 });
    await captureSubmissionTextArtifacts(store, first.submission.id, 3);
    const criterionMappings = canonicalCriteria.map(criterion => ({ criterionId: criterion.id, matchedClientCriterionIds: ["shared"] }));
    const context = WorkflowContextSnapshotSchema.parse({
      primaryGoal: { rawPrompt: "Prove both criteria", refined: null, sourceNoteKey: noteKey },
      humanDecisions: [], constraints: [], acceptanceCriteria: [], priorPersonaFeedback: [], canonicalCriteria, criterionMappings,
      session: { agent: "codex", name: "work", cwd: checkout, branch: "feature" },
      evidence: { headSha: "abc", diffFingerprint: "diff", diff: "patch", diffTruncated: false,
        workingTreeDirty: false, workingTreeStatus: [], workingTreeStatusTruncated: false,
        transcript: [], transcriptAnchor: 1, transcriptTruncated: false, standards: [], standardsTruncated: false },
      compaction: { status: "fallback", runner: null, model: null, error: null },
    });
    store.updateSubmissionCapture(first.submission.id, { context: workflowJson(context), evidence: {},
      fingerprint: "first", repositoryFingerprint: "tree-1", status: "running" }, 3);
    assert.equal(evaluateWorkflowEvidenceReadiness({ canonicalCriteria, criterionMappings,
      coverage: store.listSubmissionCoverage(first.submission.id),
      evidence: store.submissionFrozenEvidenceIdentities(first.submission.id) }).status, "ready");
    store.stageWorkflowEvidence(noteKey, [], 4, null, [{ ...old, id: `${runId}-replacement`,
      clientCriterionId: "replacement-a", criterionId: "canonical-a", ...(explicit ? { supersedes: ["shared"] } : {}) }]);
    for (const round of [2, 3]) {
      const child = store.createRepairSubmission({ id: `${runId}-round-${round}`, runId, round,
        triggerSource: "manual", triggerKey: `${runId}-round-${round}`, context: {}, evidence: {}, now: 5 + round });
      await inheritSubmissionEvidence(new WorkflowStore(), child.submission, 5 + round);
      store.freezeDeferredSubmissionCoverage({ submissionId: child.submission.id, now: 5 + round });
      const coverage = store.listSubmissionCoverage(child.submission.id);
      assert.deepEqual(coverage.map(claim => claim.clientCriterionId).sort(), explicit ? ["replacement-a"] : ["replacement-a", "shared"],
        "implicit replacement preserves the other criterion's claim; explicit supersedes retires the whole claim");
      const readiness = evaluateWorkflowEvidenceReadiness({ canonicalCriteria,
        criterionMappings: reconcileWorkflowCriterionMappings(canonicalCriteria, coverage, { proposedMappings: criterionMappings }),
        coverage, evidence: store.submissionFrozenEvidenceIdentities(child.submission.id) });
      assert.equal(readiness.criteria[0]?.matchedClientCriterionId, "replacement-a");
      assert.deepEqual(readiness.criteria[0]?.gaps, []);
      assert.equal(readiness.criteria[1]?.matchedClientCriterionId, explicit ? null : "shared");
      assert.deepEqual(readiness.criteria[1]?.gaps, explicit ? ["missing_coverage"] : []);
      assert.equal(readiness.status, explicit ? "gaps" : "ready");
      assert.deepEqual(readiness.warningCodes, []);
    }
    assert.deepEqual(store.listSubmissionCoverage(first.submission.id).map(claim => claim.clientCriterionId), ["shared"]);
  } finally { rmSync(checkout, { recursive: true, force: true }); }
});

test("a pinned claim whose text matches a second criterion covers only its id before and after carry-forward", async () => {
  const checkout = realpathSync(tempDir("mission-pinned-carry-"));
  try {
    writeFileSync(join(checkout, "proof.log"), "focused checks passed");
    const { store, noteKey, binding, runId } = fixture(checkout);
    const canonicalCriteria = [
      { id: "canonical-a", text: "The owner accepts the change", material: true, suggestedProofClass: null },
      { id: "canonical-b", text: "Tests are required", material: true, suggestedProofClass: null },
    ];
    store.stageWorkflowEvidence(noteKey, [logWrite({ id: `${runId}-proof`, clientItemId: "proof", root: checkout,
      locator: "proof.log", caption: "Focused checks", body: "focused checks passed" })], 2, null,
    [{ id: `${runId}-claim`, clientCriterionId: "pinned", criterionId: "canonical-a", criterion: "Tests are required",
      proofClass: "focused_execution", repositoryScope: "all", sourceRoot: checkout,
      links: [{ clientItemId: "proof", role: "execution" }] }]);
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 3 },
      { id: `${runId}-first`, triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 3 });
    await captureSubmissionTextArtifacts(store, first.submission.id, 3);
    store.updateSubmissionCapture(first.submission.id, { context: {}, evidence: {}, fingerprint: "first",
      repositoryFingerprint: "tree-1", status: "running" }, 3);
    const child = store.createRepairSubmission({ id: `${runId}-child`, runId, round: 2,
      triggerSource: "manual", triggerKey: `${runId}-round-2`, context: {}, evidence: {}, now: 4 });
    await inheritSubmissionEvidence(store, child.submission, 4);
    assert.equal(store.listSubmissionCoverage(child.submission.id)[0]?.inheritedFromSubmissionId, first.submission.id);
    for (const submission of [first.submission, child.submission]) {
      const coverage = store.listSubmissionCoverage(submission.id);
      // Even a persisted semantic proposal for B cannot override the citation to A.
      const legacyMappings = canonicalCriteria.map(criterion => ({ criterionId: criterion.id, matchedClientCriterionIds: ["pinned"] }));
      const reconciled = reconcileWorkflowCriterionMappings(canonicalCriteria, coverage, { proposedMappings: legacyMappings });
      assert.deepEqual(reconciled.map(mapping => mapping.matchedClientCriterionIds), [["pinned"], []]);
      for (const criterionMappings of [reconciled, legacyMappings]) {
        const readiness = evaluateWorkflowEvidenceReadiness({ canonicalCriteria, criterionMappings, coverage,
          evidence: store.submissionFrozenEvidenceIdentities(submission.id) });
        assert.equal(readiness.criteria[0]?.matchedClientCriterionId, "pinned");
        assert.deepEqual(readiness.criteria[0]?.gaps, []);
        assert.equal(readiness.criteria[0]?.links.length, 1);
        assert.equal(readiness.criteria[1]?.matchedClientCriterionId, null);
        assert.deepEqual(readiness.criteria[1]?.gaps, ["missing_coverage"]);
        assert.deepEqual(readiness.criteria[1]?.links, []);
      }
    }
  } finally { rmSync(checkout, { recursive: true, force: true }); }
});

test("an image_changed capture failure does not sever previous coverage on resubmit", async () => {
  const checkout = realpathSync(tempDir("mission-image-carry-"));
  try {
    writeFileSync(join(checkout, "proof.log"), "all criteria passed");
    writeFileSync(join(checkout, "image.png"), PNG);
    const { store, noteKey, binding, runId } = fixture(checkout);
    store.stageWorkflowEvidence(noteKey, [logWrite({ id: `${runId}-proof`, clientItemId: "proof", root: checkout,
      locator: "proof.log", caption: "Focused checks", body: "all criteria passed" })], 2, null,
      [1, 2, 3].map(n => ({ id: `${runId}-claim-${n}`, clientCriterionId: `claim-${n}`, criterion: `Criterion ${n}`,
        proofClass: "focused_execution", repositoryScope: "all", sourceRoot: checkout,
        links: [{ clientItemId: "proof", role: "execution" }] })));
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 3 },
      { id: `${runId}-first`, triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 3 });
    await captureSubmissionTextArtifacts(store, first.submission.id, 3);
    store.updateSubmissionCapture(first.submission.id, { context: {}, evidence: {}, fingerprint: "first", repositoryFingerprint: "tree-1", status: "running" }, 3);
    store.stageWorkflowEvidence(noteKey, [imageWrite({ id: `${runId}-image`, clientItemId: "image", root: checkout,
      locator: "image.png", caption: "Rendered result", bytes: PNG })], 4);
    const failed = store.createRepairSubmission({ id: `${runId}-failed`, runId, round: 2,
      triggerSource: "manual", triggerKey: `${runId}-round-2`, context: {}, evidence: {}, now: 5 });
    const changed = Buffer.concat([PNG, Buffer.from("changed")]);
    writeFileSync(join(checkout, "image.png"), changed);
    await assert.rejects(captureSubmissionImages(store, failed.submission.id, 5),
      (error: unknown) => error instanceof WorkflowImageEvidenceError && error.code === "image_changed");
    store.failEvidencePreparation({ submissionId: failed.submission.id, kind: "capture", automatic: false,
      detail: { code: "image_changed", error: "Evidence image changed after it was staged" }, now: 6 });
    store.stageWorkflowEvidence(noteKey, [imageWrite({ id: `${runId}-image-v2`, clientItemId: "image-v2", root: checkout,
      locator: "image.png", caption: "Rendered result retaken", bytes: changed })], 7);
    const child = store.createRepairSubmission({ id: `${runId}-retry`, runId, round: 3,
      triggerSource: "manual", triggerKey: `${runId}-round-3`, context: {}, evidence: {}, now: 8 });
    await captureSubmissionImages(store, child.submission.id, 8);
    await inheritSubmissionEvidence(store, child.submission, 8);
    const coverage = store.listSubmissionCoverage(child.submission.id);
    assert.equal(coverage.length, 3, "capture failed before it could inherit round one's claims");
    const canonicalCriteria = [1, 2, 3].map(n => ({ id: `c${n}`, text: `Criterion ${n}`, material: true, suggestedProofClass: null }));
    const readiness = evaluateWorkflowEvidenceReadiness({ canonicalCriteria,
      criterionMappings: reconcileWorkflowCriterionMappings(canonicalCriteria, coverage), coverage,
      evidence: store.submissionFrozenEvidenceIdentities(child.submission.id) });
    assert.equal(readiness.status, "ready");
  } finally { rmSync(checkout, { recursive: true, force: true }); }
});

for (const total of [393_215, 393_216, 393_217]) {
  test(`re-staging reserved text at ${total} bytes respects the aggregate limit without advancing generation`, () => {
    const checkout = realpathSync(tempDir("mission-restage-boundary-"));
    const { store, noteKey, binding, runId } = fixture(checkout);
    const log = (name: string, bytes: number) => logWrite({
      id: `${runId}-${name}`, clientItemId: name, root: checkout, locator: `${name}.log`,
      caption: name, body: "x".repeat(bytes),
    });
    // Reserve one item, then fill the mutable tray independently. Only the
    // byte-identical re-registration brings the two sets together.
    const proof = log("reserved", total - 360 * 1024);
    store.stageWorkflowEvidence(noteKey, [proof], 2, "intent:1:1");
    const { submission } = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 3 },
      { id: `${runId}-original`, triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 3 },
    );
    const reserved = store.listReservedWorkflowEvidence(submission.id);
    assert.deepEqual(reserved.map(item => item.id), [proof.id]);
    const before = store.stageWorkflowEvidence(noteKey,
      Array.from({ length: 6 }, (_, i) => log(`fresh-${i}`, 60 * 1024)), 4, "intent:1:2");
    const restage = () => store.stageWorkflowEvidence(noteKey, [proof], 5, "intent:1:2");
    if (total <= 393_216) {
      const after = restage();
      assert.equal(after.generation, before.generation);
      assert.equal(after.artifacts.reduce((sum, item) => sum + item.bytes, 0), total);
      assert.equal(after.artifacts.find(item => item.id === proof.id)?.episodeKey, "intent:1:2");
    } else {
      const registered = store.listWorkflowEvidence(noteKey, "registered");
      assert.throws(restage, (error: unknown) =>
        error instanceof WorkflowImageEvidenceError && error.code === "artifact_aggregate");
      assert.deepEqual(store.listWorkflowEvidence(noteKey), before);
      assert.deepEqual(store.listWorkflowEvidence(noteKey, "registered"), registered);
    }
    assert.deepEqual(store.listReservedWorkflowEvidence(submission.id), reserved);
  });
}

test("text withdrawal preserves retained sibling links and active reservations", () => {
  const checkout = realpathSync(tempDir("mission-withdraw-text-"));
  const { store, noteKey, binding, runId } = fixture(checkout);
  const proof = logWrite({ id: `${runId}-proof`, clientItemId: "proof", root: checkout,
    locator: "proof.log", caption: "Shared proof", body: "passed" });
  const shared = { id: `${runId}-claim`, clientCriterionId: "check", criterion: "Checks pass",
    proofClass: "focused_execution" as const, repositoryScope: "all" as const,
    sourceRoot: checkout, links: [{ clientItemId: "proof", role: "execution" as const }] };
  store.stageWorkflowEvidence(noteKey, [proof], 2, null, [shared]);
  const narrower = { ...shared, repositoryScope: "repo-01" as const, links: [] };
  assert.throws(() => store.stageWorkflowEvidence(noteKey, [], 3, null, [narrower], [], undefined, ["proof"]),
    /Update or withdraw claim check/);
  assert.equal(store.listWorkflowEvidence(noteKey).coverage?.[0]?.repositoryScope, "all");
  const { submission } = store.createInitialSubmission(
    { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 4 },
    { id: `${runId}-original`, triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 4 },
  );
  const reserved = store.listReservedWorkflowEvidence(submission.id);
  assert.equal(reserved.length, 1);
  assert.equal(store.stageWorkflowEvidence(noteKey, [proof], 5).artifacts.length, 1);
  const tray = store.stageWorkflowEvidence(noteKey, [], 6, null, [], [], undefined, ["proof"]);
  assert.deepEqual(tray.artifacts, []);
  assert.deepEqual(store.listReservedWorkflowEvidence(submission.id), reserved);
  assert.equal(store.listSubmissionCoverage(submission.id)[0]?.links[0]?.clientItemId, "proof");
});

test("registered evidence survives reservation once per item and stays conversation-owned", () => {
  const checkout = realpathSync(tempDir("mission-registered-reserved-"));
  try {
    const { store, noteKey, binding, runId } = fixture(checkout);
    store.stageWorkflowEvidence(noteKey, [
      imageWrite({ id: "registered-image", clientItemId: "screen", root: checkout,
        locator: "screen.png", caption: "Rendered proof", bytes: PNG }),
      logWrite({ id: "registered-log", clientItemId: "check", root: checkout,
        locator: "check.log", caption: "Execution proof", body: "passed" }),
    ], 2, "intent:1:1");
    const before = store.listWorkflowEvidence(noteKey);
    const first = store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: "registered-root", now: 3 },
      { id: "registered-first", triggerSource: "manual", triggerKey: "registered-root", context: {}, evidence: {}, now: 3 },
    );
    // A second submission reservation of these rows must not multiply their registered count.
    const second = store.createRepairSubmission({
      id: "registered-second", runId, round: 2, triggerSource: "manual",
      triggerKey: "registered-next", evidenceGroupKey: "registered-root",
      context: {}, evidence: {}, now: 4,
    });
    assert.equal(store.listReservedWorkflowEvidence(second.submission.id).length, 2);
    const registered = store.listWorkflowEvidence(noteKey, "registered");
    assert.deepEqual(registered.images.map(item => [item.id, item.episodeKey]),
      before.images.map(item => [item.id, item.episodeKey]));
    assert.deepEqual(registered.artifacts.map(item => [item.id, item.episodeKey]),
      before.artifacts.map(item => [item.id, item.episodeKey]));
    assert.deepEqual(store.listWorkflowEvidence(noteKey).images, []);
    assert.deepEqual(store.listWorkflowEvidence(noteKey).artifacts, []);
    assert.deepEqual(store.listWorkflowEvidence("unrelated-conversation", "registered").images, []);
    // An orphaned or foreign reservation cannot credit this conversation's completion.
    openDb().prepare("UPDATE workflow_bindings SET note_key = ? WHERE id = ?")
      .run("foreign-conversation", binding.id);
    assert.deepEqual(store.listWorkflowEvidence(noteKey, "registered").images, []);
    assert.deepEqual(store.listWorkflowEvidence(noteKey, "registered").artifacts, []);
    assert.equal(store.listReservedWorkflowEvidence(first.submission.id).length, 2,
      "projection never changes the captured reservation");
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

function reserveAction(store: InstanceType<typeof WorkflowStore>, reviewId: string, kind: "pull_request" | "session_turn") {
  const attemptId = `${reviewId}-attempt`;
  const actionId = `${reviewId}-action`;
  store.insertAttempt({ id: attemptId, submissionId: reviewId, nodeId: "publish", attempt: 1,
    state: "waiting", persona: null, inputFingerprint: "review", now: 4, sessionAction: {
      sourceSessionActionId: "publish", sourceRevision: 1, name: "Pull Request", description: "",
      promptMarkdown: "Publish the pull request", requiredSkillId: null, completion: { kind },
    } });
  const reserved = store.reserveSessionActionContinuation({ attemptId, submissionId: actionId, triggerKey: actionId, now: 5 });
  assert.ok(reserved.ok);
  return { action: reserved.submission, attemptId };
}

async function verifyPublicationRepair(actionCount: number) {
  const checkout = realpathSync(tempDir("mission-carry-publication-"));
  const { store, noteKey, binding, runId } = fixture(checkout);
  const canonicalCriteria = ["stable", "stale", "repaired"].map(id => ({
    id, text: `Proof for ${id}`, material: true, suggestedProofClass: null,
  }));
  function stage(id: string, criterionId: string, now: number) {
    const locator = `${id}.log`;
    const body = `passed ${id}\n`;
    writeFileSync(join(checkout, locator), body);
    store.stageWorkflowEvidence(noteKey, [
      logWrite({ id: `${runId}-${id}`, clientItemId: id, root: checkout, locator, caption: id, body }),
    ], now, null, [{
      id: `${runId}-claim-${id}`, clientCriterionId: `claim-${id}`, criterionId,
      criterion: `Proof for ${criterionId}`, proofClass: "focused_execution",
      repositoryScope: "all", sourceRoot: checkout, links: [{ clientItemId: id, role: "execution" }],
    }]);
  }

  for (const { id } of canonicalCriteria) stage(`pub-${id}`, id, 2);
  const { submission: review } = store.createInitialSubmission(
    { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: runId, now: 3 },
    { id: `${runId}-review`, triggerSource: "manual", triggerKey: runId, context: {}, evidence: {}, now: 3 },
  );
  await captureSubmissionTextArtifacts(store, review.id, 3);
  store.updateSubmissionCapture(review.id, { context: {}, evidence: {}, fingerprint: "review",
    repositoryFingerprint: "review-tree", status: "running" }, 3);
  let parent = review;
  for (let segment = 1; segment <= actionCount; segment++) {
    const { action, attemptId } = reserveAction(store, parent.id, "pull_request");
    assert.equal(action.round, review.round);
    assert.equal(action.segment, segment);
    assert.equal(action.parentSubmissionId, parent.id);
    assert.equal(await inheritSubmissionEvidence(store, action, 5), 0);
    assert.deepEqual(store.listSubmissionCoverage(action.id), []);
    assert.deepEqual(store.listSubmissionTextArtifacts(action.id), []);
    store.updateSubmissionCapture(action.id, { context: {}, evidence: {}, fingerprint: "publication",
      repositoryFingerprint: "review-tree", status: "running" }, 5);
    assert.ok(store.completeSessionActionContinuation({ attemptId, submissionId: action.id, receipts: [], now: 5 }));
    store.setSubmissionState(action.id, "completed", 6);
    parent = action;
  }

  writeFileSync(join(checkout, "pub-stale.log"), "changed after publication\n");
  stage("pub-fresh", "repaired", 7);
  const { submission: repair } = store.createRepairSubmission({ id: `${runId}-repair`, runId, round: 2,
    triggerSource: "manual", triggerKey: `${runId}-repair`, context: {}, evidence: {}, now: 8 });
  await captureSubmissionTextArtifacts(store, repair.id, 8);
  await inheritSubmissionEvidence(store, repair, 8);
  store.updateSubmissionCapture(repair.id, { context: {}, evidence: {}, fingerprint: "repair",
    repositoryFingerprint: "repair-tree", status: "running" }, 8);

  const artifacts = store.listSubmissionTextArtifacts(repair.id);
  assert.equal(artifacts.find(item => item.displayName === "pub-stable.log")?.inheritedFrom?.submissionId, review.id);
  assert.ok(!artifacts.some(item => item.displayName === "pub-stale.log"));
  const coverage = store.listSubmissionCoverage(repair.id);
  const readiness = evaluateWorkflowEvidenceReadiness({ canonicalCriteria,
    criterionMappings: reconcileWorkflowCriterionMappings(canonicalCriteria, coverage), coverage,
    evidence: store.submissionFrozenEvidenceIdentities(repair.id) });
  assert.deepEqual(readiness.criteria.map(row => [row.matchedClientCriterionId, row.gaps]), [
    ["claim-pub-stable", []], ["claim-pub-stale", ["missing_execution"]], ["claim-pub-fresh", []],
  ]);
}

test("a changed-checkout repair preflights review evidence behind a completed Pull Request action",
  () => verifyPublicationRepair(1));

test("a changed-checkout repair preflights review evidence behind two consecutive completed Pull Request actions",
  () => verifyPublicationRepair(2));

for (const boundary of ["incomplete PR action", "completed non-PR action", "missing parent",
  "parent in another run", "parent in another round", "self-parent"] as const) {
  test(`repair inheritance stops at the publication boundary for ${boundary}`, async () => {
    const checkout = realpathSync(tempDir("mission-carry-boundary-"));
    const { store, binding, noteKey, runId } = fixture(checkout);
    const reviewId = `${runId}-review`;
    const proof = `${reviewId}.log`;
    const body = "review passed\n";
    writeFileSync(join(checkout, proof), body);
    store.stageWorkflowEvidence(noteKey, [logWrite({ id: proof, clientItemId: proof,
      root: checkout, locator: proof, caption: "Review proof", body })], 2);
    store.createInitialSubmission(
      { id: runId, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: reviewId, now: 3 },
      { id: reviewId, triggerSource: "manual", triggerKey: reviewId, context: {}, evidence: {}, now: 3 },
    );
    await captureSubmissionTextArtifacts(store, reviewId, 3);
    assert.equal(store.listSubmissionTextArtifacts(reviewId).length, 1);

    const kind = boundary === "completed non-PR action" ? "session_turn" : "pull_request";
    const { action, attemptId } = reserveAction(store, reviewId, kind);
    if (boundary !== "incomplete PR action") {
      assert.ok(store.completeSessionActionContinuation({ attemptId, submissionId: action.id, receipts: [], now: 6 }));
      store.setSubmissionState(action.id, "completed", 6);
    }
    const { submission: repair } = store.createRepairSubmission({ id: `${runId}-repair`, runId, round: 2,
      triggerSource: "manual", triggerKey: `${runId}-repair`, context: {}, evidence: {}, now: 7 });

    // Malformed historical edges cannot be created through continuation reservation.
    let invalidParent: string | undefined;
    if (boundary === "parent in another run") {
      const other = fixture(checkout, store);
      const foreignId = `${other.runId}-review`;
      store.createInitialSubmission(
        { id: other.runId, binding: other.binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: foreignId, now: 3 },
        { id: foreignId, triggerSource: "manual", triggerKey: foreignId, context: {}, evidence: {}, now: 3 },
      );
      invalidParent = foreignId;
    }
    if (boundary === "missing parent") invalidParent = "absent-submission";
    if (boundary === "parent in another round") invalidParent = repair.id;
    if (boundary === "self-parent") invalidParent = action.id;
    if (invalidParent) {
      openDb().prepare("UPDATE workflow_submissions SET parent_submission_id = ? WHERE id = ?").run(invalidParent, action.id);
      assert.equal(store.evidenceInheritanceSource(repair), null);
    } else {
      assert.equal(store.evidenceInheritanceSource(repair)?.source.id, action.id);
    }
    assert.equal(await inheritSubmissionEvidence(store, repair, 8), 0);
    assert.deepEqual(store.listSubmissionTextArtifacts(repair.id), []);
  });
}
