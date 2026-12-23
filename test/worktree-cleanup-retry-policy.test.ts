import assert from "node:assert/strict";
import test from "node:test";
import { finishRetry, initialRetry, startRetry } from "../src/server/worktrees/cleanup-retry-policy.ts";

const busy = { outcome: "failed", reason: "gitBusy", updatedAt: 1000 } as const;

test("only temporary no-effect failures get a retry budget", () => {
  for (const reason of ["gitBusy", "contention", "checkTimeout"] as const) {
    assert.equal(initialRetry({ ...busy, reason })?.dueAt, 31_000);
    assert.equal(initialRetry({ ...busy, reason, outcome: "uncertain" }), null);
  }
  assert.equal(initialRetry({ ...busy, reason: "inspection" }), null);
});

test("early and overdue claims keep the original final deadline and honor intervening stops", () => {
  const initial = initialRetry(busy)!;
  assert.equal(startRetry({ ...initial, paused: true }, busy, 31_000), null);
  const early = startRetry(initial, busy, 2000)!;
  assert.equal(startRetry(early, busy, 3000), null);
  assert.equal(finishRetry(early, busy, 4000).dueAt, 121_000);
  assert.equal(finishRetry(early, busy, 121_000).stop, "exhausted");
  const late = startRetry(initial, busy, 121_000)!;
  assert.equal(late.slot, 2);
  assert.equal(finishRetry(late, busy, 121_001).stop, "exhausted");
  assert.equal(finishRetry({ ...late, stop: "dismissed" }, busy, 121_001).stop, "dismissed");
  assert.equal(initial.attempts.length, 1);
  assert.equal(initial.dueAt, 31_000);
});
