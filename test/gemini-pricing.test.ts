import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GEMINI_PRICE_VERSION,
  GEMINI_STANDARD_PRICES,
  estimateGeminiCostUsd,
  geminiTokenPrice,
  normalizeAgyPromptUsage,
  normalizeGeminiTokenUsage,
} from "../src/shared/gemini-pricing.ts";
import { estimateGeminiApiUsage } from "../src/server/harness/gemini/pricing.ts";
import { AGY_MODEL_CATALOG, MODEL_CATALOG } from "../src/shared/model.ts";
import type { HarnessUsageEvent } from "../src/server/harness/types.ts";

function usage(modelId: string | null, patch: Partial<HarnessUsageEvent> = {}): HarnessUsageEvent {
  return {
    vendorCostUsd: null,
    identity: "request",
    ts: 1,
    modelId,
    querySource: "main",
    input: 1_000,
    cacheRead: 2_000,
    cacheWrite: 0,
    output: 500,
    reasoningOutput: 100,
    ...patch,
  };
}

test("every shipped Gemini catalog model has an exact verified Standard API price", () => {
  for (const { id } of MODEL_CATALOG.gemini) {
    assert.ok(geminiTokenPrice(id), `missing price for ${id}`);
    const priced = estimateGeminiApiUsage(usage(id));
    assert.ok(priced, `unpriced event for ${id}`);
    assert.equal(priced.pricingModel, id);
    assert.equal(priced.pricingVersion, GEMINI_PRICE_VERSION);
    assert.ok(priced.costUsd > 0, `expected positive cost for ${id}`);
  }
});

test("hand-checkable Standard API pricing for <=200k requests across Pro, Flash, and Flash-Lite", () => {
  // 1M uncached input + 1M cached input + 1M output:
  const oneM = { input: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 };
  // For flat-rate models, 2M total input does not trigger a multiplier:
  assert.ok(Math.abs(estimateGeminiCostUsd("gemini-3-flash-preview", oneM)! - (0.5 + 0.05 + 3)) < 1e-12);
  assert.ok(Math.abs(estimateGeminiCostUsd("gemini-2.5-flash", oneM)! - (0.3 + 0.03 + 2.5)) < 1e-12);
  assert.ok(Math.abs(estimateGeminiCostUsd("gemini-2.5-flash-lite", oneM)! - (0.1 + 0.01 + 0.4)) < 1e-12);

  // Under the 200k threshold on Pro models:
  const small = { input: 100_000, cacheRead: 100_000, output: 50_000 };
  assert.ok(
    Math.abs(
      estimateGeminiCostUsd("gemini-3.1-pro-preview", small)! -
        (0.1 * 2 + 0.1 * 0.2 + 0.05 * 12),
    ) < 1e-12,
  );
  assert.ok(
    Math.abs(
      estimateGeminiCostUsd("gemini-2.5-pro", small)! -
        (0.1 * 1.25 + 0.1 * 0.125 + 0.05 * 10),
    ) < 1e-12,
  );
});

test("Pro long-context multipliers apply strictly above 200k full input (uncached + cached)", () => {
  // Exactly 200,000 full input -> standard tier (1x).
  const atLimit = usage("gemini-3.1-pro-preview", {
    input: 120_000,
    cacheRead: 80_000,
    output: 10_000,
    reasoningOutput: 4_000,
  });
  const atLimitCost = (120_000 * 2 + 80_000 * 0.2 + 10_000 * 12) / 1_000_000;
  assert.ok(Math.abs(estimateGeminiApiUsage(atLimit)!.costUsd - atLimitCost) < 1e-12);
  assert.equal(
    estimateGeminiApiUsage({ ...atLimit, reasoningOutput: 0 })!.costUsd,
    estimateGeminiApiUsage(atLimit)!.costUsd,
    "reasoningOutput is already included in output and must not be billed twice",
  );

  // 200,001 full input -> 2x input/cached, 1.5x output.
  const overLimit = usage("gemini-3.1-pro-preview", {
    input: 120_001,
    cacheRead: 80_000,
    output: 10_000,
  });
  const overLimitCost = (120_001 * 4 + 80_000 * 0.4 + 10_000 * 18) / 1_000_000;
  assert.ok(Math.abs(estimateGeminiApiUsage(overLimit)!.costUsd - overLimitCost) < 1e-12);

  // Same boundary for Gemini 2.5 Pro ($1.25/$0.125/$10 -> $2.50/$0.25/$15).
  const over25 = estimateGeminiCostUsd("gemini-2.5-pro", {
    input: 150_000,
    cacheRead: 60_000,
    output: 20_000,
  });
  const expected25 = (150_000 * 2.5 + 60_000 * 0.25 + 20_000 * 15) / 1_000_000;
  assert.ok(Math.abs(over25! - expected25) < 1e-12);
});

test("unknown, absent, and prototype-property model ids decline cleanly without guessing", () => {
  for (const id of [
    null,
    "",
    "gemini-9.9-ultra",
    "gemini-2.5-pro-custom",
    "constructor",
    "toString",
    "__proto__",
  ]) {
    assert.equal(geminiTokenPrice(id), null, String(id));
    assert.equal(estimateGeminiApiUsage(usage(id)), null, String(id));
  }
  // Explicit verified preview aliases resolve cleanly.
  assert.deepEqual(geminiTokenPrice("gemini-2.5-pro-preview"), GEMINI_STANDARD_PRICES["gemini-2.5-pro"]);
  assert.deepEqual(geminiTokenPrice("gemini-2.5-flash-preview"), GEMINI_STANDARD_PRICES["gemini-2.5-flash"]);
});

test("normalizeGeminiTokenUsage converts both GenAI API and CLI transcript envelopes cleanly", () => {
  // Google GenAI API usageMetadata convention:
  assert.deepEqual(
    normalizeGeminiTokenUsage({
      promptTokenCount: 12_000,
      cachedContentTokenCount: 4_000,
      candidatesTokenCount: 800,
      thoughtsTokenCount: 250,
    }),
    {
      input: 8_000,
      cacheRead: 4_000,
      cacheWrite: 0,
      output: 1_050,
      reasoningOutput: 250,
    },
  );

  // Gemini CLI transcript tokens convention (`thoughts` and legacy `thought` compatibility):
  assert.deepEqual(
    normalizeGeminiTokenUsage({
      input: 12_000,
      cached: 4_000,
      output: 800,
      thoughts: 250,
    }),
    {
      input: 8_000,
      cacheRead: 4_000,
      cacheWrite: 0,
      output: 1_050,
      reasoningOutput: 250,
    },
  );
  assert.deepEqual(
    normalizeGeminiTokenUsage({
      input: 12_000,
      cached: 4_000,
      output: 800,
      thought: 250,
    }),
    {
      input: 8_000,
      cacheRead: 4_000,
      cacheWrite: 0,
      output: 1_050,
      reasoningOutput: 250,
    },
  );

  // Valid boundary envelopes with omitted optional counters resolve to all zeroes.
  const allZero = {
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    reasoningOutput: 0,
  };
  assert.deepEqual(normalizeGeminiTokenUsage({ input: 0 }), allZero);
  assert.deepEqual(normalizeGeminiTokenUsage({ promptTokenCount: 0 }), allZero);

  // Reject impossible envelopes (cacheRead > fullInput, negative, non-numeric).
  assert.equal(normalizeGeminiTokenUsage({ promptTokenCount: 100, cachedContentTokenCount: 200 }), null);
  assert.equal(normalizeGeminiTokenUsage({ input: -1, output: 10 }), null);
  assert.equal(normalizeGeminiTokenUsage({ input: 100, thoughts: -1 }), null);
  assert.equal(normalizeGeminiTokenUsage({ input: 100, thoughts: null }), null);
  assert.equal(normalizeGeminiTokenUsage({ output: 10 }), null);
});

test("every Gemini model in the agy catalog is priced at its base model's published rate", () => {
  for (const { id } of AGY_MODEL_CATALOG) {
    if (id.startsWith("claude-")) {
      // Claude through Antigravity has no Google API rate: unpriced, never guessed.
      assert.equal(geminiTokenPrice(id), null, id);
      continue;
    }
    const base = id.replace(/-(low|medium|high)$/, "");
    assert.ok(Object.hasOwn(GEMINI_STANDARD_PRICES, base), `missing base price for ${id}`);
    assert.deepEqual(geminiTokenPrice(id), GEMINI_STANDARD_PRICES[base], id);
  }
  // Rates from Google's Standard paid tier, per 1M tokens: input, cached input, output.
  const neon = (1_000_000 * 3 + 500_000 * 0.15 + 100_000 * 15) / 1_000_000;
  const cost = estimateGeminiCostUsd("gemini-4-neon-high", { input: 1_000_000, cacheRead: 500_000, output: 100_000 });
  assert.ok(Math.abs(cost! - neon) < 1e-12);
  // No prompt-size tier: a 900k prompt is billed at the same rate.
  const big = estimateGeminiCostUsd("gemini-4-hydrogen-low", { input: 900_000, cacheRead: 0, output: 0 });
  assert.ok(Math.abs(big! - 900_000 * 1.5 / 1_000_000) < 1e-12);
  // The recorded account also offers xhigh on Neon and Hydrogen, but not Carbon.
  for (const name of ["neon", "hydrogen"]) {
    assert.deepEqual(geminiTokenPrice(`gemini-4-${name}-xhigh`), GEMINI_STANDARD_PRICES[`gemini-4-${name}`]);
  }
  assert.equal(geminiTokenPrice("gemini-4-carbon-xhigh"), null);
});

test("estimateGeminiCostUsd and estimateGeminiApiUsage bill cache writes as prompt input across all tiers", () => {
  // Gemini 4 Hydrogen (XHigh): $1.50 in / $0.075 cached / $7.50 out, flat across 1M context.
  const hydrogen = { input: 50_000, cacheRead: 400_000, cacheWrite: 20_000, output: 10_000 };
  const expectedHydrogen = ((50_000 + 20_000) * 1.5 + 400_000 * 0.075 + 10_000 * 7.5) / 1_000_000;
  assert.ok(Math.abs(estimateGeminiCostUsd("gemini-4-hydrogen-xhigh", hydrogen)! - expectedHydrogen) < 1e-12);
  const apiUsage = estimateGeminiApiUsage(usage("gemini-4-hydrogen-xhigh", hydrogen));
  assert.ok(apiUsage);
  assert.ok(Math.abs(apiUsage.costUsd - expectedHydrogen) < 1e-12);

  // Cache writes also count toward the 200k long-context threshold on Gemini 3 Pro.
  const crosses200k = { input: 100_000, cacheRead: 90_000, cacheWrite: 10_001, output: 5_000 };
  const expectedLong = ((100_000 + 10_001) * 4 + 90_000 * 0.4 + 5_000 * 18) / 1_000_000;
  assert.ok(Math.abs(estimateGeminiCostUsd("gemini-3.1-pro-preview", crosses200k)! - expectedLong) < 1e-12);
});

test("normalizeAgyPromptUsage reconciles disjoint, inclusive-cache, and disjoint-thought wire envelopes", () => {
  // Measured agy 1.5.28 shape: disjoint input/cache, output includes thoughts.
  assert.deepEqual(
    normalizeAgyPromptUsage({
      inputTokens: 1_200, cachedReadTokens: 4_000, cachedWriteTokens: 100,
      outputTokens: 800, thoughtTokens: 30, totalTokens: 6_100,
    }),
    { input: 1_200, cacheRead: 4_000, cacheWrite: 100, output: 800, reasoningOutput: 30 },
  );

  // Disjoint input/cache with thoughtTokens reported outside outputTokens.
  assert.deepEqual(
    normalizeAgyPromptUsage({
      inputTokens: 10_000, cachedReadTokens: 190_000, cachedWriteTokens: 0,
      outputTokens: 1_000, thoughtTokens: 4_000, totalTokens: 205_000,
    }),
    { input: 10_000, cacheRead: 190_000, cacheWrite: 0, output: 5_000, reasoningOutput: 4_000 },
  );

  // Google GenAI-style inclusive inputTokens (includes cached reads/writes): cache is subtracted
  // so cached prompt tokens are never billed at the 20x uncached input rate.
  assert.deepEqual(
    normalizeAgyPromptUsage({
      inputTokens: 200_000, cachedReadTokens: 190_000, cachedWriteTokens: 2_000,
      outputTokens: 1_500, thoughtTokens: 500, totalTokens: 201_500,
    }),
    { input: 8_000, cacheRead: 190_000, cacheWrite: 2_000, output: 1_500, reasoningOutput: 500 },
  );

  // Google GenAI-style inclusive inputTokens AND disjoint thoughtTokens.
  assert.deepEqual(
    normalizeAgyPromptUsage({
      inputTokens: 200_000, cachedReadTokens: 190_000, cachedWriteTokens: 0,
      outputTokens: 1_000, thoughtTokens: 4_000, totalTokens: 205_000,
    }),
    { input: 10_000, cacheRead: 190_000, cacheWrite: 0, output: 5_000, reasoningOutput: 4_000 },
  );

  // Cache equal to thoughts makes the disjoint sum match an inclusive payload; thoughts above output
  // cannot sit inside output, so it is still reconciled as inclusive input with thoughts outside output.
  assert.deepEqual(
    normalizeAgyPromptUsage({
      inputTokens: 100, cachedReadTokens: 40, cachedWriteTokens: 0,
      outputTokens: 10, thoughtTokens: 40, totalTokens: 150,
    }),
    { input: 60, cacheRead: 40, cacheWrite: 0, output: 50, reasoningOutput: 40 },
  );

  // Absent totalTokens preserves disjoint input and clamps reasoningOutput <= output.
  assert.deepEqual(
    normalizeAgyPromptUsage({ inputTokens: 100, outputTokens: 20, thoughtTokens: 50 }),
    { input: 100, cacheRead: 0, cacheWrite: 0, output: 20, reasoningOutput: 20 },
  );

  // Empty, non-object, or zero-token envelopes return null.
  assert.equal(normalizeAgyPromptUsage(null), null);
  assert.equal(normalizeAgyPromptUsage({ inputTokens: 0, outputTokens: 0 }), null);
});
