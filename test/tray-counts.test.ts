import assert from "node:assert/strict";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { startTrayCounts, type TrayCounts } from "../src/main/tray-counts.ts";
import { DAEMON_PROTOCOL_CAPABILITIES, EVENT_STREAM_HEARTBEAT_MS } from "../src/shared/daemon-protocol.ts";

const initial = { needsYou: 0, working: 1, idle: 0, backlog: 2 };
const next = { ...initial, needsYou: 1, working: 0 };
const countsFrame = (counts: TrayCounts) => `event: report_counts\ndata: ${JSON.stringify(counts)}\n\n`;

function trayFixture(
  t: TestContext,
  readFallback: (options: RequestInit) => Promise<Response>,
  readHealth?: () => Promise<Response>,
) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const origin = "http://127.0.0.1:7317";
  const requests: string[] = [];
  const readers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const streamSignals: AbortSignal[] = [];
  const received: (TrayCounts | null)[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, options: RequestInit) => {
    const path = new URL(input).pathname;
    requests.push(path);
    if (path === "/api/report/counts") return readFallback(options);
    if (path === "/api/health" && readHealth) return readHealth();
    assert.equal(path, "/events");
    assert.equal(new URL(input).searchParams.get("report_counts"), "1");
    assert.ok(options.signal);
    streamSignals.push(options.signal);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { readers.push(controller); },
    }), { headers: { "content-type": "text/event-stream" } });
  });

  const frame = (data: string, stream = 0) =>
    readers[stream]!.enqueue(new TextEncoder().encode(data));
  const stop = startTrayCounts(origin, counts => received.push(counts));
  t.after(stop);
  return { frame, readers, requests, received, streamSignals, stop };
}

for (const [name, missingCounts] of [
  ["404 fallback", () => new Response(null, { status: 404 })],
  ["dashboard HTML fallback", () => new Response("<html></html>", { headers: { "content-type": "text/html" } })],
] as const) {
  test(`a legacy snapshot with a ${name} reports unavailable until daemon capabilities change`, async t => {
    let capabilities: string[] = [];
    const { frame, requests, received } = trayFixture(t,
      async () => missingCounts(),
      async () => Response.json({ service: "mission-control", capabilities }),
    );
    frame(countsFrame(initial));
    await setImmediate();
    frame('data: {"type":"snapshot"}\n\n');
    await setImmediate();
    assert.deepEqual(received, [initial, null]);
    assert.deepEqual(requests, ["/events", "/api/report/counts", "/api/health"]);

    t.mock.timers.tick(30_000);
    await setImmediate();
    assert.deepEqual(requests.slice(3), ["/api/health"]);

    capabilities = [DAEMON_PROTOCOL_CAPABILITIES.trayReportCounts];
    t.mock.timers.tick(30_000);
    await setImmediate();
    assert.deepEqual(requests.slice(4), ["/api/health", "/events"]);
    frame(countsFrame(next), 1);
    await setImmediate();
    assert.deepEqual(received.at(-1), next);
    t.mock.timers.tick(30_000);
    assert.equal(requests.length, 6);
  });
}

test("tray falls back only while disconnected and ignores a late fallback after reconnect", async t => {
  let fallbackSignal: AbortSignal | null | undefined;
  let completeFallback: ((response: Response) => void) | undefined;
  const { frame, readers, requests, received, streamSignals, stop } = trayFixture(t, options => {
    fallbackSignal = options.signal;
    return new Promise<Response>(resolve => { completeFallback = resolve; });
  });

  frame(countsFrame(initial));
  await setImmediate();
  t.mock.timers.tick(30_000);
  assert.deepEqual(requests, ["/events"]);
  assert.deepEqual(received, [initial]);

  readers[0]!.error(new Error("connection lost"));
  await setImmediate();
  assert.deepEqual(requests, ["/events", "/api/report/counts"]);
  t.mock.timers.tick(29_999);
  assert.equal(requests.length, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(requests, ["/events", "/api/report/counts", "/events"]);
  frame(countsFrame(next), 1);
  await setImmediate();
  assert.equal(fallbackSignal?.aborted, true);
  completeFallback?.(Response.json(initial));
  await setImmediate();
  t.mock.timers.tick(30_000);
  assert.deepEqual(received, [initial, next]);
  assert.equal(requests.length, 3);
  const activeStream = streamSignals[1]!;
  assert.equal(activeStream.aborted, false);
  stop();
  assert.equal(activeStream.aborted, true);
  // The mocked body can still deliver buffered data after its request is aborted.
  frame(countsFrame(initial), 1);
  await setImmediate();
  readers[1]!.error(new Error("closed transport"));
  await setImmediate();
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.deepEqual(received, [initial, next]);
  assert.deepEqual(requests, ["/events", "/api/report/counts", "/events"]);
});

test("tray delivers fallback counts during an outage and retries rejected, non-OK, and invalid reads", async t => {
  let result = async () => Response.json(next);
  const { frame, readers, requests, received } = trayFixture(t, () => result());
  frame(countsFrame(initial));
  await setImmediate();
  readers[0]!.error(new Error("connection lost"));
  await setImmediate();
  assert.deepEqual(received, [initial, next]);

  const failures = [
    () => Promise.reject(new Error("counts request failed")),
    async () => Response.json(initial, { status: 503 }),
    async () => Response.json({ ...initial, backlog: -1 }),
  ];
  for (const [index, failure] of failures.entries()) {
    const before = received.slice();
    const reads = requests.filter(path => path === "/api/report/counts").length;
    result = failure;
    t.mock.timers.tick(30_000);
    await setImmediate();
    assert.equal(requests.filter(path => path === "/api/report/counts").length, reads + 1);
    assert.deepEqual(received, before);

    const recovered = { ...next, backlog: next.backlog + index + 1 };
    result = async () => Response.json(recovered);
    t.mock.timers.tick(30_000);
    await setImmediate();
    assert.deepEqual(received, [...before, recovered]);
  }
});

test("tray times out a stalled fallback response body and delivers counts on the next poll", async t => {
  let settleAbort!: (reason: unknown) => void;
  const aborted = new Promise<unknown>(resolve => { settleAbort = resolve; });
  let reads = 0;
  const { frame, readers, received } = trayFixture(t, async ({ signal }) => {
    if (++reads > 1) return Response.json(next);
    assert.ok(signal);
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"needsYou":'));
        signal.addEventListener("abort", () => {
          controller.error(signal.reason);
          settleAbort(signal.reason);
        }, { once: true });
      },
    }), { headers: { "content-type": "application/json" } });
  });
  frame(countsFrame(initial));
  await setImmediate();
  readers[0]!.error(new Error("connection lost"));
  await setImmediate();
  assert.equal(reads, 1);
  assert.deepEqual(received, [initial]);

  // AbortSignal.timeout uses Node's real clock. Keep the worker alive and bound the wait.
  const wait = new AbortController();
  try {
    const reason = await Promise.race([
      aborted,
      delay(2500, null, { signal: wait.signal }),
    ]);
    assert.ok(reason instanceof DOMException);
    assert.equal(reason.name, "TimeoutError");
  } finally {
    wait.abort();
  }
  await setImmediate();
  assert.deepEqual(received, [initial]);
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(reads, 2);
  assert.deepEqual(received, [initial, next]);
});

test("stopping the tray during an outage aborts a pending read and cancels further polling", async t => {
  let signal: AbortSignal | null | undefined;
  let completeFallback!: (response: Response) => void;
  const { frame, readers, received, requests, stop } = trayFixture(t, options => {
    signal = options.signal;
    return new Promise<Response>(resolve => { completeFallback = resolve; });
  });
  frame(countsFrame(initial));
  await setImmediate();
  readers[0]!.error(new Error("connection lost"));
  await setImmediate();
  assert.deepEqual(requests, ["/events", "/api/report/counts"]);
  assert.equal(signal?.aborted, false);

  stop();
  assert.equal(signal?.aborted, true);
  t.mock.timers.tick(30_001);
  completeFallback(Response.json(next));
  await setImmediate();
  assert.deepEqual(requests, ["/events", "/api/report/counts"]);
  assert.deepEqual(received, [initial]);
});

test("tray falls back at the initial counts deadline even if the open stream sends a ping", async t => {
  const { frame, requests, received } = trayFixture(t, async () => Response.json(next));
  t.mock.timers.tick(EVENT_STREAM_HEARTBEAT_MS);
  frame("event: ping\ndata: \n\n");
  await setImmediate();
  t.mock.timers.tick(EVENT_STREAM_HEARTBEAT_MS - 1);
  assert.deepEqual(requests, ["/events"]);
  assert.deepEqual(received, []);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(requests, ["/events", "/api/report/counts"]);
  assert.deepEqual(received, [next]);
});

test("a ping extends an established tray stream deadline, then silence starts fallback", async t => {
  const { frame, requests, received } = trayFixture(t, async () => Response.json(next));
  frame(countsFrame(initial));
  await setImmediate();
  t.mock.timers.tick(EVENT_STREAM_HEARTBEAT_MS);
  frame("event: ping\ndata: \n\n");
  await setImmediate();
  t.mock.timers.tick(3 * EVENT_STREAM_HEARTBEAT_MS - 1);
  assert.deepEqual(requests, ["/events"]);
  assert.deepEqual(received, [initial]);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(requests, ["/events", "/api/report/counts"]);
  assert.deepEqual(received, [initial, next]);
});

for (const [name, message] of [
  ["malformed counts", "event: report_counts\ndata: {\n\n"],
  ["invalid counts", countsFrame({ ...next, idle: -1 })],
  ["an older daemon's default snapshot", 'data: {"type":"snapshot"}\n\n'],
] as const) {
  test(`tray starts fallback on ${name} and keeps its last counts`, async t => {
    const { frame, requests, received } = trayFixture(t, async () => new Response(null, { status: 503 }));
    frame(countsFrame(initial));
    await setImmediate();
    frame(message);
    await setImmediate();
    assert.deepEqual(requests, ["/events", "/api/report/counts"]);
    assert.deepEqual(received, [initial]);
  });
}
