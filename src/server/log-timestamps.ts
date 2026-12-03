/**
 * Every line the daemon writes to stdout or stderr starts with an ISO-8601 timestamp.
 *
 * Issue #1843: most daemon.log lines carried no time at all, so a stall could only be timed from
 * telemetry heartbeat gaps and the Electron main process's own timestamped lines interleaved
 * beside them. daemon.log has three writers - the Electron supervisor's pipe, the launchd
 * service's redirect, and `make start` - and the one place all three share is this process's
 * two output streams, so the stamp is added here rather than in each of them.
 *
 * Stamped at the stream, not by wrapping `console`, so a direct `process.stdout.write` is covered
 * too and a test that mocks a `console` method still sees the exact message it always did. Byte
 * writes are decoded as UTF-8 through a per-stream decoder, which holds back a character split
 * across two writes until it is whole, and are stamped like any other text. A line that already
 * starts with a timestamp is left alone.
 *
 * One writer bypasses the stream: the watchdog worker writes its in-stall line straight to fd 1,
 * because the main thread that owns `process.stdout` is the one that is blocked. Whether stdout
 * is mid-line therefore lives in shared memory (`STDOUT_LINE_STATE`): the worker reads it to start
 * its line on a fresh line (`foreignLine`), and marks stdout at a line start afterwards, so the
 * main thread's next write is stamped as the new line it now is.
 *
 * Installed by `daemon-log-timestamps.ts`, imported by the daemon entry right after the
 * state-dir migration (which writes nothing) and before anything that logs, so lines
 * written while the rest of the daemon's modules load are stamped as well.
 */
import { StringDecoder } from "node:string_decoder";

const LEADING_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z /;

/** One slot: 1 when stdout's last write ended a line (or nothing was written yet), 0 when mid-line. */
export const STDOUT_LINE_STATE = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
new Int32Array(STDOUT_LINE_STATE)[0] = 1;

/**
 * Stamps the start of every line in `text`. `atLineStart` says whether the previous write ended
 * a line; the result says whether this one did, for the next write on the same stream.
 */
export function stampLines(text: string, atLineStart: boolean, stamp: string): { text: string; atLineStart: boolean } {
  if (text === "") return { text, atLineStart };
  const lines = text.split("\n");
  const out = lines.map((line, i) => {
    const startsLine = i === 0 ? atLineStart : true;
    // The empty piece after a trailing newline is not a line yet; the next write starts it.
    if (!startsLine || (i === lines.length - 1 && line === "") || LEADING_TIMESTAMP.test(line)) return line;
    return `${stamp} ${line}`;
  });
  return { text: out.join("\n"), atLineStart: text.endsWith("\n") };
}

/**
 * The bytes a writer that bypasses the stream should write: `line` on a line of its own, opened
 * with a newline when stdout is mid-line. Marks stdout at a line start, which it will be once
 * these bytes are written.
 */
export function foreignLine(state: SharedArrayBuffer, line: string): string {
  const slot = new Int32Array(state);
  const text = `${Atomics.load(slot, 0) === 1 ? "" : "\n"}${line}\n`;
  Atomics.store(slot, 0, 1);
  return text;
}

type Write = NodeJS.WriteStream["write"];

/**
 * Wraps each stream's `write`. `lineStates` gives a stream its shared line state; a stream without
 * one keeps its own. Returns a function that restores the originals.
 */
export function installLogTimestamps(
  streams: NodeJS.WriteStream[] = [process.stdout, process.stderr],
  now: () => Date = () => new Date(),
  lineStates: Map<NodeJS.WriteStream, SharedArrayBuffer> = new Map([[process.stdout, STDOUT_LINE_STATE]]),
): () => void {
  const restores = streams.map((stream) => {
    const original: Write = stream.write;
    const slot = new Int32Array(lineStates.get(stream) ?? new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    if (!lineStates.has(stream)) slot[0] = 1;
    const decoder = new StringDecoder("utf8");
    const write = function (this: NodeJS.WriteStream, chunk: unknown, ...rest: unknown[]): boolean {
      let text: string;
      const encoding = typeof rest[0] === "string" ? rest[0] : undefined;
      if (typeof chunk === "string" && (!encoding || /^utf-?8$/i.test(encoding))) {
        text = chunk;
      } else if (typeof chunk === "string") {
        // A string written with another encoding (`hex`, `base64`, `latin1`) is that encoding's
        // bytes: decode them first, or the stamp would be decoded as hex or base64 too.
        text = decoder.write(Buffer.from(chunk, encoding as BufferEncoding));
        rest[0] = "utf8";
      } else if (chunk instanceof Uint8Array) {
        text = decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        // The bytes' encoding argument, if any, no longer describes what is written.
        if (typeof rest[0] === "string") rest[0] = "utf8";
      } else {
        return (original as (...args: unknown[]) => boolean).call(this, chunk, ...rest);
      }
      const stamped = stampLines(text, Atomics.load(slot, 0) === 1, now().toISOString());
      Atomics.store(slot, 0, stamped.atLineStart ? 1 : 0);
      return (original as (...args: unknown[]) => boolean).call(this, stamped.text, ...rest);
    };
    stream.write = write as Write;
    return () => {
      if (stream.write === write) stream.write = original;
    };
  });
  return () => {
    for (const restore of restores) restore();
  };
}
