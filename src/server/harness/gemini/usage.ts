import { normalizeGeminiTokenUsage } from "@shared/gemini-pricing.ts";
import type { HarnessUsageEvent, UsageSpec } from "../types.ts";
import { readJsonlUsage } from "../usage-jsonl.ts";
import { estimateGeminiApiUsage } from "./pricing.ts";

// Request-level usage from the chat file Gemini CLI writes under `~/.gemini/tmp/<project>/chats/`.
//
// THE one `usage_ledger` writer for Gemini sessions, on both runtimes (cross-phase contract 5).
// Measured against `@google/gemini-cli@0.72.1`'s `ChatRecordingService`, which a terminal session
// and a `gemini --acp` session both run:
//
//  - The file is JSONL and only ever appended to. Line one is the conversation's metadata
//    (`sessionId`, `projectHash`, ...); later `{"$set": ...}` lines update it in place.
//  - Each model response is a `{"type": "gemini", "id": ...}` record carrying
//    `tokens: {input, output, cached, thoughts, tool, total}` - the response's own
//    `usageMetadata`, so one record is one billable request.
//  - A message is APPENDED AGAIN under the same `id` whenever it changes: once its tokens
//    arrive, once its tool calls are recorded. The id, not the line, is the request, so every
//    copy maps to one ledger identity and the ledger's conflict key keeps exactly one row.
//  - `tokens.input` is the whole prompt, cached reads included; `tokens.tool` is the tool-use
//    prompt, which Google bills as input alongside it.
//
// The embedded driver reports the same turn's tokens for the card's chip, without a `turnId`,
// so it never writes a row of its own. A legacy `.json` chat file (one pretty-printed object)
// is not JSONL and is not read; Gemini CLI rewrites one as `.jsonl` the next time it opens it.

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function parse(raw: string): Record<string, unknown> | null {
  try {
    return object(JSON.parse(raw));
  } catch {
    return null;
  }
}

function count(value: unknown): number | null {
  if (value === undefined) return 0;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** One chat record as a billable request, or null for anything that is not one. */
export function geminiUsageEvent(
  raw: string,
  modelId: string | null,
): { modelId: string | null; event: HarnessUsageEvent | null } {
  const record = parse(raw);
  if (record?.type !== "gemini") return { modelId, event: null };
  const model = typeof record.model === "string" && record.model.trim() ? record.model.trim() : modelId;
  const tokens = object(record.tokens);
  const ts = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN;
  if (!tokens || typeof record.id !== "string" || !record.id || !Number.isFinite(ts)) {
    return { modelId: model, event: null };
  }
  const prompt = count(tokens.input);
  const tool = count(tokens.tool);
  if (prompt === null || tool === null) return { modelId: model, event: null };
  const split = normalizeGeminiTokenUsage({ ...tokens, input: prompt + tool });
  if (!split) return { modelId: model, event: null };
  return {
    modelId: model,
    event: {
      identity: record.id,
      ts,
      modelId: model,
      querySource: "main",
      input: split.input,
      output: split.output,
      cacheRead: split.cacheRead,
      cacheWrite: split.cacheWrite,
      reasoningOutput: split.reasoningOutput,
      vendorCostUsd: null,
    },
  };
}

/** The conversation id line one proves, and whether this is a chat file this reader speaks. */
function header(raw: string, complete: boolean): { sourceId: string | null; supported: boolean } {
  const first = complete ? parse(raw) : null;
  const sourceId = first && !("type" in first) && typeof first.sessionId === "string" && first.sessionId
    ? first.sessionId
    : null;
  return { sourceId, supported: sourceId !== null };
}

export const geminiUsage: UsageSpec = {
  read(path, cursor, maxBytes) {
    const read = readJsonlUsage(path, cursor, maxBytes, { headBytes: 64 * 1024, header, record: geminiUsageEvent });
    // Copies of one message inside a single read collapse to the last, which is the most
    // complete. Copies across reads meet the ledger's conflict key instead.
    const byId = new Map<string, HarnessUsageEvent>();
    for (const event of read.events) byId.set(event.identity, event);
    return byId.size === read.events.length ? read : { ...read, events: [...byId.values()] };
  },
  estimate: estimateGeminiApiUsage,
};
