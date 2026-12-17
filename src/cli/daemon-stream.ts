import { daemonCall } from "./daemon-call.ts";
import { refusalProblem, unreachableProblem } from "./daemon-read.ts";
import type { CliIo } from "./commands/types.ts";

/**
 * One connection to a daemon server-sent-event route, read to its end. It reports how the
 * connection ended and leaves the choice (retry, give up, exit) to the command, so `ls --watch` and
 * any later streaming command share one reader and one wording for why a stream failed.
 */

/** How a stream ended. Only `refused` and `unreachable` carry words for a person. */
export type StreamEnd =
  | { kind: "aborted" }
  /** The daemon answered and said no (token, headless mode off, bad query): retrying cannot help. */
  | { kind: "refused"; problem: string; status: number; body: unknown }
  /** No answer: the daemon is not running, or did not accept the connection in time. */
  | { kind: "unreachable"; problem: string }
  /** The stream ended after it opened: the daemon went away, or went quiet past the idle limit. */
  | { kind: "closed" };

export interface StreamOptions {
  /** Ends the connection when aborted (the operator's Ctrl-C). */
  signal: AbortSignal;
  /** How long to wait for the daemon to accept the connection. */
  connectTimeoutMs: number;
  /** A stream with no bytes (not even a ping) for this long is treated as dropped. */
  idleTimeoutMs: number;
  /** Called with the `data` of each non-empty event, in order. The next read waits for a returned promise. */
  onData: (data: string) => void | Promise<void>;
}

/** Splits a server-sent-event byte stream into events; an event's `data` lines are joined by newline. */
export class EventParser {
  private buffer = "";
  /** Feeds a chunk of text and returns the `data` of every event it completed (ping frames have none). */
  push(text: string): string[] {
    this.buffer += text;
    const out: string[] = [];
    for (;;) {
      const match = /\r?\n\r?\n/.exec(this.buffer);
      if (!match) return out;
      const block = this.buffer.slice(0, match.index);
      this.buffer = this.buffer.slice(match.index + match[0].length);
      const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, ""));
      if (data.length > 0 && data.join("") !== "") out.push(data.join("\n"));
    }
  }
}

/** GETs `path` as an event stream and feeds `onData` until it ends. */
export async function readDaemonStream(io: Pick<CliIo, "env" | "fetch">, path: string, options: StreamOptions): Promise<StreamEnd> {
  if (options.signal.aborted) return { kind: "aborted" };
  const connection = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  // Aborting the request ends a real response body; cancelling the reader ends one that ignores it.
  const abort = (): void => {
    connection.abort();
    void reader?.cancel().catch(() => {});
  };
  options.signal.addEventListener("abort", abort, { once: true });
  const connectTimer = setTimeout(abort, options.connectTimeoutMs);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    let response: Response;
    try {
      response = await daemonCall({
        env: io.env, fetch: io.fetch ?? ((url, init) => fetch(url, init)), path, timeoutMs: options.connectTimeoutMs, signal: connection.signal,
      });
    } catch {
      return options.signal.aborted ? { kind: "aborted" } : { kind: "unreachable", problem: unreachableProblem(io.env) };
    } finally {
      clearTimeout(connectTimer);
    }
    if (!response.ok) {
      // A refusal whose body never finishes still reports its status: the read gets the connect deadline.
      const body: unknown = await Promise.race([
        response.json().catch(() => null),
        new Promise<null>((resolve) => { setTimeout(() => resolve(null), options.connectTimeoutMs).unref?.(); }),
      ]);
      if (options.signal.aborted) return { kind: "aborted" };
      return { kind: "refused", problem: refusalProblem(response.status, body), status: response.status, body };
    }
    if (!response.body) return { kind: "closed" };

    reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = new EventParser();
    const watchdog = (): void => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(abort, options.idleTimeoutMs);
    };
    watchdog();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        watchdog();
        for (const data of parser.push(decoder.decode(value, { stream: true }))) {
          // The wait is on the consumer (a backed-up stdout), not the network, so the watchdog rests.
          clearTimeout(idleTimer);
          await options.onData(data);
          if (options.signal.aborted) break;
        }
        watchdog();
      }
    } catch {
      // An abort (Ctrl-C or the idle limit) and a socket reset both end the read the same way.
    }
    return options.signal.aborted ? { kind: "aborted" } : { kind: "closed" };
  } finally {
    clearTimeout(connectTimer);
    clearTimeout(idleTimer);
    options.signal.removeEventListener("abort", abort);
    connection.abort();
  }
}
