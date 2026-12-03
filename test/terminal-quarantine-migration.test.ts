import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("terminal-quarantine-migration-");
process.env.MISSION_HOME = home;
const { openDb, closeDb, upsertTask, CURRENT_DATABASE_SCHEMA_VERSION } = await import("../src/server/db.ts");
after(closeDb);

test("schema 74 upgrade backs up the old lease and preserves its quarantine without inventing proof", () => {
  const old = openDb();
  old.exec(`DROP TABLE task_kill_receipt_leases;
    DROP TABLE task_kill_receipts;
    ALTER TABLE worktree_slots DROP COLUMN terminal_registration;
    ALTER TABLE worktree_slots DROP COLUMN killed_task_attempt;
    ALTER TABLE worktree_slots DROP COLUMN released_task_dispatch;
    ALTER TABLE worktree_slots DROP COLUMN task_claim_lease_id;
    ALTER TABLE worktree_slots DROP COLUMN task_claim_dispatch;
    INSERT INTO worktree_slots (id,pool_id,ordinal,path,state,version,active_lease_id,active_owner_kind,active_owner_key,created_at,updated_at)
      VALUES ('old-slot','pool',1,'/pool/old','quarantined',3,'lease','task','task:0',1,2);
    PRAGMA user_version = 74;`);
  closeDb();

  const upgraded = openDb();
  assert.equal(upgraded.prepare("PRAGMA user_version").get()?.user_version, CURRENT_DATABASE_SCHEMA_VERSION);
  const backupDir = join(home, "backups", "database");
  const backups = readdirSync(backupDir).filter(name => name.startsWith("pre-migration-"));
  assert.equal(backups.length, 1);
  const backup = new DatabaseSync(join(backupDir, backups[0]!), { readOnly: true });
  try {
    assert.equal(backup.prepare("PRAGMA user_version").get()?.user_version, 74);
    assert.equal(backup.prepare("SELECT active_lease_id FROM worktree_slots WHERE id = 'old-slot'").get()?.active_lease_id, "lease");
  } finally { backup.close(); }

  function verifyLegacySlot(db: DatabaseSync) {
    const slot = db.prepare("SELECT * FROM worktree_slots WHERE id = 'old-slot'").get()!;
    assert.equal(slot.state, "quarantined");
    assert.equal(slot.active_lease_id, "lease");
    assert.equal(slot.version, 3);
    for (const key of ["terminal_registration", "killed_task_attempt", "released_task_dispatch", "task_claim_lease_id", "task_claim_dispatch"]) {
      assert.equal(slot[key], null, key);
    }
    for (const table of ["task_kill_receipts", "task_kill_receipt_leases"]) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, 0);
    }
  }
  verifyLegacySlot(upgraded);
  closeDb();
  verifyLegacySlot(openDb());
  assert.deepEqual(readdirSync(backupDir).filter(name => name.startsWith("pre-migration-")), backups);
});

test("schema 76 upgrade preserves the receipt and lease when dropping the intermediate column", () => {
  const old = openDb();
  upsertTask(mkTask({ id: "receipt-task" }));
  old.exec(`ALTER TABLE worktree_slots DROP COLUMN task_claim_lease_id;
    ALTER TABLE worktree_slots DROP COLUMN task_claim_dispatch;
    ALTER TABLE task_kill_receipt_leases ADD COLUMN referenced INTEGER NOT NULL DEFAULT 0;
    INSERT INTO task_kill_receipts VALUES ('receipt', 'receipt-task', 'session', 'original-generation');
    INSERT INTO task_kill_receipt_leases (receipt_id,slot_id,lease_id,position,path,referenced)
      VALUES ('receipt','slot','lease',0,'/pool/original',1);
    PRAGMA user_version = 76;`);
  closeDb();
  const db = openDb();
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, CURRENT_DATABASE_SCHEMA_VERSION);
  assert.deepEqual({ ...db.prepare(`SELECT r.task_id,r.session_id,r.generation,l.* FROM task_kill_receipts r
    JOIN task_kill_receipt_leases l ON r.id = l.receipt_id WHERE r.id = 'receipt'`).get() }, {
    task_id: "receipt-task", session_id: "session", generation: "original-generation", receipt_id: "receipt",
    slot_id: "slot", lease_id: "lease", position: 0, path: "/pool/original",
  });
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
});
