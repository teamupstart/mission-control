/** Immutable identity of the Google Gemini Standard API price snapshot used for new rows. */
export const GEMINI_PRICE_VERSION = "google-gemini-standard-2026-12-11";

export interface GeminiTokenPrice {
  inputPerM: number;
  cachedInputPerM: number | null;
  outputPerM: number;
  longContextAfter: number | null;
  longInputMultiplier: number;
  longOutputMultiplier: number;
}

/** Standard Gemini Pro prompt-token threshold above which long-context per-request rates apply. */
export const GEMINI_LONG_CONTEXT_THRESHOLD_TOKENS = 200_000;

const LONG_CONTEXT_200K = {
  longContextAfter: GEMINI_LONG_CONTEXT_THRESHOLD_TOKENS,
  longInputMultiplier: 2,
  longOutputMultiplier: 1.5,
} as const;

const FLAT_CONTEXT = {
  longContextAfter: null,
  longInputMultiplier: 1,
  longOutputMultiplier: 1,
} as const;

/**
 * Google Gemini Developer API Standard paid-tier text rates (USD per 1M tokens).
 * Output rates include thinking/reasoning tokens per Google's billing rules.
 * Exact verified ids and explicit aliases only; unknown models return null rather
 * than guessing $0 or inheriting a rate by prefix.
 */
export const GEMINI_STANDARD_PRICES: Readonly<Record<string, GeminiTokenPrice>> = {
  // Gemini 3 Pro family: <=200k ($2 in / $0.20 cached / $12 out); >200k ($4 in / $0.40 cached / $18 out).
  "gemini-3.1-pro-preview": { inputPerM: 2, cachedInputPerM: 0.2, outputPerM: 12, ...LONG_CONTEXT_200K },
  "gemini-3-pro-preview": { inputPerM: 2, cachedInputPerM: 0.2, outputPerM: 12, ...LONG_CONTEXT_200K },
  "gemini-3-pro": { inputPerM: 2, cachedInputPerM: 0.2, outputPerM: 12, ...LONG_CONTEXT_200K },
  // Gemini 3 Flash family: flat across 1M context ($0.50 in / $0.05 cached / $3.00 out).
  "gemini-3-flash-preview": { inputPerM: 0.5, cachedInputPerM: 0.05, outputPerM: 3, ...FLAT_CONTEXT },
  "gemini-3-flash": { inputPerM: 0.5, cachedInputPerM: 0.05, outputPerM: 3, ...FLAT_CONTEXT },
  // Gemini 2.5 Pro: <=200k ($1.25 in / $0.125 cached / $10 out); >200k ($2.50 in / $0.25 cached / $15 out).
  "gemini-2.5-pro": { inputPerM: 1.25, cachedInputPerM: 0.125, outputPerM: 10, ...LONG_CONTEXT_200K },
  // Gemini 2.5 Flash: flat across 1M context ($0.30 in / $0.03 cached / $2.50 out).
  "gemini-2.5-flash": { inputPerM: 0.3, cachedInputPerM: 0.03, outputPerM: 2.5, ...FLAT_CONTEXT },
  // Gemini 2.5 Flash-Lite: flat across 1M context ($0.10 in / $0.01 cached / $0.40 out).
  "gemini-2.5-flash-lite": { inputPerM: 0.1, cachedInputPerM: 0.01, outputPerM: 0.4, ...FLAT_CONTEXT },
  // Gemini 4 family, Standard tab of https://aistudio.google.com/docs/pricing (read 2026-12-11):
  // no prompt-size tiers; the caching rate is implicit caching. Google's announced cache-write
  // charge (1.25x input from 2027-01-12) is not in effect for this snapshot.
  // Gemini 4 Neon: $3.00 in / $0.15 cached / $15.00 out.
  "gemini-4-neon": { inputPerM: 3, cachedInputPerM: 0.15, outputPerM: 15, ...FLAT_CONTEXT },
  // Gemini 4 Carbon: $4.00 in / $0.20 cached / $20.00 out.
  "gemini-4-carbon": { inputPerM: 4, cachedInputPerM: 0.2, outputPerM: 20, ...FLAT_CONTEXT },
  // Gemini 4 Hydrogen: $1.50 in / $0.075 cached / $7.50 out.
  "gemini-4-hydrogen": { inputPerM: 1.5, cachedInputPerM: 0.075, outputPerM: 7.5, ...FLAT_CONTEXT },
  // Gemini 4 Argon (deprecated; Google routes it to Carbon at Carbon rates): $4.00 / $0.20 / $20.00.
  "gemini-4-argon": { inputPerM: 4, cachedInputPerM: 0.2, outputPerM: 20, ...FLAT_CONTEXT },
};

const GEMINI_PRICING_ALIASES: Readonly<Record<string, string>> = {
  "gemini-2.5-pro-preview": "gemini-2.5-pro",
  "gemini-2.5-flash-preview": "gemini-2.5-flash",
  "gemini-2.5-flash-lite-preview": "gemini-2.5-flash-lite",
  // The Antigravity CLI names a model with its thinking level as a suffix (spike answer 7). The
  // level changes how many tokens a turn spends, never the per-token rate, so each id the agy
  // catalog lists maps to its base model. Listed one by one: no suffix is stripped by pattern.
  // agy 1.5.30's API-key catalog opens on 3.1 Pro Low and also offers High.
  "gemini-3.1-pro": "gemini-3.1-pro-preview",
  "gemini-3.1-pro-low": "gemini-3.1-pro-preview",
  "gemini-3.1-pro-high": "gemini-3.1-pro-preview",
  "gemini-4-neon-low": "gemini-4-neon",
  "gemini-4-neon-medium": "gemini-4-neon",
  "gemini-4-neon-high": "gemini-4-neon",
  "gemini-4-neon-xhigh": "gemini-4-neon",
  "gemini-4-carbon-low": "gemini-4-carbon",
  "gemini-4-carbon-medium": "gemini-4-carbon",
  "gemini-4-carbon-high": "gemini-4-carbon",
  "gemini-4-hydrogen-low": "gemini-4-hydrogen",
  "gemini-4-hydrogen-medium": "gemini-4-hydrogen",
  "gemini-4-hydrogen-high": "gemini-4-hydrogen",
  "gemini-4-hydrogen-xhigh": "gemini-4-hydrogen",
};

/** Exact verified ids and aliases only; never infer rates from a model prefix. */
export function geminiTokenPrice(modelId: string | null | undefined): GeminiTokenPrice | null {
  if (!modelId) return null;
  const trimmed = modelId.trim();
  const model = Object.hasOwn(GEMINI_PRICING_ALIASES, trimmed) ? GEMINI_PRICING_ALIASES[trimmed]! : trimmed;
  return Object.hasOwn(GEMINI_STANDARD_PRICES, model) ? GEMINI_STANDARD_PRICES[model]! : null;
}

/** Normalized, non-overlapping Gemini token counts in usage_ledger's convention. */
export interface GeminiTokenSplit {
  /** Prompt tokens excluding cached reads. */
  input: number;
  /** Cached prompt tokens read from context cache. */
  cacheRead: number;
  /** Always 0 for Gemini standard API usage envelopes. */
  cacheWrite: number;
  /** Total billable output tokens (candidates + thoughts). */
  output: number;
  /** Thinking/reasoning token subset of output. */
  reasoningOutput: number;
}

function nonNegativeInt(value: unknown, optional = false): number | null {
  if (value === undefined && optional) return 0;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function nonNegativeRounded(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/**
 * Normalize an Antigravity CLI (`agy acp`) `PromptResponse.usage` object into usage_ledger's
 * non-overlapping convention (`input`, `cacheRead`, `cacheWrite`, `output`, `reasoningOutput`).
 *
 * Measured on agy 1.5.28, counts are disjoint (`totalTokens = inputTokens + cachedReadTokens +
 * cachedWriteTokens + outputTokens`, with `thoughtTokens` included in `outputTokens`). When
 * `totalTokens` is present and proves another wire convention - Google GenAI-style inclusive
 * `inputTokens` (which includes cached reads/writes) or `thoughtTokens` reported outside
 * `outputTokens` - reconcile using that identity so cached prompt tokens are never double-billed
 * at the uncached input rate and thinking tokens are neither lost nor double-counted.
 */
export function normalizeAgyPromptUsage(raw: unknown): GeminiTokenSplit | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const usage = raw as Record<string, unknown>;
  const rawInput = nonNegativeRounded(usage.inputTokens);
  const rawOutput = nonNegativeRounded(usage.outputTokens);
  const cacheRead = nonNegativeRounded(usage.cachedReadTokens);
  const cacheWrite = nonNegativeRounded(usage.cachedWriteTokens);
  const rawThought = nonNegativeRounded(usage.thoughtTokens);
  const total =
    typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0
      ? Math.round(usage.totalTokens)
      : null;

  let input = rawInput;
  let output = rawOutput;
  let reasoningOutput = Math.min(rawThought, rawOutput);

  const cached = cacheRead + cacheWrite;
  if (total !== null && total > 0) {
    // Thoughts larger than output cannot sit inside it, so that payload is not the disjoint shape
    // even when the sums match (cache equal to thoughts); it falls through to the inclusive checks.
    if (rawThought <= rawOutput && rawInput + cached + rawOutput === total) {
      input = rawInput;
      output = rawOutput;
      reasoningOutput = Math.min(rawThought, rawOutput);
    } else if (rawThought > 0 && rawInput + cached + rawOutput + rawThought === total) {
      input = rawInput;
      output = rawOutput + rawThought;
      reasoningOutput = rawThought;
    } else if (cached > 0 && cached <= rawInput && rawInput + rawOutput === total) {
      input = rawInput - cached;
      output = rawOutput;
      reasoningOutput = Math.min(rawThought, rawOutput);
    } else if (cached > 0 && rawThought > 0 && cached <= rawInput && rawInput + rawOutput + rawThought === total) {
      input = rawInput - cached;
      output = rawOutput + rawThought;
      reasoningOutput = rawThought;
    }
  }

  if (input + output + cacheRead + cacheWrite === 0) return null;
  return { input, cacheRead, cacheWrite, output, reasoningOutput };
}

/**
 * Normalize either Google GenAI API fields (`promptTokenCount`, `candidatesTokenCount`,
 * `thoughtsTokenCount`, `cachedContentTokenCount`) or Gemini CLI transcript fields
 * (`input`, `output`, `thoughts` or legacy `thought`, `cached`) into usage_ledger's
 * non-overlapping convention:
 * - `input` excludes `cacheRead` (rejected if cached exceeds prompt tokens)
 * - `output` includes `reasoningOutput` (`candidates + thoughts`) so pricing and ledger
 *   totals match Google's billing rules without double-counting.
 */
export function normalizeGeminiTokenUsage(raw: Record<string, unknown>): GeminiTokenSplit | null {
  const hasApiFields = "promptTokenCount" in raw || "candidatesTokenCount" in raw;
  const fullInput = nonNegativeInt(hasApiFields ? raw.promptTokenCount : raw.input);
  const cacheRead = nonNegativeInt(hasApiFields ? raw.cachedContentTokenCount : raw.cached, true);
  const candidates = nonNegativeInt(hasApiFields ? raw.candidatesTokenCount : raw.output, true);
  const cliThoughts = "thoughts" in raw ? raw.thoughts : raw.thought;
  const reasoningOutput = nonNegativeInt(hasApiFields ? raw.thoughtsTokenCount : cliThoughts, true);
  if (
    fullInput === null ||
    cacheRead === null ||
    candidates === null ||
    reasoningOutput === null ||
    cacheRead > fullInput
  ) {
    return null;
  }
  return {
    input: fullInput - cacheRead,
    cacheRead,
    cacheWrite: 0,
    output: candidates + reasoningOutput,
    reasoningOutput,
  };
}

/** Subset of aggregated multi-turn tokens billed at the >200k long-context per-request tier. */
export interface GeminiLongContextTokens {
  input: number;
  cacheRead: number;
  output: number;
  cacheWrite?: number;
}

/** Value normalized Gemini token counts at Standard API rates, or null for unverified models. */
export function estimateGeminiCostUsd(
  modelId: string | null | undefined,
  tokens: Pick<GeminiTokenSplit, "input" | "cacheRead" | "output"> & {
    cacheWrite?: number;
    longContextTokens?: GeminiLongContextTokens;
  },
): number | null {
  const price = geminiTokenPrice(modelId);
  if (!price) return null;
  if (tokens.cacheRead > 0 && price.cachedInputPerM === null) return null;

  const cacheWrite = tokens.cacheWrite ?? 0;
  const perM = 1_000_000;

  // Multi-turn providers preserve the exact subset of tokens from >200k-prompt turns so
  // multiple <=200k turns whose sum exceeds 200k are never overcharged at the long-context rate.
  if (tokens.longContextTokens) {
    const longInput = tokens.longContextTokens.input;
    const longCacheRead = tokens.longContextTokens.cacheRead;
    const longCacheWrite = tokens.longContextTokens.cacheWrite ?? 0;
    const longOutput = tokens.longContextTokens.output;
    if (
      !Number.isFinite(longInput) ||
      !Number.isFinite(longCacheRead) ||
      !Number.isFinite(longCacheWrite) ||
      !Number.isFinite(longOutput) ||
      longInput < 0 ||
      longCacheRead < 0 ||
      longCacheWrite < 0 ||
      longOutput < 0 ||
      longInput > tokens.input ||
      longCacheRead > tokens.cacheRead ||
      longCacheWrite > cacheWrite ||
      longOutput > tokens.output
    ) {
      return null;
    }
    const stdInput = tokens.input - longInput;
    const stdCacheRead = tokens.cacheRead - longCacheRead;
    const stdCacheWrite = cacheWrite - longCacheWrite;
    const stdOutput = tokens.output - longOutput;
    const longInputMult = price.longContextAfter !== null ? price.longInputMultiplier : 1;
    const longOutputMult = price.longContextAfter !== null ? price.longOutputMultiplier : 1;
    return (
      (stdInput + stdCacheWrite) * price.inputPerM +
      stdCacheRead * (price.cachedInputPerM ?? 0) +
      stdOutput * price.outputPerM +
      (longInput + longCacheWrite) * price.inputPerM * longInputMult +
      longCacheRead * (price.cachedInputPerM ?? 0) * longInputMult +
      longOutput * price.outputPerM * longOutputMult
    ) / perM;
  }

  // Cache writes are billed at the standard prompt input rate for this price snapshot.
  const uncachedInput = tokens.input + cacheWrite;
  const fullInput = uncachedInput + tokens.cacheRead;
  const long = price.longContextAfter !== null && fullInput > price.longContextAfter;
  const inputMultiplier = long ? price.longInputMultiplier : 1;
  const outputMultiplier = long ? price.longOutputMultiplier : 1;

  return (
    uncachedInput * price.inputPerM * inputMultiplier +
    tokens.cacheRead * (price.cachedInputPerM ?? 0) * inputMultiplier +
    tokens.output * price.outputPerM * outputMultiplier
  ) / perM;
}
