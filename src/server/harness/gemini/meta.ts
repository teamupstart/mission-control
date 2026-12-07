import { readFileSync, statSync } from "node:fs";
import { DEFAULT_CONTEXT_WINDOW, effectiveContextWindow, isLongContext } from "@shared/model.ts";
import type { RuntimeMetaRead, SessionActivityRead, TranscriptPassiveRead } from "../types.ts";
import { readTailLines } from "../../util/file-tail.ts";

/** Bytes to scan from the tail for a passive read. */
export const GEMINI_PASSIVE_TAIL_BYTES = 256 * 1024;
/** Maximum bytes to read from a legacy single-object `.json` transcript file. */
const LEGACY_JSON_MAX_BYTES = 2 * 1024 * 1024;

export function geminiContextWindowSize(modelId: string | null): number {
  const id = modelId?.toLowerCase() ?? "";
  if (/^gemini-(?:2\.5|3(?:\.\d+)?|4(?:\.\d+)?)\b/.test(id)) return 1_048_576;
  return DEFAULT_CONTEXT_WINDOW;
}

export function extractGeminiText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let out = "";
    for (const part of content) {
      if (typeof part === "string") {
        out += part;
      } else if (part && typeof part === "object") {
        const obj = part as Record<string, unknown>;
        if (typeof obj.text === "string") out += obj.text;
        else if (obj.type === "text" && typeof obj.content === "string") out += obj.content;
      }
    }
    return out;
  }
  return "";
}

export function parseGeminiTimestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

export function expandGeminiRecords(o: unknown): Record<string, unknown>[] {
  if (!o || typeof o !== "object" || Array.isArray(o)) return [];
  const rec = o as Record<string, unknown>;
  // Legacy single-object JSON session file: `{ sessionId, messages: [...] }`
  if (Array.isArray(rec.messages)) {
    return rec.messages.filter(
      (entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && !Array.isArray(entry)),
    );
  }
  return [rec];
}

function extractRecordsForPassive(path: string): Record<string, unknown>[] {
  if (path.endsWith(".json")) {
    try {
      const st = statSync(path);
      if (st.size > LEGACY_JSON_MAX_BYTES) return [];
      const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
      return expandGeminiRecords(parsed);
    } catch {
      return [];
    }
  }
  const lines = readTailLines(path, GEMINI_PASSIVE_TAIL_BYTES);
  const records: Record<string, unknown>[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      records.push(...expandGeminiRecords(parsed));
    } catch {
      /* ignore partial line */
    }
  }
  return records;
}

function contextTokensFromRecord(rec: Record<string, unknown>): number | null {
  const tokens = rec.tokens;
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return null;
  const t = tokens as Record<string, unknown>;
  const input = typeof t.input === "number" && Number.isFinite(t.input) && t.input > 0
    ? t.input
    : typeof t.promptTokenCount === "number" && Number.isFinite(t.promptTokenCount) && t.promptTokenCount > 0
      ? t.promptTokenCount
      : null;
  return input;
}

/** Pure runtime metadata extractor over parsed Gemini transcript records. */
export function computeGeminiRuntimeMeta(records: readonly Record<string, unknown>[]): RuntimeMetaRead | null {
  let modelId: string | null = null;
  let contextTokens: number | null = null;

  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i]!;
    if (rec.type !== "gemini") continue;
    if (!modelId && typeof rec.model === "string" && rec.model.trim()) {
      modelId = rec.model.trim();
    }
    if (contextTokens === null) {
      contextTokens = contextTokensFromRecord(rec);
    }
    if (modelId && contextTokens !== null) break;
  }

  if (!modelId && contextTokens === null) return null;
  const size = effectiveContextWindow(geminiContextWindowSize(modelId), contextTokens);
  const contextPct =
    contextTokens !== null ? Math.round(Math.min(100, (contextTokens / size) * 100)) : null;

  return {
    modelId,
    contextTokens,
    contextWindow: contextTokens !== null ? size : null,
    contextPct,
    longContext: isLongContext(size),
    thinkingLevel: null,
    effortRevision: null,
  };
}

/** Pure idle/working activity extractor over parsed Gemini transcript records. */
export function computeGeminiSessionActivity(records: readonly Record<string, unknown>[]): SessionActivityRead | null {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i]!;
    if (rec.type !== "user" && rec.type !== "gemini") continue;
    const ts = parseGeminiTimestamp(rec.timestamp);
    if (ts <= 0) continue;
    if (rec.type === "user") {
      return { state: "working", lastActivity: ts, turnStartedAt: ts };
    }
    const hasPendingTool = Array.isArray(rec.toolCalls) && rec.toolCalls.some((tc) => {
      if (!tc || typeof tc !== "object") return false;
      const status = String((tc as Record<string, unknown>).status ?? "").toLowerCase();
      return status === "pending" || status === "executing" || status === "validating" || status === "scheduled";
    });
    const hasText = extractGeminiText(rec.content).trim().length > 0;
    const status = typeof rec.status === "string" ? rec.status.toLowerCase() : "";
    const done = !hasPendingTool && (hasText || status === "cancelled" || status === "aborted");
    return { state: done ? "idle" : "working", lastActivity: ts };
  }
  return null;
}

/** One bounded tail read feeding both runtime metadata and idle/working activity. */
export function geminiPassiveRead(path: string): TranscriptPassiveRead {
  const records = extractRecordsForPassive(path);
  return {
    meta: computeGeminiRuntimeMeta(records),
    activity: computeGeminiSessionActivity(records),
  };
}
