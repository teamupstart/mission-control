import { streamSSE } from "hono/streaming";
import type { Context } from "hono";
import type { ServerEvent } from "@shared/types.ts";
import { EVENT_STREAM_HEARTBEAT_MS, REPORT_COUNTS_EVENT } from "@shared/daemon-protocol.ts";
import type { Registry } from "./registry.ts";
import { unref } from "./util/timers.ts";
import { endedOnShutdown } from "./http-shutdown.ts";
import { taskTitlePresenter } from "./task-titles.ts";
import { REPO_INDEX_IDENTITY_UNKNOWN } from "@shared/repo-index.ts";
import { repoIndexIdentity } from "./repos.ts";
import { isOperatorDashboardRequest, sessionControlCallerRefusal, withoutRemoteControlLink } from "./session-control.ts";

/**
 * The index identity for a snapshot. When the config cannot be read, the sentinel - never an
 * absent field: a window that missed `repo_index_changed` while disconnected learns of it only
 * here, and an omitted identity would let it keep a list for directories no longer indexed.
 */
function snapshotRepoIndexIdentity(): { repoIndexIdentity: string } {
  try {
    return { repoIndexIdentity: repoIndexIdentity() };
  } catch (error) {
    console.warn(
      `[repos] could not read the repository index for the event snapshot; windows will drop ` +
        `their repository lists: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { repoIndexIdentity: REPO_INDEX_IDENTITY_UNKNOWN };
  }
}

interface RegistryEventStream {
  readonly aborted: boolean;
  writeSSE(message: { data: string; event?: string; id?: string }): Promise<unknown>;
  onAbort(callback: () => void): void;
}

/** Keep only an invalidation bit while a client write is pending. */
async function streamReportCounts(registry: Registry, stream: RegistryEventStream): Promise<void> {
  let dirty = true;
  let last: string | undefined;
  let wake: (() => void) | undefined;
  let nextPingAt = performance.now() + EVENT_STREAM_HEARTBEAT_MS;
  const unsubscribe = registry.onReportCountsInvalidated(() => {
    dirty = true;
    wake?.();
  });
  stream.onAbort(() => {
    unsubscribe();
    wake?.();
  });
  try {
    while (!stream.aborted) {
      if (dirty) {
        dirty = false;
        const data = JSON.stringify(registry.reportCountsNow());
        if (data !== last) {
          last = data;
          await stream.writeSSE({ event: REPORT_COUNTS_EVENT, data });
          nextPingAt = performance.now() + EVENT_STREAM_HEARTBEAT_MS;
          continue;
        }
      }
      // Registry events that leave counts unchanged must still let a heartbeat through.
      const untilPing = nextPingAt - performance.now();
      if (untilPing <= 0) {
        await stream.writeSSE({ event: "ping", data: "" });
        nextPingAt = performance.now() + EVENT_STREAM_HEARTBEAT_MS;
        continue;
      }
      await new Promise<void>((resolve) => {
        const timer = unref(setTimeout(resolve, untilPing));
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
    }
  } finally {
    unsubscribe();
  }
}

/**
 * By default, sends a full `snapshot` on connect, then streams registry events.
 * With `?report_counts=1`, sends an initial counts frame and updates when counts change.
 * Periodic pings keep both modes alive through proxies and reveal dropped connections.
 */
export function sseHandler(registry: Registry) {
  return (c: Context) =>
    streamSSE(c, endedOnShutdown(async (stream) => {
      if (c.req.query(REPORT_COUNTS_EVENT) === "1") {
        await streamReportCounts(registry, stream);
        return;
      }
      const windowId = crypto.randomUUID();
      // A dashboard can open its inbox before its first card report arrives.
      // Native event consumers share this endpoint and cannot confirm dashboard DOM.
      const browserStream = c.req.header("sec-fetch-site") === "same-origin" && c.req.header("sec-fetch-mode") === "cors";
      const disconnect = registry.voiceRouter?.openCards.connect(windowId, browserStream);
      // Achievements are the operator's own: a caller carrying an agent's marks is refused them
      // here exactly as `GET /api/achievements` refuses it.
      const withholdAchievements = sessionControlCallerRefusal(c) !== null;
      // The Remote Control link reaches only the operator's dashboard; any other stream carries the state.
      const withholdRemoteControlLinks = !isOperatorDashboardRequest(c);
      try {
        await streamRegistryEvents(registry, stream, windowId, c.req.header("Last-Event-ID"), {
          withholdAchievements,
          withholdRemoteControlLinks,
        });
      }
      finally { disconnect?.(); }
    }));
}

/**
 * Deliver one reconnect snapshot without a snapshot-to-subscription lost-update window.
 *
 * Subscription comes first. Events emitted while the snapshot is captured or its bytes are
 * being written wait in `queue`, then drain in order. A keyed upsert may therefore appear in
 * both the snapshot and the queue; that duplicate is harmless, while a missing remove is not.
 * Exported as a narrow stream seam so the initial-delivery ordering can be tested without an
 * HTTP server or timing sleeps.
 */
export async function streamRegistryEvents(
  registry: Registry,
  stream: RegistryEventStream,
  windowId?: string,
  lastEventId?: string,
  options: { withholdAchievements?: boolean; withholdRemoteControlLinks?: boolean } = {},
): Promise<void> {
  const linkless = (event: ServerEvent): ServerEvent =>
    options.withholdRemoteControlLinks && event.type === "session_upsert"
      ? { ...event, session: withoutRemoteControlLink(event.session) }
      : event;
  const opened = performance.now();
  const voiceTimestamps = () => {
    const voiceServerTime = Date.now();
    // Express both bounds in the current wall-clock epoch even if it changed mid-stream.
    return { voiceServerTime, voiceStreamStartedAt: voiceServerTime - Math.round(performance.now() - opened) };
  };
  const queue: { event: ServerEvent; id?: string }[] = [];
  let wake: (() => void) | null = null;
  let subscribed = true;
  let snapshotCaptured = false;
  const unsub = registry.subscribe((event) => {
    // Fleet publications during the initial ledger read are reflected in the
    // snapshot. Start queuing them at capture, before the first transport write.
    if (event.type === "cost_fleet" && !snapshotCaptured) return;
    if ((event.type === "voice_form_request" || event.type === "voice_dictation" || event.type === "voice_dictation_probe") && event.windowId !== windowId) return;
    if (event.type === "achievements" && options.withholdAchievements) return;
    // Capture the cursor with the frame, before a slow write can let later receipts arrive.
    queue.push({ event, id: event.type === "voice_card" ? registry.voiceRouter?.heard.receiptCursor : undefined });
    wake?.();
  });
  const cleanup = (): void => {
    if (!subscribed) return;
    subscribed = false;
    unsub();
  };
  stream.onAbort(() => {
    cleanup();
    wake?.();
  });

  try {
    // Agent-written lines reach the browser with task ids shown as titles (`task-titles.ts`).
    // The registry's own objects are never touched; the presenter copies what it changes.
    const titled = taskTitlePresenter(registry);
    const captured = titled.snapshot(await registry.snapshotForStream(() => { snapshotCaptured = true; }));
    const snapshot = options.withholdRemoteControlLinks
      ? { ...captured, sessions: captured.sessions.map(withoutRemoteControlLink) }
      : captured;
    const history = snapshot.voice && snapshot.voice.mode !== "off" ? registry.voiceRouter?.heard : undefined;
    const recovered = history?.receiptsAfter(lastEventId) ?? [];
    await stream.writeSSE({
      id: history?.receiptCursor,
      data: JSON.stringify({ type: "snapshot", windowId, ...snapshot, ...snapshotRepoIndexIdentity(),
        daemonMonotonicTime: performance.now(),
        ...(recovered.length > 0 && { voiceCards: [...recovered, ...(snapshot.voiceCards ?? [])] }),
        ...(snapshot.voice && voiceTimestamps()) } satisfies ServerEvent),
    });

    while (!stream.aborted) {
      if (queue.length === 0) {
        // Wait for an event or the heartbeat interval, whichever first.
        await new Promise<void>((resolve) => {
          wake = resolve;
          unref(setTimeout(resolve, EVENT_STREAM_HEARTBEAT_MS));
        });
        wake = null;
        if (queue.length === 0 && !stream.aborted) {
          await stream.writeSSE({ data: "", event: "ping" });
          continue;
        }
      }
      while (queue.length > 0 && !stream.aborted) {
        const queued = queue.shift()!;
        const event = linkless(titled.event(queued.event));
        // Queued frames may have waited behind a snapshot write. Stamp them as they leave.
        const frame = (event.type === "voice_card" || event.type === "voice_answer")
          ? { ...event, ...voiceTimestamps() }
          : event;
        await stream.writeSSE({ data: JSON.stringify(frame), id: queued.id });
      }
    }
  } finally {
    cleanup();
  }
}
