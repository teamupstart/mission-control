/**
 * Saving or deleting a checkout can take minutes on a large one, so the dashboard waits longer for
 * those requests than for a check. These tests drive the request deadline with controlled time.
 */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { executeCleanup, prepareCleanup } from "../src/web/lib/api.ts";

const LIMIT = 5 * 60_000;
const target = { id: "a".repeat(64), generation: "b".repeat(64) };
const token = "c".repeat(64);
const requestId = "1b671a64-40d5-491e-99b0-da01ff1f3341";

const result = (outcome: "ready" | "removed") => ({ ...target, caseId: "d".repeat(64), path: "/work/checkout",
  repository: null, kind: "task-checkout", presence: "registered", outcome, reason: "released", freedBytes: null, updatedAt: 2 });
const receipt = (action: "save" | "delete") => ({ requestId, action, startedAt: 1, finishedAt: 2, targets: [result("removed")] });

/** A daemon that answers a POST after `answerMs`, or never. A read of a receipt answers at once. */
function daemon(t: TestContext, answerMs: number | null, answer: (body: { requestId: string; action: string }) => unknown,
  stored: unknown = null) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("signal timed out", "TimeoutError")), ms);
    return controller.signal;
  });
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", (path: string, init: RequestInit) => {
    calls.push((init.method ?? "GET") + " " + path);
    if (init.method !== "POST") return Promise.resolve(Response.json(stored));
    return new Promise<Response>((resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      if (answerMs !== null) setTimeout(() => resolve(Response.json(answer(JSON.parse(String(init.body))))), answerMs);
    });
  });
  return calls;
}

/** True once the promise has settled, after pending callbacks have had a turn. */
async function settled(promise: Promise<unknown>): Promise<() => boolean> {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  return () => done;
}

for (const action of ["save", "delete"] as const) {
  const review = { requestId, action, token, expiresAt: 10, targets: [result("ready")] } as Parameters<typeof executeCleanup>[0];

  // Short of the limit the answer is the daemon's own, so nothing is read a second time.
  test(action + " answered just inside the limit returns its receipt", async t => {
    const calls = daemon(t, LIMIT - 1, () => receipt(action));
    const running = executeCleanup(review);
    t.mock.timers.tick(LIMIT - 1);
    assert.deepEqual(await running, receipt(action));
    assert.deepEqual(calls, ["POST /api/worktrees/inbox-cleanup/execute"]);
  });

  // The daemon may still be working, so the request is never sent again: its receipt is read.
  test(action + " unanswered at the limit reads the receipt instead of sending it again", async t => {
    const calls = daemon(t, null, () => null, receipt(action));
    const running = executeCleanup(review);
    const done = await settled(running);
    t.mock.timers.tick(LIMIT - 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done(), false, "still waiting short of the limit");
    t.mock.timers.tick(1);
    assert.deepEqual(await running, receipt(action));
    assert.deepEqual(calls, ["POST /api/worktrees/inbox-cleanup/execute", "GET /api/worktrees/inbox-cleanup/operations/" + requestId]);
  });

  test("the " + action + " preview waits as long as the " + action + " itself", async t => {
    daemon(t, LIMIT - 1, body => ({ ...body, token, expiresAt: 10, targets: [result("ready")] }));
    const preparing = prepareCleanup(action, [target]);
    t.mock.timers.tick(LIMIT - 1);
    assert.equal((await preparing).action, action);
  });

  test("an unanswered " + action + " preview fails at the limit", async t => {
    daemon(t, null, () => null);
    const preparing = prepareCleanup(action, [target]);
    const done = await settled(preparing);
    t.mock.timers.tick(LIMIT - 1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(done(), false, "still waiting short of the limit");
    t.mock.timers.tick(1);
    await assert.rejects(preparing, { name: "TimeoutError" });
  });
}
