/**
 * What is at stake: every ledger writer names the effort columns, so a fresh schema that has
 * them and an upgrade that does not would stop all cost recording on every existing machine,
 * while the fresh-install tests stay green.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-spend-context-migration-");
process.env.MISSION_HOME = home;
const db = await import("../src/server/db.ts");
after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const model = {
  modelId: "gpt-5.6-sol", input: 10, output: 5, reasoningOutput: 0, cacheRead: 0, cacheWrite: 0,
  costUsd: 1, basis: "api-equivalent", pricingVersion: "v",
};

test("a schema 185 database gains the context table and effort columns, and keeps its spend", () => {
  const old = db.openDb();
  db.recordAutomationUsage({ role: "foreman:review", agent: "codex", runId: "before", ts: 1_000, models: [model] });
  db.commitUsageRead({
    sourceKey: "source", noteKey: "conversation", sessionId: null, agent: "codex", updatedAt: 1,
    cursor: { offset: 7, modelId: "gpt-5.6-sol", discardPartial: false, fileId: "f" }, events: [],
  });
  old.exec(`
    DROP TABLE spend_context;
    ALTER TABLE usage_ledger DROP COLUMN effort;
    ALTER TABLE usage_ledger DROP COLUMN effort_source;
    ALTER TABLE usage_sources DROP COLUMN effort;
    PRAGMA user_version = 185;
  `);
  db.closeDb();

  const upgraded = db.openDb();
  assert.equal(upgraded.prepare("PRAGMA user_version").get()?.user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.deepEqual(
    { ...upgraded.prepare("SELECT cost_usd, effort, effort_source FROM usage_ledger WHERE window_end_ns = 'before'").get() },
    { cost_usd: 1, effort: null, effort_source: null },
    "history is left unknown rather than guessed",
  );
  assert.deepEqual(db.usageCursorFor("source"), { offset: 7, modelId: "gpt-5.6-sol", discardPartial: false, fileId: "f" });

  db.recordAutomationUsage({
    role: "foreman:review", agent: "codex", runId: "after", ts: 2_000, models: [model],
    context: { taskId: "task", effort: "high" },
  });
  db.commitUsageRead({
    sourceKey: "source", noteKey: "conversation", sessionId: null, agent: "codex", updatedAt: 2,
    cursor: { offset: 9, modelId: "gpt-5.6-sol", discardPartial: false, fileId: "f", effort: "low" },
    events: [{
      identity: "event", ts: 2_000, modelId: "gpt-5.6-sol", querySource: "main", input: 1, output: 1,
      reasoningOutput: 0, cacheRead: 0, cacheWrite: 0, costUsd: 1, pricingVersion: "v", effort: "low",
    }],
  });
  db.closeDb();

  const reopened = db.openDb();
  assert.deepEqual(
    reopened.prepare("SELECT window_end_ns AS id, effort, effort_source FROM usage_ledger ORDER BY id").all().map((row) => ({ ...row })),
    [
      { id: "before", effort: null, effort_source: null },
      { id: "after", effort: "high", effort_source: "recorded" },
      { id: "event", effort: "low", effort_source: "recorded" },
    ].toSorted((a, b) => a.id.localeCompare(b.id)),
  );
  assert.equal(db.usageCursorFor("source").effort, "low", "the turn's effort survives a restart mid-turn");
  assert.equal(reopened.prepare("SELECT task_id FROM spend_context WHERE run_id = 'after'").get()?.task_id, "task");
});
