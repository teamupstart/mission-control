import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";
import { tempDir } from "./temp-root.mjs";

// Schema 196: workflow_definitions gains engine + copied_from, unique workflow names scope per
// engine, and shared SQL views workflow_owners and workflow_open_runs expose active owners and
// unfinished runs across engines.

const home = tempDir("mission-workflow-engine-migration-");
process.env.MISSION_HOME = home;

const db = await import("../src/server/db.ts");
const { WorkflowStore } = await import("../src/server/workflows/store.ts");
const {
  SettingsBackupWorkflowDefinitionSchema,
  captureSettingsCatalogs,
  settingsCatalogCounts,
} = await import("../src/server/settings-backups/catalogs.ts");
const {
  SETTINGS_BACKUP_FORMAT,
  SETTINGS_BACKUP_FORMAT_VERSION,
} = await import("../src/shared/settings-backups.ts");
const { captureSettingsConfig } = await import("../src/server/settings-backups/config-registry.ts");
const { createSettingsBackupEnvelope } = await import("../src/server/settings-backups/format.ts");
const {
  preflightSettingsRestore,
  stageSettingsBackupSnapshot,
} = await import("../src/server/settings-backups/restore.ts");
const { workflowsForDisplay } = await import("../src/shared/workflow.ts");
const { Registry } = await import("../src/server/registry.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { V1WorkflowEngineAdapter } = await import("../src/server/workflow-engines/v1-adapter.ts");
const {
  decodeV1PinnedBindings,
  v1TransferBinding,
} = await import("../src/server/workflow-engines/v1-pinned-binding.ts");
const {
  getSessionTransfer,
  transferPinnedBindings,
  transferProtectsBinding,
} = await import("../src/server/session-transfers/store.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

function columnsOf(d: DatabaseSync, relation: string): string[] {
  return (d.prepare(`PRAGMA table_info(${relation})`).all() as Array<{ name: string }>).map(
    (col) => col.name,
  );
}

function indexesOf(d: DatabaseSync, table: string): string[] {
  return (
    d
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?")
      .all(table) as Array<{ name: string }>
  ).map((idx) => idx.name);
}

function viewsOf(d: DatabaseSync): string[] {
  return (
    d.prepare("SELECT name FROM sqlite_master WHERE type = 'view'").all() as Array<{ name: string }>
  ).map((v) => v.name);
}

test("a fresh database gains schema 196 engine columns, per-engine name index and both shared views", () => {
  assert.ok(db.CURRENT_DATABASE_SCHEMA_VERSION >= 196);
  const fresh = new DatabaseSync(join(home, "fresh.db"));
  try {
    db.upgradeDatabaseToCurrentSchema(fresh);

    const defCols = columnsOf(fresh, "workflow_definitions");
    assert.ok(defCols.includes("engine"));
    assert.ok(defCols.includes("copied_from"));

    const defIndexes = indexesOf(fresh, "workflow_definitions");
    assert.ok(defIndexes.includes("idx_workflow_definitions_engine_normalized_name"));
    assert.equal(defIndexes.includes("idx_workflow_definitions_normalized_name"), false);

    const views = viewsOf(fresh);
    assert.ok(views.includes("workflow_owners"));
    assert.ok(views.includes("workflow_open_runs"));

    assert.deepEqual(columnsOf(fresh, "workflow_owners"), [
      "engine",
      "binding_id",
      "workflow_version_id",
      "note_key",
      "session_id",
      "session_cwd",
      "repo_root",
      "trigger_mode",
      "state",
    ]);
    assert.deepEqual(columnsOf(fresh, "workflow_open_runs"), [
      "engine",
      "run_id",
      "binding_id",
      "note_key",
      "session_id",
      "session_cwd",
      "repo_root",
    ]);
  } finally {
    fresh.close();
  }
});

test("a schema 195 database upgrades with workflows marked v1, views populated accurately, and legacy settings backups parsing cleanly", () => {
  const d = db.openDb();
  const store = new WorkflowStore(d);
  const graph = JSON.stringify({
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
    ],
    edges: [{ id: "e", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" }],
  });
  const defaults = JSON.stringify({ triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 3 });

  // Seed published workflows, bindings across every state, and open + terminal runs.
  d.prepare(
    `INSERT INTO workflow_definitions (
       id, name, normalized_name, description, draft_graph_json, completion_policy_json,
       binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
     ) VALUES ('wf-legacy', 'Ship Review', 'ship review', '', ?, '{"kind":"none"}', ?, 1, 'ver-legacy', NULL, 10, 10)`,
  ).run(graph, defaults);
  d.prepare(
    `INSERT INTO workflow_versions (
       id, workflow_id, version, source_draft_revision, graph_json,
       completion_policy_json, binding_defaults_json, published_at
     ) VALUES ('ver-legacy', 'wf-legacy', 1, 1, ?, '{"kind":"none"}', ?, 10)`,
  ).run(graph, defaults);

  const insertBinding = (id: string, noteKey: string, sessionId: string, state: "active" | "paused" | "orphaned" | "archived") => {
    const b = store.insertBinding({
      id,
      workflowVersionId: "ver-legacy",
      noteKey,
      sessionId,
      sessionAgent: "claude",
      sessionName: id,
      sessionCwd: `/repo/${id}`,
      sessionRepoRoot: "/repo",
      repoRoot: "",
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 3,
      now: 20,
    });
    if (state !== "active") {
      d.prepare("UPDATE workflow_bindings SET state = ? WHERE id = ?").run(state, id);
    }
    return b;
  };

  const bActive = insertBinding("b-active", "nk-active", "s-active", "active");
  const bPaused = insertBinding("b-paused", "nk-paused", "s-paused", "paused");
  insertBinding("b-orphaned", "nk-orphaned", "s-orphaned", "orphaned");
  insertBinding("b-archived", "nk-archived", "s-archived", "archived");

  // Open run on b-active
  store.createInitialSubmission(
    {
      id: "run-open",
      binding: bActive,
      intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual",
      triggerKey: "trig-open",
      now: 30,
    },
    {
      id: "sub-open",
      triggerSource: "manual",
      triggerKey: "trig-open",
      context: {},
      evidence: {},
      now: 30,
    },
  );
  store.setRunState("run-open", "capturing", "capturing", null, 31);

  // Finished run on b-paused
  store.createInitialSubmission(
    {
      id: "run-done",
      binding: bPaused,
      intent: FIXTURE_RUN_INTENT,
      triggerSource: "manual",
      triggerKey: "trig-done",
      now: 32,
    },
    {
      id: "sub-done",
      triggerSource: "manual",
      triggerKey: "trig-done",
      context: {},
      evidence: {},
      now: 32,
    },
  );
  store.setRunState("run-done", "completed", "complete", null, 33);

  // Roll the database back to schema 195 (before engine/copied_from and the shared views existed).
  d.exec(`
    PRAGMA foreign_keys = OFF;
    DROP VIEW IF EXISTS workflow_owners;
    DROP VIEW IF EXISTS workflow_open_runs;
    DROP INDEX IF EXISTS idx_workflow_definitions_engine_normalized_name;
    CREATE TABLE workflow_definitions_195 (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      draft_graph_json TEXT NOT NULL,
      completion_policy_json TEXT NOT NULL,
      binding_defaults_json TEXT NOT NULL,
      draft_revision INTEGER NOT NULL DEFAULT 1,
      current_version_id TEXT,
      archived_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO workflow_definitions_195 (
      id, name, normalized_name, description, draft_graph_json, completion_policy_json,
      binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
    )
    SELECT
      id, name, normalized_name, description, draft_graph_json, completion_policy_json,
      binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at
    FROM workflow_definitions;
    DROP TABLE workflow_definitions;
    ALTER TABLE workflow_definitions_195 RENAME TO workflow_definitions;
    CREATE UNIQUE INDEX idx_workflow_definitions_normalized_name
      ON workflow_definitions(normalized_name);
    PRAGMA foreign_keys = ON;
    PRAGMA user_version = 195;
  `);
  assert.equal(columnsOf(d, "workflow_definitions").includes("engine"), false);
  assert.equal(viewsOf(d).includes("workflow_owners"), false);
  db.closeDb();

  // Upgrade via openDb()
  const upgraded = db.openDb();
  assert.equal(
    (upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    db.CURRENT_DATABASE_SCHEMA_VERSION,
  );

  // Every pre-existing workflow is marked engine='v1' and copied_from=null.
  const upgradedRow = upgraded
    .prepare("SELECT id, engine, copied_from FROM workflow_definitions WHERE id = 'wf-legacy'")
    .get() as { id: string; engine: string; copied_from: string | null };
  assert.deepEqual({ ...upgradedRow }, { id: "wf-legacy", engine: "v1", copied_from: null });

  // Same normalized_name is now allowed in v2, while duplicate in v1 is still rejected.
  upgraded
    .prepare(
      `INSERT INTO workflow_definitions (
         id, engine, copied_from, name, normalized_name, description, draft_graph_json,
         completion_policy_json, binding_defaults_json, draft_revision, current_version_id,
         archived_at, created_at, updated_at
       ) VALUES ('wf-v2-same-name', 'v2', 'wf-legacy', 'Ship Review', 'ship review', '', ?, '{"kind":"none"}', ?, 1, NULL, NULL, 40, 40)`,
    )
    .run(graph, defaults);
  assert.throws(
    () =>
      upgraded
        .prepare(
          `INSERT INTO workflow_definitions (
             id, engine, copied_from, name, normalized_name, description, draft_graph_json,
             completion_policy_json, binding_defaults_json, draft_revision, current_version_id,
             archived_at, created_at, updated_at
           ) VALUES ('wf-v1-dup', 'v1', NULL, 'Ship Review', 'ship review', '', ?, '{"kind":"none"}', ?, 1, NULL, NULL, 41, 41)`,
        )
        .run(graph, defaults),
    /UNIQUE constraint failed/,
  );

  // workflow_owners returns non-archived bindings only, with exact columns.
  const owners = upgraded
    .prepare("SELECT * FROM workflow_owners ORDER BY binding_id ASC")
    .all() as Array<Record<string, unknown>>;
  assert.deepEqual(
    owners.map((row) => ({
      engine: row.engine,
      binding_id: row.binding_id,
      workflow_version_id: row.workflow_version_id,
      note_key: row.note_key,
      session_id: row.session_id,
      session_cwd: row.session_cwd,
      repo_root: row.repo_root,
      trigger_mode: row.trigger_mode,
      state: row.state,
    })),
    [
      {
        engine: "v1",
        binding_id: "b-active",
        workflow_version_id: "ver-legacy",
        note_key: "nk-active",
        session_id: "s-active",
        session_cwd: "/repo/b-active",
        repo_root: "",
        trigger_mode: "manual",
        state: "active",
      },
      {
        engine: "v1",
        binding_id: "b-orphaned",
        workflow_version_id: "ver-legacy",
        note_key: "nk-orphaned",
        session_id: "s-orphaned",
        session_cwd: "/repo/b-orphaned",
        repo_root: "",
        trigger_mode: "manual",
        state: "orphaned",
      },
      {
        engine: "v1",
        binding_id: "b-paused",
        workflow_version_id: "ver-legacy",
        note_key: "nk-paused",
        session_id: "s-paused",
        session_cwd: "/repo/b-paused",
        repo_root: "",
        trigger_mode: "manual",
        state: "paused",
      },
    ],
  );

  // workflow_open_runs returns only unfinished runs.
  const openRuns = upgraded
    .prepare("SELECT * FROM workflow_open_runs ORDER BY run_id ASC")
    .all() as Array<Record<string, unknown>>;
  assert.deepEqual(openRuns.map((row) => ({ ...row })), [
    {
      engine: "v1",
      run_id: "run-open",
      binding_id: "b-active",
      note_key: "nk-active",
      session_id: "s-active",
      session_cwd: "/repo/b-active",
      repo_root: "",
    },
  ]);

  // Reopening the upgraded database is idempotent.
  db.closeDb();
  const reopened = db.openDb();
  assert.equal(
    (reopened.prepare("SELECT COUNT(*) AS n FROM workflow_owners").get() as { n: number }).n,
    3,
  );
  assert.equal(
    (reopened.prepare("SELECT COUNT(*) AS n FROM workflow_open_runs").get() as { n: number }).n,
    1,
  );

  // A pre-196 settings backup entry (omitting engine and copiedFrom) parses cleanly with defaults.
  const legacyBackup = SettingsBackupWorkflowDefinitionSchema.parse({
    id: "wf-from-backup",
    name: "Backup Review",
    normalizedName: "backup review",
    description: "",
    draft: {
      nodes: [{ id: "session", kind: "session", position: { x: 0, y: 0 } }],
      edges: [],
    },
    completionPolicy: { kind: "none" },
    resumptionPolicy: "manual",
    bindingDefaults: { triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 3 },
    draftRevision: 1,
    currentVersionId: null,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    builtin: false,
  });
  assert.equal(legacyBackup.engine, "v1");
  assert.equal(legacyBackup.copiedFrom, null);
});

test("WorkflowStore create, rename, and workflowsForDisplay scope workflow name uniqueness per engine", () => {
  const store = new WorkflowStore(db.openDb());
  const draft = {
    nodes: [{ id: "session", kind: "session" as const, position: { x: 0, y: 0 } }],
    edges: [],
  };
  const bindingDefaults = {
    triggerMode: "manual" as const,
    deliveryMode: "preview" as const,
    maxRepairRounds: 3,
  };
  const base = {
    description: "",
    draft,
    completionPolicy: { kind: "none" as const },
    resumptionPolicy: "manual" as const,
    evidenceReadinessPolicy: "off" as const,
    bindingDefaults,
    createdAt: 100,
    updatedAt: 100,
  };

  // Same name is allowed across v1 and v2, and blocked within each engine.
  const v1 = store.insertWorkflow({
    ...base,
    id: "wf-scope-v1",
    engine: "v1",
    name: "Scoped Review",
    normalizedName: "scoped review",
  });
  assert.equal(v1.ok, true);

  const v2 = store.insertWorkflow({
    ...base,
    id: "wf-scope-v2",
    engine: "v2",
    copiedFrom: "wf-scope-v1",
    name: "Scoped Review",
    normalizedName: "scoped review",
  });
  assert.equal(v2.ok, true);

  const v1Dup = store.insertWorkflow({
    ...base,
    id: "wf-scope-v1-dup",
    engine: "v1",
    name: "Scoped Review",
    normalizedName: "scoped review",
  });
  assert.equal(v1Dup.ok, false);
  if (!v1Dup.ok) assert.equal(v1Dup.reason, "name_conflict");

  const v2Dup = store.insertWorkflow({
    ...base,
    id: "wf-scope-v2-dup",
    engine: "v2",
    name: "Scoped Review",
    normalizedName: "scoped review",
  });
  assert.equal(v2Dup.ok, false);
  if (!v2Dup.ok) assert.equal(v2Dup.reason, "name_conflict");

  // Rename: blocked when colliding within the same engine, allowed when matching another engine.
  const v1Other = store.insertWorkflow({
    ...base,
    id: "wf-scope-v1-other",
    engine: "v1",
    name: "Other Scoped Review",
    normalizedName: "other scoped review",
  });
  assert.equal(v1Other.ok, true);

  const v1RenameConflict = store.updateWorkflowCas("wf-scope-v1-other", 1, {
    name: "Scoped Review",
    normalizedName: "scoped review",
  });
  assert.equal(v1RenameConflict.ok, false);
  if (!v1RenameConflict.ok) assert.equal(v1RenameConflict.reason, "name_conflict");

  const v2Other = store.insertWorkflow({
    ...base,
    id: "wf-scope-v2-other",
    engine: "v2",
    name: "V2 Extra Review",
    normalizedName: "v2 extra review",
  });
  assert.equal(v2Other.ok, true);

  const v2RenameCrossEngine = store.updateWorkflowCas("wf-scope-v2-other", 1, {
    name: "Other Scoped Review",
    normalizedName: "other scoped review",
  });
  assert.equal(v2RenameCrossEngine.ok, true);

  const v2RenameSameEngine = store.updateWorkflowCas("wf-scope-v2-other", 2, {
    name: "Scoped Review",
    normalizedName: "scoped review",
  });
  assert.equal(v2RenameSameEngine.ok, false);
  if (!v2RenameSameEngine.ok) assert.equal(v2RenameSameEngine.reason, "name_conflict");

  // workflowsForDisplay shadows built-ins only within the same engine.
  const builtinV1 = {
    id: "builtin-ship",
    name: "Ship Review",
    normalizedName: "ship review",
    description: "",
    engine: "v1" as const,
    draftRevision: 1,
    currentVersionId: "builtin-workflow:ship:1",
    currentVersion: 1,
    archivedAt: null,
    updatedAt: 1,
    builtin: true,
    hasUnpublishedChanges: false,
  };
  const customV2SameName = {
    ...builtinV1,
    id: "custom-v2-ship",
    engine: "v2" as const,
    currentVersionId: null,
    currentVersion: null,
    builtin: false,
  };
  const customV1SameName = {
    ...builtinV1,
    id: "custom-v1-ship",
    engine: "v1" as const,
    currentVersionId: null,
    currentVersion: null,
    builtin: false,
  };

  const crossEngineDisplay = workflowsForDisplay([builtinV1, customV2SameName]);
  assert.deepEqual(
    crossEngineDisplay.map((w) => w.id).sort(),
    ["builtin-ship", "custom-v2-ship"],
    "a v2 workflow with the same name must not shadow a v1 built-in",
  );

  const sameEngineDisplay = workflowsForDisplay([builtinV1, customV1SameName]);
  assert.deepEqual(
    sameEngineDisplay.map((w) => w.id),
    ["custom-v1-ship"],
    "a v1 workflow with the same name shadows the v1 built-in",
  );
});

test("settings restore preflight allows same workflow name across engines and blocks collisions within one engine", () => {
  const store = new WorkflowStore(db.openDb());
  const makeBackupWorkflow = (id: string, engine: "v1" | "v2", name: string) =>
    SettingsBackupWorkflowDefinitionSchema.parse({
      id,
      engine,
      copiedFrom: null,
      name,
      normalizedName: name.trim().toLowerCase(),
      description: "",
      draft: {
        nodes: [
          { id: "session", kind: "session", position: { x: 0, y: 0 } },
          { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
        ],
        edges: [
          { id: "e-end", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" },
        ],
      },
      completionPolicy: { kind: "none" },
      resumptionPolicy: "manual",
      bindingDefaults: { triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 3 },
      draftRevision: 1,
      currentVersionId: null,
      archivedAt: null,
      createdAt: 1,
      updatedAt: 1,
      builtin: false,
    });

  const preflight = (workflowsPayload: unknown[]) => {
    const configDomains = captureSettingsConfig();
    const catalogDomains = captureSettingsCatalogs(store).map((entry) =>
      entry.domain === "workflow-definitions"
        ? { ...entry, payload: workflowsPayload }
        : entry.domain === "workflow-versions"
          ? { ...entry, payload: [] }
          : entry,
    );
    const envelope = createSettingsBackupEnvelope({
      format: SETTINGS_BACKUP_FORMAT,
      formatVersion: SETTINGS_BACKUP_FORMAT_VERSION,
      id: "daily-2026-12-29",
      kind: "daily",
      localDate: "2026-12-29",
      createdAt: new Date("2026-12-29T00:00:00.000Z").toISOString(),
      appVersion: "2.8.0",
      counts: settingsCatalogCounts(catalogDomains),
      domains: [...configDomains, ...catalogDomains],
    });
    const staged = stageSettingsBackupSnapshot(envelope);
    return preflightSettingsRestore(store, staged, {
      skills: () => [],
      cost: () => {},
    });
  };

  // Seed a v1-only workflow in the DB so we can verify cross-engine vs same-engine collisions cleanly.
  const seededV1Only = store.insertWorkflow({
    id: "wf-restore-existing-v1",
    engine: "v1",
    name: "Existing V1 Only",
    normalizedName: "existing v1 only",
    description: "",
    draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "end", kind: "end", outcome: "Complete", position: { x: 100, y: 0 } },
      ],
      edges: [
        { id: "e-end", source: "session", sourcePort: "submitted", target: "end", targetPort: "terminal" },
      ],
    },
    completionPolicy: { kind: "none" },
    resumptionPolicy: "manual",
    evidenceReadinessPolicy: "off",
    bindingDefaults: { triggerMode: "manual", deliveryMode: "preview", maxRepairRounds: 3 },
    createdAt: 200,
    updatedAt: 200,
  });
  assert.equal(seededV1Only.ok, true);

  // Same normalized name across v1 and v2 in one backup is allowed (also coexists with existing DB rows).
  const crossEngineAllowed = preflight([
    makeBackupWorkflow("wf-restore-v1", "v1", "Restore Shared Name"),
    makeBackupWorkflow("wf-restore-v2", "v2", "Restore Shared Name"),
  ]);
  assert.deepEqual(crossEngineAllowed.blockers, []);

  // Adding a v2 workflow with the same name as an existing v1-only workflow in the DB is allowed.
  const crossExistingAllowed = preflight([
    makeBackupWorkflow("wf-restore-v2-existing-name", "v2", "Existing V1 Only"),
  ]);
  assert.deepEqual(crossExistingAllowed.blockers, []);

  // Duplicate normalized name within the same engine inside the backup is blocked.
  const sameEngineDupBlocked = preflight([
    makeBackupWorkflow("wf-restore-dup-a", "v1", "Duplicate Name"),
    makeBackupWorkflow("wf-restore-dup-b", "v1", "Duplicate Name"),
  ]);
  assert.ok(
    sameEngineDupBlocked.blockers.some((b) => /Duplicate workflow normalized name/i.test(b)),
    `expected duplicate workflow name blocker, got: ${JSON.stringify(sameEngineDupBlocked.blockers)}`,
  );

  // Different-id workflow colliding with an existing DB workflow in the SAME engine is blocked.
  const sameExistingBlocked = preflight([
    makeBackupWorkflow("wf-restore-v1-collides", "v1", "Existing V1 Only"),
  ]);
  assert.ok(
    sameExistingBlocked.blockers.some((b) => /workflow name existing v1 only belongs to current id wf-restore-existing-v1/i.test(b)),
    `expected existing same-engine collision blocker, got: ${JSON.stringify(sameExistingBlocked.blockers)}`,
  );

  // Attempting to change an existing workflow's engine via restore is blocked at preflight,
  // and direct transactional restore refuses the mismatch instead of overwriting the engine.
  const engineChangeBlocked = preflight([
    makeBackupWorkflow("wf-restore-existing-v1", "v2", "Existing V1 Only"),
  ]);
  assert.ok(
    engineChangeBlocked.blockers.some((b) => /workflow id wf-restore-existing-v1 belongs to engine v1, not v2/i.test(b)),
    `expected engine mismatch blocker, got: ${JSON.stringify(engineChangeBlocked.blockers)}`,
  );

  const stageCatalog = (workflowsPayload: unknown[]) => {
    const domains = captureSettingsCatalogs(store).map((entry) =>
      entry.domain === "workflow-definitions"
        ? { ...entry, payload: workflowsPayload }
        : entry.domain === "workflow-versions"
          ? { ...entry, payload: [] }
          : entry,
    );
    return stageSettingsBackupSnapshot(
      createSettingsBackupEnvelope({
        format: SETTINGS_BACKUP_FORMAT,
        formatVersion: SETTINGS_BACKUP_FORMAT_VERSION,
        id: "daily-2026-12-30",
        kind: "daily",
        localDate: "2026-12-30",
        createdAt: new Date("2026-12-30T00:00:00.000Z").toISOString(),
        appVersion: "2.8.0",
        counts: settingsCatalogCounts(domains),
        domains: [...captureSettingsConfig(), ...domains],
      }),
    );
  };
  assert.throws(
    () =>
      store.restoreSettingsCatalogsInTransaction(
        stageCatalog([makeBackupWorkflow("wf-restore-existing-v1", "v2", "Existing V1 Only")]),
        500,
      ),
    /Workflow wf-restore-existing-v1 belongs to engine v1, not v2/,
  );
  assert.equal(store.getWorkflow("wf-restore-existing-v1")?.engine, "v1");

  // Restoring a brand-new v2 workflow alongside the unchanged v1 workflow keeps each engine intact.
  store.restoreSettingsCatalogsInTransaction(
    stageCatalog([
      makeBackupWorkflow("wf-restore-existing-v1", "v1", "Existing V1 Only"),
      makeBackupWorkflow("wf-restore-brand-new-v2", "v2", "Brand New V2"),
    ]),
    501,
  );
  assert.equal(store.getWorkflow("wf-restore-existing-v1")?.engine, "v1");
  assert.equal(store.getWorkflow("wf-restore-brand-new-v2")?.engine, "v2");
});

test("legacy session-transfer rows normalize bindings into pinnedBindings for protection and move.unchanged", async () => {
  const d = db.openDb();
  const store = new WorkflowStore();
  const registry = new Registry();
  const manager = new WorkflowManager(registry, store);
  const adapter = new V1WorkflowEngineAdapter(manager);

  try {
    const noteKey = "nk-legacy-transfer";
    const sessionId = "s-legacy-transfer";
    const binding = store.insertBinding({
      id: "b-legacy-transfer",
      workflowVersionId: "builtin-workflow:local-plan-validation:1",
      noteKey,
      sessionId,
      sessionAgent: "claude",
      sessionName: "Legacy Transfer",
      sessionCwd: "/repo/legacy-transfer",
      sessionRepoRoot: "/repo",
      repoRoot: "",
      triggerMode: "manual",
      deliveryMode: "preview",
      maxRepairRounds: 2,
      now: 100,
    });
    const unpinnedSibling = {
      id: "b-legacy-other",
      sessionId,
      noteKey,
    };

    const baseFacts = {
      agent: "claude",
      nativeId: noteKey,
      sourceName: "Legacy Transfer",
      sourceRuntime: "sdk",
      sourceEpisodeId: null,
      cwd: "/repo/legacy-transfer",
      repoRoot: "/repo",
      taskIdentity: null,
      taskEpisodeId: null,
      leaseRoot: "/repo/legacy-transfer",
      leaseId: "lease-legacy",
      backend: null,
      home: null,
      sourceStopped: false,
      stopStarted: false,
      sourceProcess: null,
      launchAt: null,
      launchOutcome: "not_started",
      canEnd: false,
    };

    // 1. Pre-change row with legacy `bindings` and no `pinnedBindings`.
    const legacyExpected = v1TransferBinding(binding);
    const legacyFactsJson = JSON.stringify({
      ...baseFacts,
      bindings: [legacyExpected],
    });
    d.prepare(
      `INSERT INTO session_runtime_transfers
         (id, revision, source_session_id, note_key, task_id, state, reason, successor_session_id, facts_json, created_at, updated_at)
       VALUES (?, 1, ?, ?, NULL, 'awaiting_successor', 'Preparing terminal transfer', NULL, ?, 100, 100)`,
    ).run("xfer-legacy-with-binding", sessionId, noteKey, legacyFactsJson);

    const legacyTransfer = getSessionTransfer("xfer-legacy-with-binding")!;
    assert.ok(legacyTransfer);
    const legacyPinned = transferPinnedBindings(legacyTransfer.facts);
    assert.equal(legacyPinned.length, 1);
    assert.equal(legacyPinned[0]!.engine, "v1");
    assert.equal(legacyPinned[0]!.bindingId, binding.id);
    assert.equal(legacyPinned[0]!.sessionId, sessionId);
    assert.deepEqual(decodeV1PinnedBindings(legacyPinned), [legacyExpected]);
    assert.equal(transferProtectsBinding(binding), true);
    assert.equal(transferProtectsBinding(unpinnedSibling), false);
    assert.equal(adapter.move.unchanged(noteKey, legacyPinned), true);

    // Mutating the underlying V1 binding makes `move.unchanged` reject the normalized legacy pin.
    d.prepare("UPDATE workflow_bindings SET session_cwd = '/repo/changed' WHERE id = ?").run(binding.id);
    assert.equal(adapter.move.unchanged(noteKey, legacyPinned), false);

    // 2. Pre-change row with empty legacy `bindings: []` and no `pinnedBindings`.
    const emptyNoteKey = "nk-legacy-empty";
    const emptySessionId = "s-legacy-empty";
    d.prepare(
      `INSERT INTO session_runtime_transfers
         (id, revision, source_session_id, note_key, task_id, state, reason, successor_session_id, facts_json, created_at, updated_at)
       VALUES (?, 1, ?, ?, NULL, 'prepared', 'Preparing terminal transfer', NULL, ?, 101, 101)`,
    ).run(
      "xfer-legacy-empty",
      emptySessionId,
      emptyNoteKey,
      JSON.stringify({ ...baseFacts, nativeId: emptyNoteKey, bindings: [] }),
    );

    const emptyTransfer = getSessionTransfer("xfer-legacy-empty")!;
    assert.ok(emptyTransfer);
    assert.deepEqual(transferPinnedBindings(emptyTransfer.facts), []);
    assert.equal(
      transferProtectsBinding({ id: "b-any", sessionId: emptySessionId, noteKey: emptyNoteKey }),
      false,
    );
    assert.equal(adapter.move.unchanged(emptyNoteKey, transferPinnedBindings(emptyTransfer.facts)), true);

    // 3. Modern row already containing `pinnedBindings` (including a v2 pin) is preserved verbatim.
    const modernNoteKey = "nk-modern-pinned";
    const modernSessionId = "s-modern-pinned";
    const modernPins = [
      { engine: "v2" as const, bindingId: "b-v2-pin", revision: "rev-42", sessionId: modernSessionId },
    ];
    d.prepare(
      `INSERT INTO session_runtime_transfers
         (id, revision, source_session_id, note_key, task_id, state, reason, successor_session_id, facts_json, created_at, updated_at)
       VALUES (?, 1, ?, ?, NULL, 'prepared', 'Preparing terminal transfer', NULL, ?, 102, 102)`,
    ).run(
      "xfer-modern-pinned",
      modernSessionId,
      modernNoteKey,
      JSON.stringify({ ...baseFacts, nativeId: modernNoteKey, pinnedBindings: modernPins }),
    );

    const modernTransfer = getSessionTransfer("xfer-modern-pinned")!;
    assert.ok(modernTransfer);
    assert.deepEqual(transferPinnedBindings(modernTransfer.facts), modernPins);
    assert.equal(
      transferProtectsBinding({ id: "b-v2-pin", sessionId: modernSessionId, noteKey: modernNoteKey }),
      true,
    );
  } finally {
    await manager.stop();
  }
});
