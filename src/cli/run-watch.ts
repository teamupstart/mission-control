import {
  RunWatchEventSchema,
  TimelineGate,
  type RunWatchConnection,
  type RunWatchEvent,
  type RunWatchLine,
} from "../shared/home-dispatch-run-watch.ts";
import type { RunTask } from "../shared/home-dispatch-run.ts";
import { backoffMs, WATCH_CONNECT_TIMEOUT_MS, WATCH_IDLE_TIMEOUT_MS } from "./commands/ls-watch.ts";
import type { CliIo } from "./commands/types.ts";
import { readDaemonStream } from "./daemon-stream.ts";
import { emitJson } from "./present/output.ts";
import { bold, colorFor, dim, green, red, yellow, type Style } from "./present/style.ts";

// `mctl run --watch`: a compact timeline of one task the command just started, from the daemon's
// event stream (`GET /dispatch/runs/:taskId/events`). The connection, the idle limit and the backoff
// are the ones `mctl ls --watch` uses. The stream is read-only: nothing here answers, approves or
// withdraws an attention-inbox item, so a task that needs the operator is one line that hands off,
// and the watch goes on. The daemon sends the whole timeline on every connection, so a reconnect is
// safe: each event key is printed once.

/** Consecutive connections that brought nothing new before the watch gives up. The task keeps running. */
const MAX_FAILURES = 12;
/** A daemon that is restarting or overloaded: worth another attempt, unlike a refused token. */
const TRANSIENT_STATUSES = [502, 503, 504];

export interface WatchedRun {
  task: RunTask;
  name: string;
  json: boolean;
  noColor: boolean;
  /** Whether `mctl open` is a listed command, so the needs-you hint never points at a stub. */
  openListed: boolean;
  /** Overrides the connect and idle limits; tests shorten them, `mctl` never sets them. */
  limits?: { connectTimeoutMs?: number; idleTimeoutMs?: number };
}

type EndEvent = Extract<RunWatchEvent, { kind: "end" }>;
type Paint = (style: Style, text: string) => string;


/**
 * A diagnostic made safe for a terminal with its layout kept: line breaks and tabs stay, every other
 * control character (an escape sequence's introducer, a carriage return, a bell) becomes a space.
 */
export function printable(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0)!;
    const control = (code < 32 && code !== 10 && code !== 9) || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029;
    out += control ? " " : char;
  }
  return out;
}

/**
 * Text the daemon relays from an agent or a workflow, as one printable line. A line break would
 * pass for another timeline entry and a control character can rewrite the terminal, so each becomes
 * a space, whatever the colour setting.
 */
export function oneLine(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0)!;
    out += code < 32 || (code >= 127 && code < 160) || code === 0x2028 || code === 0x2029 ? " " : char;
  }
  return out.replace(/ {2,}/g, " ").trim();
}

/**
 * How an operator is handed what a task asks. The line always names `mctl open <name>`, as the spec
 * says; until that command is listed it also names the dashboard, so the hint never leaves the
 * operator with only a command that does not exist yet.
 */
export function answerHint(name: string, openListed: boolean): string {
  const open = `Run \`mctl open ${name}\` to answer it`;
  return openListed ? open : `${open}, or answer it in the attention inbox in Mission Control`;
}

/** One timeline line: a short label, then what happened. */
export function renderEvent(event: RunWatchEvent, name: string, paint: Paint, openListed = false): string {
  const label = (text: string) => text.padEnd(14);
  const who = oneLine(name);
  switch (event.kind) {
    case "state":
      return label("state") + oneLine(event.state);
    case "report":
      return label("report") + oneLine(event.title) + (event.body ? `: ${oneLine(event.body)}` : "");
    case "workflow": {
      const round = event.step ? `round ${event.step}${event.of ? `/${event.of}` : ""}` : null;
      const where = [event.phase ? oneLine(event.phase) : null, round].filter(Boolean).join(", ");
      return label("after work") + `${oneLine(event.workflow)}: ${oneLine(event.status)}` + (where ? ` (${where})` : "");
    }
    case "pr":
      return label("pull request") + (event.number ? `#${event.number} ` : "") + oneLine(event.url);
    case "attention":
      return paint((text) => bold(yellow(text)), label("needs you") + `${oneLine(event.title)}. ${answerHint(who, openListed)}`);
    case "end":
      return event.outcome === "done"
        ? paint(green, label("done") + `${who} finished`)
        : paint(red, label(event.outcome) + `${who} ${event.outcome}` + (event.reason ? `: ${oneLine(event.reason)}` : ""));
  }
}


export async function watchRun(io: CliIo, watched: WatchedRun): Promise<number> {
  const { task, name, json } = watched;
  const color = colorFor(io, watched.noColor);
  const clock = io.now ?? Date.now;
  const seen = new Set<string>();
  const gate = new TimelineGate();
  let pr: string | undefined;
  let ending: EndEvent | null = null;
  let progressed = false;

  // Ctrl-C ends whatever the watch is waiting on: the connection, the next read or the backoff.
  const detach = new AbortController();
  let interrupted = false;
  const stopListening = io.onInterrupt?.(() => { interrupted = true; detach.abort(); });

  /** The wait between connections. Ctrl-C ends it at once and clears its timer, so nothing keeps the process alive. */
  const backoff = (ms: number): Promise<void> => {
    if (io.sleep) {
      const injected = io.sleep(ms);
      return Promise.race([injected, new Promise<void>((resolve) => detach.signal.addEventListener("abort", () => resolve(), { once: true }))]);
    }
    return new Promise<void>((resolve) => {
      if (detach.signal.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        detach.signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      detach.signal.addEventListener("abort", done, { once: true });
    });
  };

  const line = (value: RunWatchLine) => emitJson(io, value);
  const paint: Paint = (style, text) => (color ? style(text) : text);

  const show = (event: RunWatchEvent) => {
    progressed = true;
    if (event.kind === "pr") pr = event.url;
    if (event.kind === "end") ending = event;
    if (json) line({ line: "event", event });
    const text = renderEvent(event, name, paint, watched.openListed);
    // A failed ending is an error, so its reason goes to stderr in both modes: a script that
    // captures only stdout still gets the JSON, and a person reading stderr still gets the diagnosis.
    if (event.kind === "end" && event.outcome !== "done") io.stderr(text + "\n");
    else if (!json) io.stdout(text + "\n");
  };
  const connection = (state: RunWatchConnection["state"], retry?: { attempt: number; retryInMs: number }) => {
    const event: RunWatchConnection = { kind: "connection", state, at: clock(), ...retry };
    if (json) line({ line: "event", event });
    else if (state === "resumed") io.stderr(paint(dim, "event stream resumed") + "\n");
    else io.stderr(paint(dim, `reconnecting (attempt ${retry?.attempt ?? 1}, retry in ${Math.round((retry?.retryInMs ?? 0) / 1000)}s)`) + "\n");
  };

  let failures = 0;
  let reconnecting = false;
  let fatal: string | null = null;
  let gone = false;
  try {
    while (!detach.signal.aborted && !ending) {
      // Ending the read once the ending is in hand: the daemon closes the stream itself, but not before.
      const connectionEnd = new AbortController();
      const stopOnDetach = () => connectionEnd.abort();
      detach.signal.addEventListener("abort", stopOnDetach, { once: true });
      progressed = false;
      const end = await readDaemonStream(io, `/dispatch/runs/${encodeURIComponent(task.id)}/events`, {
        signal: connectionEnd.signal,
        connectTimeoutMs: watched.limits?.connectTimeoutMs ?? WATCH_CONNECT_TIMEOUT_MS,
        idleTimeoutMs: watched.limits?.idleTimeoutMs ?? WATCH_IDLE_TIMEOUT_MS,
        onData: async (data) => {
          let parsed: unknown;
          try { parsed = JSON.parse(data); } catch { return; }
          const event = RunWatchEventSchema.safeParse(parsed);
          // A kind a later daemon adds is not this mctl's to print.
          if (!event.success) return;
          // A valid frame means the connection is established, even when the daemon's replay carries nothing new.
          progressed = true;
          if (reconnecting) { connection("resumed"); reconnecting = false; }
          if (seen.has(event.data.key)) return;
          seen.add(event.data.key);
          if (!gate.admit(event.data)) return;
          show(event.data);
          // A consumer that stops reading pauses the stream here, as `mctl ls --watch` does.
          if (json) await io.waitForDrain?.(detach.signal);
          if (ending) connectionEnd.abort();
        },
      });
      detach.signal.removeEventListener("abort", stopOnDetach);
      if (ending || detach.signal.aborted) break;
      if (end.kind === "refused") {
        if (end.status === 404 && (end.body as { error?: unknown } | null)?.error === "no such task") { gone = true; break; }
        if (!TRANSIENT_STATUSES.includes(end.status)) { fatal = end.problem; break; }
      }
      // A connection that brought something new was working; one that only dropped counts against the limit.
      failures = progressed ? 0 : failures + 1;
      if (failures >= MAX_FAILURES) {
        fatal = end.kind === "refused" || end.kind === "unreachable" ? end.problem : "the daemon keeps closing the event stream";
        break;
      }
      const retryInMs = backoffMs(failures + 1);
      reconnecting = true;
      connection("reconnecting", { attempt: failures + 1, retryInMs });
      await backoff(retryInMs);
    }
  } finally {
    stopListening?.();
  }

  const outcome = (value: Omit<Extract<RunWatchLine, { line: "outcome" }>, "line">) => {
    if (json) line({ line: "outcome", ...value });
  };
  const base = { name, taskId: task.id, ...(pr ? { pr } : {}) };
  if (interrupted) {
    outcome({ outcome: "detached", ...base });
    io.stderr(`mctl run: detached. ${oneLine(name)} keeps running. Check it with \`mctl ls\`\n`);
    return 130;
  }
  if (gone) {
    outcome({ outcome: "stream_lost", ...base, reason: "the daemon no longer has the task" });
    io.stderr(`mctl run: the daemon no longer has ${oneLine(name)}\n`);
    return 1;
  }
  const end = ending as EndEvent | null;
  if (!end) {
    const why = fatal ?? "the event stream ended";
    outcome({ outcome: "stream_lost", ...base, reason: why });
    io.stderr(`mctl run: stopped watching ${oneLine(name)}: ${why}. It keeps running. Check it with \`mctl ls\`\n`);
    return 1;
  }
  outcome({ outcome: end.outcome, ...base, ...(end.reason ? { reason: end.reason } : {}) });
  return end.outcome === "done" ? 0 : 1;
}
