import type { HarnessUsageEvent, PricedUsage } from "../types.ts";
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
    output: event.output,
  });
  if (costUsd === null) return null;
  return {
    costUsd,
    pricingModel: event.modelId,
    pricingVersion: GEMINI_PRICE_VERSION,
  };
}
