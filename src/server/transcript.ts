import type { TranscriptMessage } from "@shared/types.ts";
import type {
  EmitReplyRecord,
  NativeReplyRecord,
  ReplyEvidencePage,
  TranscriptForwardPage,
  TranscriptInitialRead,
  TranscriptMessages,
  TranscriptPage,
  TranscriptSince,
  TranscriptStreamRead,
  TranscriptWindow,
  TranscriptWindowOptions,
} from "./harness/types.ts";
import { prepareHandoffBoundaries, transcriptBoundary, transcriptSnapshot } from "./transcript-boundary.ts";
import { statSync } from "node:fs";
import { setImmediate as yieldToDaemon } from "node:timers/promises";
import { completeLines, readRange, sourceSize, type TranscriptSource } from "./util/file-tail.ts";

// Reading a line-per-record (JSONL) transcript, with NO knowledge of what a record
// looks like.
//
// Everything here is about which BYTES to read to satisfy a turn budget: opening turns,
// recent turns, or turns appended since an offset. None of that depends on whose
// transcript it is. What a line MEANS is the harness's business, supplied as a `parse`
// function, so a second JSONL-writing agent is a parser and a `narration` reader rather
// than a second copy of the windowing.
//
// `jsonlMessages` builds the `TranscriptMessages` capability from those two pieces. A
// harness whose record is not one-JSON-object-per-line implements the interface itself;
// nothing here is load-bearing for the contract, only for the shape we happen to have
// twice.

const NL = 0x0a; // "\n"
/** Starting byte guess for a live stream's initial history. */
const INIT_TAIL_BYTES = 512 * 1024;
/** Turns a live stream aims to send on connect. */
const INIT_LIMIT = 80;
/** Starting byte guess for one page of older history. */
const PAGE_TAIL_BYTES = 512 * 1024;
/** Turns one backward page aims to carry. */
const PAGE_LIMIT = 80;
/** Starting byte guess for the opening turns (the session's original goal). */
const WINDOW_HEAD_BYTES = 128 * 1024;
/** Starting byte guess for the recent context (the pending question). */
const WINDOW_TAIL_BYTES = 384 * 1024;
/** First guess at a `since` window, so one long-running item can't return a whole file. */
const SINCE_MAX_BYTES = 512 * 1024;
/**
 * Turns a `since` window aims to carry, once its byte guess comes up short.
 *
 * `since` feeds an LLM prompt directly, so it needs a ceiling - but a byte ceiling was
 * the wrong one, for the reason `grow` documents. A turn count bounds the prompt in the
 * units the prompt is actually built from (`formatTranscript` caps each message), and it
 * bounds it the same way whichever harness wrote the file.
 */
const SINCE_MAX_TURNS = 48;

/**
 * Hard ceiling on one grown read, whatever turn count was asked for.
 *
 * Reading and parsing JSONL costs about 3ms/MB, so this is where a card open stops being
 * free rather than where it starts being slow - and it has to be generous, because the
 * whole point of `grow` is that the bytes a turn count costs are not ours to predict.
 */
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
const BOUNDARY_SCAN_BYTES = 64 * 1024;

function previousRecordStart(path: TranscriptSource, end: number): number | null {
  try {
    let cursor = Math.max(0, end - 1);
    while (cursor > 0) {
      const start = Math.max(0, cursor - BOUNDARY_SCAN_BYTES);
      const buf = readRange(path, start, cursor);
      const nl = buf.lastIndexOf(NL);
      if (nl >= 0) return start + nl + 1;
      cursor = start;
    }
    return 0;
  } catch {
    return null;
  }
}

/**
 * The offset just past the first complete record at or after `from`, or null when the
 * rest of the file holds no newline at all.
 *
 * `previousRecordStart` run the other way, and it exists for the same one reason: a single
 * record fatter than a page's whole byte budget must still ADVANCE the walk. Without it a
 * forward page over such a record returns nothing and reports the same anchor it was
 * given, and a collector chaining pages spins on it forever.
 *
 * Null means "no complete record here", not "unreadable". Both answers end a forward walk,
 * and a trailing line a writer has not finished is the ordinary cause of the first.
 */
function* scanRecordEnd(path: TranscriptSource, from: number, size: number, requireReadable = false): Generator<void, number | null> {
  try {
    let cursor = Math.max(0, from);
    while (cursor < size) {
      const end = Math.min(size, cursor + BOUNDARY_SCAN_BYTES);
      const buf = readRange(path, cursor, end);
      if (requireReadable && buf.length !== end - cursor) throw new Error("Short transcript boundary read");
      const nl = buf.indexOf(NL);
      if (nl >= 0) return cursor + nl + 1;
      cursor = end;
      if (cursor < size) yield;
    }
    return null;
  } catch (error) {
    if (requireReadable) throw error;
    return null;
  }
}

/** Continue beyond the parse ceiling, yielding between boundary reads. A verified
 * partial EOF can resume here when the writer appends to the same oversized record. */
function oversizedPage<T>(path: TranscriptSource, start: number, from: number, size: number): TranscriptForwardPage<T> {
  return { messages: [], start, end: start, atEnd: false, async finishOversizedRecord(signal) {
    const scan = scanRecordEnd(path, from, size, true);
    for (;;) {
      await yieldToDaemon();
      signal?.throwIfAborted();
      const step = scan.next();
      if (step.done) return boundaryPage(start, step.value, size, true);
    }
  } };
}

function boundaryPage<T>(start: number, boundary: number | null, size: number, strict: boolean): TranscriptForwardPage<T> {
  return boundary === null
    ? { messages: [], start, end: start, atEnd: true, ...(strict && { partialTailEnd: size }) }
    : { messages: [], start, end: boundary, atEnd: false, ...(strict && { skippedRecord: true }) };
}

function nextRecordEnd(path: TranscriptSource, from: number, size: number, requireReadable = false): number | null {
  const scan = scanRecordEnd(path, from, size, requireReadable);
  let step = scan.next();
  while (!step.done) step = scan.next();
  return step.value;
}

const MAX_TOP_LEVEL_SCAN_DEPTH = 1024;
const MAX_TOP_LEVEL_CAPTURE_BYTES = 160;
const MAX_JSON_PRIMITIVE_BYTES = 64;
const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

type JsonFrame =
  | { kind: "obj"; state: "key_or_end" | "colon" | "value" | "comma_or_end"; allowEnd: boolean }
  | { kind: "arr"; state: "value_or_end" | "comma_or_end"; allowEnd: boolean };

function createTopLevelJsonLineScanner(wantedFields: ReadonlySet<string>) {
  const fields: Record<string, string | null> = {};
  const stack: JsonFrame[] = [];
  let rootStarted = false;
  let rootClosed = false;
  let inString = false;
  let escaped = false;
  let unicodeRemaining = 0;
  let inPrimitive = false;
  let primitiveBuf = "";
  let capturing: "key" | "value" | null = null;
  let captured: number[] = [];
  let captureTooLong = false;
  let currentKey: string | null = null;

  const isWs = (b: number): boolean => b === 0x20 || b === 0x09 || b === 0x0d;
  const isHexDigit = (b: number): boolean =>
    (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x46) || (b >= 0x61 && b <= 0x66);
  const isValidEscape = (b: number): boolean =>
    b === 0x22 || b === 0x5c || b === 0x2f || b === 0x62 || b === 0x66 || b === 0x6e || b === 0x72 || b === 0x74 || b === 0x75;
  const isValidPrimitive = (token: string): boolean =>
    token === "true" || token === "false" || token === "null" || JSON_NUMBER_RE.test(token);

  const finishValue = (frame: JsonFrame): void => {
    frame.state = "comma_or_end";
  };

  const closeContainer = (): void => {
    stack.pop();
    if (stack.length === 0) {
      rootClosed = true;
    } else {
      finishValue(stack[stack.length - 1]!);
    }
  };

  const feed = (buf: Buffer, chunkStart: number): { kind: "continue" } | { kind: "invalid" } | { kind: "done"; end: number; fields: Record<string, string | null> } => {
    let i = 0;
    while (i < buf.length) {
      if (inString) {
        if (!capturing || captureTooLong) {
          while (i < buf.length) {
            const b = buf[i]!;
            i += 1;
            if (unicodeRemaining > 0) {
              if (!isHexDigit(b)) return { kind: "invalid" };
              unicodeRemaining -= 1;
              continue;
            }
            if (escaped) {
              if (!isValidEscape(b)) return { kind: "invalid" };
              escaped = false;
              if (b === 0x75) unicodeRemaining = 4;
              continue;
            }
            if (b < 0x20) return { kind: "invalid" };
            if (b === 0x5c) {
              escaped = true;
              continue;
            }
            if (b === 0x22) {
              inString = false;
              const top = stack[stack.length - 1]!;
              if (capturing === "key") {
                currentKey = null;
                top.state = "colon";
              } else if (capturing === "value") {
                if (currentKey !== null) fields[currentKey] = null;
                currentKey = null;
                finishValue(top);
              } else if (top.kind === "obj" && top.state === "key_or_end") {
                top.state = "colon";
              } else {
                if (stack.length === 1) currentKey = null;
                finishValue(top);
              }
              capturing = null;
              captureTooLong = false;
              break;
            }
          }
          continue;
        }
        const b = buf[i]!;
        if (b < 0x20) return { kind: "invalid" };
        i += 1;
        if (unicodeRemaining > 0) {
          if (!isHexDigit(b)) return { kind: "invalid" };
          unicodeRemaining -= 1;
          if (captured.length < MAX_TOP_LEVEL_CAPTURE_BYTES) captured.push(b);
          else captureTooLong = true;
          continue;
        }
        if (escaped) {
          if (!isValidEscape(b)) return { kind: "invalid" };
          escaped = false;
          if (b === 0x75) unicodeRemaining = 4;
          if (captured.length < MAX_TOP_LEVEL_CAPTURE_BYTES) captured.push(b);
          else captureTooLong = true;
          continue;
        }
        if (b === 0x5c) {
          escaped = true;
          if (captured.length < MAX_TOP_LEVEL_CAPTURE_BYTES) captured.push(b);
          else captureTooLong = true;
          continue;
        }
        if (b === 0x22) {
          inString = false;
          const parsed = JSON.parse(`"${Buffer.from(captured).toString("utf8")}"`) as string;
          const top = stack[stack.length - 1]!;
          if (capturing === "key") {
            currentKey = parsed;
            top.state = "colon";
          } else {
            if (currentKey !== null) fields[currentKey] = parsed;
            currentKey = null;
            finishValue(top);
          }
          capturing = null;
          captured = [];
          continue;
        }
        if (captured.length < MAX_TOP_LEVEL_CAPTURE_BYTES) captured.push(b);
        else captureTooLong = true;
        continue;
      }

      const b = buf[i]!;
      if (inPrimitive) {
        if (isWs(b) || b === 0x2c || b === 0x7d || b === 0x5d || b === NL) {
          if (!isValidPrimitive(primitiveBuf)) return { kind: "invalid" };
          inPrimitive = false;
          primitiveBuf = "";
          finishValue(stack[stack.length - 1]!);
          // Re-process delimiter byte `b` in the container state below.
          continue;
        }
        if (primitiveBuf.length >= MAX_JSON_PRIMITIVE_BYTES) return { kind: "invalid" };
        primitiveBuf += String.fromCharCode(b);
        i += 1;
        continue;
      }

      if (b === NL) {
        return rootClosed
          ? { kind: "done", end: chunkStart + i + 1, fields }
          : { kind: "invalid" };
      }

      if (rootClosed) {
        if (!isWs(b)) return { kind: "invalid" };
        i += 1;
        continue;
      }

      if (!rootStarted) {
        if (isWs(b)) {
          i += 1;
          continue;
        }
        if (b !== 0x7b) return { kind: "invalid" };
        rootStarted = true;
        stack.push({ kind: "obj", state: "key_or_end", allowEnd: true });
        i += 1;
        continue;
      }

      if (isWs(b)) {
        i += 1;
        continue;
      }

      const top = stack[stack.length - 1]!;

      if (top.kind === "obj") {
        if (top.state === "key_or_end") {
          if (b === 0x7d) {
            if (!top.allowEnd) return { kind: "invalid" };
            closeContainer();
          } else if (b === 0x22) {
            inString = true;
            capturing = stack.length === 1 ? "key" : null;
            captured = [];
            captureTooLong = false;
          } else {
            return { kind: "invalid" };
          }
          i += 1;
          continue;
        }
        if (top.state === "colon") {
          if (b !== 0x3a) return { kind: "invalid" };
          top.state = "value";
          i += 1;
          continue;
        }
        if (top.state === "comma_or_end") {
          if (b === 0x2c) {
            top.state = "key_or_end";
            top.allowEnd = false;
          } else if (b === 0x7d) {
            closeContainer();
          } else {
            return { kind: "invalid" };
          }
          i += 1;
          continue;
        }
        // top.state === "value"
        const recordNonString = (): void => {
          if (stack.length === 1 && currentKey !== null && wantedFields.has(currentKey)) {
            fields[currentKey] = null;
          }
          if (stack.length === 1) currentKey = null;
        };
        if (b === 0x22) {
          inString = true;
          capturing = stack.length === 1 && currentKey !== null && wantedFields.has(currentKey) ? "value" : null;
          captured = [];
          captureTooLong = false;
        } else if (b === 0x7b) {
          recordNonString();
          if (stack.length >= MAX_TOP_LEVEL_SCAN_DEPTH) return { kind: "invalid" };
          stack.push({ kind: "obj", state: "key_or_end", allowEnd: true });
        } else if (b === 0x5b) {
          recordNonString();
          if (stack.length >= MAX_TOP_LEVEL_SCAN_DEPTH) return { kind: "invalid" };
          stack.push({ kind: "arr", state: "value_or_end", allowEnd: true });
        } else if (b === 0x74 || b === 0x66 || b === 0x6e || b === 0x2d || (b >= 0x30 && b <= 0x39)) {
          recordNonString();
          inPrimitive = true;
          primitiveBuf = String.fromCharCode(b);
        } else {
          return { kind: "invalid" };
        }
        i += 1;
        continue;
      }

      // top.kind === "arr"
      if (top.state === "comma_or_end") {
        if (b === 0x2c) {
          top.state = "value_or_end";
          top.allowEnd = false;
        } else if (b === 0x5d) {
          closeContainer();
        } else {
          return { kind: "invalid" };
        }
        i += 1;
        continue;
      }
      // top.state === "value_or_end"
      if (b === 0x5d) {
        if (!top.allowEnd) return { kind: "invalid" };
        closeContainer();
      } else if (b === 0x22) {
        inString = true;
        capturing = null;
        captureTooLong = false;
      } else if (b === 0x7b) {
        if (stack.length >= MAX_TOP_LEVEL_SCAN_DEPTH) return { kind: "invalid" };
        stack.push({ kind: "obj", state: "key_or_end", allowEnd: true });
      } else if (b === 0x5b) {
        if (stack.length >= MAX_TOP_LEVEL_SCAN_DEPTH) return { kind: "invalid" };
        stack.push({ kind: "arr", state: "value_or_end", allowEnd: true });
      } else if (b === 0x74 || b === 0x66 || b === 0x6e || b === 0x2d || (b >= 0x30 && b <= 0x39)) {
        inPrimitive = true;
        primitiveBuf = String.fromCharCode(b);
      } else {
        return { kind: "invalid" };
      }
      i += 1;
    }
    return { kind: "continue" };
  };

  return { feed };
}

/**
 * Streamingly inspect one complete JSONL object line starting at `start` using fixed 64 KiB
 * chunks (never allocating the full oversized record), returning the byte offset right after
 * its terminating newline and the last top-level string value observed for each requested field
 * (`null` when a requested field was present with a non-string or >160-byte value).
 *
 * Returns null (fail-closed) if the line is incomplete, not a single well-formed JSON object,
 * or unreadable.
 */
export function inspectJsonlLineTopLevelFields(
  path: TranscriptSource,
  start: number,
  size: number,
  wantedFields: ReadonlySet<string>,
  requireReadable = true,
): { end: number; fields: Record<string, string | null> } | null {
  if (start < 0 || start >= size) return null;
  const scanner = createTopLevelJsonLineScanner(wantedFields);
  try {
    let cursor = start;
    while (cursor < size) {
      const chunkEnd = Math.min(size, cursor + BOUNDARY_SCAN_BYTES);
      const buf = readRange(path, cursor, chunkEnd);
      if (requireReadable && buf.length !== chunkEnd - cursor) return null;
      if (buf.length === 0) return null;
      const step = scanner.feed(buf, cursor);
      if (step.kind === "done") return { end: step.end, fields: step.fields };
      if (step.kind === "invalid") return null;
      cursor = chunkEnd;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Cooperative async counterpart of `inspectJsonlLineTopLevelFields` that yields to the daemon
 * event loop between fixed 64 KiB chunks so inspecting an oversized record never blocks.
 */
export async function inspectJsonlLineTopLevelFieldsAsync(
  path: TranscriptSource,
  start: number,
  size: number,
  wantedFields: ReadonlySet<string>,
  shouldAbort?: () => boolean,
  requireReadable = true,
): Promise<{ end: number; fields: Record<string, string | null> } | null> {
  if (start < 0 || start >= size) return null;
  const scanner = createTopLevelJsonLineScanner(wantedFields);
  try {
    let cursor = start;
    while (cursor < size) {
      if (shouldAbort?.()) return null;
      const chunkEnd = Math.min(size, cursor + BOUNDARY_SCAN_BYTES);
      const buf = readRange(path, cursor, chunkEnd);
      if (requireReadable && buf.length !== chunkEnd - cursor) return null;
      if (buf.length === 0) return null;
      const step = scanner.feed(buf, cursor);
      if (step.kind === "done") return { end: step.end, fields: step.fields };
      if (step.kind === "invalid") return null;
      cursor = chunkEnd;
      if (cursor < size) await yieldToDaemon();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Read a widening slice until it yields `want` turns, and report the slice that did.
 *
 * **A byte window is only a proxy for a turn count, and how good a proxy it is belongs
 * to the harness's record shape, not to this file.** Claude's transcript spends ~98% of
 * its bytes on records that ARE turns, so 512 KB of it is roughly a screen of
 * conversation. A Codex rollout spends 99.7% of its bytes on tool output and reasoning
 * records: the same 512 KB of a real 4.4 MB rollout carried SIX turns of a twenty-six
 * turn session, and the dashboard rendered those six AS the conversation - history that
 * was sitting in the file, lost to arithmetic that had only ever been measured against
 * one harness. No single constant serves both, so the turn count is what is fixed here
 * and the bytes are what move.
 *
 * `read` is handed a byte budget and returns the turns inside it; it must be monotonic
 * (a bigger budget returns a superset), which every caller below satisfies by growing an
 * anchored window. When a read comes up short we EXTRAPOLATE from the density it just
 * measured rather than doubling blindly, so the usual case is two reads and not five.
 * Growth stops at `limit` (the bytes actually available to this window), at
 * `MAX_SCAN_BYTES`, or as soon as `want` turns are in hand.
 */
function grow<T>(
  limit: number,
  want: number,
  start: number,
  read: (bytes: number) => T[],
): { messages: T[]; bytes: number } {
  const ceiling = Math.min(limit, MAX_SCAN_BYTES);
  let bytes = Math.min(Math.max(start, 0), ceiling);
  let messages = read(bytes);
  while (messages.length < want && bytes < ceiling) {
    // Density measured, not guessed: the bytes that produced `messages.length` turns say
    // what `want` turns should cost. The 5/4 is slack for a denser stretch ahead; the
    // `bytes * 2` floor is what keeps a window that parsed to nothing making progress.
    const est = messages.length > 0 ? Math.ceil((bytes * want * 5) / (messages.length * 4)) : 0;
    const next = Math.min(ceiling, Math.max(est, bytes * 2, 1));
    if (next <= bytes) break;
    bytes = next;
    messages = read(bytes);
  }
  return { messages, bytes };
}

/**
 * Turn one parsed JSONL record into a renderable message, or null to drop it.
 *
 * The one place a harness's record shape enters this file. It receives whatever
 * `JSON.parse` produced - `unknown`, not a typed record, because a malformed line is
 * ordinary rather than exceptional and must not be able to take a window down with it.
 */
export type TranscriptLineParser = (o: unknown) => TranscriptMessage | null;

/** Parse an array of JSONL lines into renderable messages. */
export function parseLines(
  lines: string[],
  parse: TranscriptLineParser,
  limit?: number,
): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    let o: unknown;
    try {
      o = JSON.parse(t);
    } catch {
      continue;
    }
    const msg = parse(o);
    if (msg) out.push(msg);
  }
  return limit && out.length > limit ? out.slice(-limit) : out;
}

/**
 * A file's current byte size, or null when it is missing.
 *
 * The anchor a work item records at delivery so its verify window can start exactly at
 * its first turn. An O(1) stat; see `since` below for why bytes and not a timestamp or a
 * turn count.
 */
export function transcriptSize(path: string): number | null {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

/**
 * What a JSONL harness has to supply to get the whole `TranscriptMessages` capability.
 *
 * Exactly ONE of the two parsers, and the union is what says so. A record shape whose
 * turns are independent supplies `parse`; one whose tool records extend an earlier turn
 * (Codex's rollout) needs the whole batch and supplies `parseBatch`. Spelling it as two
 * optional fields let a harness pass a `parse: () => null` stub beside the real batch
 * parser to satisfy the type - dead code that reads like a live contract, and no way to
 * tell from the interface which of the two would have won.
 */
export type JsonlMessagesSpec = {
  /** See `TranscriptMessages.narration`. */
  narration(path: string): string | null;
  joinBatches?: (
    earlier: TranscriptMessage[],
    later: TranscriptMessage[],
  ) => { earlier: TranscriptMessage[]; later: TranscriptMessage[] } | null;
} & (
  | { parse: TranscriptLineParser; parseBatch?: undefined }
  | { parseBatch: (records: unknown[]) => TranscriptMessage[]; parse?: undefined }
);

/**
 * Build the `TranscriptMessages` capability over a one-record-per-line file.
 *
 * Initial, head/tail, and forward-from-offset reads grow only to `MAX_SCAN_BYTES`.
 * Appended stream reads start at the last reported offset, so they parse only newly
 * completed records.
 */
export function jsonlMessages(spec: JsonlMessagesSpec): TranscriptMessages {
  const { narration } = spec;
  const parseMany = (lines: string[], limit?: number): TranscriptMessage[] => {
    if (spec.parse) return parseLines(lines, spec.parse, limit);
    const records = jsonlRecords(lines);
    const out = spec.parseBatch(records);
    return limit && out.length > limit ? out.slice(-limit) : out;
  };
  const repairLeadingBatch = (
    path: TranscriptSource,
    start: number,
    messages: TranscriptMessage[],
  ): { start: number; messages: TranscriptMessage[] } => {
    if (!spec.joinBatches || start <= 0) return { start, messages };
    let begin = start;
    let scanned = 0;
    let later = messages;
    while (begin > 0 && scanned < MAX_SCAN_BYTES) {
      const previous = previousRecordStart(path, begin);
      if (previous === null || previous >= begin) break;
      const bytes = begin - previous;
      if (scanned + bytes > MAX_SCAN_BYTES) break;
      const text = readRange(path, previous, begin).toString("utf8");
      const earlier = parseMany(text ? text.split("\n") : []);
      if (earlier.length === 0) {
        begin = previous;
        scanned += bytes;
        continue;
      }
      const joined = spec.joinBatches(earlier, later);
      if (!joined) break;
      begin = previous;
      scanned += bytes;
      later = [...joined.earlier, ...joined.later];
    }
    return { start: begin, messages: later };
  };

  /**
   * `repairLeadingBatch` for a forward page, which has to repair the OTHER edge.
   *
   * Which edge gets repaired follows from which edge the caller supplied, and getting that
   * backwards is a real bug rather than a stylistic choice. A backward page discovers its
   * `start`, so widening it there costs nothing. A forward page is HANDED its `start` by
   * the previous page's `end`; moving it back would return turns that page already
   * returned, and since most rollout records carry no id of their own (see `parseSeq` in
   * the Codex parser) nothing downstream could de-duplicate them.
   *
   * So a forward page grows at its far edge instead, absorbing the rest of a tool run that
   * the byte budget cut in half. The loop stops as soon as a join absorbs nothing, which
   * is `joinBatches` reporting that the next records are a DIFFERENT turn - that turn
   * belongs to the next page, and swallowing it here would make the pages overlap in the
   * other direction. A batch that parses to no turns is stepped over rather than stopped
   * at, exactly as the leading repair steps over one, because it can hold no turn to lose.
   */
  const repairTrailingBatch = (
    path: TranscriptSource,
    size: number,
    end: number,
    messages: TranscriptMessage[],
  ): { end: number; messages: TranscriptMessage[] } => {
    if (!spec.joinBatches || end >= size) return { end, messages };
    let finish = end;
    let scanned = 0;
    let earlier = messages;
    while (finish < size && scanned < MAX_SCAN_BYTES) {
      const next = nextRecordEnd(path, finish, Math.min(size, finish + MAX_SCAN_BYTES - scanned));
      if (next === null || next <= finish) break;
      const bytes = next - finish;
      if (scanned + bytes > MAX_SCAN_BYTES) break;
      const text = readRange(path, finish, next).toString("utf8");
      const later = parseMany(text ? text.split("\n") : []);
      if (later.length === 0) {
        finish = next;
        scanned += bytes;
        continue;
      }
      const joined = spec.joinBatches(earlier, later);
      // A join that absorbed nothing is the signal to stop: `joinBatches` returns the two
      // halves unchanged when they are adjacent but separate turns, and null when they are
      // unrelated. Only a shrunken `later` means the seam ran through one turn.
      if (!joined || joined.later.length >= later.length) break;
      finish = next;
      scanned += bytes;
      earlier = [...joined.earlier, ...joined.later];
    }
    return { end: finish, messages: earlier };
  };

  /**
   * The opening `headTurns` plus the most recent `tailTurns`. A small file is returned
   * whole; a large one returns head+tail with the middle elided (`truncated`).
   *
   * Both halves GROW until they hold the turns they were asked for (see `grow`), and the
   * tail grows first because it is the half a reader is answering from. What the tail
   * takes, the head may not read again: a harness whose records carry no id of their own
   * synthesizes one per BATCH (see `parseSeq` in the Codex parser), so two overlapping
   * reads de-dupe against nothing and the same turn arrives twice.
   */
  const window = (
    path: TranscriptSource,
    headTurns = 12,
    tailTurns = 48,
    through?: number,
    options?: TranscriptWindowOptions,
  ): TranscriptWindow => {
    const filter = options?.filter;
    const applyFilter = (messages: TranscriptMessage[]): TranscriptMessage[] =>
      filter ? messages.filter(filter) : messages;
    const wantHead = Math.max(0, headTurns);
    const wantTail = Math.max(0, tailTurns);
    const sliceFull = (rawAll: TranscriptMessage[]): TranscriptWindow => {
      const all = options?.filterWhole ? options.filterWhole(rawAll) : rawAll;
      if (all.length <= wantHead + wantTail) {
        return { messages: all, truncated: false, headCount: 0 };
      }
      const head = wantHead > 0 ? all.slice(0, wantHead) : [];
      const tail = wantTail > 0 ? all.slice(-wantTail) : [];
      return { messages: [...head, ...tail], truncated: true, headCount: head.length };
    };
    let size: number;
    try {
      size = through ?? sourceSize(path);
    } catch {
      return { messages: [], truncated: false, headCount: 0 };
    }
    // Small enough to read in one pass, while still honoring the requested turn budget.
    if (size <= WINDOW_HEAD_BYTES + WINDOW_TAIL_BYTES) {
      const all = applyFilter(parseMany(completeLines(readRange(path, 0, size), false, false)));
      return sliceFull(all);
    }
    // Tail begins mid-file (drop the partial first line) but ends at EOF (keep the last
    // line - parseLines drops it only if it isn't valid JSON). Skip tail reads when wantTail === 0.
    let tailStart = size;
    const tail = wantTail > 0
      ? grow(size, wantTail, WINDOW_TAIL_BYTES, (bytes) => {
          const anchor = size - bytes;
          const buf = readRange(path, anchor, size);
          let from = 0;
          if (anchor > 0) {
            const nl = buf.indexOf(NL);
            from = nl >= 0 ? nl + 1 : buf.length;
          }
          const start = anchor + from;
          const parsed = parseMany(completeLines(buf.subarray(from), false, false));
          const repaired = repairLeadingBatch(path, start, parsed);
          tailStart = repaired.start;
          return applyFilter(repaired.messages);
        })
      : { messages: [] as TranscriptMessage[], bytes: 0 };
    if (wantTail > 0 && tailStart === 0) {
      // The tail grew to the whole file, so head and tail come out of ONE parse - which
      // is what makes ids comparable, and what lets this report honestly that nothing
      // was elided when the conversation is short enough to fit.
      return sliceFull(tail.messages);
    }
    // Head begins at byte 0 (first line is whole) but ends mid-file (drop the partial
    // last line), and stops short of wherever the tail began.
    const headLimit = tailStart;
    const headRead = wantHead > 0
      ? grow(headLimit, wantHead, WINDOW_HEAD_BYTES, (bytes) =>
          applyFilter(parseMany(completeLines(readRange(path, 0, bytes), false, bytes < size))),
        )
      : { messages: [] as TranscriptMessage[], bytes: 0 };
    if (headRead.bytes >= headLimit) {
      // Head reached the exact seam where tail began, so together they hold the entire
      // non-overlapping conversation with no unread middle gap.
      return sliceFull([...headRead.messages, ...tail.messages]);
    }
    const head = wantHead > 0 ? headRead.messages.slice(0, wantHead) : [];
    const tailSlice = wantTail > 0 ? tail.messages.slice(-wantTail) : [];
    return {
      messages: [...head, ...tailSlice],
      truncated: true,
      headCount: head.length,
    };
  };

  /**
   * A window read FORWARD from a byte offset - how the work queue scopes a window to a
   * single item.
   *
   * The transcript is append-only, so the file size recorded when an item was delivered
   * is an exact item boundary, and seeking to it is O(1). That beats every alternative:
   * the diff is cumulative whenever the agent doesn't commit, a turn count can span three
   * items, and filtering a head+tail window by timestamp would silently drop the item's
   * earliest turns (the ones establishing what the agent set out to do) whenever its work
   * exceeds the tail.
   */
  const since = (path: string, offset: number, maxBytes = SINCE_MAX_BYTES): TranscriptSince => {
    let size: number;
    try {
      size = statSync(path).size;
    } catch {
      return { messages: [], truncated: false, headCount: 0 };
    }
    if (size < offset) return { messages: [], truncated: false, reset: true, headCount: 0 };
    const available = size - offset;
    // Bound the window from the TAIL when an item wrote more than the cap: the
    // recent turns are what show whether the work landed. The cap GROWS until it holds
    // `SINCE_MAX_TURNS` - a verifier handed a byte cap on a rollout could otherwise read
    // half a megabyte of one command's output and conclude the agent did nothing.
    let truncated = false;
    const read = (bytes: number): TranscriptMessage[] => {
      truncated = bytes < available;
      const buf = readRange(path, size - bytes, size);
      // Drop the partial first line ONLY when we truncated into the middle of a line.
      // `offset` itself is a line boundary (it was EOF when the item was delivered),
      // so dropping there would discard a real turn - the item's opening one. If the
      // file happened to end mid-line at delivery, parseLines skips the unparseable
      // fragment anyway, so not dropping is safe in both cases.
      return parseMany(completeLines(buf, truncated, false));
    };
    const { messages } = grow(available, SINCE_MAX_TURNS, Math.min(maxBytes, available), read);
    // headCount is 0 even when truncated: this window drops a PREFIX rather than a
    // middle, so the turns it returns are always contiguous and a reader slicing
    // forward from 0 can never run back into an elided boundary. The turn cap drops a
    // prefix too, so it reports itself the same way - a verifier told the window is
    // complete when it is not reads silence as "the agent did nothing".
    return {
      messages: messages.slice(-SINCE_MAX_TURNS),
      truncated: truncated || messages.length > SINCE_MAX_TURNS,
      headCount: 0,
    };
  };

  /**
   * Read the tail for a stream's initial view, and report both ends of what it read.
   *
   * This is the history the dashboard OPENS on: a card open, and every EventSource
   * reconnect, so every daemon restart. It grows to `INIT_LIMIT` turns rather than
   * budgeting bytes - a fixed byte tail meant a long Codex session's card came back
   * holding six turns of a conversation the file still had all of.
   *
   * It is no longer the ONLY history the dashboard can show, which is what `start` is
   * for: `before(path, start)` reads the page above this one, so a turn outside this
   * window is now merely off-screen rather than unreachable. That was the second half of
   * one complaint - the first was that the window read too few turns, this was that
   * nothing could ask for the rest.
   *
   * The result is deliberately NOT trimmed to `INIT_LIMIT`. `grow` stops at the first
   * read that reaches the target, so overshoot is one read's worth and bounded by
   * `INIT_TAIL_BYTES`; trimming would leave `start` pointing at turns that were cut, and
   * the next page back would re-read every one of them. An honest anchor is worth more
   * than an exact turn count - and in the shape that overshoots most, a small file read
   * whole, the overshoot IS the rest of the conversation.
   */
  const initial = (path: string, size = statSync(path).size): TranscriptInitialRead => {
    let pos = size;
    let begin = 0;
    const read = (bytes: number): TranscriptMessage[] => {
      const anchor = Math.max(0, size - bytes);
      const buf = readRange(path, anchor, size);
      // If we began mid-file, drop the partial first line.
      let from = 0;
      if (anchor > 0) {
        const nl = buf.indexOf(NL);
        from = nl >= 0 ? nl + 1 : buf.length;
      }
      // Only parse up to the last newline; a trailing partial line stays for next read.
      const lastNl = buf.lastIndexOf(NL);
      const end = lastNl >= 0 ? lastNl + 1 : from;
      begin = anchor + from;
      pos = anchor + end;
      const text = buf.subarray(from, end).toString("utf8");
      const repaired = repairLeadingBatch(path, begin, parseMany(text ? text.split("\n") : []));
      begin = repaired.start;
      return repaired.messages;
    };
    const { messages } = grow(size, INIT_LIMIT, INIT_TAIL_BYTES, read);
    return { messages, pos, start: begin, atStart: begin <= 0 };
  };

  /**
   * Read the page of turns immediately BEFORE a byte offset.
   *
   * The mirror of `initial`: same growth, same turn budget, anchored at the top of a
   * window the caller already holds instead of at EOF. Chaining it - each page's `start`
   * becoming the next call's `before` - walks a session back to its first turn.
   *
   * The returned range abuts the requested one EXACTLY, which is a correctness property
   * rather than tidiness. `start` sits just after the newline preceding the first whole
   * record, so a page can neither skip a turn (a gap nobody would know was there) nor
   * repeat one. Repeats are the sharper edge: most rollout records carry no id of their
   * own, so theirs is synthesized per parse batch and two overlapping reads de-dupe
   * against nothing - the same reason `window` reads head and tail as ranges that cannot
   * overlap.
   */
  const before = (path: TranscriptSource, offset: number, wantTurns = PAGE_LIMIT): TranscriptPage => {
    let size: number;
    try {
      size = sourceSize(path);
    } catch {
      return { messages: [], start: 0, end: 0, atStart: true };
    }
    // An offset past EOF means the file was rotated or cleared under us, so the anchor
    // names a byte that no longer exists. Clamp rather than throw: the stream's own
    // truncation check re-seeds the panel a tick later, and until then an empty page ends
    // the scroll-back cleanly instead of surfacing an error the operator cannot act on.
    const end = Math.max(0, Math.min(offset, size));
    if (end === 0) return { messages: [], start: 0, end: 0, atStart: true };
    let begin = end;
    const read = (bytes: number): TranscriptMessage[] => {
      const anchor = Math.max(0, end - bytes);
      const buf = readRange(path, anchor, end);
      // Drop the partial first line only when this read began mid-file. The far end needs
      // no such care: `end` came from an earlier read's line boundary, so the range
      // already finishes on a whole record.
      let from = 0;
      if (anchor > 0) {
        const nl = buf.indexOf(NL);
        from = nl >= 0 ? nl + 1 : buf.length;
      }
      begin = anchor + from;
      const text = buf.subarray(from).toString("utf8");
      const repaired = repairLeadingBatch(path, begin, parseMany(text ? text.split("\n") : []));
      begin = repaired.start;
      return repaired.messages;
    };
    let messages: TranscriptMessage[];
    try {
      ({ messages } = grow(end, wantTurns, PAGE_TAIL_BYTES, read));
    } catch {
      return { messages: [], start: 0, end: 0, atStart: true };
    }
    // A page that renders nothing is not the end of the history: a stretch of pure tool
    // output can fill a window with no turn in it. If one record exceeds the scan ceiling,
    // find its preceding line boundary in fixed-size reads and return an empty page that
    // still advances the caller. Only offset zero or an unreadable file ends the walk.
    if (begin >= end) {
      const boundary = previousRecordStart(path, end);
      if (boundary === null) return { messages: [], start: 0, end: 0, atStart: true };
      begin = boundary;
      messages = [];
    }
    return { messages, start: begin, end, atStart: begin === 0 };
  };

  const after = forwardReader(parseMany, repairTrailingBatch);

  /** Read whatever complete lines were appended since `pos`. */
  const appended = (path: string, pos: number, size = statSync(path).size): TranscriptStreamRead => {
    if (size <= pos) return { messages: [], pos };
    const buf = readRange(path, pos, size);
    const lastNl = buf.lastIndexOf(NL);
    if (lastNl < 0) return { messages: [], pos }; // no complete line yet
    const text = buf.subarray(0, lastNl + 1).toString("utf8");
    return { messages: parseMany(text.split("\n")), pos: pos + lastNl + 1 };
  };

  return { window, since, size: transcriptSize, snapshot: transcriptSnapshot, boundary: transcriptBoundary,
    prepareHandoffBoundaries, initial, before, after, appended, narration };
}

function jsonlRecords(lines: string[]): unknown[] {
  const records: unknown[] = [];
  for (const line of lines) {
    try {
      if (line.trim()) records.push(JSON.parse(line));
    } catch { /* malformed JSONL records are expected while a writer is active */ }
  }
  return records;
}

/** The same bounded byte walk serves conversation pages and native evidence. Only
 * dashboard batches may need to join a tool group across a page boundary. */
function forwardReader<T>(parseMany: (lines: string[]) => T[],
  repairTrailingBatch?: (path: TranscriptSource, size: number, end: number, messages: T[]) => { end: number; messages: T[] }) {
  /**
   * Read the page of turns immediately AFTER a byte offset.
   *
   * `before` in the other direction, with the anchored and moving edges swapped: `start`
   * is the caller's and needs no partial-line trim, and `end` is discovered and does. The
   * pair of them is what lets a collector reach every turn after a recorded boundary
   * without ever allocating the remainder of the file - which `appended`, the only other
   * read that reaches the last turn, does by definition.
   *
   * Two failure shapes are deliberately the same answer here. An anchor past EOF means the
   * file was rotated or cleared since the boundary was recorded, and an unreadable file
   * means it is gone; both end the walk with an empty terminal page rather than throwing,
   * because a collector's honest response to either is to keep what it already has. That
   * is the same choice `before` makes and the opposite of `initial`/`appended`, which a
   * live stream needs to hear about.
   */
  return (path: TranscriptSource, offset: number, wantTurns = PAGE_LIMIT, requireReadable: boolean | "cooperative" = false): TranscriptForwardPage<T> => {
    let size: number;
    try {
      size = sourceSize(path);
    } catch (error) {
      if (requireReadable) throw error;
      const at = Math.max(0, offset);
      return { messages: [], start: at, end: at, atEnd: true };
    }
    const start = Math.max(0, Math.min(offset, size));
    if (start >= size) {
      // stat can succeed on an unreadable file. A real read at EOF must return zero bytes.
      if (requireReadable && readRange(path, start, start + 1).length !== 0) throw new Error("Transcript grew during EOF check");
      return { messages: [], start, end: start, atEnd: true };
    }
    let finish = start;
    let reachedEof = false;
    const read = (bytes: number): T[] => {
      const far = Math.min(size, start + bytes);
      const buf = readRange(path, start, far);
      if (requireReadable && buf.length !== far - start) throw new Error("Short transcript page read");
      reachedEof = far >= size;
      // Parse only up to the last newline. The far edge is the MOVING one here, so a
      // trailing partial line is either the next page's or a record still being written;
      // either way it is not a turn yet. The near edge needs no such care - `start` is a
      // boundary the caller got from a previous page, or zero.
      const lastNl = buf.lastIndexOf(NL);
      const to = lastNl >= 0 ? lastNl + 1 : 0;
      finish = start + to;
      const text = buf.subarray(0, to).toString("utf8");
      return parseMany(text ? text.split("\n") : []);
    };
    let messages: T[];
    try {
      ({ messages } = grow(size - start, wantTurns, PAGE_TAIL_BYTES, read));
    } catch (error) {
      if (requireReadable) throw error;
      return { messages: [], start, end: start, atEnd: true };
    }
    if (finish <= start) {
      // No complete record inside the budget. Reaching EOF means the remainder is a
      // partial line and the walk is over; otherwise one record is fatter than the budget,
      // so step over it in fixed-size reads and return an empty page that still advances.
      // An empty page is not an empty conversation - a long stretch of tool output fills
      // one routinely - so only EOF or an unreadable file may end the walk.
      if (reachedEof) return boundaryPage(start, null, size, !!requireReadable);
      const from = start + MAX_SCAN_BYTES;
      return requireReadable === "cooperative" ? oversizedPage(path, start, from, size)
        : boundaryPage(start, nextRecordEnd(path, from, size, requireReadable), size, requireReadable);
    }
    const repaired = repairTrailingBatch?.(path, size, finish, messages) ?? { end: finish, messages };
    return {
      messages: repaired.messages,
      start,
      end: repaired.end,
      atEnd: reachedEof || repaired.end >= size,
      ...(requireReadable && reachedEof && repaired.end < size ? { partialTailEnd: size } : {}),
    };
  };
}

export function jsonlReplyEvidence(parse: (raw: unknown, emit: EmitReplyRecord) => void) {
  const read = forwardReader(lines => {
    const records: NativeReplyRecord[] = [];
    const emit: EmitReplyRecord = record => records.push(record);
    for (const raw of jsonlRecords(lines)) parse(raw, emit);
    return records;
  });
  return (path: string, offset: number, count: number, oversizedThrough?: number): ReplyEvidencePage => {
    const page = oversizedThrough === undefined ? read(path, offset, count, "cooperative")
      : oversizedPage<NativeReplyRecord>(path, offset, oversizedThrough, statSync(path).size);
    const { messages: records, finishOversizedRecord, ...range } = page;
    return { ...range, records, ...(finishOversizedRecord && {
      async finishOversizedRecord(signal: AbortSignal) {
        const { start, end, atEnd, partialTailEnd, skippedRecord } = await finishOversizedRecord(signal);
        return { start, end, atEnd, partialTailEnd, skippedRecord, records: [] };
      },
    }) };
  };
}
