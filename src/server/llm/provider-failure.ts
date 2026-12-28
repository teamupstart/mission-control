import type { LlmRunnerId } from "@shared/llm.ts";
import type { ProviderAuthFailureKind, WorkloadBilling } from "@shared/repository-access.ts";
import { scrubSecrets } from "../util/scrub-secrets.ts";
/** A failure emitted by a provider, rather than by the local runner or its timeout. */
export type ProviderFailureKind = "retryable" | "token_exhausted" | "authentication" | "turn_limit";

/** Usage, billing, and structured failure metadata preserved across the worker boundary. */
export interface ProviderFailureTelemetry {
  usage?: Record<string, unknown>;
  actualModel?: string;
  billing?: WorkloadBilling;
  authFailureKind?: ProviderAuthFailureKind;
}

/** Cross-provider review fallback supported for account exhaustion. */
const USAGE_FALLBACK: Partial<Record<LlmRunnerId, "codex">> = { claude: "codex" };
export function usageFallbackRunner(runner: LlmRunnerId | null): "codex" | null {
  return runner ? USAGE_FALLBACK[runner] ?? null : null;
}

/**
 * A request larger than the model's context window, in each harness's words: Claude's
 * `prompt_too_long` and its "Prompt is too long", the API's `context_length_exceeded`, Codex's
 * "Codex ran out of room in the model's context window" (`contextWindowExceeded`), Gemini's "The
 * input token count (N) exceeds the maximum number of tokens allowed (M)", and Pi's own "Context
 * overflow recovery failed". The one list `isPromptOverflow` and `isContextExhaustion` both read,
 * so a wording added here is explained as an overflow and never taken for usage exhaustion alike.
 */
const PROMPT_OVERFLOW_CODES = new Set(["context_length_exceeded", "prompt_too_long", "contextwindowexceeded"]);
const PROMPT_OVERFLOW_MESSAGES = [
  /\b(?:context_length_exceeded|prompt_too_long|model_context_window_exceeded)\b/i,
  /\b(?:context window|prompt|input) (?:is )?(?:too long|exceeds? (?:the )?(?:model )?(?:token|context) limit)\b/i,
  /\b(?:maximum context length|too many input tokens|(?:input )?exceeds? (?:the )?context window|input token count.*exceeds? the maximum(?: number of tokens)?)\b/i,
  /\bran out of room in the model's context window\b/i,
  /\bcontext (?:window|length) exceeded\b/i,
  /\bcontext overflow recovery failed\b/i,
];

/**
 * Exhaustion codes and wording that describe one conversation's context, which a new window
 * refills: every overflow above, and `max_output_tokens`, which caps the reply rather than the
 * request and so is exhaustion but never an overflow.
 */
const CONTEXT_EXHAUSTION_CODES = new Set([...PROMPT_OVERFLOW_CODES, "max_output_tokens"]);
const CONTEXT_EXHAUSTION_MESSAGES = [/\bmax_output_tokens\b/i, ...PROMPT_OVERFLOW_MESSAGES];
/** Exhaustion codes that describe the account: a plan's usage, credits, a quota or a budget. */
const USAGE_EXHAUSTION_CODES = new Set(["budget_exhausted", "credits_required", "insufficient_quota", "usage_limit_reached"]);

/** True when a provider refused a request as larger than the model's context window. */
export function isPromptOverflow(message: string, code?: string | null): boolean {
  if (code && PROMPT_OVERFLOW_CODES.has(code.toLowerCase())) return true;
  return PROMPT_OVERFLOW_MESSAGES.some((pattern) => pattern.test(message));
}

/** True when a provider says one CONVERSATION is out of context, whatever else it ends with. */
export function isContextExhaustion(message: string, code?: string | null): boolean {
  if (code && CONTEXT_EXHAUSTION_CODES.has(code.toLowerCase())) return true;
  return CONTEXT_EXHAUSTION_MESSAGES.some((pattern) => pattern.test(message));
}

/**
 * The account out of usage, in each provider's words. The one list both predicates read, so a
 * phrase added here moves a resident to its fallback and fails a one-shot call alike. Never a
 * bare "usage limit": the API's capacity notice says "(not your usage limit)".
 */
const USAGE_EXHAUSTION_MESSAGES = [
  /\b(?:usage_limit_reached|insufficient_quota|credits_required)\b/i,
  /\b(?:5-hour|five-hour|weekly|daily|session|opus|sonnet) limit reached\b/i,
  /\bhit your (?:5-hour|five-hour|weekly|daily|session|opus|sonnet) limit\b/i,
  /\b(?:usage limit reached|hit your (?:usage )?limit|out of (?:extra )?usage|out of credits|credits exhausted|exceeded your (?:current )?quota|daily quota|per[- ]day quota|spend(?:ing)? limit|billing (?:limit|quota|required|disabled|not enabled)|check your (?:plan and )?billing)\b/i,
];

/**
 * True when a provider says the ACCOUNT is out of usage - a plan's usage window, credits, a
 * quota or a spend limit - rather than one conversation being out of context.
 *
 * The narrower half of `isTokenExhaustion`. A resident falls back to another harness only for
 * this: an overlong prompt is the conversation's problem, which compaction or a new conversation
 * on the same harness answers, and switching providers for it would never return.
 */
export function isUsageExhaustion(message: string, code?: string | null): boolean {
  const normalized = code?.toLowerCase() ?? null;
  if (normalized && CONTEXT_EXHAUSTION_CODES.has(normalized)) return false;
  // Context wording wins over usage wording in the same message, so every caller agrees that an
  // overlong prompt is never the account's: a resident never moves to its fallback for one.
  if (CONTEXT_EXHAUSTION_MESSAGES.some((pattern) => pattern.test(message))) return false;
  if (normalized && USAGE_EXHAUSTION_CODES.has(normalized)) return true;
  return USAGE_EXHAUSTION_MESSAGES.some((pattern) => pattern.test(message));
}

/**
 * Codex currently exposes only a message on its failure events. Match explicit exhaustion
 * diagnostics, never a generic 429 or "rate limit", which may clear during the retry window.
 * The account's usage (`isUsageExhaustion`) or one conversation's context.
 */
export function isTokenExhaustion(message: string, code?: string | null): boolean {
  const normalized = code?.toLowerCase() ?? null;
  return isContextExhaustion(message, normalized) || isUsageExhaustion(message, code);
}

/**
 * True when a provider's error text says the MODEL is out of capacity, not the account.
 *
 * Covers the wording each harness ends a turn with once its own retries are spent: Codex's
 * "Selected model is at capacity", Claude Code's "Repeated 529 Overloaded errors" and its
 * "Opus is experiencing high load" off-switch, a raw `overloaded_error` envelope, and the
 * API's "temporarily limiting requests (not your usage limit)". Usage and quota exhaustion
 * never match: waiting a minute does not refill a plan.
 */
export function isProviderCapacityMessage(message: string): boolean {
  if (isTokenExhaustion(message)) return false;
  if (/\b(?:quota exceeded|exceeded your (?:current )?quota|daily quota|billing)\b/i.test(message)) {
    return false;
  }
  return /\b(?:at capacity|overloaded(?:_error)?|model is overloaded|resource_exhausted|repeated 529|529 overloaded|experiencing high load|temporarily limiting requests)\b/i.test(message);
}

export function classifyProviderFailure(message: string, code?: string | null): ProviderFailureKind {
  if (
    code && /^(?:unauthenticated|api_key_invalid)$/i.test(code)
    || /\b(?:not logged in|failed to authenticate|401 unauthorized|invalid api key|invalid_api_key|api_key_invalid|api key not valid|unauthenticated|authentication_error|missing bearer or basic authentication)\b/i.test(message)
    // A login another process rotated: "OAuth token revoked", "OAuth token has expired", "token_revoked".
    || /\b(?:oauth (?:access )?token (?:was |has been |has |is )?(?:revoked|expired)|token_revoked|token_expired)\b/i.test(message)
  )
    return "authentication";
  return isTokenExhaustion(message, code) ? "token_exhausted" : "retryable";
}

export class ProviderFailure extends Error {
  readonly kind: ProviderFailureKind;
  readonly resetAt?: number;
  readonly telemetry?: ProviderFailureTelemetry;

  constructor(
    message: string,
    code?: string | null,
    kind?: ProviderFailureKind,
    resetAt?: number | null,
    telemetry?: ProviderFailureTelemetry,
  ) {
    const normalized = scrubSecrets(message.replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")).replace(/\s+/g, " ").trim();
    const bounded = normalized.slice(0, 300) || "Provider returned an error";
    super(bounded);
    this.name = "ProviderFailure";
    this.kind = kind ?? classifyProviderFailure(message, code);
    this.resetAt = resetAt ?? undefined;
    this.telemetry = telemetry;
  }
}

/** Claude's result frame distinguishes provider refusal from CLI and tool failures. */
export function claudeProviderFailure(frame: Record<string, unknown>): ProviderFailure | null {
  if (frame.type !== "result" || frame.is_error !== true) return null;
  const reason = typeof frame.terminal_reason === "string" ? frame.terminal_reason : "";
  const result = typeof frame.result === "string" ? frame.result : "";
  const errors = Array.isArray(frame.errors)
    ? frame.errors.filter((value): value is string => typeof value === "string").join("; ")
    : "";
  if (!["api_error", "model_error", "blocking_limit", "rapid_refill_breaker", "prompt_too_long", "budget_exhausted"].includes(reason)) return null;
  const subtype = typeof frame.subtype === "string" ? frame.subtype : "error";
  const detail = [...new Set([result, errors].filter(Boolean))].join("; ");
  return new ProviderFailure(`Claude ${subtype} (${reason})${detail ? `: ${detail}` : ""}`, reason);
}

export function providerFailureKind(error: unknown): ProviderFailureKind | null {
  return error instanceof ProviderFailure ? error.kind : null;
}
