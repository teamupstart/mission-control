import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-workflow-store-");
process.env.HARNESS_HOME = join(home, "state");

const { closeDb, openDb } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { WorkflowStore, clearWorkflowTables } = await import("../src/server/workflows/store.ts");
const { registerWorkflowMutationObserver } = await import("../src/server/workflows/mutations.ts");
const { WORKFLOW_JUDGE_REPAIR_LIMITS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { normalizePersonaName, normalizeWorkflowName } = await import("../src/shared/workflow.ts");

const db = openDb();
const store = new WorkflowStore(db);
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(() => clearWorkflowTables(db));

const draft = {
  nodes: [
    { id: "session", kind: "session" as const, position: { x: 0, y: 0 } },
    { id: "judge", kind: "persona" as const, personaId: "p1", position: { x: 220, y: 0 } },
    { id: "end", kind: "end" as const, outcome: "Approved", position: { x: 440, y: 0 } },
  ],
  edges: [
    { id: "start", source: "session", sourcePort: "submitted" as const, target: "judge", targetPort: "activate" as const },
    { id: "pass", source: "judge", sourcePort: "pass" as const, target: "end", targetPort: "terminal" as const },
    { id: "fail", source: "judge", sourcePort: "fail" as const, target: "session", targetPort: "return_for_changes" as const },
  ],
};

function seed(guidance = "# Exact\r\n\r\nKeep this.  \r\n") {
  store.insertPersona({ id: "p1", name: "Judge", normalizedName: normalizePersonaName("Judge"), description: "Quality", guidanceMarkdown: guidance, runner: null, model: null, createdAt: 1, updatedAt: 1 });
  return store.insertWorkflow({ id: "w1", name: "Review", normalizedName: normalizeWorkflowName("Review"), description: "", draft, completionPolicy: { kind: "none" }, resumptionPolicy: "manual", bindingDefaults: { triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5 }, createdAt: 2, updatedAt: 2 });
}

test("store mutation observers read uncommitted state, register once, and detach without changing writes", () => {
  const notices: { kind: string; revision: number | undefined; now: number }[] = [];
  const observer: import("../src/server/workflows/mutations.ts").WorkflowMutationObserver = {
    observe(connection, view, mutation) {
      assert.equal(connection, db);
      assert.equal(connection.isTransaction, true);
      notices.push({ kind: mutation.kind, revision: view.getWorkflow("w1")?.draftRevision, now: mutation.now });
    },
  };
  const detach = registerWorkflowMutationObserver(observer);
  registerWorkflowMutationObserver(observer);
  try {
    assert.equal(seed().ok, true);
    assert.equal(store.updateWorkflowCas("w1", 1, { description: "Changed" }, 3).ok, true);
    assert.equal(store.updateWorkflowCas("w1", 1, { description: "Stale" }, 4).ok, false);
    assert.deepEqual(notices, [
      { kind: "definition", revision: 1, now: 2 },
      { kind: "definition", revision: 2, now: 3 },
    ]);
    assert.equal(db.isTransaction, false);
  } finally { detach(); }
  assert.equal(store.updateWorkflowCas("w1", 2, { description: "No observer" }, 5).ok, true);
  assert.equal(store.getWorkflow("w1")?.description, "No observer");
  assert.equal(notices.length, 2);
});

test("failed store observers roll back only their own writes and cannot block other observers", () => {
  db.exec("CREATE TEMP TABLE observer_probe (value TEXT)");
  let failures = 0;
  const detachFailed = registerWorkflowMutationObserver({
    observe(connection) {
      connection.prepare("INSERT INTO observer_probe VALUES (?)").run("discarded");
      throw new Error("observer unavailable");
    },
    failed() { failures++; throw new Error("diagnostic unavailable"); },
  });
  const detachHealthy = registerWorkflowMutationObserver({
    observe(connection, view) {
      assert.equal(view.getWorkflow("w1")?.draftRevision, 1);
      connection.prepare("INSERT INTO observer_probe VALUES (?)").run("kept");
    },
  });
  try {
    assert.equal(seed().ok, true);
    assert.equal(store.getWorkflow("w1")?.draftRevision, 1);
    assert.equal(failures, 1);
    assert.deepEqual(db.prepare("SELECT value FROM observer_probe").all().map((row) => row.value), ["kept"]);
    assert.equal(db.isTransaction, false);
  } finally {
    detachFailed(); detachHealthy();
    db.exec("DROP TABLE observer_probe");
  }
});

test("outer workflow rollback removes nested business and observer writes together", () => {
  db.exec("CREATE TEMP TABLE observer_probe (value TEXT)");
  const detach = registerWorkflowMutationObserver({
    observe(connection) { connection.prepare("INSERT INTO observer_probe VALUES (?)").run("nested"); },
  });
  try {
    assert.throws(() => store.transact(() => {
      assert.equal(seed().ok, true);
      assert.equal(db.isTransaction, true);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM observer_probe").get()?.n, 1);
      throw new Error("business rollback");
    }), /business rollback/);
    assert.equal(store.getWorkflow("w1"), null);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM observer_probe").get()?.n, 0);
    assert.equal(db.isTransaction, false);
  } finally { detach(); db.exec("DROP TABLE observer_probe"); }
});

test("an observer that releases its savepoint cannot roll back the owner or block later observers", () => {
  let failures = 0;
  let observed = 0;
  const detachFailed = registerWorkflowMutationObserver({
    observe(connection) {
      connection.exec("RELEASE workflow_observer");
      throw new Error("observer already released its savepoint");
    },
    failed() { failures++; },
  });
  const detachHealthy = registerWorkflowMutationObserver({
    observe(_connection, view) {
      assert.equal(view.getWorkflow("w1")?.draftRevision, 1);
      observed++;
    },
  });
  try {
    assert.equal(seed().ok, true);
    assert.equal(store.getWorkflow("w1")?.draftRevision, 1);
    assert.equal(failures, 1);
    assert.equal(observed, 1);
    assert.equal(db.isTransaction, false);
  } finally { detachFailed(); detachHealthy(); }
});

test("definitions use revision CAS, normalized-name uniqueness, summaries, and soft archive", () => {
  const created = seed();
  assert.equal(created.ok, true);
  assert.equal(store.insertWorkflow({ id: "w2", name: "ＲＥＶＩＥＷ", normalizedName: normalizeWorkflowName("ＲＥＶＩＥＷ"), description: "", draft, completionPolicy: { kind: "none" }, resumptionPolicy: "manual", bindingDefaults: { triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 5 }, createdAt: 2, updatedAt: 2 }).ok, false);
  const updated = store.updateWorkflowCas("w1", 1, { description: "Changed" }, 3);
  assert.equal(updated.ok, true);
  if (!updated.ok) return;
  assert.equal(updated.workflow.draftRevision, 2);
  const stale = store.updateWorkflowCas("w1", 1, { description: "Lost" }, 4);
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.reason, "revision_conflict");
  const summary = store.summary(updated.workflow);
  assert.equal(summary.nodeCount, 3);
  assert.equal(summary.personaCount, 1);
  assert.equal(summary.errorCount, 0);
  assert.equal(store.archiveWorkflowCas("w1", 2, 5).ok, true);
  // By id, not by emptiness: the shipped built-in catalog is merged into both listings, so
  // "the archived row is gone from the active list" is the claim, not "nothing is listed".
  assert.equal(store.listWorkflows().some((workflow) => workflow.id === "w1"), false);
  assert.equal(store.listWorkflows(true).find((workflow) => workflow.id === "w1")?.archivedAt, 5);
});

test("readiness policy defaults off and enforcing drafts now publish immutably", () => {
  const created = seed();
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.equal(created.workflow.evidenceReadinessPolicy, "off");
  const updated = store.updateWorkflowCas("w1", 1, {
    evidenceReadinessPolicy: "criterion_mapped_v1",
  }, 3);
  assert.equal(updated.ok, true);
  if (!updated.ok) return;
  const published = store.publishWorkflow("w1", 2, "v-readiness", 4);
  assert.equal(published.ok, true);
  if (!published.ok) return;
  assert.equal(published.version.evidenceReadinessPolicy, "criterion_mapped_v1");
  assert.equal(store.listWorkflowVersions("w1").length, 1);
});

test("Publish snapshots exact Persona bytes, is idempotent per draft, and never mutates old versions", () => {
  const exact = "# Exact\r\n\r\nKeep this.  \r\n";
  seed(exact);
  const first = store.publishWorkflow("w1", 1, "v1", 10);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.version.version, 1);
  const metadata = store.listWorkflowVersionMetadata("w1")[0]!;
  assert.equal(metadata.version, 1);
  assert.equal("graph" in metadata, false);
  const node = first.version.graph.nodes.find((candidate) => candidate.kind === "persona");
  assert.ok(node?.kind === "persona");
  if (node?.kind !== "persona") return;
  assert.equal(node.persona.guidanceMarkdown, exact);
  assert.equal(node.persona.sourceRevision, 1);
  const repeated = store.publishWorkflow("w1", 1, "ignored", 11);
  assert.equal(repeated.ok, true);
  if (!repeated.ok) return;
  assert.equal(repeated.idempotent, true);
  assert.equal(repeated.version.id, "v1");

  store.updatePersonaCas("p1", 1, { guidanceMarkdown: "# Changed" }, 20);
  store.updateWorkflowCas("w1", 1, { description: "new revision" }, 21);
  const second = store.publishWorkflow("w1", 2, "v2", 22);
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.version.version, 2);
  const old = store.getWorkflowVersion("w1", 1)?.graph.nodes.find((candidate) => candidate.kind === "persona");
  const latest = store.getWorkflowVersion("w1", 2)?.graph.nodes.find((candidate) => candidate.kind === "persona");
  assert.ok(old?.kind === "persona" && latest?.kind === "persona");
  if (old?.kind === "persona" && latest?.kind === "persona") {
    assert.equal(old.persona.guidanceMarkdown, exact);
    assert.equal(latest.persona.guidanceMarkdown, "# Changed");
    assert.equal(latest.persona.sourceRevision, 2);
  }
});

test("a new binding to an older authored version captures the default judge policy with the preview enabled", () => {
  const preview = (enabled: boolean) => applyFeatureFlagIntent({
    kind: "flag", id: WORKFLOW_JUDGE_REPAIR_LIMITS_FLAG_ID, enabled,
  });
  assert.ok(preview(false).ok);
  assert.ok(seed().ok);
  const published = store.publishWorkflow("w1", 1, "legacy-version", 3);
  assert.ok(published.ok);
  assert.equal(published.version.bindingDefaults.judgeRepairPolicy, undefined);

  try {
    assert.ok(preview(true).ok);
    const binding = store.insertBinding({
      id: "new-binding", workflowVersionId: published.version.id, noteKey: "legacy-workflow-note",
      sessionId: "session-1", sessionAgent: "claude", sessionName: "Review",
      sessionCwd: "/repo", sessionRepoRoot: "/repo", ...published.version.bindingDefaults, now: 4,
    });
    assert.deepEqual(store.getBinding(binding.id)?.judgeRepairPolicy, { maxRounds: 7, exhaustion: "skip" });
    assert.equal(store.getWorkflowVersionById(published.version.id)?.bindingDefaults.judgeRepairPolicy, undefined);
  } finally {
    preview(false);
  }
});

// A node's own provider/model choice is frozen BESIDE the Persona snapshot, never inside it,
// and publication has to keep both facts separable forever: the snapshot says what the Persona
// recommended when the version was cut, and the override says what this workflow chose. What is
// at stake below is that a published pair cannot move afterwards - not when the Persona is
// edited, not when the draft is, and not when a newer version is published.
test("Publish freezes a node override beside the Persona snapshot, and later edits cannot move it", () => {
  seed();
  const routed = {
    ...draft,
    nodes: draft.nodes.map((node) => node.kind === "persona"
      ? { ...node, executionOverride: { runner: "codex" as const, model: "gpt-5.6-sol" } }
      : node),
  };
  const withOverride = store.updateWorkflowCas("w1", 1, { draft: routed }, 3);
  assert.equal(withOverride.ok, true);
  if (!withOverride.ok) return;
  // An override-only edit is an ordinary draft edit: it bumps the revision, which is what
  // Publish keys idempotency on. No second fingerprint is needed and none exists.
  assert.equal(withOverride.workflow.draftRevision, 2);

  const first = store.publishWorkflow("w1", 2, "v1", 4);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const node = first.version.graph.nodes.find((candidate) => candidate.kind === "persona");
  assert.ok(node?.kind === "persona");
  if (node?.kind !== "persona") return;
  assert.deepEqual(node.executionOverride, { runner: "codex", model: "gpt-5.6-sol" });
  // The snapshot still reports what the PERSONA recommends, which is nothing. Flattening the
  // override into it would destroy the only record of who decided.
  assert.equal(node.persona.runner, null);
  assert.equal(node.persona.model, null);

  // Republishing the same draft revision changes nothing.
  const repeated = store.publishWorkflow("w1", 2, "ignored", 5);
  assert.equal(repeated.ok, true);
  if (!repeated.ok) return;
  assert.equal(repeated.idempotent, true);
  assert.equal(store.listWorkflowVersions("w1").length, 1);

  // Change ONLY the override, and a distinct version is minted while version 1 stays put.
  store.updatePersonaCas("p1", 1, { runner: "claude", model: "claude-opus-4-8" }, 6);
  const rerouted = store.updateWorkflowCas("w1", 2, {
    draft: {
      ...draft,
      nodes: draft.nodes.map((candidate) => candidate.kind === "persona"
        ? { ...candidate, executionOverride: { runner: "claude" as const, model: "claude-opus-4-8" } }
        : candidate),
    },
  }, 7);
  assert.equal(rerouted.ok, true);
  const second = store.publishWorkflow("w1", 3, "v2", 8);
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.version.version, 2);
  const before = store.getWorkflowVersion("w1", 1)?.graph.nodes.find((c) => c.kind === "persona");
  const after = store.getWorkflowVersion("w1", 2)?.graph.nodes.find((c) => c.kind === "persona");
  assert.ok(before?.kind === "persona" && after?.kind === "persona");
  if (before?.kind !== "persona" || after?.kind !== "persona") return;
  assert.deepEqual(before.executionOverride, { runner: "codex", model: "gpt-5.6-sol" });
  assert.deepEqual(after.executionOverride, { runner: "claude", model: "claude-opus-4-8" });
  // And the Persona edit that landed in between reached the new snapshot only.
  assert.equal(before.persona.runner, null);
  assert.equal(after.persona.runner, "claude");
});

test("Publish freezes each judge's repair policy across subsequent edits", () => {
  seed();
  const graph = (recheckAfterRepair: boolean) => ({
    ...draft,
    nodes: draft.nodes.map(node => node.kind === "persona" ? { ...node, recheckAfterRepair } : node),
  });
  assert.equal(store.updateWorkflowCas("w1", 1, { draft: graph(true) }, 3).ok, true);
  assert.equal(store.publishWorkflow("w1", 2, "v1", 4).ok, true);
  assert.equal(store.updateWorkflowCas("w1", 2, { draft: graph(false) }, 5).ok, true);
  assert.equal(store.publishWorkflow("w1", 3, "v2", 6).ok, true);
  for (const [version, expected] of [[1, true], [2, false]] as const) {
    const node = store.getWorkflowVersion("w1", version)!.graph.nodes.find(node => node.kind === "persona");
    assert.ok(node?.kind === "persona");
    assert.equal(node.recheckAfterRepair, expected);
  }
});

test("Publish leaves an inheriting node with no override key at all", () => {
  seed();
  const published = store.publishWorkflow("w1", 1, "v1", 4);
  assert.equal(published.ok, true);
  if (!published.ok) return;
  const node = published.version.graph.nodes.find((candidate) => candidate.kind === "persona")!;
  // Not "undefined": the version's stored JSON must not gain a key, or every reader that
  // distinguishes inheritance from a choice would have to start distinguishing two spellings
  // of inheritance instead.
  assert.equal(Object.hasOwn(node, "executionOverride"), false);
  assert.equal(Object.hasOwn(node, "recheckAfterRepair"), false);
  assert.equal(JSON.stringify(published.version.graph).includes("executionOverride"), false);
});

test("Publish rejects missing or archived live Personas with structured diagnostics", () => {
  seed();
  store.archivePersonaCas("p1", 1, 3);
  const result = store.publishWorkflow("w1", 1, "v1", 4);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.reason, "validation");
  assert.ok(result.diagnostics?.some((item) => item.code === "archived_persona"));
});

test("only a read-enabled pinned graph selects repository capture, including after an access-only republish", async () => {
  const { workflowRequiresRepositoryCapture, personaSnapshotIsOutdated } = await import("../src/shared/workflow.ts");
  seed();
  const original = store.publishWorkflow("w1", 1, "before-access");
  assert.ok(original.ok);
  assert.equal(workflowRequiresRepositoryCapture(original.version.graph), false);
  const updated = store.setPersonaRepositoryAccess("p1", 1, "read", 5);
  assert.ok(updated.ok);
  assert.equal(updated.persona.repositoryAccessRevision, 2);
  assert.equal(store.setPersonaRepositoryAccess("p1", 1, "none", 6).ok, false);
  const firstJudge = original.version.graph.nodes.find(node => node.kind === "persona")!;
  assert.equal(personaSnapshotIsOutdated(firstJudge.persona, updated.persona), true);
  const republished = store.publishWorkflow("w1", 1, "with-access", 7, "publish-changed-grant");
  assert.ok(republished.ok);
  assert.equal(republished.idempotent, false);
  assert.equal(workflowRequiresRepositoryCapture(republished.version.graph), true);
  const repeat = store.publishWorkflow("w1", 1, "unused", 8, "publish-identical-snapshot");
  assert.ok(repeat.ok && repeat.idempotent);
  assert.equal(workflowRequiresRepositoryCapture(store.getWorkflowVersion("w1", 1)!.graph), false);
  assert.equal(store.setPersonaRepositoryAccess("p1", 2, "none", 7).ok, true);
  assert.equal(workflowRequiresRepositoryCapture(store.getWorkflowVersion("w1", 2)!.graph), true);
});

test("built-in repository access has its own CAS revision and leaves shipped graphs frozen", async () => {
  const { workflowRequiresRepositoryCapture } = await import("../src/shared/workflow.ts");
  const builtin = store.personaCatalog().find(p => p.builtin)!;
  assert.equal(builtin.repositoryAccess, "none");
  assert.equal(builtin.repositoryAccessRevision, 0);
  const previous = store.listWorkflows().filter(w => w.builtin).flatMap(w => store.listWorkflowVersions(w.id));
  assert.ok(store.setPersonaRepositoryAccess(builtin.id, 0, "read", 5).ok);
  assert.equal(store.setPersonaRepositoryAccess(builtin.id, 0, "none", 6).ok, false);
  const resolved = store.personaCatalog().find(p => p.id === builtin.id)!;
  assert.equal(resolved.repositoryAccess, "read");
  assert.equal(resolved.revision, builtin.revision);
  for (const version of previous) {
    const pinned = store.getWorkflowVersion(version.workflowId, version.version)!;
    assert.deepEqual(pinned.graph, version.graph);
    assert.equal(workflowRequiresRepositoryCapture(pinned.graph), false);
  }
});

for (const priorVersion of [54, 55, 59, 60, 61])
test(`the v${priorVersion} upgrade fingerprints historical graph bytes and gives existing Personas no access`, async () => {
  const { upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
  seed();
  assert.ok(store.publishWorkflow("w1", 1, "legacy").ok);
  const raw = db.prepare("SELECT graph_json FROM workflow_versions WHERE id='legacy'").get()!.graph_json;
  assert.doesNotMatch(String(raw), /repositoryAccess/);
  db.exec(`DROP INDEX idx_workflow_versions_snapshot;
    ALTER TABLE workflow_versions DROP COLUMN source_snapshot_fingerprint;
    CREATE UNIQUE INDEX idx_workflow_versions_draft ON workflow_versions(workflow_id,source_draft_revision);
    ALTER TABLE personas DROP COLUMN repository_access;
    DROP TABLE workflow_repository_handles;
    DROP TABLE workflow_repository_queries;
    DROP TABLE workflow_repository_events;
    DROP TABLE workflow_repository_local_owners;
    DROP TABLE workflow_repository_workloads;
    DROP TABLE persona_builtin_overrides;
    DROP TRIGGER repository_capture_failed;
    CREATE TRIGGER repository_capture_failed AFTER UPDATE OF status ON workflow_submissions
      WHEN OLD.status='capturing' AND NEW.status='failed' BEGIN SELECT 1; END;
    PRAGMA user_version=${priorVersion};`);
  for (let i = 0; i < 2; i++) {
    upgradeDatabaseToCurrentSchema(db);
    assert.match(String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='repository_capture_failed'").get()?.sql),
      /waiting_for_evidence_readiness/);
    const migrated = db.prepare("SELECT graph_json, source_snapshot_fingerprint FROM workflow_versions WHERE id='legacy'").get()!;
    assert.equal(migrated.graph_json, raw);
    assert.match(String(migrated.source_snapshot_fingerprint), /^[a-f0-9]{64}$/);
    assert.equal(store.getPersona("p1")!.repositoryAccess, "none");
    const published = store.publishWorkflow("w1", 1, "unused", 10 + i, `publish-after-migration-${i}`);
    assert.ok(published.ok && published.idempotent);
    assert.equal(published.version.id, "legacy");
  }
});

test("a newer database schema is refused before any application table is written", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { CURRENT_DATABASE_SCHEMA_VERSION, upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
  const newer = new DatabaseSync(":memory:");
  try {
    newer.exec(`PRAGMA user_version=${CURRENT_DATABASE_SCHEMA_VERSION + 1}`);
    assert.throws(() => upgradeDatabaseToCurrentSchema(newer), /requires a newer/);
    assert.equal(newer.prepare("SELECT count(*) AS n FROM sqlite_schema").get()!.n, 0);
    assert.equal(newer.prepare("PRAGMA user_version").get()!.user_version, CURRENT_DATABASE_SCHEMA_VERSION + 1);
  } finally {
    newer.close();
  }
});
