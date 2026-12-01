import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-fleet-cost-cache-");
process.env.MISSION_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { recordDriverSessionUsage } = await import("../src/server/db.ts");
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
