import { FOREMAN_LIVE_REMAINING_MS_HEADER } from "@shared/protocol.ts";
import { openEndedRequests } from "../http-shutdown.ts";
import { liveRun } from "../live-run.ts";

// Normally the worker releases its exact grant after the operation settles. If
// the connection disappears, allow time for worker cleanup and its receipt.
// A dead worker or a lost receipt must not keep the daemon draining indefinitely.
export const FOREMAN_LIVE_DISCONNECT_GRACE_MS = 5_000;

const liveWork = new Map<string, { workerId: string; finish(): void }>();

export function holdForemanLiveWork(workerId: string, id: string, signal: AbortSignal, remainingMs: number): Response | null {
  if (liveWork.has(id)) return null;
  const tracked = liveRun.track();
  let stream: ReadableStreamDefaultController<Uint8Array> | null = null;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let removeShutdownHook: () => void = () => {};
  const onDisconnect = () => {
    if (liveWork.get(id) !== grant || grace !== undefined) return;
    grace = setTimeout(grant.finish, FOREMAN_LIVE_DISCONNECT_GRACE_MS);
    grace.unref?.();
  };
  const grant = {
    workerId,
    finish() {
      if (liveWork.get(id) !== grant) return;
      liveWork.delete(id);
      signal.removeEventListener("abort", onDisconnect);
      clearTimeout(grace);
      tracked[Symbol.dispose]();
      removeShutdownHook();
      stream?.close();
    },
  };
  liveWork.set(id, grant);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
      // Flush the headers; the connection stays open until the worker settles.
      controller.enqueue(new Uint8Array([10]));
    },
    cancel() {
      stream = null;
      onDisconnect();
    },
  });
  signal.addEventListener("abort", onDisconnect, { once: true });
  if (signal.aborted) onDisconnect();
  removeShutdownHook = openEndedRequests.add(grant.finish);
  if (liveWork.get(id) !== grant) return null;
  return new Response(body, { headers: { [FOREMAN_LIVE_REMAINING_MS_HEADER]: String(Math.floor(remainingMs)) } });
}

export function releaseForemanLiveWork(workerId: string, id: string): void {
  const grant = liveWork.get(id);
  if (grant?.workerId === workerId) grant.finish();
}
