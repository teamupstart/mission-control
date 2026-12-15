import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-evidence-migration-");
process.env.MISSION_HOME = home;
const { openDb, closeDb, CURRENT_DATABASE_SCHEMA_VERSION } = await import("../src/server/db.ts");
after(() => closeDb());

for (const version of [148, 149]) {
  test(`schema ${version} gets a recovery point before evidence identity migration`, () => {
    const db = openDb();
    db.exec(`
      DELETE FROM workflow_evidence_reservations;
      DELETE FROM workflow_evidence_staging;
      ALTER TABLE workflow_evidence_staging DROP COLUMN replaces_staging_id;
      ALTER TABLE workflow_evidence_reservations DROP COLUMN client_item_id;
      ALTER TABLE workflow_evidence_reservations DROP COLUMN repository_scope;
      ALTER TABLE workflow_evidence_reservations DROP COLUMN source_root;
      INSERT INTO workflow_evidence_staging (id, note_key, client_item_id, source_kind, source_root,
        source_locator, display_name, caption, repository_scope, mime_type, bytes, sha256, generation,
        state, created_at, updated_at)
        VALUES ('known', 'note', 'proof', 'agent', '/fixture', 'proof.png', 'proof.png', 'sample',
          'repo-01', 'image/png', 1, 'digest', 1, 'reserved', 1, 1);
      INSERT INTO workflow_evidence_reservations (staging_id, submission_id, ordinal, created_at)
        VALUES ('known', 'parent', 0, 1), ('absent', 'parent', 1, 1);
      PRAGMA user_version = ${version};
    `);
    closeDb();
    const migrated = openDb();
    const root = join(home, "backups", "database");
    const backups = () => readdirSync(root).filter(name => name.startsWith("pre-migration-")).sort();
    const snapshots = backups();
    const versions = snapshots.map(name => {
      const backup = new DatabaseSync(join(root, name), { readOnly: true });
      try {
        assert.equal(backup.prepare("SELECT 1 FROM pragma_table_info('workflow_evidence_staging') WHERE name='replaces_staging_id'").get(), undefined);
        assert.equal(backup.prepare("SELECT 1 FROM pragma_table_info('workflow_evidence_reservations') WHERE name='client_item_id'").get(), undefined);
        return backup.prepare("PRAGMA user_version").get()!.user_version;
      } finally { backup.close(); }
    });
    assert.equal(versions.filter(v => v === version).length, 1);
    assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 150);
    assert.equal(migrated.prepare("PRAGMA user_version").get()!.user_version, CURRENT_DATABASE_SCHEMA_VERSION);
    const identities = () => openDb().prepare(`SELECT client_item_id, repository_scope, source_root
      FROM workflow_evidence_reservations ORDER BY ordinal`).all().map(row => ({ ...row }));
    const expected = [
      { client_item_id: "proof", repository_scope: "repo-01", source_root: "/fixture" },
      { client_item_id: null, repository_scope: null, source_root: null },
    ];
    assert.deepEqual(identities(), expected);
    migrated.exec("DELETE FROM workflow_evidence_staging");
    closeDb();
    assert.deepEqual(identities(), expected);
    assert.deepEqual(backups(), snapshots);
  });
}
