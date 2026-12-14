import { EVENT_STREAM_HEARTBEAT_MS } from "../../shared/daemon-protocol.ts";
import {
  compareSessionRows,
  SessionStreamEventSchema,
  type SessionRow,
  type SessionWatchEvent,
} from "../../shared/home-dispatch-sessions.ts";
import { readDaemonStream } from "../daemon-stream.ts";
import { UNREADABLE_ANSWER_PROBLEM } from "../daemon-read.ts";
import { emitJson } from "../present/output.ts";
import { dim, green, stripAnsi, yellow } from "../present/style.ts";
import { clockTime, relativeTime } from "../present/time.ts";
import { displayWidth, truncate } from "../present/table.ts";
import { createWatchSeam } from "../watch-seam.ts";
import { sessionTable } from "./ls-table.ts";
import type { CliIo, WatchSeam } from "./types.ts";

// `mctl ls --watch`: the `mctl ls` table kept on screen and redrawn as the daemon's session stream
// changes it. The daemon decides what a row is and which rows match (`GET /dispatch/sessions/stream`);
// this file keeps the rows, draws them, and says honestly when it cannot vouch for them.

/** Long enough for a loaded daemon to accept the connection, short enough to report one that is stopped. */
export const WATCH_CONNECT_TIMEOUT_MS = 5000;
/** Three missed heartbeats: the connection is gone even though the socket never said so. */
export const WATCH_IDLE_TIMEOUT_MS = EVENT_STREAM_HEARTBEAT_MS * 3;
/** Relative times and the retry countdown advance this often between events. */
export const WATCH_TICK_MS = 1000;
/** In JSON mode a heartbeat line this often makes a closed pipe fail a write even when nothing changed. */
export const WATCH_JSON_HEARTBEAT_MS = 10_000;
export const WATCH_BACKOFF_FIRST_MS = 1000;
export const WATCH_BACKOFF_MAX_MS = 30_000;

/** The wait before reconnect attempt `attempt` (1-based): doubling from one second, never past thirty. */
export function backoffMs(attempt: number): number {
  return Math.min(WATCH_BACKOFF_MAX_MS, WATCH_BACKOFF_FIRST_MS * 2 ** Math.max(0, attempt - 1));
}

export interface WatchPlan {
  /** The stream route with the filter query, such as `/dispatch/sessions/stream?state=working`. */
  path: string;
  /** The filters as the person typed them, for the status line, such as `--state working`. */
  filters: readonly string[];
  wide: boolean;
  /** Write one JSON object per change instead of drawing; no escape sequence is ever written. */
  json: boolean;
  /** Colour on; only meaningful when drawing. */
  color: boolean;
  /** Overrides the connect and idle limits; tests shorten them, `mctl` never sets them. */
  limits?: { connectTimeoutMs?: number; idleTimeoutMs?: number };
  /**
   * Maps a refusal the command reports itself (a usage error) to a function that prints it and
   * returns the exit code; null leaves the refusal to the generic report. Called after the screen is
   * restored, so the message is not lost with the alternate screen.
   */
  onRefused?: (status: number, body: unknown) => (() => number) | null;
}

const ESC = String.fromCharCode(27);
const ENTER_SCREEN = `${ESC}[?1049h${ESC}[?25l`;
const LEAVE_SCREEN = `${ESC}[?25h${ESC}[?1049l`;
const HOME = `${ESC}[H`;
const CLEAR_LINE_END = `${ESC}[K`;
const CLEAR_BELOW = `${ESC}[J`;

type Connection = { state: "connecting" } | { state: "live" } | { state: "reconnecting"; attempt: number; retryAt: number };

/**
 * Keeps `mctl ls` on screen until Ctrl-C (exit 0). A daemon that cannot be reached when watching
 * starts, or that refuses, is a failure (exit 1) exactly as for `mctl ls`; a stream that drops after
 * it was live is retried with backoff.
 */
export async function watchSessions(io: CliIo, plan: WatchPlan): Promise<number> {
  const seam: WatchSeam = io.watch ?? createWatchSeam({
    signal: new AbortController().signal,
    size: () => ({ ...(io.columns !== undefined ? { columns: io.columns } : {}), ...(io.rows !== undefined ? { rows: io.rows } : {}) }),
    onResize: () => () => {},
  });
  const now = (): number => (io.now ?? Date.now)();
  const run = new AbortController();
  const stop = (): void => run.abort();
  if (seam.signal.aborted) stop();
  else seam.signal.addEventListener("abort", stop, { once: true });

  const rows = new Map<string, SessionRow>();
  let connection: Connection = { state: "connecting" };
  let lastRead: number | null = null;
  let failure: string | null = null;
  let refusal: (() => number) | null = null;

  const status = (): string => {
    const count = `${rows.size} ${rows.size === 1 ? "session" : "sessions"}`;
    const filters = plan.filters.length > 0 ? plan.filters.join(" ") : "none";
    let state: string;
    if (connection.state === "reconnecting") {
      const wait = Math.max(0, Math.ceil((connection.retryAt - now()) / 1000));
      const text = `reconnecting (attempt ${connection.attempt}, retry in ${wait}s)`;
      state = plan.color ? yellow(text) : text;
    } else if (connection.state === "connecting") {
      state = "connecting";
    } else {
      state = plan.color ? green("connected") : "connected";
    }
    return `${count}  filters: ${filters}  ${state}`;
  };

  /** The whole frame as lines: status, then the table (marked stale when it is not current). */
  const frame = (): string[] => {
    const stale = connection.state === "reconnecting";
    const size = seam.size();
    // Every line but the table is cut to the width, so none wraps and the height count stays true.
    const fit = (line: string): string => (size.columns !== undefined && displayWidth(stripAnsi(line)) > size.columns ? truncate(stripAnsi(line), size.columns) : line);
    const lines = [fit(status())];
    const sorted = [...rows.values()].sort(compareSessionRows);
    if (stale) {
      const since = lastRead === null ? "" : `, last read ${relativeTime(lastRead, now())} (${clockTime(lastRead).slice(11)})`;
      lines.push(fit(`STALE: not current${since}`));
    }
    if (sorted.length === 0) {
      lines.push(fit(connection.state === "live" ? "No live sessions. Waiting for one to start." : "No sessions to show."));
    } else {
      const { lines: table, dropped } = sessionTable(sorted, { wide: plan.wide, color: plan.color && !stale, now: now(), maxWidth: size.columns });
      lines.push(...(stale && plan.color ? table.map((line) => dim(stripAnsi(line))) : table));
      if (dropped.length > 0) lines.push(fit(`-o wide: ${size.columns} columns is too narrow, left out ${dropped.join(", ")}`));
    }
    if (size.rows !== undefined && lines.length > size.rows) {
      const hidden = lines.length - (size.rows - 1);
      return [...lines.slice(0, Math.max(1, size.rows - 1)), fit(`+${hidden} more, enlarge the terminal to see them`)].slice(0, size.rows);
    }
    return lines;
  };

  const draw = (): void => {
    if (plan.json) return;
    io.stdout(HOME + frame().map((line) => line + CLEAR_LINE_END).join("\n") + CLEAR_BELOW);
  };
  const emit = (event: SessionWatchEvent): void => { if (plan.json) emitJson(io, event); };

  const stopTicking = seam.every(WATCH_TICK_MS, draw);
  const stopHeartbeat = plan.json ? seam.every(WATCH_JSON_HEARTBEAT_MS, () => emit({ type: "heartbeat" })) : () => {};
  const stopResize = seam.onResize(draw);
  if (!plan.json) io.stdout(ENTER_SCREEN);

  let attempt = 0;
  try {
    while (!run.signal.aborted) {
      draw();
      const end = await readDaemonStream(io, plan.path, {
        signal: run.signal,
        connectTimeoutMs: plan.limits?.connectTimeoutMs ?? WATCH_CONNECT_TIMEOUT_MS,
        idleTimeoutMs: plan.limits?.idleTimeoutMs ?? WATCH_IDLE_TIMEOUT_MS,
        onData: async (data) => {
          let parsed: ReturnType<typeof SessionStreamEventSchema.safeParse>;
          try {
            parsed = SessionStreamEventSchema.safeParse(JSON.parse(data));
          } catch {
            parsed = SessionStreamEventSchema.safeParse(null);
          }
          if (!parsed.success) {
            failure = UNREADABLE_ANSWER_PROBLEM;
            stop();
            return;
          }
          const event = parsed.data;
          switch (event.type) {
            case "snapshot":
              rows.clear();
              for (const row of event.sessions) rows.set(row.sessionId, row);
              attempt = 0;
              connection = { state: "live" };
              break;
            case "upsert":
              rows.set(event.session.sessionId, event.session);
              break;
            case "remove":
            case "leave":
              rows.delete(event.sessionId);
              break;
          }
          lastRead = now();
          emit(event);
          draw();
          // A reader that falls behind pauses the stream here instead of piling output up.
          if (plan.json) await io.waitForDrain?.(run.signal);
        },
      });
      if (end.kind === "aborted") break;
      if (end.kind === "closed" && lastRead === null) {
        // The daemon accepted the connection and ended it before any sessions: a startup failure, not a drop.
        failure = "the daemon closed the event stream before it sent any sessions (run `mctl doctor`)";
        break;
      }
      if (end.kind === "refused") {
        refusal = plan.onRefused?.(end.status, end.body) ?? null;
        if (refusal !== null) break;
      }
      if (end.kind === "refused" || (end.kind === "unreachable" && lastRead === null)) {
        failure = end.problem;
        break;
      }
      attempt += 1;
      const retryInMs = backoffMs(attempt);
      connection = { state: "reconnecting", attempt, retryAt: now() + retryInMs };
      emit({ type: "reconnecting", attempt, retryInMs });
      draw();
      await seam.sleep(retryInMs, run.signal);
    }
  } finally {
    stopTicking();
    stopHeartbeat();
    stopResize();
    seam.signal.removeEventListener("abort", stop);
    if (!plan.json) io.stdout(LEAVE_SCREEN);
  }
  if (refusal !== null) return refusal();
  if (failure !== null) {
    io.stderr(`mctl ls: ${failure}\n`);
    return 1;
  }
  return 0;
}
