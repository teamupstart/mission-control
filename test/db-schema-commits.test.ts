import { test, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// How many times creating a fresh schema commits, and so how many times it syncs the WAL.
//
// Every daemon boot on a new state home pays this before it can listen, and every e2e test
// boots one. Under WAL with the default `synchronous=FULL` each commit is a disk sync: with one
// commit per table and index, a synthetic run on ext4 took 1784 ms against 15 ms in one
// transaction.

const home = tempDir("mission-schema-commits-");
process.env.HARNESS_HOME = join(home, "state");

const { CURRENT_DATABASE_SCHEMA_VERSION, upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");

after(() => rmSync(home, { recursive: true, force: true }));

function freshDatabase(): { d: DatabaseSync; path: string } {
  const path = join(home, `fresh-${Math.random().toString(36).slice(2)}.db`);
  const d = new DatabaseSync(path);
  // Keep every frame in the WAL, so the count below sees every commit the upgrade made.
  d.exec("PRAGMA wal_autocheckpoint = 0;");
  return { d, path };
}

/** Commit frames in a WAL file: a frame whose header records the database size after it. */
function walCommits(path: string): number {
  const wal = readFileSync(`${path}-wal`);
  const pageSize = wal.readUInt32BE(8);
  let commits = 0;
  for (let at = 32; at + 24 + pageSize <= wal.length; at += 24 + pageSize) {
    if (wal.readUInt32BE(at + 4) !== 0) commits++;
  }
  return commits;
}

test("a fresh database gains its whole schema without committing once per table", () => {
  const { d, path } = freshDatabase();
  upgradeDatabaseToCurrentSchema(d);
  const { tables } = d
    .prepare("SELECT count(*) AS tables FROM sqlite_schema WHERE type = 'table'")
    .get() as { tables: number };
  const commits = walCommits(path);
  d.close();
  assert.ok(tables > 100, `expected the full schema, found ${tables} tables`);
  assert.ok(
    commits < tables,
    `a fresh upgrade committed ${commits} times for ${tables} tables; each commit is a disk sync`,
  );
});

for (const prior of ["inbox", "storage"]) {
  test(`schema 114 upgrades the ${prior} version of schema 113 without losing its rows`, () => {
    const {d} = freshDatabase();
    try {
      upgradeDatabaseToCurrentSchema(d);
      d.exec(`INSERT INTO storage_units(key, bytes, measured_at, source, resolved_root)
                VALUES ('worktree-pools/p/1', 42, 1000, 'unit-walk', '/state');
              INSERT INTO attention_snoozes VALUES ('stuck:session', 'waiting', 2000, 1000);
              PRAGMA user_version = 113`);
      if (prior === "inbox") d.exec("ALTER TABLE storage_units DROP COLUMN resolved_root");
      else d.exec("DROP TABLE attention_snoozes");
      upgradeDatabaseToCurrentSchema(d);
      const unit = d.prepare("SELECT bytes, resolved_root FROM storage_units").get();
      assert.equal(unit?.bytes, 42);
      assert.equal(unit?.resolved_root, prior === "inbox" ? null : "/state");
      const snoozes = d.prepare("SELECT item_id FROM attention_snoozes").all();
      assert.deepEqual(snoozes.map(row => row.item_id), prior === "inbox" ? ["stuck:session"] : []);
      assert.equal(d.prepare("PRAGMA user_version").get()?.user_version, CURRENT_DATABASE_SCHEMA_VERSION);
    } finally { d.close(); }
  });
}

test("schema 87 migrates expired review ownership independently of PR adoption", () => {
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`
      DROP TABLE workflow_expired_review_owners;
      ALTER TABLE inspector_prs ADD COLUMN expired_review_run_id TEXT;
      ALTER TABLE inspector_prs ADD COLUMN expired_review_started_at INTEGER;
      PRAGMA user_version = 87;
      INSERT INTO inspector_prs (key, url, owner, repo, number, source, state, local_review_head_sha, adopted_at, updated_at)
        VALUES ('o/r#1', 'https://github.com/o/r/pull/1', 'o', 'r', 1, 'hook', 'open', 'reviewed-head', 1, 1);
      UPDATE inspector_prs SET expired_review_run_id='old-review', expired_review_started_at=123;
    `);
    upgradeDatabaseToCurrentSchema(d);
    const pr = d.prepare("SELECT * FROM inspector_prs WHERE key = 'o/r#1'").get();
    assert.equal(pr?.local_review_head_sha, "reviewed-head");
    const marker = d.prepare("SELECT run_id, started_at FROM workflow_expired_review_owners WHERE pr_key='o/r#1'").get();
    assert.equal(marker?.run_id, "old-review");
    assert.equal(marker?.started_at, 123);
  } finally {
    d.close();
  }
});

test("schema 102 migrates Goal amendment conversation keys and preserves prior workflow cutoffs", () => {
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`
      DROP TRIGGER freeze_goal_amendments_on_workflow_run;
      DROP TABLE goal_amendment_proposals;
      CREATE TABLE goal_amendment_proposals (
        review_id TEXT PRIMARY KEY REFERENCES reviews(id) ON DELETE CASCADE,
        proposal TEXT NOT NULL, frozen_by_binding_id TEXT
      );
      CREATE INDEX idx_goal_amendments_unfrozen_note ON goal_amendment_proposals(json_extract(proposal, '$.noteKey'))
        WHERE frozen_by_binding_id IS NULL;
      INSERT INTO reviews (id, session_id, kind, title, body, status, created_at)
        VALUES ('pending', 'sdk:voice', 'input', 'Amend the Goal?', 'Relay', 'pending', 1),
               ('frozen', 'sdk:export', 'input', 'Amend the Goal?', 'Relay', 'pending', 1);
      INSERT INTO goal_amendment_proposals VALUES
        ('pending', '{"noteKey":"voice","instruction":"Use five minutes."}', NULL),
        ('frozen', '{"noteKey":"export","instruction":"Export audio."}', 'first-binding');
      PRAGMA user_version = 102;
    `);
    // A failed copy must leave the original proposal table intact so startup can retry.
    d.exec(`UPDATE goal_amendment_proposals SET proposal = json_remove(proposal, '$.noteKey') WHERE review_id = 'pending'`);
    assert.throws(() => upgradeDatabaseToCurrentSchema(d), /NOT NULL constraint failed.*note_key/);
    assert.equal(d.prepare("SELECT count(*) AS n FROM goal_amendment_proposals").get()?.n, 2);
    assert.equal(d.prepare("PRAGMA user_version").get()?.user_version, 102);
    d.exec(`UPDATE goal_amendment_proposals SET proposal = json_set(proposal, '$.noteKey', 'voice') WHERE review_id = 'pending'`);
    upgradeDatabaseToCurrentSchema(d);
    const rows = d.prepare("SELECT note_key, proposal, frozen_by_binding_id FROM goal_amendment_proposals ORDER BY note_key").all();
    assert.deepEqual(rows.map(row => [row.note_key, JSON.parse(String(row.proposal)), row.frozen_by_binding_id]), [
      ["export", { instruction: "Export audio." }, "first-binding"],
      ["voice", { instruction: "Use five minutes." }, null],
    ]);
    assert.deepEqual(d.prepare("PRAGMA index_info(idx_goal_amendments_unfrozen_note)").all().map(row => row.name), ["note_key"]);
  } finally {
    d.close();
  }
});

test("a CREATE that fails leaves no part of the schema behind and reports SQLite's error", () => {
  const { d } = freshDatabase();
  // Near the end of the schema, after a hundred other tables: `CREATE TABLE IF NOT EXISTS`
  // accepts the view as already present, and the index declared after it cannot be built on
  // a view.
  d.exec("CREATE VIEW file_comment_messages AS SELECT 1 AS thread_id, 1 AS created_at;");
  assert.throws(() => upgradeDatabaseToCurrentSchema(d), /views may not be indexed/);
  assert.equal(d.isTransaction, false);
  const names = d.prepare("SELECT name FROM sqlite_schema").all() as Array<{ name: string }>;
  d.close();
  assert.deepEqual(names.map((row) => row.name), ["file_comment_messages"]);
});

test("a failed schema upgrade preserves saved settings across reopen and can be retried", () => {
  const { d, path } = freshDatabase();
  const inspector = JSON.stringify({ enabled: false, mode: "dry-run" });
  const schemaSql = "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name";
  let originalSchema;
  try {
    // Unlike the empty-database failure case, this models an older install with operator
    // settings. The late CREATE failure must not change its durable schema or version.
    d.exec(`
      CREATE TABLE app_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version = 35;
      CREATE VIEW file_comment_messages AS SELECT 1 AS thread_id, 1 AS created_at;
    `);
    d.prepare("INSERT INTO app_config (key, value) VALUES ('inspector', ?)").run(inspector);
    originalSchema = d.prepare(schemaSql).all();

    assert.throws(() => upgradeDatabaseToCurrentSchema(d), /views may not be indexed/);
    assert.equal(d.isTransaction, false);
  } finally {
    d.close();
  }

  const reopened = new DatabaseSync(path);
  try {
    assert.deepEqual(reopened.prepare(schemaSql).all(), originalSchema);
    assert.equal(reopened.prepare("PRAGMA user_version").get()?.user_version, 35);
    assert.equal(reopened.prepare("SELECT value FROM app_config WHERE key = 'inspector'").get()?.value, inspector);

    // Once the conflicting object is removed, the same database must still be upgradeable,
    // without treating its existing settings as a fresh install's default.
    reopened.exec("DROP VIEW file_comment_messages;");
    upgradeDatabaseToCurrentSchema(reopened);
    assert.equal(reopened.isTransaction, false);
    assert.equal(reopened.prepare("PRAGMA user_version").get()?.user_version, CURRENT_DATABASE_SCHEMA_VERSION);
    assert.equal(reopened.prepare("SELECT type FROM sqlite_schema WHERE name = 'file_comment_messages'").get()?.type, "table");
    assert.equal(reopened.prepare("SELECT value FROM app_config WHERE key = 'inspector'").get()?.value, inspector);
    assert.equal(reopened.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(reopened.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    reopened.close();
  }
});

test("the SDK child upgrade compacts closed records and keeps the active driver and unresolved lifetimes", () => {
  const {d} = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec("ALTER TABLE sdk_sessions DROP COLUMN tracked_child_daemon");
    d.exec(`INSERT INTO sdk_sessions(id, agent, cwd, status, driver_instance, created_at, updated_at)
      VALUES('sdk:upgrade', 'claude', '/repo', 'running', 'current', 1, 1)`);
    const child = d.prepare(`INSERT INTO sdk_child_lifetimes(session_id, driver_instance, daemon_instance, pid, closed)
      VALUES(?,?,?,?,?)`);
    child.run("sdk:upgrade", "current", "current-daemon", 11, 1);
    child.run("sdk:upgrade", "previous", "previous-daemon", 12, 1);
    child.run("sdk:upgrade", "previous", "previous-daemon", 13, 0);
    child.run("never-adopted", "failed", "another-daemon", 14, 1);
    upgradeDatabaseToCurrentSchema(d);
    assert.equal(d.prepare("SELECT tracked_child_daemon FROM sdk_sessions WHERE id='sdk:upgrade'").get()?.tracked_child_daemon, "current-daemon");
    assert.deepEqual(d.prepare("SELECT pid FROM sdk_child_lifetimes").all().map(row => row.pid), [13]);
  } finally { d.close(); }
});

test("the v79 upgrade retains staged SDK receipts across PID changes and recalls ambiguous attachment commands unchecked", () => {
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    const previous = JSON.stringify([1234, "native", "/repo", "episode", "task"]);
    for (const id of ["sdk:restored", "proc:terminal"]) {
      d.prepare(`INSERT INTO operator_request_deliveries (request_id, session_id, channel, delivered_at, caller_identity, receipt)
        VALUES (?, ?, 'typed', 1, ?, ?)`).run(id, id, previous, id + "-receipt");
    }
    const queue = d.prepare(`INSERT INTO pending_turns (id, note_key, seq, text, state, created_at, updated_at, answer_choice, answer_policy)
      VALUES (?, 'native', ?, ?, 'queued', 1, 1, 1, 'explicit')`);
    queue.run("command", 1, "Did CI pass? Answer aloud.\n\n/uploads/build.png");
    queue.run("checked", 2, "Did CI pass?\n\n/uploads/build.png");
    d.exec("PRAGMA user_version = 79");
    upgradeDatabaseToCurrentSchema(d);
    const identity = (id: string) => d.prepare("SELECT caller_identity FROM operator_request_deliveries WHERE request_id = ?").get(id)?.caller_identity;
    assert.equal(identity("sdk:restored"), JSON.stringify([null, "native", "/repo", "episode", "task"]));
    assert.equal(identity("proc:terminal"), previous);
    const choice = (id: string) => ({ ...d.prepare("SELECT answer_choice, answer_command, answer_policy FROM pending_turns WHERE id = ?").get(id) });
    assert.deepEqual(choice("command"), { answer_choice: null, answer_command: 1, answer_policy: "explicit" });
    assert.deepEqual(choice("checked"), { answer_choice: 1, answer_command: null, answer_policy: "explicit" });
  } finally { d.close(); }
});

test("v80 uses its historical command grammar to restore attachment rows from v79", () => {
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    const rows = [
      { words: "Build status? Please respond out loud, please.", restoreCommand: true },
      { words: "Status, REPLY ALOUD!", restoreCommand: true },
      { words: "Answer aloud: did CI pass?", restoreCommand: false }, // Still recognized with paths attached.
      { words: "Status? Speak aloud.", restoreCommand: false }, // Outside the v80 vocabulary.
      { words: "Status? “Answer aloud.”", restoreCommand: false },
      { words: "Status?\n> Answer aloud.", restoreCommand: false },
      { words: "Status?\n    Answer aloud.", restoreCommand: false },
      { words: "Status?\n~~~\nAnswer aloud.\n~~~", restoreCommand: false },
      { words: "Status? `Answer aloud.`", restoreCommand: false },
    ];
    const insert = d.prepare(`INSERT INTO pending_turns (id, note_key, seq, text, state, created_at, updated_at, answer_choice, answer_policy)
      VALUES (?, 'v79', ?, ?, 'queued', 1, 1, 1, 'explicit')`);
    for (const [i, row] of rows.entries()) {
      insert.run(String(i), i, row.words + "\n\n/uploads/build.png");
    }
    d.exec("PRAGMA user_version = 79");
    upgradeDatabaseToCurrentSchema(d);
    const saved = d.prepare("SELECT answer_command, answer_choice FROM pending_turns WHERE id = ?");
    for (const [i, row] of rows.entries()) {
      assert.deepEqual({ ...saved.get(String(i)) }, row.restoreCommand
        ? { answer_command: 1, answer_choice: null }
        : { answer_command: null, answer_choice: 1 }, row.words);
    }
  } finally { d.close(); }
});

test("the v80 upgrade preserves unproven request lines as operator text", () => {
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`DROP INDEX idx_operator_marker_waiting;
      ALTER TABLE operator_request_deliveries DROP COLUMN request_record_id;
      ALTER TABLE operator_request_deliveries DROP COLUMN request_fingerprints;
      ALTER TABLE pending_turns DROP COLUMN operator_fingerprint;
      INSERT INTO operator_request_deliveries (request_id, session_id, channel, delivered_at, request_seen)
        VALUES ('old-request', 'old-session', 'typed', 1, 1);
      PRAGMA user_version = 80`);
    upgradeDatabaseToCurrentSchema(d);
    const row = d.prepare("SELECT request_seen, request_record_id, request_fingerprints FROM operator_request_deliveries WHERE request_id = 'old-request'").get();
    assert.deepEqual({ ...row }, { request_seen: 1, request_record_id: null, request_fingerprints: null });
  } finally { d.close(); }
});

test("v81 upgrade replays the verified user record for native attribution and preserves issued receipts", () => {
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`ALTER TABLE operator_request_deliveries DROP COLUMN native_reply_cursor;
      PRAGMA user_version = 81`);
    const insert = d.prepare(`INSERT INTO operator_request_deliveries
      (request_id, session_id, channel, delivered_at, request_record_id, request_seen, scan_offset, staged_at, receipt)
      VALUES (?, 'sdk:bound', 'typed', 1, 'user-record', 1, 100, ?, ?)`);
    insert.run("unstaged", null, null);
    insert.run("staged", 10, "previous-receipt");
    upgradeDatabaseToCurrentSchema(d);
    const read = d.prepare("SELECT request_record_id, request_seen, scan_offset, receipt FROM operator_request_deliveries WHERE request_id = ?");
    assert.deepEqual({ ...read.get("unstaged") }, { request_record_id: "user-record", request_seen: 0, scan_offset: 0, receipt: null });
    assert.deepEqual({ ...read.get("staged") }, { request_record_id: "user-record", request_seen: 1, scan_offset: 100, receipt: "previous-receipt" });
  } finally { d.close(); }
});

test("v82 deliveries retain their receipts without acquiring a proposed final digest", () => {
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`ALTER TABLE operator_request_deliveries DROP COLUMN proposed_final_hash;
      INSERT INTO operator_request_deliveries (request_id, session_id, channel, delivered_at, staged_at, receipt)
        VALUES ('old-proposal', 'sdk:bound', 'typed', 1, 2, 'issued-receipt');
      PRAGMA user_version = 82`);
    upgradeDatabaseToCurrentSchema(d);
    const row = d.prepare("SELECT proposed_final_hash, receipt FROM operator_request_deliveries WHERE request_id = 'old-proposal'").get();
    assert.deepEqual({ ...row }, { proposed_final_hash: null, receipt: "issued-receipt" });
  } finally { d.close(); }
});

test("v87 pending ordinary Codex replies retain tagged and untagged legacy evidence on upgrade", () => {
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`ALTER TABLE operator_request_deliveries DROP COLUMN legacy_untagged_hash;
      PRAGMA user_version = 87`);
    const insert = d.prepare(`INSERT INTO operator_request_deliveries
      (request_id, session_id, channel, delivered_at, staged_at, native_reply_cursor, legacy_final_hash)
      VALUES (?, 'sdk:codex', 'typed', 1, 2, 'turn:owner', ?)`);
    insert.run("untagged", "provisional-digest");
    insert.run("owned", "owned-digest/message");
    upgradeDatabaseToCurrentSchema(d);
    const read = d.prepare("SELECT legacy_final_hash, legacy_untagged_hash FROM operator_request_deliveries WHERE request_id = ?");
    assert.deepEqual({ ...read.get("untagged") }, { legacy_final_hash: null, legacy_untagged_hash: "provisional-digest" });
    assert.deepEqual({ ...read.get("owned") }, { legacy_final_hash: "owned-digest/message", legacy_untagged_hash: null });
  } finally { d.close(); }
});

test("v97 slots gain both optional install proofs on upgrade", () => {
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`ALTER TABLE worktree_slots DROP COLUMN deps_installed_roots;
      ALTER TABLE worktree_slots DROP COLUMN returned_install_proof;
      PRAGMA user_version = 97`);
    upgradeDatabaseToCurrentSchema(d);
    const column = d.prepare("SELECT name, dflt_value FROM pragma_table_info('worktree_slots') WHERE name = ?");
    for (const name of ["deps_installed_roots", "returned_install_proof"]) {
      assert.deepEqual({ ...column.get(name) }, { name, dflt_value: null });
    }
  } finally { d.close(); }
});

test("v98 slots have no evidence for ordinary files from earlier returns", () => {
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec("ALTER TABLE worktree_slots DROP COLUMN returned_install_proof; PRAGMA user_version = 98");
    upgradeDatabaseToCurrentSchema(d);
    const column = d.prepare("SELECT name, dflt_value FROM pragma_table_info('worktree_slots') WHERE name = ?").get("returned_install_proof");
    assert.deepEqual({ ...column }, { name: "returned_install_proof", dflt_value: null });
  } finally { d.close(); }
});

test("schema 109 gains empty storage tables and preserves units when reopened", () => {
  const { d, path } = freshDatabase();
  upgradeDatabaseToCurrentSchema(d);
  d.exec("DROP TABLE storage_ledger_update; DROP TABLE storage_retained_walk; DROP TABLE storage_top_level_directories; DROP TABLE storage_units; DROP TABLE storage_reconciles; DROP TABLE storage_ledger_adoption; DROP TABLE storage_schedule; PRAGMA user_version = 109");
  upgradeDatabaseToCurrentSchema(d);
  assert.deepEqual(d.prepare("SELECT * FROM storage_ledger_adoption").all(), []);
  assert.deepEqual(d.prepare("SELECT * FROM storage_ledger_update").all(), []);
  assert.deepEqual(d.prepare("SELECT * FROM storage_retained_walk").all(), []);
  assert.deepEqual(d.prepare("SELECT * FROM storage_schedule").all(), []);
  assert.deepEqual(d.prepare("SELECT * FROM storage_units").all(), []);
  assert.deepEqual(d.prepare("SELECT * FROM storage_top_level_directories").all(), []);
  assert.deepEqual(d.prepare("SELECT * FROM storage_reconciles").all(), []);
  d.exec("INSERT INTO storage_units(key, bytes, measured_at, source, walk_ms, interval_ms) VALUES ('archives', 12, 10, 'reconcile', NULL, NULL)");
  d.close();
  const reopened = new DatabaseSync(path);
  try {
    upgradeDatabaseToCurrentSchema(reopened);
    assert.equal(reopened.prepare("SELECT bytes FROM storage_units").get()?.bytes, 12);
  } finally { reopened.close(); }
});

test("older storage attempts and adoptions restore timing without a monotonic sample", async () => {
  const { StorageLedgerStore } = await import("../src/server/storage-ledger-store.ts");
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    const store = new StorageLedgerStore(d, {current: "test", previous: null});
    const id = store.appendReconcile({startedAt: 100, trigger: "manual", nextIntervalMs: 6 * 3600_000, nextIntervalHours: 6});
    d.exec(`ALTER TABLE storage_reconciles DROP COLUMN duration_ms;
      ALTER TABLE storage_ledger_adoption DROP COLUMN duration_ms;
      INSERT INTO storage_ledger_adoption (singleton, started_at, finished_at) VALUES (1, 100, 120)`);
    d.prepare("UPDATE storage_reconciles SET finished_at=90, outcome='complete' WHERE id=?").run(id);
    upgradeDatabaseToCurrentSchema(d);
    assert.equal(store.latestReconcile()?.durationMs, 0);
    assert.equal(store.lastAdoption()?.durationMs, 20);
  } finally { d.close(); }
});

test("existing storage adoptions gain a nullable measured directory on upgrade", () => {
  const {d} = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`ALTER TABLE storage_ledger_adoption DROP COLUMN resolved_root;
      INSERT INTO storage_ledger_adoption (singleton, started_at, finished_at) VALUES (1, 100, 120)`);
    upgradeDatabaseToCurrentSchema(d);
    const saved = d.prepare("SELECT finished_at, resolved_root FROM storage_ledger_adoption").get();
    assert.equal(saved?.finished_at, 120);
    assert.equal(saved?.resolved_root, null);
  } finally { d.close(); }
});

test("an existing ledger recovers its latest adopted walk when the adoption table is introduced", () => {
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`DROP TABLE storage_ledger_adoption;
      INSERT INTO storage_reconciles (started_at, finished_at, trigger, outcome, detail_json) VALUES
        (100, 110, 'manual', 'complete', '{"adopted":true}'),
        (200, 225, 'scheduled', 'partial', '{"adopted":true}'),
        (300, 340, 'manual', 'complete', '{"adopted":false}')`);
    upgradeDatabaseToCurrentSchema(d);
    const row = d.prepare("SELECT started_at, finished_at FROM storage_ledger_adoption").get();
    assert.equal(row?.started_at, 200);
    assert.equal(row?.finished_at, 225);
  } finally {
    d.close();
  }
});

test("a scheduling baseline from before the handoff marker stays untrusted on upgrade", () => {
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`ALTER TABLE storage_schedule DROP COLUMN handed_off;
      INSERT INTO storage_schedule (singleton, baseline, owner_generation) VALUES (1, 1000, 'departed')`);
    upgradeDatabaseToCurrentSchema(d);
    const row = d.prepare("SELECT baseline, owner_generation, handed_off FROM storage_schedule").get()!;
    assert.equal(row.baseline, 1000);
    assert.equal(row.owner_generation, "departed");
    assert.equal(row.handed_off, 0);
  } finally { d.close(); }
});

test("schema 193 gains an empty PR hold budget without rearming consumed work", () => {
  const { d } = freshDatabase();
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`DROP TABLE foreman_pr_hold_claims;
      INSERT INTO foreman_queues (note_key, prompted_consumed_generation, updated_at) VALUES ('held', 22, 1);
      PRAGMA user_version = 193;`);
    upgradeDatabaseToCurrentSchema(d);
    assert.equal(d.prepare("SELECT COUNT(*) AS n FROM foreman_pr_hold_claims").get()?.n, 0);
    assert.equal(d.prepare("SELECT prompted_consumed_generation AS n FROM foreman_queues WHERE note_key = 'held'").get()?.n, 22);
  } finally {
    d.close();
  }
});
