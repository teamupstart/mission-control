import assert from "node:assert/strict";
import test from "node:test";
import { openDb, closeDb } from "../src/server/db.ts";

test("pre-artifact submissions reopen twice with the fresh artifact tables, indexes and triggers and no synthetic claims", () => {
  const db = openDb();
  function schema() {
    return openDb()
      .prepare(
        `SELECT type,name,sql FROM sqlite_master
      WHERE name LIKE '%repository_artifact%' OR name LIKE '%repository_snapshot_claim%'
        OR name IN ('workflow_repository_manifest_objects', 'workflow_repository_digest_removals', 'workflow_repository_removal_files', 'idx_repository_current_removal')
        OR name LIKE 'repository_%' OR name LIKE 'idx_repository_claim_%' ORDER BY name`,
      )
      .all();
  }
  const fresh = schema();
  db.prepare(
    `INSERT INTO workflow_submissions(id,run_id,round,mode,trigger_source,trigger_key,
    evidence_fingerprint,context_json,evidence_json,status,created_at,updated_at)
    VALUES('legacy','run',1,'full_workflow','manual','legacy','unchanged','{}','{}','running',1,1)`,
  ).run();
  db.exec(`DROP TRIGGER repository_activation_required;
    DROP TRIGGER repository_capture_failed;
    DROP TABLE workflow_repository_snapshot_claims;
    DROP TABLE workflow_repository_manifest_objects;
    DROP TABLE workflow_repository_artifacts;
    DROP TABLE workflow_repository_removal_files;
    DROP TABLE workflow_repository_digest_removals;
    PRAGMA user_version=53;`);
  for (let i = 0; i < 2; i++) {
    closeDb();
    assert.deepEqual(schema(), fresh);
    const upgraded = openDb();
    assert.equal(
      upgraded.prepare("SELECT evidence_fingerprint FROM workflow_submissions WHERE id='legacy'").get()
        ?.evidence_fingerprint,
      "unchanged",
    );
    assert.equal(
      upgraded.prepare("SELECT count(*) AS n FROM workflow_repository_snapshot_claims").get()?.n,
      0,
    );
  }
});

test("snapshot removal tables reject null ownership keys on fresh and preview databases", () => {
  const db = openDb();
  const tables = [
    ["workflow_repository_manifest_objects", "digest", "object_hashes_json", "'[]'"],
    ["workflow_repository_digest_removals", "id", "digest,byte_count", "'test',1"],
    ["workflow_repository_removal_files", "removal_id", "inventory_json", "'[]'"],
  ] as const;
  for (const [table, key, columns, values] of tables) {
    assert.equal(db.prepare('SELECT "notnull" AS required FROM pragma_table_info(?) WHERE name=?').get(table, key)?.required, 1);
    assert.throws(() => db.exec(`INSERT INTO ${table}(${key},${columns}) VALUES(NULL,${values})`), /NOT NULL/);
  }
  // Reopen a preview table created with SQLite's nullable text primary key.
  db.exec(`DROP TABLE workflow_repository_removal_files;
    CREATE TABLE workflow_repository_removal_files (removal_id TEXT PRIMARY KEY REFERENCES workflow_repository_digest_removals(id) ON DELETE CASCADE,
      inventory_json TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, phase TEXT NOT NULL DEFAULT 'reserved');
    PRAGMA user_version=84`);
  closeDb();
  const upgraded = openDb();
  upgraded.exec(`INSERT INTO workflow_repository_digest_removals(id,digest,byte_count) VALUES('preview','digest',42);
    INSERT INTO workflow_repository_removal_files(removal_id,inventory_json) VALUES('preview','[]')`);
  assert.throws(() => upgraded.exec("INSERT INTO workflow_repository_removal_files(inventory_json) VALUES('[]')"), /key is required/);
  assert.throws(() => upgraded.exec("UPDATE workflow_repository_removal_files SET removal_id=NULL WHERE removal_id='preview'"), /key is required/);
  assert.equal(upgraded.prepare("SELECT byte_count FROM workflow_repository_digest_removals WHERE id='preview'").get()?.byte_count, 42);
});

test("upgrading an earlier artifact preview replaces the running-status trigger", () => {
  const db = openDb();
  const trigger = "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='repository_activation_required'";
  const current = db.prepare(trigger).get()?.sql;
  assert.equal(typeof current, "string");
  const previous = String(current).replace("OLD.status='capturing' AND NEW.status='running'", "NEW.status='running'");
  assert.notEqual(previous, current);
  for (const version of [50, 51, 52]) {
    openDb().exec(`DROP TRIGGER repository_activation_required; ${previous}; PRAGMA user_version=${version};`);
    closeDb();
    assert.equal(openDb().prepare(trigger).get()?.sql, current);
  }
});

test("upgrading a detached removal preserves its charge and leaves physical removal unconfirmed", () => {
  const db = openDb();
  db.exec(`ALTER TABLE workflow_repository_digest_removals DROP COLUMN rollback_nonce;
    ALTER TABLE workflow_repository_digest_removals DROP COLUMN rollback_phase;
    ALTER TABLE workflow_repository_digest_removals DROP COLUMN rollback_entry;
    ALTER TABLE workflow_repository_digest_removals DROP COLUMN quarantined;
    ALTER TABLE workflow_repository_digest_removals DROP COLUMN directory_removed;
    ALTER TABLE workflow_repository_digest_removals DROP COLUMN receipt_inode;
    ALTER TABLE workflow_repository_digest_removals DROP COLUMN transit_revision;
    DROP INDEX idx_repository_removal_transit;
    ALTER TABLE workflow_repository_digest_removals DROP COLUMN transit_guard;
    INSERT INTO workflow_repository_digest_removals(id,digest,device,inode,byte_count,detached,cleanup_error)
    VALUES('retired','old-digest','1','2',321,1,'deletion_failed')`);
  closeDb();
  const row = openDb().prepare("SELECT * FROM workflow_repository_digest_removals WHERE id='retired'").get()!;
  assert.equal(row.detached, 1);
  assert.equal(row.directory_removed, 0);
  assert.equal(row.receipt_inode, null);
  assert.equal(row.transit_guard, null);
  assert.equal(row.transit_revision, 0);
  assert.equal(row.rollback_nonce, null);
  assert.equal(row.rollback_phase, "reserved");
  assert.equal(row.rollback_entry, "previous");
  assert.equal(row.quarantined, 0);
  assert.equal(row.byte_count, 321);
  assert.equal(row.cleanup_error, "deletion_failed");
});

test("legacy manifest hashes survive upgrade without inventing a published directory identity", () => {
  const db = openDb();
  db.exec(`ALTER TABLE workflow_repository_manifest_objects DROP COLUMN published_device;
    ALTER TABLE workflow_repository_manifest_objects DROP COLUMN published_inode;`);
  const hashes = JSON.stringify([["a".repeat(40), "b".repeat(64)]]);
  const digest = "c".repeat(64);
  db.prepare("INSERT INTO workflow_repository_manifest_objects(digest,object_hashes_json) VALUES(?,?)").run(digest, hashes);
  for (let open = 0; open < 2; open++) {
    closeDb();
    const row = openDb().prepare("SELECT * FROM workflow_repository_manifest_objects WHERE digest=?").get(digest)!;
    assert.equal(row.object_hashes_json, hashes);
    assert.equal(row.published_device, null);
    assert.equal(row.published_inode, null);
  }
});
