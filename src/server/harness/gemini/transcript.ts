import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writtenReplyReceipt } from "@shared/voice-direct-answers.ts";
import type { ToolCall, TranscriptMessage } from "@shared/types.ts";
import type {
  EmitReplyRecord,
  NativeReplyRecord,
  TranscriptMessages,
  TranscriptSession,
  TranscriptSpec,
} from "../types.ts";
import { jsonlMessages, jsonlReplyEvidence } from "../../transcript.ts";
import type { TranscriptSource } from "../../util/file-tail.ts";
import { TOOL_INPUT_CAP } from "../claude/transcript.ts";
import { readRange } from "../../util/file-tail.ts";
import {
  expandGeminiRecords,
  extractGeminiText,
  geminiPassiveRead,
  parseGeminiTimestamp,
} from "./meta.ts";

export {
  GEMINI_PASSIVE_TAIL_BYTES,
  computeGeminiRuntimeMeta,
  computeGeminiSessionActivity,
  geminiContextWindowSize,
  geminiPassiveRead,
} from "./meta.ts";

/** Maximum bytes to inspect at the head of a candidate session file when verifying identity. */
const HEADER_SCAN_BYTES = 16 * 1024;

interface LocatedTranscriptEntry {
  cwd: string | null;
  agentSessionId: string | null;
  path: string;
}

const locatedCache = new Map<string, LocatedTranscriptEntry>();

/** Root of Gemini CLI's local session store (`<GEMINI_CLI_HOME || HOME>/.gemini/tmp`). */
export function geminiTmpDir(env: NodeJS.ProcessEnv = process.env): string {
  const configuredHome = env.GEMINI_CLI_HOME?.trim();
  const base = configuredHome
    ? configuredHome.replace(/^~(?=$|[/\\])/, homedir())
    : env.HOME?.trim() || homedir();
  return join(base, ".gemini", "tmp");
}

/** Gemini CLI's project hash: SHA-256 hex digest of the project root path. */
export function geminiProjectHash(cwd: string): string {
  return createHash("sha256").update(cwd).digest("hex");
}

function resolveRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

interface CandidateSessionFile {
  path: string;
  name: string;
  mtimeMs: number;
}

function listChatFiles(chatsDir: string): CandidateSessionFile[] {
  let entries: string[];
  try {
    entries = readdirSync(chatsDir);
  } catch {
    return [];
  }
  const files: CandidateSessionFile[] = [];
  for (const name of entries) {
    if (!name.startsWith("session-")) continue;
    if (!name.endsWith(".jsonl") && !name.endsWith(".json")) continue;
    const full = join(chatsDir, name);
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      files.push({ path: full, name, mtimeMs: st.mtimeMs });
    } catch {
      /* ignore vanished file */
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

function readHeaderSessionId(path: string): string | null {
  try {
    const head = readRange(path, 0, HEADER_SCAN_BYTES).toString("utf8");
    const firstNewline = head.indexOf("\n");
    const firstLine = (firstNewline >= 0 ? head.slice(0, firstNewline) : head).trim();
    if (firstLine.startsWith("{")) {
      try {
        const parsed = JSON.parse(firstLine) as Record<string, unknown>;
        if (typeof parsed.sessionId === "string" && parsed.sessionId) return parsed.sessionId;
        if (typeof parsed.session_id === "string" && parsed.session_id) return parsed.session_id;
      } catch {
        // Multi-line pretty-printed legacy JSON; fall through to regex extract.
      }
    }
    const match = /"sessionId"\s*:\s*"([^"]+)"/.exec(head);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Every project directory Gemini CLI may have used for `cwd`: the SHA-256 hash directory and
 * any named directory whose `.project_root` marker names it. Exported for the offline runner's
 * litter sweep, which must find the same directory this reader does.
 */
export function candidateGeminiProjectDirs(cwd: string, tmpDir: string): string[] {
  return candidateProjectDirs(cwd, tmpDir);
}

function candidateProjectDirs(cwd: string, tmpDir: string): string[] {
  const dirs = new Set<string>();
  const real = resolveRealpath(cwd);
  dirs.add(join(tmpDir, geminiProjectHash(real)));
  if (real !== cwd) dirs.add(join(tmpDir, geminiProjectHash(cwd)));

  // Also check project slug directories that carry a `.project_root` marker matching cwd.
  let entries: string[];
  try {
    entries = readdirSync(tmpDir);
  } catch {
    entries = [];
  }
  for (const name of entries) {
    const dir = join(tmpDir, name);
    if (dirs.has(dir)) continue;
    try {
      const rootPath = readFileSync(join(dir, ".project_root"), "utf8").trim();
      if (rootPath && (rootPath === cwd || resolveRealpath(rootPath) === real)) {
        dirs.add(dir);
      }
    } catch {
      /* no .project_root marker */
    }
  }
  return [...dirs];
}

function findBySessionIdInDirs(dirs: readonly string[], agentSessionId: string): string | null {
  for (const dir of dirs) {
    const files = listChatFiles(join(dir, "chats"));
    // Fast path: filename often contains a prefix or full session id.
    for (const file of files) {
      if (file.name.includes(agentSessionId)) {
        const headerId = readHeaderSessionId(file.path);
        if (!headerId || headerId === agentSessionId) return file.path;
      }
    }
    for (const file of files) {
      if (readHeaderSessionId(file.path) === agentSessionId) return file.path;
    }
  }
  return null;
}

export function locateGeminiTranscriptByConversation(
  session: Pick<TranscriptSession, "cwd" | "agentSessionId">,
  tmpDir = geminiTmpDir(),
): string | null {
  if (!session.agentSessionId || !session.cwd) return null;
  const dirs = candidateProjectDirs(session.cwd, tmpDir);
  const inProject = findBySessionIdInDirs(dirs, session.agentSessionId);
  if (inProject) return inProject;

  // Fallback: scan remaining immediate project directories under tmpDir for exact sessionId match.
  let entries: string[];
  try {
    entries = readdirSync(tmpDir);
  } catch {
    return null;
  }
  const checked = new Set(dirs);
  const rest = entries
    .map((entry) => join(tmpDir, entry))
    .filter((dir) => !checked.has(dir));
  return findBySessionIdInDirs(rest, session.agentSessionId);
}

export function locateGeminiTranscript(
  session: Pick<TranscriptSession, "id" | "cwd" | "agentSessionId" | "startedAt" | "transcriptPath">,
  tmpDir = geminiTmpDir(),
): string | null {
  if (session.transcriptPath && existsSync(session.transcriptPath)) {
    if (session.agentSessionId) {
      const headerId = readHeaderSessionId(session.transcriptPath);
      if (headerId && headerId !== session.agentSessionId) {
        if (session.id && locatedCache.get(session.id)?.path === session.transcriptPath) {
          locatedCache.delete(session.id);
        }
        return null;
      }
    }
    if (session.id) {
      locatedCache.set(session.id, {
        cwd: session.cwd,
        agentSessionId: session.agentSessionId,
        path: session.transcriptPath,
      });
    }
    return session.transcriptPath;
  }

  if (session.id) {
    const cached = locatedCache.get(session.id);
    if (
      cached &&
      cached.cwd === session.cwd &&
      cached.agentSessionId === session.agentSessionId &&
      existsSync(cached.path)
    ) {
      return cached.path;
    }
  }

  // Never bind a transcript by cwd + recency alone: two concurrent Gemini sessions in the
  // same cwd without hooks or an agentSessionId would otherwise cross-bind and cache each
  // other's metadata and conversation. Require either a hook-supplied transcriptPath above
  // or a native agentSessionId, matching Claude and Pi.
  if (!session.agentSessionId || !session.cwd) return null;

  const exact = locateGeminiTranscriptByConversation(
    { cwd: session.cwd, agentSessionId: session.agentSessionId },
    tmpDir,
  );
  if (exact) {
    if (session.id) {
      locatedCache.set(session.id, {
        cwd: session.cwd,
        agentSessionId: session.agentSessionId,
        path: exact,
      });
    }
    return exact;
  }
  return null;
}

function retainGeminiTranscriptCache(live: ReadonlySet<string>): void {
  const livePaths = new Set<string>();
  for (const [id, entry] of locatedCache.entries()) {
    if (!live.has(id)) locatedCache.delete(id);
    else livePaths.add(entry.path);
  }
  for (const path of legacySnapshots.keys()) {
    if (!livePaths.has(path)) {
      legacySnapshots.delete(path);
    }
  }
}

function geminiToolCall(raw: unknown): ToolCall | null {
  if (!raw || typeof raw !== "object") return null;
  const block = raw as Record<string, unknown>;
  const name = typeof block.name === "string" && block.name.trim() ? block.name.trim() : "tool";
  const payload = block.args ?? block.arguments ?? block.input;
  if (payload === undefined || payload === null) return { name };
  let json: string;
  try {
    json = typeof payload === "string" ? payload : JSON.stringify(payload);
  } catch {
    return { name };
  }
  if (!json || json === "{}" || json === "null") return { name };
  return { name, input: json.length > TOOL_INPUT_CAP ? `${json.slice(0, TOOL_INPUT_CAP)}…` : json };
}

interface DecodedGeminiMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  tools: ToolCall[];
  ts: number;
  final: boolean;
  interrupted: boolean;
  errorText: string | null;
}

function decodeSingleGeminiRecord(rec: Record<string, unknown>): DecodedGeminiMessage | null {
  const type = rec.type;
  if (type !== "user" && type !== "gemini" && type !== "error") return null;

  const ts = parseGeminiTimestamp(rec.timestamp);
  if (type === "error") {
    const errText = extractGeminiText(rec.content ?? rec.message).trim();
    if (!errText) return null;
    const id = typeof rec.id === "string" && rec.id ? rec.id : `error-${ts}-${errText.length}`;
    return { id, role: "assistant", text: "", tools: [], ts, final: false, interrupted: false, errorText: errText };
  }

  const role: "user" | "assistant" = type === "user" ? "user" : "assistant";
  const text = extractGeminiText(rec.content ?? rec.displayContent).trim();
  const tools: ToolCall[] = [];
  if (role === "assistant" && Array.isArray(rec.toolCalls)) {
    for (const tc of rec.toolCalls) {
      const parsed = geminiToolCall(tc);
      if (parsed) tools.push(parsed);
    }
  }
  const id = typeof rec.id === "string" && rec.id ? rec.id : `${role}-${ts}-${text.length}-${tools.length}`;
  const status = typeof rec.status === "string" ? rec.status.toLowerCase() : "";
  const interrupted = role === "assistant" && (status === "cancelled" || status === "aborted");
  const errorText = role === "assistant" && status === "error"
    ? (typeof rec.error === "string" ? rec.error : typeof rec.errorMessage === "string" ? rec.errorMessage : null)
    : null;
  const final = role === "assistant" && !interrupted && !errorText && !!text && tools.length === 0;
  return { id, role, text, tools, ts, final, interrupted, errorText };
}

export function parseGeminiRecord(o: unknown): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  for (const raw of expandGeminiRecords(o)) {
    const decoded = decodeSingleGeminiRecord(raw);
    if (!decoded) continue;
    const receipt = decoded.final ? writtenReplyReceipt(decoded.text) : null;
    if (decoded.text || decoded.tools.length > 0) {
      out.push({
        id: decoded.id,
        role: decoded.role,
        text: decoded.text,
        tools: decoded.tools,
        ts: decoded.ts,
        ...(receipt ? { writtenReplyReceipt: receipt } : {}),
      });
    }
    if (decoded.interrupted) {
      out.push({
        id: `interrupt:${decoded.id}`,
        role: "user",
        text: "[Request interrupted by user]",
        tools: [],
        ts: decoded.ts,
      });
    }
    if (decoded.errorText) {
      out.push({
        id: `failure:${decoded.id}`,
        role: "assistant",
        text: decoded.errorText,
        tools: [],
        ts: decoded.ts,
      });
    }
  }
  return out;
}

export function parseGeminiMessages(records: readonly unknown[]): TranscriptMessage[] {
  return records.flatMap((record) => parseGeminiRecord(record));
}

function geminiReplyEvidence(o: unknown, emit: EmitReplyRecord): void {
  for (const raw of expandGeminiRecords(o)) {
    const decoded = decodeSingleGeminiRecord(raw);
    if (!decoded) continue;
    if (decoded.text || decoded.tools.length > 0) {
      emit({
        kind: "message",
        id: decoded.id,
        role: decoded.role,
        text: decoded.text,
        final: decoded.final,
      });
    }
    if (decoded.interrupted) emit({ kind: "abort" });
  }
}

const LEGACY_JSON_MAX_BYTES = 2 * 1024 * 1024;
const LEGACY_SNAPSHOT_MAX_PATHS = 64;
const LEGACY_SNAPSHOT_MAX_ENTRIES_PER_PATH = 2;

interface LegacyRecordSpan {
  start: number;
  end: number;
}

interface LegacyJsonDocument {
  records: Record<string, unknown>[];
  spans: LegacyRecordSpan[] | null;
  size: number;
}

interface LegacySnapshotWatermark {
  count: number;
  prefixDigest: string;
  lastKey: string | null;
}

const legacySnapshots = new Map<string, Map<number, LegacySnapshotWatermark>>();

function isLegacyJsonPath(source: TranscriptSource): source is string {
  return typeof source === "string" && source.endsWith(".json");
}

function skipJsonWhitespace(buf: Buffer, pos: number): number {
  let i = pos;
  while (i < buf.length) {
    const b = buf[i]!;
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) i += 1;
    else break;
  }
  return i;
}

function skipJsonString(buf: Buffer, quotePos: number): number {
  let i = quotePos + 1;
  while (i < buf.length) {
    const b = buf[i]!;
    if (b === 0x5c) {
      i += 2;
      continue;
    }
    if (b === 0x22) return i + 1;
    i += 1;
  }
  return buf.length;
}

function skipJsonValue(buf: Buffer, pos: number): number {
  const start = skipJsonWhitespace(buf, pos);
  if (start >= buf.length) return buf.length;
  const first = buf[start]!;
  if (first === 0x22) return skipJsonString(buf, start);
  if (first === 0x7b || first === 0x5b) {
    let depth = 0;
    let i = start;
    while (i < buf.length) {
      const b = buf[i]!;
      if (b === 0x22) {
        i = skipJsonString(buf, i);
        continue;
      }
      if (b === 0x7b || b === 0x5b) depth += 1;
      else if (b === 0x7d || b === 0x5d) {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
      i += 1;
    }
    return buf.length;
  }
  let i = start;
  while (i < buf.length) {
    const b = buf[i]!;
    if (b === 0x2c || b === 0x7d || b === 0x5d || b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
      return i;
    }
    i += 1;
  }
  return buf.length;
}

/**
 * Scan UTF-8 byte spans `[start, end)` of top-level elements in a legacy `.json`
 * session file's `"messages": [...]` array so byte-offset continuation never replays
 * earlier elements even without an in-memory watermark.
 */
function scanLegacyMessageSpans(buf: Buffer): LegacyRecordSpan[] | null {
  let i = skipJsonWhitespace(buf, 0);
  if (buf[i] !== 0x7b) return null;
  i += 1;
  while (i < buf.length) {
    i = skipJsonWhitespace(buf, i);
    if (i >= buf.length || buf[i] === 0x7d) return null;
    if (buf[i] !== 0x22) return null;
    const keyEnd = skipJsonString(buf, i);
    const key = buf.subarray(i + 1, keyEnd - 1).toString("utf8");
    i = skipJsonWhitespace(buf, keyEnd);
    if (buf[i] !== 0x3a) return null;
    i = skipJsonWhitespace(buf, i + 1);
    if (key === "messages" && buf[i] === 0x5b) {
      const spans: LegacyRecordSpan[] = [];
      i += 1;
      while (i < buf.length) {
        i = skipJsonWhitespace(buf, i);
        if (i >= buf.length) return null;
        if (buf[i] === 0x5d) return spans;
        const elemStart = i;
        const elemEnd = skipJsonValue(buf, elemStart);
        if (elemEnd <= elemStart) return null;
        if (buf[elemStart] === 0x7b) {
          spans.push({ start: elemStart, end: elemEnd });
        }
        i = skipJsonWhitespace(buf, elemEnd);
        if (buf[i] === 0x2c) i += 1;
        else if (buf[i] === 0x5d) return spans;
        else return null;
      }
      return null;
    }
    i = skipJsonValue(buf, i);
    i = skipJsonWhitespace(buf, i);
    if (buf[i] === 0x2c) i += 1;
    else if (buf[i] === 0x7d) return null;
    else return null;
  }
  return null;
}

function legacyRecordKey(rec: Record<string, unknown>, index: number): string {
  if (typeof rec.id === "string" && rec.id) return `id:${rec.id}`;
  const type = typeof rec.type === "string" ? rec.type : "";
  const ts = typeof rec.timestamp === "string" || typeof rec.timestamp === "number" ? String(rec.timestamp) : "";
  return `idx:${index}:${type}:${ts}`;
}

function legacyPrefixDigest(records: readonly Record<string, unknown>[], count: number): string {
  const hash = createHash("sha256");
  for (let i = 0; i < count; i += 1) {
    hash.update(legacyRecordKey(records[i]!, i));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function legacyWatermarkMatches(
  watermark: LegacySnapshotWatermark,
  records: readonly Record<string, unknown>[],
): boolean {
  return (
    watermark.count <= records.length &&
    legacyPrefixDigest(records, watermark.count) === watermark.prefixDigest
  );
}

function rememberLegacySnapshot(
  path: string,
  cursor: number,
  records: readonly Record<string, unknown>[],
  count: number,
): void {
  let byCursor = legacySnapshots.get(path);
  if (!byCursor) {
    if (legacySnapshots.size >= LEGACY_SNAPSHOT_MAX_PATHS) {
      const oldest = legacySnapshots.keys().next().value;
      if (oldest !== undefined) legacySnapshots.delete(oldest);
    }
    byCursor = new Map();
    legacySnapshots.set(path, byCursor);
  } else {
    legacySnapshots.delete(path);
    legacySnapshots.set(path, byCursor);
  }
  const boundedCount = Math.max(0, Math.min(count, records.length));
  const entry: LegacySnapshotWatermark = {
    count: boundedCount,
    prefixDigest: legacyPrefixDigest(records, boundedCount),
    lastKey: boundedCount > 0 ? legacyRecordKey(records[boundedCount - 1]!, boundedCount - 1) : null,
  };
  byCursor.delete(cursor);
  if (byCursor.size >= LEGACY_SNAPSHOT_MAX_ENTRIES_PER_PATH) {
    const oldestCursor = byCursor.keys().next().value;
    if (oldestCursor !== undefined) byCursor.delete(oldestCursor);
  }
  byCursor.set(cursor, entry);
}

function readLegacyJsonDocument(path: string): LegacyJsonDocument | null {
  try {
    const st = statSync(path);
    if (st.size > LEGACY_JSON_MAX_BYTES) return null;
    const buf = readFileSync(path);
    const parsed = JSON.parse(buf.toString("utf8")) as unknown;
    const records = expandGeminiRecords(parsed);
    const scanned = scanLegacyMessageSpans(buf);
    const spans = scanned && scanned.length === records.length ? scanned : null;
    return { records, spans, size: buf.length };
  } catch {
    return null;
  }
}

interface LegacySlice {
  records: Record<string, unknown>[];
  startIndex: number;
  endIndex: number;
  start: number;
  end: number;
}

/**
 * Select only records strictly newer than a legacy `.json` byte cursor `from` (and within
 * an optional `through` ceiling). Cursor `0` returns the whole document; cursor `>= size`
 * returns no records. Prefers bounded O(1) prefix-digest watermarks recorded when `from`
 * was observed, resumes after a preserved record ID on rewrite/compaction when possible,
 * and falls back safely to index 0 on detected rewrite/compaction or missing spans so
 * records are never skipped.
 */
function legacyRecordsSince(
  path: string,
  doc: LegacyJsonDocument,
  from: number,
  through = doc.size,
): LegacySlice {
  const ceiling = Math.min(through, doc.size);
  if (from >= ceiling) {
    return {
      records: [],
      startIndex: doc.records.length,
      endIndex: doc.records.length,
      start: ceiling,
      end: ceiling,
    };
  }
  if (from <= 0) {
    if (ceiling >= doc.size || !doc.spans) {
      return {
        records: doc.records,
        startIndex: 0,
        endIndex: doc.records.length,
        start: 0,
        end: ceiling,
      };
    }
    let endIndex = 0;
    while (endIndex < doc.records.length && doc.spans[endIndex]!.end <= ceiling) {
      endIndex += 1;
    }
    return {
      records: doc.records.slice(0, endIndex),
      startIndex: 0,
      endIndex,
      start: 0,
      end: ceiling,
    };
  }

  let startIndex: number | null = null;
  const byCursor = legacySnapshots.get(path);
  const watermark = byCursor?.get(from);
  if (watermark) {
    if (legacyWatermarkMatches(watermark, doc.records)) {
      startIndex = watermark.count;
    } else if (watermark.lastKey?.startsWith("id:")) {
      let preservedAt = -1;
      for (let i = doc.records.length - 1; i >= 0; i -= 1) {
        if (legacyRecordKey(doc.records[i]!, i) === watermark.lastKey) {
          preservedAt = i;
          break;
        }
      }
      startIndex = preservedAt >= 0 ? preservedAt + 1 : 0;
    } else {
      startIndex = 0;
    }
  } else if (byCursor && byCursor.size > 0) {
    let rewritten = false;
    for (const entry of byCursor.values()) {
      if (!legacyWatermarkMatches(entry, doc.records)) {
        rewritten = true;
        break;
      }
    }
    if (rewritten) startIndex = 0;
  }

  if (startIndex === null) {
    if (doc.spans) {
      const idx = doc.spans.findIndex((span) => span.end > from);
      startIndex = idx >= 0 ? idx : doc.records.length;
    } else {
      startIndex = 0;
    }
  }

  let endIndex = startIndex;
  while (endIndex < doc.records.length) {
    if (ceiling < doc.size && doc.spans && doc.spans[endIndex]!.end > ceiling) break;
    endIndex += 1;
  }
  return {
    records: doc.records.slice(startIndex, endIndex),
    startIndex,
    endIndex,
    start: from,
    end: ceiling,
  };
}

const jsonlGeminiMessages = jsonlMessages({
  parseBatch: (records) => parseGeminiMessages(records),
  narration: () => null,
});

const jsonlGeminiReplyEvidence = jsonlReplyEvidence(geminiReplyEvidence);

export const geminiMessages: TranscriptMessages = {
  ...jsonlGeminiMessages,
  size(path) {
    if (!isLegacyJsonPath(path)) return jsonlGeminiMessages.size(path);
    const doc = readLegacyJsonDocument(path);
    if (!doc) return jsonlGeminiMessages.size(path);
    rememberLegacySnapshot(path, doc.size, doc.records, doc.records.length);
    return doc.size;
  },
  window(path, headTurns = 2, tailTurns = 12, through) {
    if (!isLegacyJsonPath(path)) return jsonlGeminiMessages.window(path, headTurns, tailTurns, through);
    const doc = readLegacyJsonDocument(path);
    if (!doc) return { messages: [], truncated: false, headCount: 0 };
    const delta = legacyRecordsSince(path, doc, 0, through);
    rememberLegacySnapshot(path, delta.end, doc.records, delta.endIndex);
    const all = parseGeminiMessages(delta.records);
    if (all.length <= headTurns + tailTurns) return { messages: all, truncated: false, headCount: 0 };
    return {
      messages: [...all.slice(0, headTurns), ...all.slice(-tailTurns)],
      truncated: true,
      headCount: headTurns,
    };
  },
  since(path, offset, maxBytes) {
    if (!isLegacyJsonPath(path)) return jsonlGeminiMessages.since(path, offset, maxBytes);
    const doc = readLegacyJsonDocument(path);
    if (!doc) return { messages: [], truncated: false, headCount: 0 };
    if (offset > doc.size) {
      rememberLegacySnapshot(path, doc.size, doc.records, doc.records.length);
      return { messages: [], truncated: false, reset: true, headCount: 0 };
    }
    if (offset === doc.size) {
      rememberLegacySnapshot(path, doc.size, doc.records, doc.records.length);
      return { messages: [], truncated: false, headCount: 0 };
    }
    const delta = legacyRecordsSince(path, doc, offset);
    rememberLegacySnapshot(path, doc.size, doc.records, doc.records.length);
    return { messages: parseGeminiMessages(delta.records), truncated: false, headCount: 0 };
  },
  initial(path, through) {
    if (!isLegacyJsonPath(path)) return jsonlGeminiMessages.initial(path, through);
    const st = statSync(path);
    const doc = readLegacyJsonDocument(path);
    const pos = through !== undefined ? Math.min(through, st.size) : (doc?.size ?? st.size);
    if (!doc) return { messages: [], pos, start: 0, atStart: true };
    const delta = legacyRecordsSince(path, doc, 0, pos);
    rememberLegacySnapshot(path, pos, doc.records, delta.endIndex);
    return { messages: parseGeminiMessages(delta.records), pos, start: 0, atStart: true };
  },
  before(path, before, wantTurns) {
    if (!isLegacyJsonPath(path)) return jsonlGeminiMessages.before(path, before, wantTurns);
    return { messages: [], start: 0, end: 0, atStart: true };
  },
  after(path, after, wantTurns = 80, requireReadable) {
    if (!isLegacyJsonPath(path)) return jsonlGeminiMessages.after(path, after, wantTurns, requireReadable);
    const doc = readLegacyJsonDocument(path);
    if (!doc) {
      if (requireReadable) throw new Error(`Unreadable legacy Gemini transcript: ${path}`);
      return { messages: [], start: after, end: after, atEnd: true };
    }
    const startCursor = Math.max(0, Math.min(after, doc.size));
    if (startCursor >= doc.size) {
      rememberLegacySnapshot(path, doc.size, doc.records, doc.records.length);
      return { messages: [], start: doc.size, end: doc.size, atEnd: true };
    }
    const delta = legacyRecordsSince(path, doc, startCursor);
    const turnLimit =
      typeof wantTurns === "number" && Number.isFinite(wantTurns) && wantTurns > 0
        ? Math.floor(wantTurns)
        : Number.POSITIVE_INFINITY;

    const messages: TranscriptMessage[] = [];
    let consumedCount = delta.startIndex;
    let reachedEnd = true;

    for (let i = delta.startIndex; i < delta.endIndex; i += 1) {
      const parsed = parseGeminiRecord(doc.records[i]!);
      if (
        parsed.length > 0 &&
        messages.length > 0 &&
        messages.length + parsed.length > turnLimit &&
        doc.spans
      ) {
        reachedEnd = false;
        break;
      }
      messages.push(...parsed);
      consumedCount = i + 1;
    }

    if (reachedEnd || !doc.spans || consumedCount >= doc.records.length) {
      rememberLegacySnapshot(path, doc.size, doc.records, doc.records.length);
      return {
        messages,
        start: startCursor,
        end: doc.size,
        atEnd: true,
      };
    }

    const spanEnd = doc.spans[consumedCount - 1]!.end;
    const pageEnd = Math.max(spanEnd, startCursor + 1);
    if (pageEnd >= doc.size) {
      for (let i = consumedCount; i < delta.endIndex; i += 1) {
        messages.push(...parseGeminiRecord(doc.records[i]!));
      }
      rememberLegacySnapshot(path, doc.size, doc.records, doc.records.length);
      return {
        messages,
        start: startCursor,
        end: doc.size,
        atEnd: true,
      };
    }

    rememberLegacySnapshot(path, pageEnd, doc.records, consumedCount);
    return {
      messages,
      start: startCursor,
      end: pageEnd,
      atEnd: false,
    };
  },
  appended(path, pos, through) {
    if (!isLegacyJsonPath(path)) return jsonlGeminiMessages.appended(path, pos, through);
    const st = statSync(path);
    const end = through !== undefined ? Math.min(through, st.size) : st.size;
    if (pos >= end) return { messages: [], pos: end };
    const doc = readLegacyJsonDocument(path);
    if (!doc) return { messages: [], pos: end };
    const delta = legacyRecordsSince(path, doc, pos, end);
    rememberLegacySnapshot(path, delta.end, doc.records, delta.endIndex);
    return { messages: parseGeminiMessages(delta.records), pos: delta.end };
  },
  replyEvidenceAfter(path, after, wantRecords, oversizedThrough) {
    if (!isLegacyJsonPath(path)) {
      return jsonlGeminiReplyEvidence(path, after, wantRecords, oversizedThrough);
    }
    const doc = readLegacyJsonDocument(path);
    if (!doc || after >= doc.size) {
      if (doc) rememberLegacySnapshot(path, doc.size, doc.records, doc.records.length);
      return { records: [], start: doc?.size ?? after, end: doc?.size ?? after, atEnd: true };
    }
    const startCursor = Math.max(0, after);
    const delta = legacyRecordsSince(path, doc, startCursor);
    rememberLegacySnapshot(path, delta.end, doc.records, delta.endIndex);
    const records: NativeReplyRecord[] = [];
    for (const raw of delta.records) {
      geminiReplyEvidence(raw, (record) => records.push(record));
    }
    return { records, start: startCursor, end: delta.end, atEnd: true };
  },
};

export const geminiTranscript: TranscriptSpec = {
  metaSource: "transcript",
  locate: (session) => locateGeminiTranscript(session),
  locateByConversation: (session) => locateGeminiTranscriptByConversation(session),
  passiveRead: geminiPassiveRead,
  messages: geminiMessages,
  retain: retainGeminiTranscriptCache,
  subagentLaunch: null,
};
