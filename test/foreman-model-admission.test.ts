import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { tempDir } from "./temp-root.mjs";

process.env.MISSION_HOME = tempDir("foreman-model-admission-");

const { QueueManager } = await import("../src/server/queue.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { claimForemanLease, releaseForemanLease } = await import("../src/server/foreman/config.ts");
const { ForemanClient, withForemanLiveSettlement } = await import("../src/server/foreman/client.ts");
const { FOREMAN_LIVE_DISCONNECT_GRACE_MS } = await import("../src/server/foreman/live-admission.ts");
const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
const { runStructured } = await import("../src/server/llm/structured.ts");
const { FOREMAN_LIVE_REMAINING_MS_HEADER } = await import("../src/shared/protocol.ts");

const registry = new Registry();
const app = buildApp({
  registry,
  reviews: new ReviewManager(registry),
  tasks: new TaskManager(registry),
  queues: new QueueManager(registry),
});
const client = new ForemanClient();
const workerId = "test-foreman-model-leader";

function connectClient(t: import("node:test").TestContext) {
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    const parsed = new URL(url);
    const headers = new Headers(init?.headers);
    headers.set("host", parsed.host);
    return app.request(parsed.pathname, { ...init, headers });
  });
  assert.equal(claimForemanLease(workerId).leader, true);
  t.after(() => releaseForemanLease(workerId));
}

test("a Foreman model crosses the daemon lease before launch and holds drain until settlement", { timeout: 10_000 }, async t => {
  connectClient(t);
  let admitting = true;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  t.mock.getter(liveRun, "remainingMs", () => 10_000);

  await assert.rejects(client.runWithLiveAdmission("standby", async () => assert.fail("standby launched")), /409/);
  let entered!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>(resolve => { entered = resolve; });
  let finish!: (verdict: string) => void;
  const settled = new Promise<string>(resolve => { finish = resolve; });
  let returned!: () => void;
  const verdictReturned = new Promise<void>(resolve => { returned = resolve; });
  let published!: () => void;
  const publication = new Promise<void>(resolve => { published = resolve; });
  const running = withForemanLiveSettlement(async () => {
    const verdict = await client.runWithLiveAdmission(workerId, async (signal) => {
      assert.ok(signal);
      entered(signal);
      return await settled;
    });
    returned();
    await publication;
    return verdict;
  });
  t.after(() => { finish("cleanup"); published(); });
  const signal = await Promise.race([started, running.then(() => assert.fail("the worker never started its call"))]);
  assert.equal(liveRun.inFlight, 1);
  admitting = false;
  assert.equal(signal.aborted, false, "expiry lets an admitted call continue");
  await assert.rejects(client.runWithLiveAdmission(workerId, async () => assert.fail("expired call launched")), LiveRunDraining);
  assert.equal(liveRun.inFlight, 1);
  finish("verdict");
  await verdictReturned;
  assert.equal(liveRun.inFlight, 1, "the result write still owns the call");
  published();
  assert.equal(await running, "verdict");
  assert.equal(liveRun.inFlight, 0);
});

test("worker transport preparation rechecks the daemon grant and defers a structured call", async t => {
  connectClient(t);
  let now = 100;
  t.mock.method(performance, "now", () => now);
  t.mock.getter(liveRun, "remainingMs", () => 1_000);
  let calls = 0;
  await assert.rejects(runStructured(
    () => client.runWithLiveAdmission(workerId, async () => {
      calls++;
      await Promise.resolve();
      now = 1_100;
      liveRun.assertCanStart();
      assert.fail("provider started");
    }),
    "review",
    () => null,
    "The verifier",
    undefined,
    { deferOnDrain: true },
  ), LiveRunDraining);
  assert.equal(calls, 1);
  assert.equal(liveRun.inFlight, 0);
});

test("a daemon that predates admission can authorize only an unbounded worker call", async t => {
  let health: { ok: true; liveRun?: string } = { ok: true };
  t.mock.method(globalThis, "fetch", async (url: string) =>
    Response.json(url.endsWith("/api/health") ? health : { leader: true }));
  assert.equal(await client.runWithLiveAdmission(workerId, async () => "ok"), "ok");
  health = { ok: true, liveRun: "draining" };
  await assert.rejects(client.runWithLiveAdmission(workerId, async () => assert.fail("a legacy response admitted timed work")), LiveRunDraining);
  health = { ok: true, liveRun: "live" };
  await assert.rejects(client.runWithLiveAdmission(workerId, async () => assert.fail("a legacy response admitted timed work")), /cannot confirm/);
});

test("losing the daemon connection aborts a model and reports settlement", { timeout: 10_000 }, async t => {
  let disconnect!: () => void;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([10]));
      disconnect = () => controller.error(new Error("socket closed"));
    },
  });
  const requests: Array<{ kind: string; id: string }> = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const work = JSON.parse(String(init.body)).liveWork;
    requests.push(work);
    return work.kind === "acquire"
      ? new Response(stream, { headers: { [FOREMAN_LIVE_REMAINING_MS_HEADER]: "10000" } })
      : new Response(null, { status: 204 });
  });
  const run = client.runWithLiveAdmission(workerId, async (signal) => {
    assert.ok(signal);
    const aborted = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    disconnect();
    return await aborted;
  });
  await assert.rejects(run, /live admission connection closed/);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], { kind: "release", id: requests[0]?.id });
});

test("a disconnected Foreman grant holds a bounded cleanup window and can still be settled by its owner", async t => {
  connectClient(t);
  t.mock.getter(liveRun, "remainingMs", () => 10_000);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const send = (owner: string, kind: "acquire" | "release", id: string) => fetch("http://127.0.0.1:7317/api/foreman/heartbeat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workerId: owner, liveWork: { kind, id } }),
  });

  const first = randomUUID();
  const second = randomUUID();
  for (const id of [first, second]) {
    const grant = await send(workerId, "acquire", id);
    assert.equal(grant.status, 200);
    await grant.body?.cancel();
  }
  assert.equal(liveRun.inFlight, 2);
  await send("standby", "release", first);
  assert.equal(liveRun.inFlight, 2, "another worker cannot release this grant");
  await send(workerId, "release", first);
  assert.equal(liveRun.inFlight, 1);
  t.mock.timers.tick(FOREMAN_LIVE_DISCONNECT_GRACE_MS - 1);
  assert.equal(liveRun.inFlight, 1);
  t.mock.timers.tick(1);
  assert.equal(liveRun.inFlight, 0);
});
