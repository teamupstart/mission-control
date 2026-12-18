import type { HarnessUsageEvent, PricedUsage } from "../types.ts";
import type { RunResult } from "../../util/exec.ts";
import type { AcpAntigravityTier } from "./acp-protocol.ts";
import {
  GEMINI_PRICE_VERSION,
  estimateGeminiCostUsd,
  geminiTokenPrice,
} from "@shared/gemini-pricing.ts";

export {
  GEMINI_PRICE_VERSION,
  GEMINI_STANDARD_PRICES,
  estimateGeminiCostUsd,
  geminiTokenPrice,
  normalizeAgyPromptUsage,
  normalizeGeminiTokenUsage,
  type GeminiTokenPrice,
  type GeminiTokenSplit,
} from "@shared/gemini-pricing.ts";

/** Value one Gemini request at Standard API rates, or decline an unverified model id. */
export function estimateGeminiApiUsage(event: HarnessUsageEvent): PricedUsage | null {
  if (!event.modelId) return null;
  if (!geminiTokenPrice(event.modelId)) return null;
  const costUsd = estimateGeminiCostUsd(event.modelId, {
    input: event.input,
    cacheRead: event.cacheRead,
    cacheWrite: event.cacheWrite,
    output: event.output,
  });
  if (costUsd === null) return null;
  return {
    costUsd,
    pricingModel: event.modelId,
    pricingVersion: GEMINI_PRICE_VERSION,
  };
}

export type AgyBilling = "quota-only" | "api" | "unknown";

/** agy 1.5.30's successful login --status replies. Never retain the account or project. */
export function agyLoginBilling(result: RunResult): AgyBilling {
  if (result.code !== 0 || result.overflowed || result.outcomeUnknown) return "unknown";
  const status = result.stdout.trim();
  if (/^Signed in as [^()\s]+ \(Google OAuth\)\.$/.test(status)) return "quota-only";
  if (status === "Signed in via Gemini API key (GEMINI_API_KEY).") return "api";
  if (/^Signed in \(Application Default Credentials \(ADC\), project: [^()\s]+\)\.$/.test(status)) return "api";
  return "unknown";
}

/**
 * A reported tier takes precedence over any out-of-process read. agy 1.5.30 omits
 * the entire tier for both paid methods. initialize.authMethods only lists choices.
 */
export async function agyBilling(
  tier: AcpAntigravityTier | null | undefined,
  readLoginBilling?: () => Promise<AgyBilling>,
): Promise<AgyBilling> {
  if (tier == null) {
    if (!readLoginBilling) return "unknown";
    try { return await readLoginBilling(); } catch { return "unknown"; }
  }
  const id = tier.id;
  return typeof id === "string" && (/^g1-.+/.test(id) || id === "oauth-personal" || id === "oauth-business")
    ? "quota-only" : "unknown";
}
