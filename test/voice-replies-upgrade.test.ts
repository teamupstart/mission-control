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
    assert.ok(CURRENT_DATABASE_SCHEMA_VERSION >= 126);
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
