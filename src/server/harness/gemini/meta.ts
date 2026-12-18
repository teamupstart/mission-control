import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DEFAULT_CONTEXT_WINDOW, effectiveContextWindow, isLongContext, splitAgyModelId } from "@shared/model.ts";
import type { RuntimeMetaRead, SessionActivityRead, TranscriptPassiveRead } from "../types.ts";
import { readTailLines } from "../../util/file-tail.ts";

// What one agy transcript line says about its session, for the passive poller.
//
// The format is agy's own `transcript_full.jsonl` / `transcript.jsonl` (spike answer 16, measured
// on 1.5.28): one JSON object per step with `step_index`, `source`, `type`, `status` and
// `created_at`. `USER_INPUT` is a turn's prompt, `PLANNER_RESPONSE` a model response (`model`,
// `input_tokens`, `cache_read_tokens`, `output_tokens`, then `content` or `tool_calls`) and
// `GENERIC` a tool result. Every reader here is format-guarded: a line of another shape is skipped,
// never guessed at, because agy is closed source and ships weekly.

/** Bytes to scan from the tail for a passive read. */
export const AGY_PASSIVE_TAIL_BYTES = 256 * 1024;

/**
 * The context window of an agy model id, or the default when the id is unknown. Gemini 4
 * models report 1,048,576 at session start; Claude through agy reports 1,000,000 (spike answer
 * 14, `usage_update.size`).
 */
export function agyContextWindowSize(modelId: string | null): number {
  const id = modelId?.toLowerCase() ?? "";
  if (/^gemini-(?:2\.5|3(?:\.\d+)?|4(?:\.\d+)?)\b/.test(id) || id.startsWith("gemini-pro-orchestrator")) return 1_048_576;
  if (id.startsWith("claude-")) return 1_000_000;
  return DEFAULT_CONTEXT_WINDOW;
}

/** The step types this build reads. */
export type AgyStepType = "USER_INPUT" | "PLANNER_RESPONSE" | "GENERIC";

/** One transcript line, after its shape was checked. */
export interface AgyStep {
  stepIndex: number;
  type: AgyStepType;
  status: string;
  ts: number;
  record: Record<string, unknown>;
}

/** One parsed line as an `AgyStep`, or null for anything that is not one this build knows. */
export function agyStep(raw: unknown): AgyStep | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const type = record.type;
  if (type !== "USER_INPUT" && type !== "PLANNER_RESPONSE" && type !== "GENERIC") return null;
  if (typeof record.step_index !== "number" || !Number.isInteger(record.step_index) || record.step_index < 0) return null;
  const ts = typeof record.created_at === "string" ? Date.parse(record.created_at) : NaN;
  return {
    stepIndex: record.step_index,
    type,
    status: typeof record.status === "string" ? record.status.toUpperCase() : "",
    ts: Number.isFinite(ts) ? ts : 0,
    record,
  };
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Whether a step ended in a way that stops the turn rather than continuing it. */
function stopped(step: AgyStep): boolean {
  return step.status.startsWith("CANCEL") || step.status === "ABORTED";
}

function steps(path: string): AgyStep[] {
  const out: AgyStep[] = [];
  for (const line of readTailLines(path, AGY_PASSIVE_TAIL_BYTES)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const step = agyStep(JSON.parse(trimmed));
      if (step) out.push(step);
    } catch {
      // A partial line at the head of the tail window.
    }
  }
  return out;
}

/** Model and context use from the newest model response. agy's counts do not overlap. */
export function computeAgyRuntimeMeta(list: readonly AgyStep[]): RuntimeMetaRead | null {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const step = list[i]!;
    if (step.type !== "PLANNER_RESPONSE") continue;
    const rawModel = typeof step.record.model === "string" && step.record.model.trim() ? step.record.model.trim() : null;
    const model = rawModel ? splitAgyModelId(rawModel).baseId : null;
    const input = count(step.record.input_tokens);
    const cached = count(step.record.cache_read_tokens) ?? 0;
    const contextTokens = input === null ? null : input + cached;
    if (!model && contextTokens === null) continue;
    const size = effectiveContextWindow(agyContextWindowSize(model), contextTokens);
    const output = count(step.record.output_tokens);
    return {
      modelId: model,
      contextTokens,
      ...(output ? { responseTokens: output } : {}),
      contextWindow: contextTokens !== null ? size : null,
      contextPct: contextTokens !== null ? Math.round(Math.min(100, (contextTokens / size) * 100)) : null,
      longContext: isLongContext(size),
      thinkingLevel: null,
      effortRevision: null,
    };
  }
  return null;
}

/** Working or idle from the newest step: a prompt or a tool call is work, a plain reply is not. */
export function computeAgySessionActivity(list: readonly AgyStep[]): SessionActivityRead | null {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const step = list[i]!;
    if (step.ts <= 0) continue;
    if (step.type === "USER_INPUT") return { state: "working", lastActivity: step.ts, turnStartedAt: step.ts };
    if (stopped(step)) return { state: "idle", lastActivity: step.ts };
    if (step.type === "GENERIC") return { state: "working", lastActivity: step.ts };
    const calls = Array.isArray(step.record.tool_calls) && step.record.tool_calls.length > 0;
    return { state: calls ? "working" : "idle", lastActivity: step.ts };
  }
  return null;
}

/**
 * One bounded tail read feeding both runtime metadata and idle/working activity.
 *
 * When a large untruncated `GENERIC` tool result pushes the latest model response or step out of
 * `transcript_full.jsonl`'s tail window, falls back to sibling compact `transcript.jsonl` (whose
 * fields are capped at ~4 KiB while preserving step metadata and token counts) for any missing field.
 */
export function agyPassiveRead(path: string): TranscriptPassiveRead {
  const list = steps(path);
  let meta = computeAgyRuntimeMeta(list);
  let activity = computeAgySessionActivity(list);
  if ((!meta || !activity) && basename(path) === "transcript_full.jsonl") {
    const compact = join(dirname(path), "transcript.jsonl");
    if (existsSync(compact)) {
      const compactSteps = steps(compact);
      meta ??= computeAgyRuntimeMeta(compactSteps);
      activity ??= computeAgySessionActivity(compactSteps);
    }
  }
  return { meta, activity };
}
