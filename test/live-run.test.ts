import assert from "node:assert/strict";
import test from "node:test";
import { LiveRun, LiveRunDraining, parseLiveDuration, watchLiveRun } from "../src/server/live-run.ts";

test("duration is opt-in and uses the Sardine Run duration grammar and ceiling", () => {
  assert.equal(parseLiveDuration(undefined), undefined);
  assert.equal(parseLiveDuration("1h30m5s"), 5_405_000);
  assert.equal(parseLiveDuration("720h"), 30 * 24 * 3_600_000);
  for (const invalid of ["", "0s", "-1h", "5", "1.5h", "1s1h", "721h", "Infinitys", "1h "]) {
    assert.throws(() => parseLiveDuration(invalid), /MISSION_LIVE_DURATION/);
  }
});

test("default runs remain unbounded and install no shutdown clock", (t) => {
  const run = new LiveRun();
  t.mock.timers.enable({ apis: ["setInterval"] });
  const shutdown = t.mock.fn();
  const log = t.mock.fn();
  const stop = watchLiveRun(run, () => false, shutdown, log);
  t.mock.timers.tick(31 * 24 * 3_600_000);
  assert.equal(run.state, "unbounded");
  assert.equal(run.allowsStart(), true);
  assert.equal(shutdown.mock.callCount(), 0);
  assert.equal(log.mock.callCount(), 0);
  stop();
});

test("idle expiry logs draining and requests one clean shutdown", (t) => {
  let now = 100;
  const run = new LiveRun(1_000, () => now);
  const deadline = run.deadline;
  t.mock.timers.enable({ apis: ["setInterval"] });
  const shutdown = t.mock.fn();
  const log = t.mock.fn();
  let stop = watchLiveRun(run, () => false, shutdown, log);
  now = 1_099;
  t.mock.timers.tick(100);
  assert.equal(shutdown.mock.callCount(), 0);
  // Replacing the watcher cannot renew the instance window.
  stop();
  stop = watchLiveRun(run, () => false, shutdown, log);
  now = 1_100;
  assert.throws(() => run.assertCanStart(), LiveRunDraining, "admission rechecks before the timer runs");
  t.mock.timers.tick(500);
  assert.equal(run.deadline, deadline);
  assert.equal(run.state, "draining");
  assert.equal(shutdown.mock.callCount(), 1);
  assert.match(String(log.mock.calls[0]?.arguments[0]), /draining/);
  now = 0;
  assert.equal(run.allowsStart(), false, "drain is irreversible even if the clock is replaced");
  stop();
});

test("expiry waits without cancelling active work, including persistence and cleanup", async (t) => {
  let now = 0;
  const run = new LiveRun(100, () => now);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const events: string[] = [];
  let sessionWorking = true;
  let finish!: () => void;
  const completed = new Promise<void>(resolve => { finish = resolve; });
  const operation = (async () => {
    using _owned = run.track();
    await completed;
    events.push("result persisted");
    await Promise.resolve();
    events.push("cleanup finished");
  })();
  const stop = watchLiveRun(run, () => sessionWorking, () => events.push("shutdown"), () => events.push("draining"));
  now = 100;
  t.mock.timers.tick(1_000_000);
  assert.deepEqual(events, ["draining"]);
  assert.equal(run.inFlight, 1);
  sessionWorking = false;
  t.mock.timers.tick(100);
  assert.deepEqual(events, ["draining"], "an idle driver cannot hide outstanding persistence");
  sessionWorking = true;
  finish();
  await operation;
  t.mock.timers.tick(100);
  assert.deepEqual(events, ["draining", "result persisted", "cleanup finished"], "an active session still holds drain after dispatch releases ownership");
  sessionWorking = false;
  t.mock.timers.tick(100);
  assert.deepEqual(events, ["draining", "result persisted", "cleanup finished", "shutdown"]);
  stop();
});

test("a service shutdown closes admission synchronously and joins dispatch before SDK teardown", async () => {
  const run = new LiveRun();
  const dispatch = run.track();
  let stopped = false;
  const shutdown = run.drainForShutdown().then(() => { stopped = true; });
  assert.throws(() => run.assertCanStart(), LiveRunDraining);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false);
  dispatch[Symbol.dispose]();
  await shutdown;
  assert.equal(stopped, true);
  assert.equal(run.allowsStart(), false);
  assert.equal(new LiveRun().allowsStart(), true);
});
