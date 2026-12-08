import { EventSource } from "eventsource";
import { z } from "zod";
import {
  DAEMON_PROTOCOL_CAPABILITIES,
  daemonHealthCompatibility,
  EVENT_STREAM_HEARTBEAT_MS,
  REPORT_COUNTS_EVENT,
} from "@shared/daemon-protocol.ts";
import type { MissionReport } from "@shared/types.ts";

const FALLBACK_MS = 30_000;
const count = z.number().int().nonnegative();
/**
 * The Inbox figures (`MissionReport.counts.inbox`). Only a daemon advertising `inbox-figures`
 * sends them, and only while the `inbox-title-bar` preview is on, so their absence is the
 * fallback to `needsYou`. A malformed object is dropped the same way rather than failing the frame.
 */
const InboxFigures = z.object({
  asks: count,
  blocking: count,
  stillWorking: count,
  unreadReports: count,
  held: z.boolean(),
  needYou: count.optional(),
  working: count.optional(),
});
const Counts = z.object({
  needsYou: count,
  working: count,
  idle: count,
  backlog: count,
  inbox: InboxFigures.optional().catch(undefined),
});
export type TrayInboxFigures = z.infer<typeof InboxFigures>;
export type TrayCounts = Pick<MissionReport["counts"], "needsYou" | "working" | "idle" | "backlog"> & {
  inbox?: TrayInboxFigures;
};

/** Counts as `onCounts` delivers them: `inbox` only when the daemon sent it. */
function delivered(counts: z.infer<typeof Counts>): TrayCounts {
  const { inbox, ...rest } = counts;
  return inbox ? { ...rest, inbox } : rest;
}

export function startTrayCounts(baseUrl: string, onCounts: (counts: TrayCounts | null) => void): () => void {
  let stream: EventSource | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  let request: AbortController | undefined;
  let checkingCompatibility = false;

  async function fetchFallback(signal: AbortSignal): Promise<TrayCounts | null | undefined> {
    if (!checkingCompatibility) {
      const res = await fetch(`${baseUrl}/api/report/counts`, { signal });
      // Daemons serving the dashboard can return its HTML for an unknown route.
      const missing = res.status === 404 || (res.ok && res.headers.get("content-type")?.startsWith("text/html"));
      if (res.ok && !missing) {
        const counts = Counts.safeParse(await res.json());
        return counts.success ? delivered(counts.data) : undefined;
      }
      await res.body?.cancel();
      if (!missing || signal.aborted) return;
      // A daemon without the fallback may also ignore the stream selector. Probe
      // its small health response before opening another possible dashboard stream.
      checkingCompatibility = true;
    }
    const health = await fetch(`${baseUrl}/api/health`, { signal });
    if (!health.ok) {
      await health.body?.cancel();
      return;
    }
    const compatibility = daemonHealthCompatibility(await health.json(), DAEMON_PROTOCOL_CAPABILITIES.trayReportCounts);
    if (signal.aborted) return;
    if (compatibility === "compatible") {
      checkingCompatibility = false;
      connect();
    } else if (compatibility === "incompatible") return null;
  }

  async function readFallback() {
    if (request) return;
    const controller = request = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(1500)]);
    let counts: TrayCounts | null | undefined;
    try {
      counts = await fetchFallback(signal);
    } catch {
      // Keep the last known counts during a daemon outage.
    } finally {
      request = undefined;
    }
    if (counts !== undefined && !signal.aborted) onCounts(counts);
  }

  function closeStream() {
    clearTimeout(deadline);
    stream?.close();
    stream = undefined;
  }

  function connect() {
    if (stream) return;
    const source = stream = new EventSource(`${baseUrl}/events?${REPORT_COUNTS_EVENT}=1`);
    function disconnected() {
      if (stream !== source) return;
      closeStream();
      if (poll) return;
      void readFallback();
      poll = setInterval(() => {
        if (!checkingCompatibility) connect();
        void readFallback();
      }, FALLBACK_MS);
    }
    function armDeadline(heartbeats: number) {
      clearTimeout(deadline);
      deadline = setTimeout(disconnected, heartbeats * EVENT_STREAM_HEARTBEAT_MS);
    }
    armDeadline(2);
    source.onerror = disconnected;
    // An older daemon ignores the query and sends its dashboard snapshot.
    source.onmessage = disconnected;
    source.addEventListener("ping", () => {
      if (stream === source && hasCounts) armDeadline(3);
    });
    let hasCounts = false;
    source.addEventListener(REPORT_COUNTS_EVENT, ({ data }) => {
      if (stream !== source) return;
      let counts: TrayCounts;
      try {
        counts = delivered(Counts.parse(JSON.parse(data)));
      } catch {
        disconnected();
        return;
      }
      if (!hasCounts) {
        hasCounts = true;
        checkingCompatibility = false;
        clearInterval(poll);
        poll = undefined;
        request?.abort();
      }
      armDeadline(3);
      onCounts(counts);
    });
  }

  connect();
  return () => {
    closeStream();
    clearInterval(poll);
    request?.abort();
  };
}
