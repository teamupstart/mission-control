import { fleetSessionFigures } from "./helpers/fleet-ledger.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFleetLedger } from "../src/server/fleet-usage-totals.ts";
import { closeDb, openDb, sessionCostFor } from "../src/server/db.ts";
import { reconcileFleetAttributionSlice } from "../src/server/fleet-session-attribution.ts";

test("first and last automation membership stay exact across bounded reconciliation, restart, new usage and rollback", t => {
  let db = openDb();
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4096)
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd)
      SELECT 'conversation',i,100000+i,1,0.25 FROM n`);
  const adopt = (run: string) => db.prepare(`INSERT INTO usage_ledger(note_key,model_id,window_end_ns,ts,spend_kind)
    VALUES ('review',?,'conversation',200000,'automation')`).run(run);
  const release = (run: string) => db.prepare("DELETE FROM usage_ledger WHERE note_key='review' AND model_id=?").run(run);
  const changes = () => Number(db.prepare("SELECT total_changes() AS n").get()!.n);
  const countBuckets = (included: number) => Number(db.prepare(
    "SELECT COUNT(*) AS n FROM fleet_note_buckets WHERE note='conversation' AND included=?",
  ).get(included)!.n);
  const figures = () => fleetSessionFigures(0, 102049);
  const initial = figures();
  assert.deepEqual(initial, { tokensToday: 4096, estimatedCostToday: 1024, estimatedBurnPerHour: 512 });
  const mutations = changes();
  adopt("a");
  assert.ok(changes() - mutations < 128, "the adoption did not rewrite historic buckets");
  const prepare = db.prepare.bind(db);
  const plans: string[] = [];
  const inspect = t.mock.method(db, "prepare", (sql: string) => {
    if (sql.includes("CROSS JOIN fleet_note_buckets") && sql.includes("$start")) {
      plans.push(...prepare("EXPLAIN QUERY PLAN " + sql).all({ $kind: "session", $start: 102049 }).map(row => String(row.detail)));
    }
    return prepare(sql);
  });
  assert.deepEqual(figures(), { tokensToday: 0, estimatedCostToday: 0, estimatedBurnPerHour: 0 });
  inspect.mock.restore();
  assert.ok(plans.some(p => p.includes("SEARCH b USING INDEX fleet_note_membership") && p.includes("bucket>")), plans.join("\n"));
  assert.ok(!plans.some(p => /SCAN b\b/.test(p)), plans.join("\n"));
  assert.equal(countBuckets(0), 16, "only the foreground slice moved, and reads are already exact");
  assert.equal(reconcileFleetAttributionSlice(db), true);
  assert.equal(countBuckets(0), 16 + 64, "one slice moved exactly its budget");
  closeDb();
  db = openDb();
  adopt("b");
  release("a");
  assert.deepEqual(figures(), { tokensToday: 0, estimatedCostToday: 0, estimatedBurnPerHour: 0 });
  db.exec(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd) VALUES
    ('conversation','fresh',200000,8,2);
    UPDATE usage_ledger SET input=3 WHERE note_key='conversation' AND window_end_ns='1'`);
  assert.equal(sessionCostFor("conversation")?.input, 4106);
  assert.equal(figures().tokensToday, 0);
  db.exec("SAVEPOINT release");
  const beforeRelease = changes();
  release("b");
  assert.ok(changes() - beforeRelease < 128, "the release did not rewrite historic buckets");
  const restored = { tokensToday: 4106, estimatedCostToday: 1026, estimatedBurnPerHour: 514 };
  assert.deepEqual(figures(), restored);
  reconcileFleetAttributionSlice(db);
  db.exec("ROLLBACK TO release; RELEASE release");
  assert.deepEqual(figures(), { tokensToday: 0, estimatedCostToday: 0, estimatedBurnPerHour: 0 });
  release("b");
  while (reconcileFleetAttributionSlice(db)) assert.deepEqual(figures(), restored);
  assert.deepEqual(figures(), restored);
  assert.equal(countBuckets(0), 0);
});

test("attributing both paid sessions leaves exactly zero spend for the free session", () => {
  const db = openDb();
  db.exec(`SAVEPOINT fractional_spend`);
  try {
    db.exec(`DELETE FROM usage_ledger;
      INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd) VALUES
      ('one','1',100,1,0.10), ('two','2',100,1,0.20), ('free','3',100,1,0)`);
    const figures = () => fleetSessionFigures(0, 0);
    assert.equal(figures().estimatedCostToday, 0.30);
    db.exec(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind) VALUES
      ('review','one',200,'automation'), ('review','two',200,'automation')`);
    assert.deepEqual(figures(), { estimatedCostToday: 0, estimatedBurnPerHour: 0, tokensToday: 1 });
    db.exec("DELETE FROM usage_ledger WHERE spend_kind='automation'");
    assert.equal(figures().estimatedCostToday, 0.30);
  } finally {
    db.exec("ROLLBACK TO fractional_spend; RELEASE fractional_spend");
  }
});

test("a fleet ledger read applies the pending corrections visible in its own WAL snapshot", t => {
  const db = openDb();
  db.exec(`DELETE FROM usage_ledger;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<256)
      INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd) SELECT 'session',i,i,1,0.25 FROM n;
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind,input,cost_usd)
      VALUES ('review','session',256,'automation',10,1)`);
  const reader = new DatabaseSync(db.location()!, { readOnly: true });
  t.after(() => reader.close());
  reader.exec("BEGIN");
  assert.ok(reader.prepare("SELECT 1 FROM fleet_attribution_pending WHERE note='session'").get());
  db.exec("DELETE FROM usage_ledger WHERE spend_kind='automation'");
  const before = readFleetLedger(reader, 1, 129);
  assert.deepEqual([before.tokensToday, before.estimatedCostToday, before.estimatedBurnPerHour, before.automation.tokensToday],
    [0, 0, 0, 10]);
  reader.exec("COMMIT");
  const after = readFleetLedger(reader, 1, 129);
  assert.deepEqual([after.tokensToday, after.estimatedCostToday, after.estimatedBurnPerHour, after.automation.tokensToday],
    [256, 64, 32, 0]);
});

test("a standalone fleet ledger read keeps totals on one snapshot across a concurrent commit", t => {
  const db = openDb();
  db.exec(`DELETE FROM usage_ledger;
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind,input,cost_usd)
      VALUES ('session','turn',200,'session',8,2),('review','run',200,'automation',12,3)`);
  const reader = new DatabaseSync(db.location()!, { readOnly: true });
  t.after(() => reader.close());
  const prepare = reader.prepare.bind(reader);
  let writerCommitted = false;
  t.mock.method(reader, "prepare", (sql: string) => {
    const statement = prepare(sql);
    if (!writerCommitted && sql.includes("CROSS JOIN fleet_note_buckets")) {
      const get = statement.get.bind(statement);
      t.mock.method(statement, "get", (...args: Parameters<typeof get>) => {
        const row = get(...args);
        // The day window has established the reader's WAL snapshot. Commit
        // before the hourly and automation windows execute on that connection.
        db.exec("DELETE FROM usage_ledger");
        writerCommitted = true;
        return row;
      });
    }
    return statement;
  });
  const first = readFleetLedger(reader, 100, 100);
  assert.ok(writerCommitted);
  assert.deepEqual([first.automation.tokensToday, first.tokensToday, first.estimatedCostToday, first.estimatedBurnPerHour],
    [12, 8, 2, 2]);
  assert.equal(reader.isTransaction, false);
  const second = readFleetLedger(reader, 100, 100);
  assert.deepEqual([second.automation.tokensToday, second.tokensToday, second.estimatedCostToday], [0, 0, 0]);
});

test("a failed fleet ledger read releases its own transaction and preserves a caller's transaction", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const read = () => readFleetLedger(db, 1, 1);
  assert.throws(read, /no such table: fleet_/);
  assert.equal(db.isTransaction, false);
  db.exec("BEGIN; CREATE TABLE marker(id INTEGER)");
  assert.throws(read, /no such table: fleet_/);
  assert.equal(db.isTransaction, true);
  assert.doesNotThrow(() => db.exec("INSERT INTO marker VALUES (1)"));
  db.exec("ROLLBACK");
});

test("a normal fleet read drains concurrent attributions automatically and keeps exact totals", async t => {
  const { refreshFleetLedger } = await import("../src/server/fleet-ledger-reader.ts");
  const db = openDb();
  db.exec("DELETE FROM usage_ledger");
  const insert = db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<320)
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd) SELECT ?,i,i,1,0.25 FROM n`);
  const adopt = db.prepare("INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind,input,cost_usd) VALUES ('review',?,320,'automation',2,1)");
  const sessions = 12;
  for (let i = 0; i < sessions; i++) { insert.run("attributed-" + i); adopt.run("attributed-" + i); }
  insert.run("untouched");
  const queued = () => Number(db.prepare("SELECT COUNT(*) AS n FROM fleet_attribution_pending").get()!.n);
  assert.equal(queued(), sessions);
  const prepare = db.prepare.bind(db);
  t.mock.method(db, "prepare", (sql: string) => {
    if (sql.includes("CROSS JOIN fleet_note_buckets") && sql.includes("$start")) {
      assert.ok(queued() <= 1, "an unbounded correction reached the daemon connection");
    }
    return prepare(sql);
  });
  const read = () => refreshFleetLedger(db, 1, 161);
  const check = async (result: ReturnType<typeof read>) => {
    const figures = await result;
    assert.deepEqual([figures.tokensToday, figures.estimatedCostToday, figures.estimatedBurnPerHour], [320,80,40]);
    assert.deepEqual(figures.automation.roles, [{ role: "review", costUsd: sessions, tokens: sessions * 2, runs: sessions }]);
  };
  const first = read();
  assert.ok(first instanceof Promise);
  await check(first);
  // Only observe the queue. One normal read must have scheduled every later slice itself.
  const deadline = performance.now() + 5000;
  while (queued() && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(queued(), 0);
  const settled = read();
  assert.ok(!(settled instanceof Promise));
  await check(settled);
});

test("a scheduled reconciliation failure rolls back the slice and a later fleet read restarts the drain", async t => {
  const db = openDb();
  db.exec(`DELETE FROM usage_ledger;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<220)
      INSERT INTO usage_ledger(note_key,window_end_ns,ts,input) SELECT 'retry',i,i,1 FROM n;
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind) VALUES ('review','retry',220,'automation')`);
  const remaining = () => Number(db.prepare("SELECT COUNT(*) AS n FROM fleet_note_buckets WHERE note='retry' AND included=1").get()!.n);
  const before = remaining();
  assert.ok(before > 64);
  const exec = db.exec.bind(db);
  const fault = t.mock.method(db, "exec", (sql: string) => {
    if (sql === "RELEASE fleet_attribution_slice") {
      assert.equal(remaining(), before - 64);
      throw new Error("injected failure before release");
    }
    exec(sql);
  });
  const logged = t.mock.method(console, "error", () => {});
  const figures = () => fleetSessionFigures(1, 110);
  assert.deepEqual(figures(), { estimatedCostToday: 0, estimatedBurnPerHour: 0, tokensToday: 0 });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0]!.arguments[1]), /injected failure before release/);
  fault.mock.restore();
  assert.equal(remaining(), before);
  assert.equal(db.prepare("SELECT target FROM fleet_attribution_pending WHERE note='retry'").get()?.target, 0);
  assert.deepEqual(figures(), { estimatedCostToday: 0, estimatedBurnPerHour: 0, tokensToday: 0 });
  const deadline = performance.now() + 5000;
  while (remaining() && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(remaining(), 0);
  assert.equal(db.prepare("SELECT 1 FROM fleet_attribution_pending").get(), undefined);
  assert.deepEqual(figures(), { estimatedCostToday: 0, estimatedBurnPerHour: 0, tokensToday: 0 });
});
