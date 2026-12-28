import assert from "node:assert/strict";
import test from "node:test";
import { cleanupRetryProgress, CleanupTargetResult } from "../src/shared/worktree-automatic-cleanup.ts";
import {
  finishRetry, initialRetry, interruptRetry, pauseRetry, resumeRetry, startRetry, stopRetry,
} from "../src/server/worktrees/cleanup-retry-policy.ts";

const busy = { outcome: "failed", reason: "gitBusy", updatedAt: 1000 } as const;

test("retry receipts reject contradictory deadlines and review pauses", () => {
  const retry = initialRetry(busy)!;
  const schema = CleanupTargetResult.shape.retry;
  for (const invalid of [
    { ...retry, stop: "stopped" },
    { ...retry, running: true },
    { ...retry, running: true, dueAt: null, paused: true },
    { ...retry, dueAt: null },
    { ...retry, slot: 3 },
  ]) assert.equal(schema.safeParse(invalid).success, false);
});

test("only temporary no-effect failures get a retry budget", () => {
  for (const reason of ["gitBusy", "contention", "checkTimeout"] as const) {
    assert.equal(initialRetry({ ...busy, reason })?.dueAt, 31_000);
    assert.equal(initialRetry({ ...busy, reason, outcome: "uncertain" }), null);
  }
  assert.equal(initialRetry({ ...busy, reason: "inspection" }), null);
});

test("a review keeps the original schedule and a stale release cannot undo a stop", () => {
  const initial = initialRetry(busy)!;
  const paused = pauseRetry(initial);
  assert.equal(paused.paused, true);
  assert.equal(paused.dueAt, initial.dueAt);
  assert.deepEqual(cleanupRetryProgress(paused), { total: 2, remaining: 2 });
  assert.equal(startRetry(paused, busy, 31_000), null);
  assert.deepEqual(resumeRetry(paused, true), initial);
  const changed = resumeRetry(paused, false);
  assert.equal(changed.stop, "changed");
  assert.equal(changed.dueAt, null);
  assert.equal(changed.paused, false);
  const stopped = stopRetry(paused, "dismissed");
  assert.equal(resumeRetry(stopped, true), stopped);
  assert.equal(pauseRetry(stopped), stopped);
  assert.equal(stopRetry(stopped, "disabled"), stopped);
  assert.deepEqual(cleanupRetryProgress(stopped), { total: 2, remaining: 0 });
});

test("an in-flight stop lets the check finish, while interruption prevents replay", () => {
  const running = startRetry(initialRetry(busy)!, busy, 31_000)!;
  assert.equal(pauseRetry(running), running);
  const stopping = stopRetry(running, "stopped");
  assert.equal(stopping.running, true);
  assert.ok(CleanupTargetResult.shape.retry.safeParse(stopping).success);
  const finished = finishRetry(stopping, busy, 32_000);
  assert.equal(finished.running, false);
  assert.equal(finished.stop, "stopped");
  assert.equal(finished.attempts.length, 2);
  const interrupted = interruptRetry(stopping);
  assert.equal(interrupted.stop, "interrupted");
  assert.equal(interrupted.running, false);
  assert.equal(interrupted.dueAt, null);
  assert.equal(startRetry(interrupted, busy, 121_000), null);
  assert.equal(finishRetry(interrupted, busy, 32_000), interrupted);
});

test("early and overdue claims keep the original final deadline and honor intervening stops", () => {
  const initial = initialRetry(busy)!;
  const early = startRetry(initial, busy, 2000)!;
  assert.equal(startRetry(early, busy, 3000), null);
  assert.equal(finishRetry(early, busy, 4000).dueAt, 121_000);
  assert.deepEqual(cleanupRetryProgress(finishRetry(early, busy, 4000)), { total: 2, remaining: 1 });
  assert.equal(finishRetry(early, busy, 121_000).stop, "exhausted");
  const late = startRetry(initial, busy, 121_000)!;
  assert.equal(late.slot, 2);
  assert.equal(finishRetry(late, busy, 121_001).stop, "exhausted");
  assert.equal(finishRetry(stopRetry(late, "dismissed"), busy, 121_001).stop, "dismissed");
  assert.equal(initial.attempts.length, 1);
  assert.equal(initial.dueAt, 31_000);
});
