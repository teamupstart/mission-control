import { setImmediate as nextTurn } from "node:timers/promises";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";

// What is at stake: the difference between "we were not told" and "it cost nothing".
//
// Those are different claims and only one of them is ever true of a session with no ledger
// rows, but SQL will happily blur them - `SUM` over no rows is NULL, and one stray `?? 0`
// turns an untracked session into one that confidently reports $0.00 on a card. The other
// half is per-column replacement: cost and tokens arrive as SEPARATE metrics sharing one
// window, so a writer that replaced the whole row would have each metric erase the other's
// figures on arrival, and the ledger would hold only whichever landed last.

const home = tempDir("mission-ledger-");
process.env.MISSION_HOME = home;

const {
  closeDb,
  openDb,
  fleetEstimatedCostSince,
  fleetTokensSince,
  commitUsageRead,
  usageCursorFor,
  pruneUsageLedger,
  sessionCostFor,
  upsertUsageCell,
  usageLedgerHasRows,
  reportedUsageLedgerHasRows,
} = await import("../src/server/db.ts");
const { readCodexUsage } = await import("../src/server/harness/codex/usage.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

openDb();

function cell(noteKey: string, windowEndNs: string, ts: number) {
  return {
    noteKey,
    sessionId: null,
    agent: "claude",
    modelId: "claude-opus-4-8[1m]",
    querySource: "main",
    windowEndNs,
    ts,
  };
}

test("an unseen key reports null, not a zeroed summary", () => {
  assert.equal(sessionCostFor("never-heard-of-it"), null);
});

test("the ledger reports whether it holds anything at all", () => {
  // Before anything is written this is the honest answer to "has any usage arrived?".
  const before = usageLedgerHasRows();
  upsertUsageCell(cell("k-any", "1000000000000000001", 1_000), "costUsd", 0.01);
  assert.equal(before, false);
  assert.equal(usageLedgerHasRows(), true);
  assert.equal(reportedUsageLedgerHasRows(), true);
});

test("per-column writes preserve each other within one window", () => {
  const k = cell("k-cols", "1784489513488000000", 1_700_000_000_000);
  upsertUsageCell(k, "costUsd", 0.4);
  upsertUsageCell(k, "input", 12);
  upsertUsageCell(k, "output", 34);
  upsertUsageCell(k, "cacheRead", 56);
  upsertUsageCell(k, "cacheWrite", 78);
  const cost = sessionCostFor("k-cols");
  assert.deepEqual(
    { ...cost, updatedAt: 0 },
    { costUsd: 0.4, basis: "reported", pricingModels: ["claude-opus-4-8[1m]"], pricingVersions: [], input: 12, output: 34, reasoningOutput: 0, cacheRead: 56, cacheWrite: 78, updatedAt: 0 },
    "cost and tokens are separate metrics on one window - neither may erase the other",
  );
});

test("a replayed cell replaces rather than adds", () => {
  const k = cell("k-replay", "1784489513488000000", 1_700_000_000_000);
  upsertUsageCell(k, "costUsd", 0.9);
  upsertUsageCell(k, "costUsd", 0.9);
  upsertUsageCell(k, "costUsd", 0.9);
  assert.equal(sessionCostFor("k-replay")?.costUsd, 0.9);
});

test("`updatedAt` follows the newest window, and a replace moves it forward", () => {
  upsertUsageCell(cell("k-fresh", "1784489513488000000", 5_000), "costUsd", 0.1);
  upsertUsageCell(cell("k-fresh", "1784489573488000000", 9_000), "costUsd", 0.1);
  assert.equal(sessionCostFor("k-fresh")?.updatedAt, 9_000);
  // A cumulative series replaces one row repeatedly; its freshness must still advance,
  // or a live session would look frozen at the moment it started.
  upsertUsageCell(cell("k-fresh", "1784489573488000000", 12_000), "costUsd", 0.2);
  assert.equal(sessionCostFor("k-fresh")?.updatedAt, 12_000);
});

test("keys are independent - one session's estimate is never another's", () => {
  upsertUsageCell(cell("k-a", "2000000000000000000", 1_000), "costUsd", 1);
  upsertUsageCell(cell("k-b", "2000000000000000000", 1_000), "costUsd", 2);
  assert.equal(sessionCostFor("k-a")?.costUsd, 1);
  assert.equal(sessionCostFor("k-b")?.costUsd, 2);
});

test("fleetEstimatedCostSince windows on ts, and reports 0 rather than null for an empty window", () => {
  upsertUsageCell(cell("k-win", "3000000000000000001", 10_000), "costUsd", 5);
  upsertUsageCell(cell("k-win", "3000000000000000002", 20_000), "costUsd", 7);
  assert.equal((fleetEstimatedCostSince(20_000) ?? 0) >= 7, true, "the newer window is in range");
  assert.equal((fleetEstimatedCostSince(9_000) ?? 0) >= 12, true, "both windows are in range");
  // 0, not null: "no estimated usage landed in the last hour" IS a fact, unlike an unseen key.
  assert.equal(fleetEstimatedCostSince(Date.now() + 86_400_000), 0);
});

test("Codex request rows retain estimator provenance and join fleet cost and token totals", () => {
  const tokensBefore = fleetTokensSince(20_000);
  commitUsageRead({
    sourceKey: "codex:conversation-1",
    noteKey: "conversation-1",
    sessionId: "live-1",
    agent: "codex",
    cursor: { offset: 144, modelId: "gpt-5.6-sol", discardPartial: true, fileId: "1:2" },
    updatedAt: 25_000,
    events: [{
      identity: "event-1", ts: 25_000, modelId: "gpt-5.6-sol", querySource: "main",
      input: 100, output: 20, reasoningOutput: 4, cacheRead: 30, cacheWrite: 10,
      costUsd: 0.0042, pricingVersion: "snapshot-1",
    }],
  });
  assert.deepEqual(usageCursorFor("codex:conversation-1"), {
    offset: 144, modelId: "gpt-5.6-sol", discardPartial: true, fileId: "1:2",
  });
  const summary = sessionCostFor("conversation-1");
  assert.equal(summary?.basis, "api-equivalent");
  assert.equal(summary?.costUsd, 0.0042);
  assert.deepEqual(summary?.pricingModels, ["gpt-5.6-sol"]);
  assert.deepEqual(summary?.pricingVersions, ["snapshot-1"]);
  assert.equal(summary?.reasoningOutput, 4);
  assert.equal((fleetEstimatedCostSince(20_000) ?? 0) >= 7.0042, true,
    "Claude- and Codex-calculated rows share one economic total");
  assert.equal(fleetTokensSince(20_000), tokensBefore + 160,
    "Codex tiers join the same fleet token total as Claude rows without double-counting reasoning");
});

test("a turn's effort survives saving the cursor and reading the rest later", () => {
  const path = join(tempDir("usage-effort-"), "rollout.jsonl");
  const line = (value: object) => `${JSON.stringify(value)}\n`;
  const pass = () => {
    // The cursor comes back from the database each time, as it does after a restart.
    const read = readCodexUsage(path, usageCursorFor("codex:effort"), 1024 * 1024);
    commitUsageRead({
      sourceKey: "codex:effort", noteKey: "effort", sessionId: null, agent: "codex", cursor: read.cursor, updatedAt: 1,
      events: read.events.map((event) => ({ ...event, costUsd: null, pricingVersion: "" })),
    });
    return read.events.length;
  };
  writeFileSync(path, line({ type: "turn_context", payload: { model: "gpt-5.6-sol", effort: "high" } }));
  assert.equal(pass(), 0, "the first pass sees only the turn's settings");
  assert.equal(usageCursorFor("codex:effort").effort, "high");
  appendFileSync(path, line({ timestamp: "1970-01-01T00:00:01.000Z", type: "event_msg", payload: {
    type: "token_count", info: { last_token_usage: { input_tokens: 10, output_tokens: 2 } },
  } }));
  assert.equal(pass(), 1);
  assert.deepEqual({ ...openDb().prepare("SELECT effort, effort_source FROM usage_ledger WHERE note_key = 'effort'").get() },
    { effort: "high", effort_source: "recorded" });
});

test("an unknown Codex model preserves tokens but makes the whole summary unpriced", () => {
  commitUsageRead({
    sourceKey: "codex:conversation-unknown",
    noteKey: "conversation-unknown",
    sessionId: null,
    agent: "codex",
    cursor: { offset: 88, modelId: "gpt-future", discardPartial: false, fileId: "1:3" },
    updatedAt: 30_000,
    events: [{
      identity: "event-unknown", ts: 30_000, modelId: "gpt-future", querySource: "main",
      input: 11, output: 7, reasoningOutput: 3, cacheRead: 5, cacheWrite: 2,
      costUsd: null, pricingVersion: "",
    }],
  });
  const summary = sessionCostFor("conversation-unknown");
  assert.equal(summary?.basis, "unpriced");
  assert.equal(summary?.costUsd, null);
  assert.equal(summary?.input, 11);
  assert.deepEqual(summary?.pricingModels, ["gpt-future"]);
  const stored = openDb()
    .prepare(`SELECT cost_basis, cost_known FROM usage_ledger WHERE note_key = ?`)
    .get("conversation-unknown") as { cost_basis: string; cost_known: number };
  assert.equal(stored.cost_basis, "unpriced",
    "the durable row must preserve unknown-model provenance, not only summarize as partial");
  assert.equal(stored.cost_known, 0);
  assert.equal(fleetEstimatedCostSince(30_000), null,
    "a known subtotal must not masquerade as the complete fleet estimate");
});

test("pruning is by age alone and leaves newer rows untouched", async () => {
  upsertUsageCell(cell("k-old", "4000000000000000001", 1_000), "costUsd", 3);
  upsertUsageCell(cell("k-old", "4000000000000000002", 100_000), "costUsd", 4);
  const removed = await pruneUsageLedger(50_000);
  assert.ok(removed >= 1, "the row older than the cutoff goes");
  const cost = sessionCostFor("k-old");
  assert.equal(cost?.costUsd, 4, "the newer one stays, whatever session it belonged to");
});

test("ledger expiry yields between committed indexed batches and preserves refreshed rows", async t => {
  const db = openDb();
  const cutoff = -1;
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<257)
    INSERT INTO usage_ledger(note_key,window_end_ns,ts,input,cost_usd)
    SELECT 'expiry-backlog',i,-i-1,1,0.1 FROM n`);
  const remaining = () => Number(db.prepare("SELECT COUNT(*) n FROM usage_ledger WHERE ts < ?").get(cutoff)!.n);
  const prepare = db.prepare.bind(db);
  const plans: string[] = [];
  t.mock.method(db, "prepare", (sql: string) => {
    if (sql.startsWith("DELETE FROM usage_ledger")) {
      plans.push(...prepare("EXPLAIN QUERY PLAN " + sql).all(cutoff, 32).map(row => String(row.detail)));
    }
    return prepare(sql);
  });
  const progress = nextTurn().then(() => {
    const count = remaining();
    assert.equal(db.isTransaction, false);
    db.prepare("UPDATE usage_ledger SET ts=? WHERE note_key='expiry-backlog' AND window_end_ns='1'").run(cutoff);
    return count;
  });
  const done = pruneUsageLedger(cutoff);
  const intermediate = await progress;
  assert.ok(intermediate > 0 && intermediate < 257);
  assert.equal(await done, 256);
  assert.equal(remaining(), 0);
  assert.equal(sessionCostFor("expiry-backlog")?.input, 1);
  assert.match(plans.join("\n"), /SEARCH usage_ledger USING COVERING INDEX idx_ledger_ts/);
});

test("a newly verified price recovers only unpriced usage and preserves history and cursors", async () => {
  const { priceUnpricedUsage, recordAutomationUsage } = await import("../src/server/db.ts");
  const { estimateStandardApiUsage, CODEX_PRICE_VERSION } = await import("../src/server/harness/codex/pricing.ts");
  const cursor = { offset: 1234, modelId: "gpt-6-astra", discardPartial: false, fileId: "recover:1" };
  for (const [noteKey, agent, modelId, costUsd] of [
    ["recover-astra", "codex", "gpt-6-astra", null],
    ["preserve-priced", "codex", "gpt-5.6-sol", 42],
    ["preserve-unknown", "codex", "gpt-future", null],
    ["preserve-provider", "pi", "gpt-6-astra", null],
  ] as const) {
    commitUsageRead({ sourceKey: noteKey, noteKey, sessionId: null, agent, cursor, updatedAt: 99_000,
      events: [{ identity: "recover-event", ts: 99_000, modelId, querySource: "main",
        input: 1_000, cacheRead: 2_000, cacheWrite: 3_000, output: 400, reasoningOutput: 100,
        costUsd, pricingVersion: costUsd === null ? "" : "old-price" }] });
  }
  recordAutomationUsage({ role: "foreman:review", agent: "codex", runId: "recover-automation", ts: 99_000,
    models: [{ modelId: "gpt-6-astra", input: 1_000, cacheRead: 2_000, cacheWrite: 3_000,
      output: 400, reasoningOutput: 100, costUsd: null, basis: "unpriced", pricingVersion: "" }] });
  const before = fleetTokensSince(99_000);
  assert.equal(sessionCostFor("recover-astra")?.costUsd, null);
  assert.deepEqual(priceUnpricedUsage("codex", estimateStandardApiUsage).sort(), ["foreman:review", "recover-astra"]);
  assert.equal(sessionCostFor("recover-astra")?.costUsd, 0.0695);
  assert.deepEqual(sessionCostFor("recover-astra")?.pricingVersions, [CODEX_PRICE_VERSION]);
  assert.equal(sessionCostFor("preserve-priced")?.costUsd, 42);
  assert.deepEqual(sessionCostFor("preserve-priced")?.pricingVersions, ["old-price"]);
  assert.equal(sessionCostFor("preserve-unknown")?.costUsd, null);
  assert.equal(sessionCostFor("preserve-provider")?.costUsd, null);
  assert.equal(fleetTokensSince(99_000), before);
  assert.deepEqual(usageCursorFor("recover-astra"), cursor);
  assert.deepEqual(priceUnpricedUsage("codex", estimateStandardApiUsage), []);
});


test("historical repricing rolls back earlier updates and propagates an estimator failure", async () => {
  const { priceUnpricedUsage } = await import("../src/server/db.ts");
  const { estimateStandardApiUsage } = await import("../src/server/harness/codex/pricing.ts");
  const keys = ["rollback-astra-1", "rollback-astra-2"];
  for (const noteKey of keys) {
    commitUsageRead({
      sourceKey: noteKey, noteKey, sessionId: null, agent: "codex",
      cursor: { offset: 123, modelId: "gpt-6-astra", discardPartial: false, fileId: noteKey },
      updatedAt: 101_000,
      events: [{ identity: noteKey, ts: 101_000, modelId: "gpt-6-astra", querySource: "main",
        input: 1_000, cacheRead: 2_000, cacheWrite: 3_000, output: 400, reasoningOutput: 100,
        costUsd: null, pricingVersion: "" }],
    });
  }
  const rows = () => openDb().prepare(
    "SELECT * FROM usage_ledger WHERE note_key IN (?, ?) ORDER BY note_key",
  ).all(...keys);
  const before = rows();
  const cursors = keys.map(usageCursorFor);
  const failure = new Error("estimator failed on the second historical request");
  let candidates = 0;
  assert.throws(() => priceUnpricedUsage("codex", (event) => {
    if (!keys.includes(event.identity)) return null;
    candidates++;
    if (candidates === 2) {
      assert.equal(rows().filter((row) => row.cost_known === 1).length, 1,
        "the first candidate was updated inside the transaction before the failure");
      throw failure;
    }
    return estimateStandardApiUsage(event);
  }), (error) => error === failure, "the original error reaches the caller");
  assert.equal(candidates, 2);
  assert.deepEqual(rows(), before, "rollback restores every ledger field, including pricing provenance");
  assert.deepEqual(keys.map(usageCursorFor), cursors);

  assert.deepEqual(priceUnpricedUsage("codex", (event) =>
    keys.includes(event.identity) ? estimateStandardApiUsage(event) : null).sort(), keys,
  "a later retry can begin and commit a fresh transaction");
  for (const key of keys) assert.equal(sessionCostFor(key)?.costUsd, 0.0695);
});

test("Claude session telemetry accepts every shipped model, snapshots, and long-context ids", async () => {
  const { MODEL_CATALOG } = await import("../src/shared/model.ts");
  for (const modelId of [...MODEL_CATALOG.claude.map((model) => model.id),
    "claude-haiku-4-5-20251001", "claude-opus-4-8[1m]", "claude-future"]) {
    const key = { ...cell(`claude-price:${modelId}`, "claude-price", 100_000), modelId };
    upsertUsageCell(key, "input", 1000);
    upsertUsageCell(key, "costUsd", 1.23);
    const result = sessionCostFor(key.noteKey);
    assert.equal(result?.costUsd, 1.23, modelId);
    assert.equal(result?.basis, "reported", modelId);
  }
});
