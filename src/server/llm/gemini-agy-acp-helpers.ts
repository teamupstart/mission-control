import { launchEffortLevels } from "@shared/harness-capabilities.ts";
import { splitAgyModelId } from "@shared/model.ts";
import type { ProviderAuthFailureKind } from "@shared/repository-access.ts";
import type { ThinkingLevel } from "@shared/types.ts";
import type { AppServerError } from "../harness/codex/app-server/client.ts";
import type { AcpToolCall } from "../harness/gemini/acp-protocol.ts";
import { isGeminiUnsupportedAccountText, redactGeminiDetail } from "../harness/gemini/auth-diagnosis.ts";
import {
  classifyProviderFailure,
  isContextExhaustion,
  isPromptOverflow,
  isProviderCapacityMessage,
  isUsageExhaustion,
  type ProviderFailureKind,
} from "./provider-failure.ts";

/** agy's own tool for calling a client-provided MCP tool. */
export const AGY_MCP_TOOL = "call_mcp_tool";

/** The MCP server and tool an agy `call_mcp_tool` call names, or null for any other call. */
export function agyMcpCall(
  call: Pick<AcpToolCall, "name" | "args" | "rawInput" | "title">,
): { server: string; tool: string } | null {
  const args = (call.args && typeof call.args === "object" ? call.args : null)
    ?? (call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput)
      ? call.rawInput as Record<string, unknown>
      : null);
  const named = call.name === AGY_MCP_TOOL || /^MCP Tool\b/.test(call.title ?? "");
  if (!named || !args) return null;
  const server = typeof args.ServerName === "string" ? args.ServerName : "";
  const tool = typeof args.ToolName === "string" ? args.ToolName : "";
  return server && tool ? { server, tool } : null;
}

/** The ACP launch flags every headless run uses, before its private `--gemini-dir`. */
export const AGY_HEADLESS_ARGS = ["acp", "--disable-telemetry"] as const;

/** The ACP permission mode a headless session runs in: every edit and command asks first. */
export const AGY_HEADLESS_MODE = "default";

/** What headless runners tell agy they can do for it: nothing. */
export const AGY_HEADLESS_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
} as const;

export function asAgyRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** What an ACP run collected from the session's streamed message updates. */
export interface AgyTurnText {
  /** Reply text, one entry per agy message (`messageId`), in order. */
  messages: Array<{ id: string | null; text: string }>;
}

export function appendAgyTurnChunk(turn: AgyTurnText, update: Record<string, unknown>): void {
  const content = asAgyRecord(update.content);
  if (content?.type !== "text" || typeof content.text !== "string") return;
  const id = typeof update.messageId === "string" ? update.messageId : null;
  const last = turn.messages.at(-1);
  if (last && last.id === id) last.text += content.text;
  else turn.messages.push({ id, text: content.text });
}

/**
 * The reply: agy's LAST message of the turn.
 *
 * A turn in which the agent tried tools first is several messages (`step-N`), and the earlier
 * ones are its narration around tool calls. The last message is the final answer.
 */
export function agyReplyText(turn: AgyTurnText): string {
  return turn.messages.at(-1)?.text.trim() ?? "";
}

/** The permission answer that refuses: agy's `reject_once` option, else a cancelled outcome. */
export function refusePermission(params: unknown): { outcome: Record<string, unknown> } {
  const options = Array.isArray(asAgyRecord(params)?.options) ? (asAgyRecord(params)!.options as unknown[]) : [];
  const reject = options
    .map(asAgyRecord)
    .find((option) => option && typeof option.optionId === "string" && String(option.kind).startsWith("reject"));
  return reject
    ? { outcome: { outcome: "selected", optionId: reject.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

/**
 * The permission answer that approves a single operation: agy's `allow_once` option, never
 * `allow_always`. Falls back to refusal when no `allow_once` option is offered.
 */
export function allowOncePermission(params: unknown): { outcome: Record<string, unknown> } {
  const options = Array.isArray(asAgyRecord(params)?.options) ? (asAgyRecord(params)!.options as unknown[]) : [];
  const allow = options
    .map(asAgyRecord)
    .find((option) => option && typeof option.optionId === "string" && option.kind === "allow_once");
  return allow
    ? { outcome: { outcome: "selected", optionId: allow.optionId } }
    : refusePermission(params);
}

export function agyConfigOptions(session: Record<string, unknown> | null | undefined): Record<string, unknown>[] {
  return (Array.isArray(session?.configOptions) ? session.configOptions : [])
    .map(asAgyRecord)
    .filter((option): option is Record<string, unknown> => option !== null);
}

function optionValues(option: Record<string, unknown>): string[] {
  return (Array.isArray(option.options) ? option.options : [])
    .map((entry) => asAgyRecord(entry)?.value)
    .filter((value): value is string => typeof value === "string");
}

function configCurrentValue(options: Record<string, unknown>[], id: string): string | null {
  const value = options.find((entry) => entry.id === id)?.currentValue;
  return typeof value === "string" && value ? value : null;
}

/** The active model id reported by `session/new`, checking `models.currentModelId` then `configOptions`. */
export function agyCurrentModelId(session: Record<string, unknown>): string | null {
  const fromModels = asAgyRecord(session.models)?.currentModelId;
  if (typeof fromModels === "string" && fromModels.trim()) return fromModels.trim();
  const fromConfig = configCurrentValue(agyConfigOptions(session), "model");
  return fromConfig?.trim() || null;
}

/** The model ids agy offers in this session: effort-suffixed ids and the base ids of the picker. */
export function agyOfferedModels(session: Record<string, unknown>): Set<string> {
  const ids = new Set<string>();
  const models = asAgyRecord(session.models);
  for (const model of Array.isArray(models?.availableModels) ? models.availableModels : []) {
    const id = asAgyRecord(model)?.modelId;
    if (typeof id === "string") ids.add(id);
  }
  for (const option of agyConfigOptions(session)) {
    if (option.id !== "model") continue;
    for (const value of optionValues(option)) ids.add(value);
  }
  return ids;
}

/** The thinking level to ask for, when the caller named one and the active model offers it. */
export function agyThoughtLevel(
  options: Record<string, unknown>[],
  modelId: string,
  switchedModel: boolean,
  opts: { effort?: ThinkingLevel | null; thinking?: "on" | "off" },
): string | null {
  const wanted = opts.effort ?? (opts.thinking === "off" ? "low" : null);
  if (!wanted) return null;
  const optionModel = configCurrentValue(options, "model");
  const optionsMatchModel = !switchedModel ||
    (optionModel !== null && splitAgyModelId(optionModel).baseId === splitAgyModelId(modelId).baseId);
  if (optionsMatchModel) {
    const option = options.find((entry) => entry.id === "thought_level");
    return option && optionValues(option).includes(wanted) ? wanted : null;
  }
  // When `session/set_model` succeeded before a `config_option_update` frame updated the active
  // model's options, validate against the destination model's known effort levels rather than
  // the opening model's stale list.
  return (launchEffortLevels("gemini", modelId) as readonly string[]).includes(wanted) ? wanted : null;
}

/**
 * Parse an optional `Resets in <Xh><Ym><Zs>` (or `Resets at <ISO>`) hint from an agy quota
 * refusal or error message into an epoch millisecond timestamp, or null when absent/invalid.
 */
export function parseAgyQuotaResetAt(text: string, now = Date.now()): number | null {
  const resetsIn =
    /\bresets?\s+in\s+((?:\d+\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|d|h|m|s)(?:[\s,]+|(?=\d)|\b))+)/i.exec(text);
  if (resetsIn) {
    let deltaMs = 0;
    let matched = false;
    const tokenPattern = /(\d+)\s*(days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|d|h|m|s)/gi;
    for (const token of resetsIn[1]!.matchAll(tokenPattern)) {
      const amount = Number(token[1]);
      const unit = token[2]!.toLowerCase();
      if (!Number.isFinite(amount)) continue;
      matched = true;
      if (unit.startsWith("d")) deltaMs += amount * 86_400_000;
      else if (unit.startsWith("h")) deltaMs += amount * 3_600_000;
      else if (unit.startsWith("m")) deltaMs += amount * 60_000;
      else if (unit.startsWith("s")) deltaMs += amount * 1_000;
    }
    if (matched && deltaMs > 0) return Math.round(now + deltaMs);
  }
  const resetsAt = /\bresets?\s+at\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i.exec(text);
  if (resetsAt) {
    const parsed = Date.parse(resetsAt[1]!);
    if (Number.isFinite(parsed) && parsed > now) return parsed;
  }
  return null;
}

const AGY_QUOTA_ERROR_TEXT = /\b(?:individual )?quota (?:reached|exceeded)\b/i;
const AGY_AUTH_ERROR_TEXT =
  /\b(?:authentication required|not (?:signed|logged) in|please (?:sign|log) ?in|unauthenticated|api key (?:not valid|is missing|missing)|api_key_invalid|invalid api key)\b/i;

/** Combine `error.message` and `error.data.details` so split-field RPC errors retain full evidence. */
export function rawAgyRpcDetail(error: Pick<AppServerError, "message" | "data">): string {
  const data = asAgyRecord(error.data);
  const details = typeof data?.details === "string" ? data.details.trim() : "";
  const message = error.message.trim();
  if (details && message) {
    if (details.toLowerCase().includes(message.toLowerCase())) return details;
    if (message.toLowerCase().includes(details.toLowerCase())) return message;
    return `${message}: ${details}`;
  }
  return details || message;
}

/** Shared structured classification of an Antigravity CLI (`agy acp`) JSON-RPC error. */
export type ClassifiedAgyRpcError =
  | {
      category: "provider";
      message: string;
      code: string | null;
      kind: ProviderFailureKind;
      resetAt: number | null;
      authFailureKind?: ProviderAuthFailureKind;
      /** True when the error is an upfront refusal (auth, quota, overflow) rather than mid-execution failure. */
      upfrontRejection: boolean;
    }
  | {
      category: "refused";
      message: string;
      upfrontRejection: true;
    };

/**
 * Single source of truth for classifying `agy acp` JSON-RPC errors across both the offline
 * one-shot runner (`gemini-agy.ts`) and the Local Inspector provider (`gemini-agy-provider.ts`).
 */
export function classifyAgyRpcError(
  error: Pick<AppServerError, "code" | "message" | "data">,
  during: string,
  now = Date.now(),
): ClassifiedAgyRpcError {
  const raw = rawAgyRpcDetail(error);
  const detail = redactGeminiDetail(raw);
  if (isPromptOverflow(raw)) {
    const suffix = isContextExhaustion(detail) ? "" : " (context_length_exceeded)";
    return {
      category: "provider",
      message: `agy ${during}: ${detail}${suffix}`,
      code: "context_length_exceeded",
      kind: "token_exhausted",
      resetAt: null,
      upfrontRejection: true,
    };
  }
  if (isGeminiUnsupportedAccountText(raw)) {
    return {
      category: "provider",
      message: `agy ${during}: ${detail}`,
      code: "unauthenticated",
      kind: "authentication",
      resetAt: null,
      authFailureKind: "unsupported-account",
      upfrontRejection: true,
    };
  }
  if (AGY_AUTH_ERROR_TEXT.test(raw) || classifyProviderFailure(raw) === "authentication") {
    return {
      category: "provider",
      message: `agy ${during}: ${detail}`,
      code: "unauthenticated",
      kind: "authentication",
      resetAt: null,
      authFailureKind: "signed-out",
      upfrontRejection: true,
    };
  }
  if (AGY_QUOTA_ERROR_TEXT.test(raw) || isUsageExhaustion(raw)) {
    return {
      category: "provider",
      message: `agy ${during}: ${detail}`,
      code: "usage_limit_reached",
      kind: "token_exhausted",
      resetAt: parseAgyQuotaResetAt(raw, now),
      upfrontRejection: true,
    };
  }
  if (
    error.code === 429 ||
    error.code === 503 ||
    /\bresource_exhausted\b/i.test(raw) ||
    isProviderCapacityMessage(raw)
  ) {
    return {
      category: "provider",
      message: `agy ${during}: ${detail}`,
      code: null,
      kind: "retryable",
      resetAt: parseAgyQuotaResetAt(raw, now),
      upfrontRejection: false,
    };
  }
  if (error.code === -32000) {
    return {
      category: "provider",
      message: `agy ${during}: ${detail}`,
      code: "unauthenticated",
      kind: "authentication",
      resetAt: null,
      authFailureKind: "signed-out",
      upfrontRejection: true,
    };
  }
  if (error.code === -32602 || error.code === -32601 || error.code === -32700) {
    return {
      category: "refused",
      message: `agy refused ${during}: ${detail || `error ${error.code}`}`,
      upfrontRejection: true,
    };
  }
  return {
    category: "provider",
    message: `agy ${during}: ${detail || `error ${error.code}`}`,
    code: null,
    kind: "retryable",
    resetAt: null,
    upfrontRejection: false,
  };
}
