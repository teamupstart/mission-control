import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { tempDir } from "./temp-root.mjs";

test("first post-upgrade card and fleet reads include retained priced, unknown and automation rows", async () => {
  process.env.MISSION_HOME = tempDir("usage-totals-upgrade-");
  const old = new DatabaseSync(join(process.env.MISSION_HOME, "harness.db"));
  old.exec(`CREATE TABLE usage_ledger (
    id INTEGER PRIMARY KEY, note_key TEXT NOT NULL, session_id TEXT, agent TEXT NOT NULL DEFAULT 'claude',
    model_id TEXT NOT NULL, query_source TEXT NOT NULL DEFAULT '', window_end_ns TEXT NOT NULL,
    ts INTEGER NOT NULL, spend_kind TEXT NOT NULL, cost_usd REAL NOT NULL, cost_known INTEGER NOT NULL,
    input INTEGER NOT NULL, output INTEGER NOT NULL DEFAULT 0, cache_read INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0, UNIQUE(note_key,model_id,query_source,window_end_ns));
    INSERT INTO usage_ledger(note_key,model_id,window_end_ns,ts,spend_kind,cost_usd,cost_known,input,output,cache_read,cache_write) VALUES
    ('card','priced','a',100,'session',2.5,1,20,1,2,3), ('card','unknown','b',200,'session',0,0,10,0,0,0),
    ('card','automation-model','headless',300,'automation',1.25,1,40,7,11,13),
    ('headless','sdk','c',300,'session',1.25,1,40,2,3,5);`);
  old.close();
  const { fleetSessionFigures } = await import("./helpers/fleet-ledger.ts");
  const { sessionCostFor, automationSpendSince, openDb, closeDb } = await import("../src/server/db.ts");
  try {
    assert.deepEqual(sessionCostFor("card"), { costUsd: null, basis: "unpriced", pricingModels: ["priced", "unknown"],
      pricingVersions: [], input: 30, output: 1, reasoningOutput: 0, cacheRead: 2, cacheWrite: 3, updatedAt: 200 });
    assert.deepEqual(fleetSessionFigures(100, 300), { estimatedCostToday: null, estimatedBurnPerHour: 0, tokensToday: 36 });
    assert.deepEqual(automationSpendSince(100), [{ role: "card", costUsd: 1.25, tokens: 71, runs: 1 }]);
    const db = openDb();
    db.exec(`UPDATE usage_ledger SET cost_known=0, cache_read=12 WHERE spend_kind='automation'`);
    assert.deepEqual(automationSpendSince(100), [{ role: "card", costUsd: null, tokens: 72, runs: 1 }]);
    db.exec(`INSERT INTO usage_ledger(note_key,model_id,window_end_ns,ts,spend_kind,cost_usd,cost_known,input,output,cache_read,cache_write)
      VALUES ('headless','sdk','later',301,'session',0,0,4,2,3,4)`);
    assert.deepEqual(fleetSessionFigures(300, 300), { estimatedCostToday: 0, estimatedBurnPerHour: 0, tokensToday: 0 });
    db.exec("DELETE FROM usage_ledger WHERE spend_kind='automation' AND window_end_ns='headless'");
    assert.deepEqual(fleetSessionFigures(300, 300), { estimatedCostToday: null, estimatedBurnPerHour: null, tokensToday: 63 });
    db.exec("UPDATE usage_ledger SET cost_known=1, cost_usd=0.5 WHERE window_end_ns='later'");
    assert.deepEqual(fleetSessionFigures(300, 300), { estimatedCostToday: 1.75, estimatedBurnPerHour: 1.75, tokensToday: 63 });
    db.exec(`INSERT INTO usage_ledger(note_key,model_id,window_end_ns,otel_session_id,ts,spend_kind,cost_usd,cost_known,input,output,cache_read,cache_write)
      VALUES ('review','sdk','headless:correction','headless',302,'automation',0.5,1,10,0,0,0)`);
    assert.deepEqual(fleetSessionFigures(300, 300), { estimatedCostToday: 0, estimatedBurnPerHour: 0, tokensToday: 0 });
    assert.deepEqual(automationSpendSince(300), [{ role: "review", costUsd: 0.5, tokens: 10, runs: 1 }]);
  } finally {
    closeDb();
  }
});

test("schema 75 fleet buckets and legacy triggers upgrade without losing or double counting retained spend", async () => {
  const { upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
  const { refreshFleetLedger } = await import("../src/server/fleet-ledger-reader.ts");
  const db = new DatabaseSync(":memory:");
  try {
    upgradeDatabaseToCurrentSchema(db);
    // Keep the v75 global bucket tables, delta view and run-count triggers. Restore
    // the old session/twin triggers before populating the pre-upgrade database.
    db.exec("DROP TABLE fleet_note_buckets; DROP TABLE fleet_attribution_pending; PRAGMA user_version=75");
    for (const [operation, timing, row, sign] of [
      ["insert", "AFTER INSERT", "NEW", 1], ["delete", "AFTER DELETE", "OLD", -1],
      ["update_old", "AFTER UPDATE", "OLD", -1], ["update_new", "AFTER UPDATE", "NEW", 1],
    ] as const) {
      const update = operation.startsWith("update");
      const spendTiming = timing + (update ? " OF ts, spend_kind, note_key, window_end_ns, cost_known, cost_usd, input, output, cache_read, cache_write" : "");
      const whenChanged = update ? " AND (OLD.spend_kind<>NEW.spend_kind OR OLD.window_end_ns<>NEW.window_end_ns)" : "";
      db.exec(`DROP TRIGGER fleet_spend_${operation}; DROP TRIGGER fleet_twin_${operation};
        CREATE TRIGGER fleet_spend_${operation} ${spendTiming} ON usage_ledger BEGIN
          INSERT INTO fleet_usage_delta SELECT ${row}.ts,${row}.spend_kind,
            CASE WHEN ${row}.spend_kind='automation' THEN ${row}.note_key ELSE '' END,
            ${sign},${sign}*${row}.cost_known*${row}.cost_usd,${sign}*(${row}.cost_known=0),
            ${sign}*(${row}.input+${row}.output+${row}.cache_read+${row}.cache_write),0
          WHERE ${row}.spend_kind='automation' OR NOT EXISTS (SELECT 1 FROM usage_ledger
            WHERE spend_kind='automation' AND window_end_ns=${row}.note_key);
        END;
        CREATE TRIGGER fleet_twin_${operation} ${timing} ON usage_ledger WHEN ${row}.spend_kind='automation'${whenChanged} BEGIN
          INSERT INTO fleet_usage_delta SELECT ts,'session','',${-sign}*COUNT(*),${-sign}*SUM(cost_known*cost_usd),
            ${-sign}*SUM(cost_known=0),${-sign}*SUM(input+output+cache_read+cache_write),0
            FROM usage_ledger WHERE spend_kind='session' AND note_key=${row}.window_end_ns AND id<>${row}.id
            AND NOT EXISTS (SELECT 1 FROM usage_ledger WHERE spend_kind='automation' AND window_end_ns=${row}.window_end_ns AND id<>${row}.id)
            GROUP BY ts;
        END;`);
    }
    db.exec(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind,input,cost_usd) VALUES
      ('card','turn',100,'session',40,2),('twin','turn',200,'session',10,0.5),
      ('review','twin',200,'automation',12,0.75)`);
    assert.deepEqual({ ...db.prepare("SELECT tokens,cost FROM fleet_usage_buckets WHERE kind='session' AND shift=56").get() },
      { tokens: 40, cost: 2 });
    upgradeDatabaseToCurrentSchema(db);
    const check = async (tokens: number, cost: number, automation: number) => {
      const figures = await refreshFleetLedger(db, 0, 0);
      assert.deepEqual([figures.tokensToday, figures.estimatedCostToday, figures.estimatedBurnPerHour], [tokens,cost,cost]);
      assert.deepEqual(figures.automation.roles, automation ? [{ role: "review", tokens: 12, costUsd: 0.75, runs: 1 }] : []);
    };
    await check(40, 2, 1);
    db.exec("DELETE FROM usage_ledger WHERE spend_kind='automation'");
    await check(50, 2.5, 0);
    db.exec("INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind,input,cost_usd) VALUES ('review','card',300,'automation',12,0.75)");
    await check(10, 0.5, 1);
  } finally {
    db.close();
  }
});

test("floating-point fleet buckets upgrade from ledger rows with pending attribution and retained PRs", async t => {
  const { upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
  const { readFleetLedger } = await import("../src/server/fleet-usage-totals.ts");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  upgradeDatabaseToCurrentSchema(db);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<64)
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd) SELECT 'paid',i,i,1,0.10 FROM n;
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd) VALUES ('free','one',1,1,0);
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind,cost_usd) VALUES ('review','paid',1,'automation',0.20);
    INSERT INTO inspector_prs(key,url,owner,repo,number,source,state,adopted_at,updated_at)
      VALUES ('pr','','example','repo',1,'hook','closed',1,1)`);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM fleet_attribution_pending").get()!.n, 1);
  // Restore the old on-disk column type and dollar amounts, including partially moved buckets.
  for (const table of ["fleet_note_buckets", "fleet_usage_buckets"]) {
    const schema = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(table)!.sql);
    db.exec(`CREATE TEMP TABLE saved AS SELECT * FROM ${table};
      DROP TABLE ${table}; ${schema.replace("cost INTEGER", "cost REAL")};
      INSERT INTO ${table} SELECT * FROM saved; UPDATE ${table} SET cost=cost/1000000000.0;
      DROP TABLE saved;`);
  }
  db.exec("CREATE INDEX fleet_note_membership ON fleet_note_buckets(note,included,shift,bucket); PRAGMA user_version=80");
  upgradeDatabaseToCurrentSchema(db);
  const read = () => readFleetLedger(db, 0, 0);
  assert.deepEqual([read().estimatedCostToday, read().automation.estimatedCostToday, read().prsToday], [0, 0.2, 1]);
  db.exec("DELETE FROM usage_ledger WHERE spend_kind='automation'");
  assert.equal(read().estimatedCostToday, 6.4);
  upgradeDatabaseToCurrentSchema(db);
  assert.equal(read().estimatedCostToday, 6.4);
  assert.equal(read().prsToday, 1);
});

test("PR counts backfill once and use bounded time buckets across adoption, moves, deletion and rollback", async t => {
  const { upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
  const { adoptedPrCount } = await import("../src/server/fleet-usage-totals.ts");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  upgradeDatabaseToCurrentSchema(db);
  // Restore the pre-upgrade state, with existing spend buckets but no PR counters.
  db.exec(`DROP TRIGGER fleet_adoption_insert; DROP TRIGGER fleet_adoption_delete;
    DROP TRIGGER fleet_adoption_move; PRAGMA user_version=77;`);
  const insert = db.prepare(`INSERT INTO inspector_prs(key,url,owner,repo,number,source,state,adopted_at,updated_at)
    VALUES (?,'','example','repo',1,'hook','closed',?,0) ON CONFLICT(key) DO NOTHING`);
  for (const [key, ts] of [["early", 255], ["same-a", 256], ["same-b", 256], ["later", 65536]] as const) insert.run(key, ts);
  upgradeDatabaseToCurrentSchema(db);
  upgradeDatabaseToCurrentSchema(db);
  const count = (start: number) => adoptedPrCount(db, start);
  const prepare = db.prepare.bind(db);
  const plans: string[] = [];
  const trace = t.mock.method(db, "prepare", (sql: string) => {
    assert.doesNotMatch(sql, /inspector_prs/);
    plans.push(...prepare("EXPLAIN QUERY PLAN " + sql).all({ $kind: "pr_adoption", $start: 256 }).map(r => String(r.detail)));
    return prepare(sql);
  });
  assert.equal(count(256), 3);
  trace.mock.restore();
  assert.equal(plans.filter(p => p.includes("SEARCH fleet_usage_buckets USING PRIMARY KEY")).length, 8, plans.join("\n"));
  assert.ok(!plans.some(p => /SCAN fleet_usage_buckets/.test(p)), plans.join("\n"));
  assert.deepEqual([count(-1), count(255), count(256.5), count(65536), count(65537)], [4,4,1,1,0]);

  db.exec("SAVEPOINT moves");
  insert.run("same-b", 70000);  // Duplicate hook delivery retains its original timestamp.
  insert.run("new", 70000);
  db.exec("UPDATE inspector_prs SET adopted_at=70000 WHERE key='early'; DELETE FROM inspector_prs WHERE key='later'");
  assert.deepEqual([count(0), count(256), count(65536), count(70001)], [4,4,2,0]);
  db.exec("ROLLBACK TO moves; RELEASE moves");
  assert.deepEqual([count(0), count(256), count(65536), count(70000)], [4,3,1,0]);
});

test("a mismatched Persona correction preserves the returned session's earlier OTel spend across upgrade", async t => {
  const { upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
  const { refreshFleetLedger } = await import("../src/server/fleet-ledger-reader.ts");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  upgradeDatabaseToCurrentSchema(db);
  db.exec(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind,input,cost_usd)
    VALUES ('other','earlier',100,'session',30,0.5);
    INSERT INTO usage_ledger(note_key,window_end_ns,otel_session_id,ts,spend_kind,input,cost_usd)
    VALUES ('review','requested:correction','other',101,'automation',10,0.125)`);
  const check = async () => {
    const figures = await refreshFleetLedger(db, 0, 0);
    assert.deepEqual([figures.tokensToday, figures.estimatedCostToday], [30, 0.5]);
    assert.deepEqual(figures.automation.roles, [{ role: "review", tokens: 10, costUsd: 0.125, runs: 1 }]);
  };
  await check();
  // Restore v89's excluded buckets, including a pending move in the old direction.
  db.exec(`UPDATE fleet_note_buckets SET included=0 WHERE note='other';
    INSERT INTO fleet_attribution_pending(note,target) VALUES ('other',0);
    PRAGMA user_version=89`);
  assert.equal((await refreshFleetLedger(db, 0, 0)).tokensToday, 0);
  upgradeDatabaseToCurrentSchema(db);
  await check();
  db.exec(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind,input,cost_usd)
    VALUES ('other automation','other',102,'automation',30,0.5)`);
  assert.equal((await refreshFleetLedger(db, 0, 0)).tokensToday, 0);
  db.exec("DELETE FROM usage_ledger WHERE note_key='other automation'");
  await check();
});

test("retention preview schema 93 upgrades the legacy fleet spend index", async t => {
  const { upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  upgradeDatabaseToCurrentSchema(db);
  db.exec(`CREATE INDEX idx_ledger_automation_window ON usage_ledger(window_end_ns) WHERE spend_kind='automation';
    DROP TRIGGER fleet_spend_insert;
    CREATE TRIGGER fleet_spend_insert AFTER INSERT ON usage_ledger BEGIN
      SELECT window_end_ns FROM usage_ledger INDEXED BY idx_ledger_automation_window WHERE spend_kind='automation';
    END;
    PRAGMA user_version=93`);
  upgradeDatabaseToCurrentSchema(db);
  const index = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?");
  assert.equal(index.get("idx_ledger_automation_window"), undefined);
  assert.ok(index.get("idx_ledger_automation_twin"));
  db.exec("INSERT INTO usage_ledger(note_key,window_end_ns,ts) VALUES ('upgraded','first',100)");
});

test("schema 167 replaces pre-167 fleet triggers and rebuilds buckets so quota-only Gemini rows no longer mark fleet dollar totals unknown", async t => {
  const { CURRENT_DATABASE_SCHEMA_VERSION, upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
  const { readFleetLedger } = await import("../src/server/fleet-usage-totals.ts");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  upgradeDatabaseToCurrentSchema(db);

  // Put the spend triggers back as schema 166 wrote them (quota-only counted as unknown, cost_basis
  // not watched) so rows inserted next poison the buckets exactly as a real pre-167 database did.
  const spendTriggers = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'fleet_spend_%'")
    .all() as Array<{ name: string; sql: string }>;
  assert.equal(spendTriggers.length, 4);
  for (const { name, sql } of spendTriggers) {
    const pre167 = sql
      .replaceAll(" AND NEW.cost_basis <> 'quota-only'", "").replaceAll(" AND OLD.cost_basis <> 'quota-only'", "")
      .replace("cost_known, cost_basis,", "cost_known,");
    assert.notEqual(pre167, sql, `${name} carries the schema 167 predicate`);
    db.exec(`DROP TRIGGER ${name}; ${pre167}`);
  }
  const triggerSql = (name: string) => (db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(name) as { sql: string }).sql;
  assert.doesNotMatch(triggerSql("fleet_spend_insert"), /quota-only/);
  assert.doesNotMatch(triggerSql("fleet_spend_update_new"), /cost_basis/);

  db.exec(`INSERT INTO usage_ledger(note_key,agent,model_id,window_end_ns,ts,spend_kind,cost_usd,cost_basis,cost_known,input,output,cache_read,cache_write) VALUES
    ('paid','gemini','gemini-4-hydrogen-xhigh','t1',100,'session',1.25,'api-equivalent',1,100,20,30,0),
    ('quota','gemini','gemini-4-hydrogen-xhigh','t2',200,'session',0,'quota-only',0,400,50,600,0);
    INSERT INTO inspector_prs(key,url,owner,repo,number,source,state,adopted_at,updated_at)
      VALUES ('pr-167','','example','repo',1,'hook','closed',150,150);
    PRAGMA user_version = 166`);
  assert.equal(readFleetLedger(db, 0, 0).estimatedCostToday, null, "pre-167 triggers poison the fleet total");

  upgradeDatabaseToCurrentSchema(db);
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, CURRENT_DATABASE_SCHEMA_VERSION);
  assert.match(triggerSql("fleet_spend_insert"), /quota-only/);
  assert.match(triggerSql("fleet_spend_update_new"), /cost_basis/);
  const healed = readFleetLedger(db, 0, 0);
  assert.equal(healed.estimatedCostToday, 1.25);
  assert.equal(healed.estimatedBurnPerHour, 1.25);
  assert.equal(healed.tokensToday, 1200);
  assert.equal(healed.prsToday, 1);

  // A quota-only turn recorded after the upgrade keeps the fleet total known: the replaced triggers hold.
  db.exec(`INSERT INTO usage_ledger(note_key,agent,model_id,window_end_ns,ts,spend_kind,cost_usd,cost_basis,cost_known,input,output,cache_read,cache_write) VALUES
    ('quota-later','gemini','gemini-4-hydrogen-xhigh','t3',250,'session',0,'quota-only',0,10,5,0,0)`);
  const afterNewTurn = readFleetLedger(db, 0, 0);
  assert.equal(afterNewTurn.estimatedCostToday, 1.25);
  assert.equal(afterNewTurn.tokensToday, 1215);

  // Changing cost_basis between quota-only and unpriced updates fleet unknown state via the trigger.
  db.exec("UPDATE usage_ledger SET cost_basis = 'unpriced' WHERE note_key = 'quota'");
  assert.equal(readFleetLedger(db, 0, 0).estimatedCostToday, null);
  db.exec("UPDATE usage_ledger SET cost_basis = 'quota-only' WHERE note_key = 'quota'");
  assert.equal(readFleetLedger(db, 0, 0).estimatedCostToday, 1.25);
});

test("the automation twin probe seeks its expression index for every caller shape", async t => {
  const { upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
  const { automationTwinKey, sessionHasNoAutomationTwin } = await import("../src/server/fleet-session-attribution.ts");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  upgradeDatabaseToCurrentSchema(db);
  // A TEXT column on the probe side gives the indexed expression TEXT affinity, and the planner
  // then SCANs every automation row per probed row: six minutes for the schema 167 rebuild on a
  // 256k-row ledger. These are the shapes the backfills, triggers and reads pass.
  const probes = [
    ["usage_ledger.note_key", "SELECT 1 FROM usage_ledger WHERE spend_kind='session' AND"],
    ["r.otel_session_id", "SELECT 1 FROM usage_ledger r WHERE r.spend_kind='automation' AND"],
    [automationTwinKey("r"), "SELECT 1 FROM usage_ledger r WHERE r.spend_kind='automation' AND"],
  ] as const;
  for (const [probe, outer] of probes) {
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${outer} ${sessionHasNoAutomationTwin(probe)}`).all() as Array<{ detail: string }>)
      .map(row => row.detail);
    assert.ok(
      plan.includes("SEARCH automation USING INDEX idx_ledger_automation_twin (<expr>=?)"),
      `${probe} seeks the twin index: ${plan.join(" | ")}`,
    );
  }
});
