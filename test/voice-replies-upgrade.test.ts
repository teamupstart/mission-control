import { test, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// Schema 126 (`voice-inbox-replies`): a database written by the previous build gains the Replies
// tables and the nullable `reports.request_id` without losing a report or a delivery, an upgraded
// report binds to nothing, and a database already at 126 opens again unchanged with its Replies.

const home = tempDir("mission-voice-replies-upgrade-");
process.env.HARNESS_HOME = join(home, "state");
const { CURRENT_DATABASE_SCHEMA_VERSION, upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");

after(() => rmSync(home, { recursive: true, force: true }));

const columns = (d: DatabaseSync, table: string) =>
  (d.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(column => column.name);
const exists = (d: DatabaseSync, name: string) => !!d.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(name);

test("a schema 125 database gains the Replies tables and reports.request_id, keeping its rows", () => {
  const d = new DatabaseSync(join(home, "upgrade.db"));
  try {
    upgradeDatabaseToCurrentSchema(d);
    // Roll back to what the previous build wrote: no Replies tables, no request binding.
    d.exec(`INSERT INTO reports (id, session_id, author_key, author_name, title, body, root_id, version, created_at, root_created_at)
              VALUES ('r-1', 's-1', 'session:s-1', 'Finch', 'CI fixed', 'Done.', 'r-1', 1, 1, 1);
            INSERT INTO operator_request_deliveries (request_id, session_id, channel, delivered_at, caller_identity)
              VALUES ('req-1', 's-1', 'voice', 1, 'id-1');
            DROP TABLE voice_replies; DROP TABLE reply_mutes;
            DROP INDEX idx_reports_request; ALTER TABLE reports DROP COLUMN request_id;
            PRAGMA user_version = 125`);
    assert.ok(!exists(d, "voice_replies") && !columns(d, "reports").includes("request_id"));
    upgradeDatabaseToCurrentSchema(d);
    assert.equal((d.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, CURRENT_DATABASE_SCHEMA_VERSION);
    assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 128);
    assert.ok(exists(d, "voice_replies") && exists(d, "reply_mutes") && exists(d, "idx_reports_request"));
    assert.equal((d.prepare("SELECT COUNT(*) AS n FROM voice_replies").get() as { n: number }).n, 0, "nothing filed retroactively");
    const report = d.prepare("SELECT title, request_id FROM reports WHERE id = 'r-1'").get() as { title: string; request_id: string | null };
    assert.deepEqual({ ...report }, { title: "CI fixed", request_id: null }, "an upgraded report binds to nothing");
    assert.ok(d.prepare("SELECT 1 FROM operator_request_deliveries WHERE request_id = 'req-1'").get());
  } finally { d.close(); }
});

test("a database already at 126 reopens with its Replies and their times unchanged", () => {
  const path = join(home, "reopen.db");
  let d = new DatabaseSync(path);
  upgradeDatabaseToCurrentSchema(d);
  d.exec(`INSERT INTO voice_replies (request_id, session_id, state, staged_at, confirmed_at, filed_at, written_text)
            VALUES ('kept', 's-1', 'filed', 5, 6, 7, 'CI passed.');
          INSERT INTO reply_mutes (source_key, author_name, muted_at) VALUES ('session:s-1', 'Finch', 8)`);
  d.close();
  d = new DatabaseSync(path);
  try {
    upgradeDatabaseToCurrentSchema(d);
    assert.deepEqual({ ...d.prepare("SELECT state, staged_at, confirmed_at, filed_at, written_text FROM voice_replies").get() as object },
      { state: "filed", staged_at: 5, confirmed_at: 6, filed_at: 7, written_text: "CI passed." });
    assert.equal((d.prepare("SELECT COUNT(*) AS n FROM reply_mutes").get() as { n: number }).n, 1);
  } finally { d.close(); }
});

// Schema 128 (`voice-answer-length`): a database written at 127 gains the nullable answer level on
// queued messages and deliveries. Existing rows keep every field and read as Brief (null).
test("a schema 127 database gains the answer level columns, and its deliveries read as Brief", () => {
  const d = new DatabaseSync(join(home, "answer-level.db"));
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`ALTER TABLE operator_request_deliveries DROP COLUMN answer_level;
            ALTER TABLE pending_turns DROP COLUMN answer_level;
            INSERT INTO operator_request_deliveries (request_id, session_id, channel, delivered_at, caller_identity, answer_policy)
              VALUES ('req-127', 's-1', 'voice', 1, 'id-1', 'questions');
            PRAGMA user_version = 127`);
    assert.ok(!columns(d, "operator_request_deliveries").includes("answer_level"));
    upgradeDatabaseToCurrentSchema(d);
    assert.equal((d.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, CURRENT_DATABASE_SCHEMA_VERSION);
    assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 128, "schema 128 added the answer level");
    assert.ok(columns(d, "operator_request_deliveries").includes("answer_level") && columns(d, "pending_turns").includes("answer_level"));
    assert.deepEqual({ ...d.prepare("SELECT answer_policy, answer_level FROM operator_request_deliveries WHERE request_id = 'req-127'").get() as object },
      { answer_policy: "questions", answer_level: null });
  } finally { d.close(); }
});

// Schema 129 (`voice-inbox-replies`, Phase 4): a database written at 128 gains the nullable follow-up
// task and reply request on each Reply. A Reply filed before keeps every field and names neither.
test("a schema 128 database gains a Reply's follow-up task and reply request, and its Replies keep their fields", () => {
  const d = new DatabaseSync(join(home, "reply-answers.db"));
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`DROP INDEX idx_voice_replies_follow_up; DROP INDEX idx_voice_replies_reply_request;
            ALTER TABLE voice_replies DROP COLUMN follow_up_task_id;
            ALTER TABLE voice_replies DROP COLUMN reply_request_id;
            INSERT INTO voice_replies (request_id, session_id, state, staged_at, confirmed_at, filed_at, written_text)
              VALUES ('filed-128', 's-1', 'filed', 5, 6, 7, 'CI passed.');
            PRAGMA user_version = 128`);
    assert.ok(!columns(d, "voice_replies").includes("follow_up_task_id"));
    upgradeDatabaseToCurrentSchema(d);
    assert.equal((d.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, CURRENT_DATABASE_SCHEMA_VERSION);
    assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 129, "schema 129 added the Reply answer columns");
    assert.ok(columns(d, "voice_replies").includes("follow_up_task_id") && columns(d, "voice_replies").includes("reply_request_id"));
    assert.ok(exists(d, "idx_voice_replies_follow_up") && exists(d, "idx_voice_replies_reply_request"));
    assert.deepEqual({ ...d.prepare("SELECT state, filed_at, written_text, follow_up_task_id, reply_request_id FROM voice_replies").get() as object },
      { state: "filed", filed_at: 7, written_text: "CI passed.", follow_up_task_id: null, reply_request_id: null });
  } finally { d.close(); }
});

test("upgrading from schema 152 keeps held replies and their read marks with the original brief budget", () => {
  const d = new DatabaseSync(join(home, "held-answers.db"));
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`ALTER TABLE voice_call_holds DROP COLUMN spoken_level;
            INSERT INTO voice_call_holds (id, held_at, speaker, name, voice_id, kind, text, estimated_ms, read_at)
              VALUES ('held', 1, 'session:s-1', 'Finch', 'voice', 'reply', 'CI passed.', 1000, 2);
            PRAGMA user_version = 152`);
    upgradeDatabaseToCurrentSchema(d);
    assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 153);
    assert.equal((d.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, CURRENT_DATABASE_SCHEMA_VERSION);
    assert.deepEqual({ ...d.prepare("SELECT text, read_at, spoken_level FROM voice_call_holds").get() },
      { text: "CI passed.", read_at: 2, spoken_level: null });
  } finally { d.close(); }
});

test("upgrading from schema 157 adds Phase 2 nullable reply, hold-proof and diagnostic columns without altering old rows", () => {
  const d = new DatabaseSync(join(home, "focused-inbox-phase2.db"));
  try {
    upgradeDatabaseToCurrentSchema(d);
    d.exec(`DROP INDEX idx_voice_replies_held_line;
            DROP INDEX idx_voice_call_holds_reply_request;
            ALTER TABLE voice_replies DROP COLUMN conversation_key;
            ALTER TABLE voice_replies DROP COLUMN filing_policy;
            ALTER TABLE voice_replies DROP COLUMN coverage_complete;
            ALTER TABLE voice_replies DROP COLUMN delivery_reason;
            ALTER TABLE voice_replies DROP COLUMN held_line_id;
            ALTER TABLE voice_call_holds DROP COLUMN reply_request_id;
            ALTER TABLE voice_call_holds DROP COLUMN reply_conversation_key;
            ALTER TABLE voice_call_holds DROP COLUMN reply_spoken_version;
            ALTER TABLE voice_call_holds DROP COLUMN reply_coverage_complete;
            ALTER TABLE voice_call_holds DROP COLUMN reply_filing_policy;
            ALTER TABLE voice_call_holds DROP COLUMN reply_render_fingerprint;
            ALTER TABLE voice_call_holds DROP COLUMN reply_playback_finished_at;
            ALTER TABLE voice_call_holds DROP COLUMN reply_proof_epoch;
            ALTER TABLE voice_call_hold_state DROP COLUMN proof_epoch;
            ALTER TABLE operator_request_deliveries DROP COLUMN reply_outcome;
            ALTER TABLE operator_request_deliveries DROP COLUMN reply_outcome_at;
            ALTER TABLE operator_request_deliveries DROP COLUMN reply_failure_author;
            ALTER TABLE operator_request_deliveries DROP COLUMN reply_failure_dismissed_at;
            INSERT INTO voice_replies (request_id, session_id, caller_identity, state, staged_at, confirmed_at, filed_at, written_text)
              VALUES ('legacy-reply', 's-1', '[null,"native-1","/repo","ep-1",null]', 'filed', 10, 11, 12, 'Old reply.');
            INSERT INTO voice_call_holds (id, held_at, speaker, name, voice_id, kind, text, estimated_ms, read_at)
              VALUES ('legacy-hold', 20, 'session:s-1', 'Finch', 'supertonic-3/F1', 'reply', 'Old held line.', 1000, NULL);
            INSERT INTO operator_request_deliveries (request_id, session_id, channel, delivered_at, caller_identity)
              VALUES ('legacy-reply', 's-1', 'voice', 9, '[null,"native-1","/repo","ep-1",null]');
            PRAGMA user_version = 157`);
    assert.ok(!columns(d, "voice_replies").includes("conversation_key"));
    assert.ok(!columns(d, "voice_call_holds").includes("reply_request_id"));
    assert.ok(!columns(d, "operator_request_deliveries").includes("reply_outcome"));
    upgradeDatabaseToCurrentSchema(d);
    assert.equal((d.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, CURRENT_DATABASE_SCHEMA_VERSION);
    assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 158);
    assert.ok(exists(d, "idx_voice_replies_held_line") && exists(d, "idx_voice_call_holds_reply_request"));
    const replyRow = d.prepare("SELECT written_text, conversation_key, filing_policy, coverage_complete, delivery_reason, held_line_id FROM voice_replies WHERE request_id = 'legacy-reply'").get() as Record<string, unknown>;
    assert.deepEqual({ ...replyRow }, {
      written_text: "Old reply.",
      conversation_key: null,
      filing_policy: null,
      coverage_complete: null,
      delivery_reason: null,
      held_line_id: null,
    });
    const holdRow = d.prepare("SELECT text, reply_request_id, reply_render_fingerprint, reply_playback_finished_at, reply_proof_epoch FROM voice_call_holds WHERE id = 'legacy-hold'").get() as Record<string, unknown>;
    assert.deepEqual({ ...holdRow }, { text: "Old held line.", reply_request_id: null, reply_render_fingerprint: null, reply_playback_finished_at: null, reply_proof_epoch: null });
    assert.ok(columns(d, "voice_call_hold_state").includes("proof_epoch"));
    const deliveryRow = d.prepare("SELECT reply_outcome, reply_outcome_at, reply_failure_author, reply_failure_dismissed_at FROM operator_request_deliveries WHERE request_id = 'legacy-reply'").get() as Record<string, unknown>;
    assert.deepEqual({ ...deliveryRow }, { reply_outcome: null, reply_outcome_at: null, reply_failure_author: null, reply_failure_dismissed_at: null });
  } finally { d.close(); }
});
