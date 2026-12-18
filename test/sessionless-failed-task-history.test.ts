// Sitrep must read each page in index order and seek past the cursor, even when
// failures share a timestamp and enough history has accumulated to need multiple pages.
import assert from "node:assert/strict";
import type { SQLInputValue } from "node:sqlite";
import test from "node:test";
import { closeDb, openDb, sessionlessFailedTaskPage } from "../src/server/db.ts";

test("sessionless failure history uses an ordered index and seeks to the next page", (t) => {
  const db = openDb();
  t.after(closeDb);
  db.exec(`
    WITH RECURSIVE history(n) AS (
      VALUES (1) UNION ALL SELECT n + 1 FROM history WHERE n < 10000
    )
    INSERT INTO tasks (id, title, intent, kind, agent, repo_root, session_id, status, created_at, updated_at)
    SELECT printf('task-%05d', n), 'Task', '', 'ship', 'claude', '/repo',
      CASE WHEN n % 3 = 0 THEN NULL ELSE 'session-' || n END,
      CASE WHEN n % 4 = 0 THEN 'failed' ELSE 'done' END, n / 60, n
    FROM history
  `);
  const prepare = db.prepare.bind(db);
  const plans: string[] = [];
  t.mock.method(db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    const all = statement.all.bind(statement);
    t.mock.method(statement, "all", (...bindings: SQLInputValue[]) => {
      plans.push(prepare("EXPLAIN QUERY PLAN " + sql).all(...bindings).map((row) => row.detail).join("\n"));
      return all(...bindings);
    });
    return statement;
  });

  const first = sessionlessFailedTaskPage(null);
  assert.deepEqual(first.nextCursor, { createdAt: 162, id: "task-09768" });
  const second = sessionlessFailedTaskPage(first.nextCursor);
  const expectedIds = Array.from({ length: 40 }, (_, index) => `task-${String(9996 - 12 * index).padStart(5, "0")}`);
  assert.deepEqual([...first.tasks, ...second.tasks].map((task) => task.id), expectedIds);
  assert.equal(plans.length, 2);
  assert.match(plans[0]!, /SEARCH tasks USING INDEX idx_tasks_sessionless_failed_history/);
  assert.match(plans[1]!, /SEARCH tasks USING INDEX idx_tasks_sessionless_failed_history .*\(created_at,id\)<\(\?,\?\)/);
  assert.doesNotMatch(plans.join("\n"), /TEMP B-TREE/);
});
