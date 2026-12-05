import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { startTrayCounts, type TrayCounts } from "../../src/main/tray-counts.ts";

// The mocked daemon the tray's counts stream reads: `fetch` answers `/events?report_counts=1` with a
// stream the test writes frames into, and the fallback and health routes with the test's readers.

export const countsFrame = (counts: TrayCounts | Record<string, unknown>) => `event: report_counts\ndata: ${JSON.stringify(counts)}\n\n`;

export function trayFixture(
  t: TestContext,
  readFallback: (options: RequestInit) => Promise<Response>,
  readHealth?: () => Promise<Response>,
  onCounts?: (counts: TrayCounts | null) => void,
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
  const stop = startTrayCounts(origin, counts => {
    received.push(counts);
    onCounts?.(counts);
  });
  t.after(stop);
  return { frame, readers, requests, received, streamSignals, stop };
}
