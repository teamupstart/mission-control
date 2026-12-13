import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-fleet-cost-cache-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, recordDriverSessionUsage } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");

function recordTokens(noteKey: string, turnId: string, input: number): void {
  recordDriverSessionUsage({
    noteKey,
    sessionId: null,
    agent: "claude",
    turnId,
    ts: Date.now(),
    models: [{
      modelId: "claude-opus-5-5",
      input,
      output: 0,
      reasoningOutput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reportedCostUsd: null,
    }],
  });
}

test("snapshots reuse the fleet ledger figures until usage is committed through the registry", () => {
  const registry = new Registry();
  assert.equal(registry.snapshot().fleetCost?.tokensToday, 0);

  // Written behind the registry's back: the cached figures must not rescan the ledger for it.
  recordTokens("note-a", "turn-1", 1_000);
  assert.equal(registry.snapshot().fleetCost?.tokensToday, 0);

  // A durable usage commit refreshes the figures at once, without waiting out the cache.
  registry.applyDurableUsage("note-a");
  assert.equal(registry.snapshot().fleetCost?.tokensToday, 1_000);
});

test("sessionList returns the sessions exactly as the snapshot shapes them", () => {
  const registry = new Registry();
  assert.deepEqual(registry.sessionList(), registry.snapshot().sessions);
});

test("fleet snapshot sums priced automation roles and keeps token totals when one role is unpriced", async () => {
  const { openDb } = await import("../src/server/db.ts");
  const registry = new Registry();
  const automation = () => registry.snapshot().fleetCost!.automation;
  assert.deepEqual(automation(), { estimatedCostToday: 0, tokensToday: 0, roles: [] });
  const insert = openDb().prepare(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind,cost_known,cost_usd,input)
    VALUES (?,?,?,'automation',?,?,?)`);
  const now = Date.now();
  insert.run("review", "review-run", now, 1, 1.5, 20);
  insert.run("audit", "audit-run", now, 1, 0.5, 10);
  registry.applyAutomationUsage();
  assert.deepEqual(automation(), { estimatedCostToday: 2, tokensToday: 30, roles: [
    { role: "review", costUsd: 1.5, tokens: 20, runs: 1 }, { role: "audit", costUsd: 0.5, tokens: 10, runs: 1 },
  ] });
  insert.run("audit", "unknown", now, 0, 0, 12);
  registry.applyAutomationUsage();
  assert.deepEqual(automation(), { estimatedCostToday: null, tokensToday: 42, roles: [
    { role: "review", costUsd: 1.5, tokens: 20, runs: 1 }, { role: "audit", costUsd: null, tokens: 22, runs: 2 },
  ] });
});

test("fleet windows track replacements, twin adoption and removal, run maxima and rollback across bucket boundaries", async () => {
  const { fleetSessionFigures } = await import("./helpers/fleet-ledger.ts");
  const { automationSpendSince, openDb } = await import("../src/server/db.ts");
  const db = openDb();
  db.exec("BEGIN");
  try {
    db.exec(`DELETE FROM usage_ledger;
      INSERT INTO usage_ledger(note_key,model_id,window_end_ns,ts,spend_kind,input,cost_usd) VALUES
      ('twin','a','otel',65535,'session',5,0.25), ('card','a','turn',65536,'session',10,0.5)`);
    const check = () => {
      for (const start of [-1, 0, 255, 256, 65535, 65536, 65537, 2 ** 32, 2 ** 40 + 1]) {
        const session = db.prepare(`SELECT SUM(input) AS tokens, SUM(cost_usd) AS cost FROM usage_ledger
          WHERE spend_kind='session' AND ts>=? AND note_key NOT IN
          (SELECT window_end_ns FROM usage_ledger WHERE spend_kind='automation')`).get(start)!;
        assert.deepEqual(fleetSessionFigures(start, start), { tokensToday: session.tokens ?? 0,
          estimatedCostToday: session.cost ?? 0, estimatedBurnPerHour: session.cost ?? 0 });
        const roles = db.prepare(`SELECT note_key AS role, SUM(cost_usd) AS costUsd, SUM(input) AS tokens,
          COUNT(DISTINCT window_end_ns) AS runs FROM usage_ledger WHERE ts>=? AND spend_kind='automation'
          GROUP BY note_key ORDER BY costUsd DESC, tokens DESC, role`).all(start);
        assert.deepEqual(automationSpendSince(start), roles.map(r => ({ ...r })));
      }
    };
    check();
    db.exec(`INSERT INTO usage_ledger(note_key,model_id,window_end_ns,ts,spend_kind,input,cost_usd) VALUES
      ('bot','a','twin',255,'automation',4,0.5), ('bot','b','twin',65536,'automation',8,0.75)`);
    check();
    db.exec("UPDATE usage_ledger SET ts=1099511627777, cost_usd=1 WHERE spend_kind='automation' AND model_id='a'");
    check();
    const beforeSession = fleetSessionFigures(255, 65536);
    const beforeRoles = automationSpendSince(255);
    db.exec("SAVEPOINT edit; UPDATE usage_ledger SET spend_kind='session', note_key='twin' WHERE spend_kind='automation' AND model_id='a'");
    check();
    db.exec("ROLLBACK TO edit; RELEASE edit");
    assert.deepEqual(fleetSessionFigures(255, 65536), beforeSession);
    assert.deepEqual(automationSpendSince(255), beforeRoles);
    check();
    db.exec("DELETE FROM usage_ledger WHERE spend_kind='automation'");
    check();
  } finally {
    db.exec("ROLLBACK");
  }
});

test("a dashboard connecting across midnight awaits the new day while a concurrent attribution read is in flight", async t => {
  const { openDb } = await import("../src/server/db.ts");
  const db = openDb();
  const midnight = new Date(2026, 5, 11).getTime();
  let now = midnight - 1;
  t.mock.method(Date, "now", () => now);
  db.exec("DELETE FROM usage_ledger");
  const add = db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<300)
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd) SELECT ?,i,? - i,1,1 FROM n`);
  for (const key of ["older-a", "older-b", "visible"]) add.run(key, midnight);
  db.prepare(`INSERT INTO usage_ledger(note_key,window_end_ns,ts,spend_kind) VALUES
    ('review','older-a',?,'automation'), ('review','older-b',?,'automation')`).run(now, now);
  const registry = new Registry();
  registry.applyAutomationUsage();
  now = midnight + 1;
  const { fleetCost } = await registry.snapshotForStream();
  assert.equal(fleetCost?.tokensToday, 0);
  assert.equal(fleetCost.estimatedBurnPerHour, 300);
  assert.deepEqual(fleetCost.automation.roles, []);
});
