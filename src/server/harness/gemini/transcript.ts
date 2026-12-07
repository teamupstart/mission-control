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

const locatedCache = new Map<string, string>();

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
        return null;
      }
    }
    if (session.id) locatedCache.set(session.id, session.transcriptPath);
    return session.transcriptPath;
  }

  if (session.id) {
    const cached = locatedCache.get(session.id);
    if (cached && existsSync(cached)) return cached;
  }

  if (session.agentSessionId && session.cwd) {
    const exact = locateGeminiTranscriptByConversation(
      { cwd: session.cwd, agentSessionId: session.agentSessionId },
      tmpDir,
    );
    if (exact) {
      if (session.id) locatedCache.set(session.id, exact);
      return exact;
    }
    return null;
  }

  if (!session.cwd) return null;
  const dirs = candidateProjectDirs(session.cwd, tmpDir);
  const allFiles = dirs.flatMap((dir) => listChatFiles(join(dir, "chats")));
  allFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (allFiles.length === 0) return null;

  const startedAt = session.startedAt ?? 0;
  const matched = startedAt > 0
    ? allFiles.find((file) => file.mtimeMs >= startedAt - 5_000) ?? null
    : allFiles[0]!;
  if (matched && session.id) locatedCache.set(session.id, matched.path);
  return matched?.path ?? null;
}

function retainGeminiTranscriptCache(live: ReadonlySet<string>): void {
  for (const id of locatedCache.keys()) {
    if (!live.has(id)) locatedCache.delete(id);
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

function isLegacyJsonPath(source: TranscriptSource): source is string {
  return typeof source === "string" && source.endsWith(".json");
}

function readLegacyJsonDocument(path: string): { parsed: unknown; size: number } | null {
  try {
    const st = statSync(path);
    if (st.size > LEGACY_JSON_MAX_BYTES) return null;
    const raw = readFileSync(path, "utf8");
    return { parsed: JSON.parse(raw) as unknown, size: st.size };
  } catch {
    return null;
  }
}

const jsonlGeminiMessages = jsonlMessages({
  parseBatch: (records) => parseGeminiMessages(records),
  narration: () => null,
});

const jsonlGeminiReplyEvidence = jsonlReplyEvidence(geminiReplyEvidence);

export const geminiMessages: TranscriptMessages = {
  ...jsonlGeminiMessages,
  window(path, headTurns = 2, tailTurns = 12, through) {
    if (!isLegacyJsonPath(path)) return jsonlGeminiMessages.window(path, headTurns, tailTurns, through);
    const doc = readLegacyJsonDocument(path);
    if (!doc) return { messages: [], truncated: false, headCount: 0 };
    const all = parseGeminiRecord(doc.parsed);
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
    if (!doc || offset >= doc.size) return { messages: [], truncated: false, headCount: 0 };
    return { messages: parseGeminiRecord(doc.parsed), truncated: false, headCount: 0 };
  },
  initial(path, through) {
    if (!isLegacyJsonPath(path)) return jsonlGeminiMessages.initial(path, through);
    const st = statSync(path);
    const doc = readLegacyJsonDocument(path);
    const messages = doc ? parseGeminiRecord(doc.parsed) : [];
    const pos = through !== undefined ? Math.min(through, st.size) : st.size;
    return { messages, pos, start: 0, atStart: true };
  },
  before(path, before, wantTurns) {
    if (!isLegacyJsonPath(path)) return jsonlGeminiMessages.before(path, before, wantTurns);
    return { messages: [], start: 0, end: 0, atStart: true };
  },
  after(path, after, wantTurns, requireReadable) {
    if (!isLegacyJsonPath(path)) return jsonlGeminiMessages.after(path, after, wantTurns, requireReadable);
    const doc = readLegacyJsonDocument(path);
    if (!doc) {
      if (requireReadable) throw new Error(`Unreadable legacy Gemini transcript: ${path}`);
      return { messages: [], start: after, end: after, atEnd: true };
    }
    if (after >= doc.size) return { messages: [], start: doc.size, end: doc.size, atEnd: true };
    return { messages: parseGeminiRecord(doc.parsed), start: 0, end: doc.size, atEnd: true };
  },
  appended(path, pos, through) {
    if (!isLegacyJsonPath(path)) return jsonlGeminiMessages.appended(path, pos, through);
    const st = statSync(path);
    const end = through !== undefined ? Math.min(through, st.size) : st.size;
    if (pos >= end) return { messages: [], pos: end };
    const doc = readLegacyJsonDocument(path);
    return { messages: doc ? parseGeminiRecord(doc.parsed) : [], pos: end };
  },
  replyEvidenceAfter(path, after, wantRecords, oversizedThrough) {
    if (!isLegacyJsonPath(path)) {
      return jsonlGeminiReplyEvidence(path, after, wantRecords, oversizedThrough);
    }
    const doc = readLegacyJsonDocument(path);
    if (!doc || after >= doc.size) {
      return { records: [], start: doc?.size ?? after, end: doc?.size ?? after, atEnd: true };
    }
    const records: NativeReplyRecord[] = [];
    geminiReplyEvidence(doc.parsed, (record) => records.push(record));
    return { records, start: 0, end: doc.size, atEnd: true };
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
