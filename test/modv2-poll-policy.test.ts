import assert from "node:assert/strict";
import test from "node:test";
import { POLL, nextPollDelay, type PollContext } from "../src/modv2/hooks/poll-policy.ts";

const ctx = (over: Partial<PollContext>): PollContext => ({ health: "healthy", consecutiveFailures: 0, msSinceActivity: 0, ...over });

test("an active session polls quickly", () => {
  assert.equal(nextPollDelay(ctx({ msSinceActivity: 0 })), POLL.activeMs);
  assert.equal(nextPollDelay(ctx({ msSinceActivity: POLL.quietAfterMs - 1 })), POLL.activeMs);
});

test("a quiet session polls slowly", () => {
  assert.equal(nextPollDelay(ctx({ msSinceActivity: POLL.quietAfterMs })), POLL.quietMs);
  assert.equal(nextPollDelay(ctx({ msSinceActivity: Number.POSITIVE_INFINITY })), POLL.quietMs);
});

test("a daemon that is down is retried with a doubling backoff, capped", () => {
  const delays = [1, 2, 3, 4, 5, 6, 10].map((n) => nextPollDelay(ctx({ health: "unreachable", consecutiveFailures: n })));
  assert.deepEqual(delays, [5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
});

test("backoff applies whether or not the person is active", () => {
  assert.equal(nextPollDelay(ctx({ health: "unreachable", consecutiveFailures: 3, msSinceActivity: 0 })), 20_000);
});

test("a degraded daemon is checked again at the quiet pace", () => {
  assert.equal(nextPollDelay(ctx({ health: "degraded", msSinceActivity: 0 })), POLL.quietMs);
});

test("every delay is a positive whole number of milliseconds", () => {
  for (const health of ["connecting", "healthy", "degraded", "unreachable", "off"] as const) {
    for (const consecutiveFailures of [0, 1, 50, 1_000]) {
      const delay = nextPollDelay(ctx({ health, consecutiveFailures }));
      assert.ok(Number.isInteger(delay) && delay > 0 && delay <= POLL.backoffCapMs, `${health} ${consecutiveFailures}: ${delay}`);
    }
  }
});
