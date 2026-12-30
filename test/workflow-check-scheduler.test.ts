import assert from "node:assert/strict";
import test from "node:test";
import { createCheckScheduler, DEFAULT_CHECK_CONCURRENCY } from "../src/server/workflows/checks.ts";
import { checkTakesSlot, WORKFLOW_CHECK_SLOTS } from "../src/shared/workflow.ts";

/** A check that holds its slot until the test lets it go, and says when it got one. */
function holder(schedule: ReturnType<typeof createCheckScheduler>, order: string[], name: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const done = schedule(async () => { order.push(name); await gate; });
  return { release, done };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a limit of two admits two checks and queues the third in arrival order", async () => {
  const schedule = createCheckScheduler(2);
  const order: string[] = [];
  const a = holder(schedule, order, "a");
  const b = holder(schedule, order, "b");
  const c = holder(schedule, order, "c");
  const d = holder(schedule, order, "d");
  await tick();
  assert.deepEqual(order, ["a", "b"]);
  a.release();
  await tick();
  assert.deepEqual(order, ["a", "b", "c"]);
  b.release();
  await tick();
  assert.deepEqual(order, ["a", "b", "c", "d"]);
  c.release();
  d.release();
  await Promise.all([a.done, b.done, c.done, d.done]);
});

test("priority moves one waiter ahead without preemption, withdrawal or duplication", async () => {
  const schedule = createCheckScheduler(1);
  const order: string[] = [];
  const running = holder(schedule, order, "running");
  const waiting = ["a", "b", "c"].map(attemptId => schedule(async () => {
    order.push(attemptId);
  }, { attemptId }));
  await tick();
  assert.equal(schedule.prioritize("c"), true);
  assert.deepEqual(order, ["running"]);
  assert.deepEqual([...schedule.snapshot().positions], [["c", 1], ["a", 2], ["b", 3]]);
  running.release();
  await Promise.all([running.done, ...waiting]);
  assert.deepEqual(order, ["running", "c", "a", "b"]);
  assert.equal(schedule.prioritize("c"), false);
  assert.equal(schedule.snapshot().active, 0);
});

test("raising the limit admits every waiter it now has room for, without a release", async () => {
  let limit = 1;
  const schedule = createCheckScheduler(() => limit);
  const order: string[] = [];
  const held = ["a", "b", "c", "d"].map((name) => holder(schedule, order, name));
  await tick();
  assert.deepEqual(order, ["a"]);
  limit = 3;
  schedule.refresh();
  await tick();
  assert.deepEqual(order, ["a", "b", "c"], "two more waiters take the two new slots, in order");
  for (const h of held) h.release();
  await Promise.all(held.map((h) => h.done));
  assert.deepEqual(order, ["a", "b", "c", "d"]);
});

test("lowering the limit never evicts a running check and holds new work until the count falls below it", async () => {
  let limit = 3;
  const schedule = createCheckScheduler(() => limit);
  const order: string[] = [];
  const a = holder(schedule, order, "a");
  const b = holder(schedule, order, "b");
  const c = holder(schedule, order, "c");
  await tick();
  limit = 1;
  schedule.refresh();
  const d = holder(schedule, order, "d");
  await tick();
  assert.deepEqual(order, ["a", "b", "c"]);
  a.release();
  await tick();
  assert.deepEqual(order, ["a", "b", "c"], "two are still running against a limit of one");
  b.release();
  await tick();
  assert.deepEqual(order, ["a", "b", "c"], "one is still running against a limit of one");
  c.release();
  await tick();
  assert.deepEqual(order, ["a", "b", "c", "d"]);
  d.release();
  await Promise.all([a.done, b.done, c.done, d.done]);
});

test("a woken waiter keeps its place: a newcomer cannot take the slot a release handed on", async () => {
  const schedule = createCheckScheduler(1);
  const order: string[] = [];
  const a = holder(schedule, order, "a");
  const b = holder(schedule, order, "b");
  await tick();
  a.release();
  const c = holder(schedule, order, "c");
  await tick();
  assert.deepEqual(order, ["a", "b"], "b was queued first");
  b.release();
  await tick();
  assert.deepEqual(order, ["a", "b", "c"]);
  c.release();
  await Promise.all([a.done, b.done, c.done]);
});

test("a slot given up and taken back queues behind the waiters, and releasing twice frees one slot", async () => {
  const schedule = createCheckScheduler(1);
  const order: string[] = [];
  // Test-controlled gates, so the order does not depend on how long anything takes.
  let giveUp!: () => void;
  const givenUp = new Promise<void>((resolve) => { giveUp = resolve; });
  let lastQueued!: () => void;
  const lastIsQueued = new Promise<void>((resolve) => { lastQueued = resolve; });
  let reacquired = false;
  const claiming = schedule(async (slot) => {
    order.push("claim");
    await givenUp;
    slot!.release();
    slot!.release();
    // Take the slot back only once `last` is waiting, so the order tested is the scheduler's.
    await lastIsQueued;
    await slot!.reacquire();
    reacquired = true;
    order.push("spawn");
  });
  await tick();
  const waiter = holder(schedule, order, "other");
  await tick();
  giveUp();
  await tick();
  assert.deepEqual(order, ["claim", "other"], "the freed slot went to the waiter, once");
  assert.equal(reacquired, false);
  const last = holder(schedule, order, "last");
  await tick();
  lastQueued();
  waiter.release();
  await tick();
  assert.deepEqual(order, ["claim", "other", "last"], "the taken-back slot queues behind the waiter already there");
  last.release();
  await claiming;
  assert.deepEqual(order, ["claim", "other", "last", "spawn"]);
  await Promise.all([waiter.done, last.done]);
});

test("a ceiling that is not a positive integer falls back to the default", async () => {
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    const schedule = createCheckScheduler(() => bad);
    const order: string[] = [];
    const held = ["a", "b", "c"].map((name) => holder(schedule, order, name));
    await tick();
    assert.deepEqual(order, ["a", "b"], `${bad} runs ${DEFAULT_CHECK_CONCURRENCY} at once`);
    for (const h of held) h.release();
    await Promise.all(held.map((h) => h.done));
  }
});

test("only a CodeRabbit-shaped slot is exempt from the local check slots", () => {
  assert.equal(checkTakesSlot("coderabbit"), false);
  for (const slot of WORKFLOW_CHECK_SLOTS.filter((candidate) => candidate !== "coderabbit")) {
    assert.equal(checkTakesSlot(slot), true, slot);
  }
});

test("a raised limit reaches waiting checks on its own, without a refresh", async () => {
  let limit = 1;
  const schedule = createCheckScheduler(() => limit);
  const order: string[] = [];
  const held = ["a", "b"].map((name) => holder(schedule, order, name));
  await tick();
  assert.deepEqual(order, ["a"]);
  limit = 2;
  await new Promise<void>((resolve) => setTimeout(resolve, 1_300));
  assert.deepEqual(order, ["a", "b"], "the waiter noticed the new ceiling by itself");
  for (const h of held) h.release();
  await Promise.all(held.map((h) => h.done));
});

test("aborting a queued waiter's signal removes it without claiming a slot or disturbing later waiters", async () => {
  const schedule = createCheckScheduler(1);
  const order: string[] = [];
  const first = holder(schedule, order, "a");
  await tick();
  assert.deepEqual(order, ["a"]);

  const abort = new AbortController();
  const reason = Symbol("withdrawn");
  let cancelledRan = false;
  const withdrawn = schedule(async () => {
    cancelledRan = true;
    order.push("b");
  }, { signal: abort.signal });
  const third = holder(schedule, order, "c");
  await tick();

  abort.abort(reason);
  await assert.rejects(withdrawn, (err) => err === reason);
  assert.equal(cancelledRan, false);

  first.release();
  await tick();
  assert.deepEqual(order, ["a", "c"], "the freed slot went straight to c");
  third.release();
  await Promise.all([first.done, third.done]);
});

test("an already-aborted signal rejects without taking a free check slot", async () => {
  const schedule = createCheckScheduler(1);
  const abort = new AbortController();
  const reason = Symbol("already-aborted");
  abort.abort(reason);
  let ran = false;
  await assert.rejects(
    schedule(async () => { ran = true; }, { signal: abort.signal }),
    (err) => err === reason,
  );
  assert.equal(ran, false);
  // The free slot is still available.
  const order: string[] = [];
  const next = holder(schedule, order, "next");
  await tick();
  assert.deepEqual(order, ["next"]);
  next.release();
  await next.done;
});

test("aborting a signal after admission does not break slot release", async () => {
  const schedule = createCheckScheduler(1);
  const order: string[] = [];
  const first = holder(schedule, order, "a");
  await tick();

  const abort = new AbortController();
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
  const second = schedule(async () => {
    order.push("b");
    await secondGate;
  }, { signal: abort.signal });
  const third = holder(schedule, order, "c");
  await tick();

  first.release();
  // Abort synchronously right after first finishes releasing (in the same turn after admission).
  await first.done;
  abort.abort(Symbol("too-late"));
  await tick();
  assert.deepEqual(order, ["a", "b"]);

  releaseSecond();
  await second;
  await tick();
  assert.deepEqual(order, ["a", "b", "c"]);
  third.release();
  await third.done;
});
