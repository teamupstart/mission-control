import { test } from "node:test";
import { residentModelSpendAvailable } from "../src/shared/resident-spend.ts";
import { launchEffortLevels } from "../src/shared/harness-capabilities.ts";
import assert from "node:assert/strict";
import {
  defaultWindowForModel,
  effectiveContextWindow,
  guardProviderModel,
  isLongContext,
  MODEL_CATALOG,
  modelLabel,
  parseContextWindowSize,
  providerModelDefault,
} from "../src/shared/model.ts";

test("Claude catalog leads with current Fable and Opus while preserving older choices", () => {
  assert.deepEqual(MODEL_CATALOG.claude.slice(0, 2).map(({ id }) => id), [
    "claude-fable-5-1", "claude-opus-5-5",
  ]);
  const opus5 = MODEL_CATALOG.claude.findIndex((choice) => choice.id === "claude-opus-5");
  const opus48 = MODEL_CATALOG.claude.findIndex((choice) => choice.id === "claude-opus-4-8");

  assert.ok(opus5 >= 0);
  assert.equal(MODEL_CATALOG.claude[opus5]?.label, "Opus 5");
  assert.ok(MODEL_CATALOG.claude.some((choice) => choice.id === "claude-fable-5"));
  assert.equal(opus48, opus5 + 1);
  assert.equal(MODEL_CATALOG.claude[opus48]?.hint, "previous-generation Opus");
});

test("Sonnet 5.5 is selectable with Claude effort levels, long context and reported spend", () => {
  const id = "claude-sonnet-5-5";
  assert.equal(MODEL_CATALOG.claude.find(choice => choice.id === id)?.label, "Sonnet 5.5");
  assert.equal(modelLabel(id), "Sonnet 5.5");
  assert.deepEqual(parseContextWindowSize(id), { size: 1_000_000, longContext: true });
  assert.deepEqual(launchEffortLevels("claude", id), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(residentModelSpendAvailable("claude", id), true);
});

test("Claude deep calls default to Opus 5.5 while cheaper tiers stay unchanged", () => {
  assert.equal(providerModelDefault("claude", "deep"), "claude-opus-5-5");
  assert.equal(providerModelDefault("claude", "balanced"), "claude-sonnet-5");
  assert.equal(providerModelDefault("claude", "cheap"), "claude-haiku-4-5");
});

test("Codex defaults use the current model family at each workload tier", () => {
  assert.deepEqual(MODEL_CATALOG.codex.slice(0, 2).map(({ id }) => id), [
    "gpt-6.2-astra", "gpt-6.2-sol",
  ]);
  // Retired for ChatGPT-account Codex, but still listed so a stored id stays selectable.
  assert.ok(MODEL_CATALOG.codex.some(({ id }) => id === "gpt-6-sol"));
  assert.deepEqual(MODEL_CATALOG.pi.map(({ id }) => id), [
    "openai/gpt-6-astra", "openai/gpt-6-sol", "openai/gpt-6-luna",
  ]);
  assert.equal(providerModelDefault("codex", "deep"), "gpt-6.2-sol");
  assert.equal(providerModelDefault("codex", "balanced"), "gpt-6.2-sol");
  assert.equal(providerModelDefault("codex", "cheap"), "gpt-6-luna");
});

test("Codex deep and balanced defaults order visible Sol versions numerically", () => {
  const live = ["gpt-6.10-sol", "gpt-6.2-sol", "gpt-6-sol", "gpt-6.1-sol", "gpt-7-astra", "gpt-8-sol-preview"];
  for (const tier of ["deep", "balanced"] as const) {
    assert.equal(providerModelDefault("codex", tier, live), "gpt-6.10-sol");
    assert.equal(providerModelDefault("codex", tier, ["gpt-6.10-sol", "gpt-7-sol"]), "gpt-7-sol");
    assert.equal(providerModelDefault("codex", tier, ["gpt-6-sol", "gpt-6.1-sol"]), "gpt-6.1-sol");
    assert.equal(providerModelDefault("codex", tier, ["gpt-6.2-sol", "gpt-6.2.1-sol"]), "gpt-6.2.1-sol");
    for (const unavailable of [undefined, [], ["gpt-7-astra"]]) {
      assert.equal(providerModelDefault("codex", tier, unavailable), "gpt-6.2-sol");
    }
  }
  assert.equal(providerModelDefault("codex", "cheap", live), "gpt-6-luna");
  assert.deepEqual(guardProviderModel("codex", "gpt-5.6-sol", "deep", live), {
    id: "gpt-5.6-sol", unsupported: null,
  });
  assert.deepEqual(guardProviderModel("codex", "claude-sonnet-5", "deep", live), {
    id: "gpt-6.10-sol", unsupported: "claude-sonnet-5",
  });
});

test("modelLabel maps Claude ids to friendly names", () => {
  assert.equal(modelLabel("claude-fable-5-1"), "Fable 5.1");
  assert.equal(modelLabel("claude-opus-5-5"), "Opus 5.5");
  assert.equal(modelLabel("claude-opus-5"), "Opus 5");
  assert.equal(modelLabel("claude-opus-4-8"), "Opus 4.8");
  assert.equal(modelLabel("claude-opus-4-8[1m]"), "Opus 4.8"); // 1M marker stripped
  assert.equal(modelLabel("claude-sonnet-5"), "Sonnet 5");
  assert.equal(modelLabel("claude-haiku-4-5-20251001"), "Haiku 4.5"); // dated build dropped
  assert.equal(modelLabel("claude-fable-5"), "Fable 5");
});

test("modelLabel maps GPT / o-series ids", () => {
  assert.equal(modelLabel("gpt-5-codex"), "GPT-5 Codex");
  assert.equal(modelLabel("gpt-5"), "GPT-5");
  assert.equal(modelLabel("gpt-4o"), "GPT-4o");
  assert.equal(modelLabel("o3"), "o3");
});

test("modelLabel prettifies unknowns and drops empties", () => {
  assert.equal(modelLabel("some-new-model"), "Some New Model");
  assert.equal(modelLabel(null), null);
  assert.equal(modelLabel(""), null);
  assert.equal(modelLabel(undefined), null);
});

test("parseContextWindowSize infers 1M from a delimited marker, else the model default", () => {
  assert.deepEqual(parseContextWindowSize("claude-opus-4-8[1m]"), { size: 1_000_000, longContext: true });
  assert.deepEqual(parseContextWindowSize("model (1M)"), { size: 1_000_000, longContext: true });
  // An explicit smaller marker wins over the family default.
  assert.deepEqual(parseContextWindowSize("model (200k)"), { size: 200_000, longContext: false });
  // Marker-less long-context families use their published default windows.
  assert.deepEqual(parseContextWindowSize("claude-fable-5"), { size: 1_000_000, longContext: true });
  assert.deepEqual(parseContextWindowSize("claude-opus-4-8"), { size: 1_000_000, longContext: true });
  assert.deepEqual(parseContextWindowSize("claude-sonnet-5"), { size: 1_000_000, longContext: true });
  // Standard-window families and unknown/absent ids stay at 200k.
  assert.deepEqual(parseContextWindowSize("claude-haiku-4-5"), { size: 200_000, longContext: false });
  assert.deepEqual(parseContextWindowSize("claude-opus-3"), { size: 200_000, longContext: false });
  assert.deepEqual(parseContextWindowSize(null), { size: 200_000, longContext: false });
});

test("isLongContext keys off the 1M threshold", () => {
  assert.equal(isLongContext(1_000_000), true);
  assert.equal(isLongContext(258_400), false);
  assert.equal(isLongContext(200_000), false);
  assert.equal(isLongContext(null), false);
});

test("defaultWindowForModel maps long-context Claude families to 1M, else 200k", () => {
  assert.equal(defaultWindowForModel("claude-fable-5-1"), 1_000_000);
  assert.equal(defaultWindowForModel("claude-opus-5-5"), 1_000_000);
  assert.equal(defaultWindowForModel("claude-fable-5"), 1_000_000);
  assert.equal(defaultWindowForModel("claude-opus-5"), 1_000_000);
  assert.equal(defaultWindowForModel("claude-opus-4-8"), 1_000_000);
  assert.equal(defaultWindowForModel("claude-opus-4-6"), 1_000_000);
  assert.equal(defaultWindowForModel("claude-sonnet-4-6"), 1_000_000);
  assert.equal(defaultWindowForModel("claude-sonnet-5"), 1_000_000);
  assert.equal(defaultWindowForModel("claude-opus-4-8-20251101"), 1_000_000); // dated build
  assert.equal(defaultWindowForModel("claude-opus-4-5"), 200_000);
  assert.equal(defaultWindowForModel("claude-sonnet-4-5"), 200_000);
  assert.equal(defaultWindowForModel("claude-haiku-4-5"), 200_000);
  assert.equal(defaultWindowForModel("claude-opus-3"), 200_000); // pre-4 = 200k
  assert.equal(defaultWindowForModel("gpt-5-codex"), 200_000);
  assert.equal(defaultWindowForModel(null), 200_000);
});

test("effectiveContextWindow floors the window up to the tier the observed tokens prove", () => {
  // Under the id-inferred size: unchanged.
  assert.equal(effectiveContextWindow(200_000, 120_000), 200_000);
  assert.equal(effectiveContextWindow(200_000, 200_000), 200_000);
  // Over 200k with a marker-less id: must be the 1M tier (the reported bug).
  assert.equal(effectiveContextWindow(200_000, 200_001), 1_000_000);
  assert.equal(effectiveContextWindow(200_000, 490_606), 1_000_000);
  // Already 1M from the id: observed tokens never shrink it.
  assert.equal(effectiveContextWindow(1_000_000, 300_000), 1_000_000);
  // No/absent token signal: unchanged.
  assert.equal(effectiveContextWindow(200_000, null), 200_000);
  assert.equal(effectiveContextWindow(200_000, undefined), 200_000);
  // Beyond every known tier: fall back to the raw count so % pegs at 100, not more.
  assert.equal(effectiveContextWindow(200_000, 1_200_000), 1_200_000);
});

test("a Gemini Resident can hold a spend cap on a priced agy model and not on an unpriced one", () => {
  // agy's per-turn ledger rows are valued at Google's published rate when the model has one.
  for (const model of ["gemini-4-neon-high", "gemini-4-carbon-medium", "gemini-4-hydrogen-low", "gemini-2.5-pro"]) {
    assert.equal(residentModelSpendAvailable("gemini", model), true, model);
  }
  // Claude through agy and unknown ids have no Google rate, so a cap could never be measured.
  for (const model of [null, "claude-opus-5-5-high", "claude-sonnet-5-5-medium", "gemini-9-unknown"]) {
    assert.equal(residentModelSpendAvailable("gemini", model), false, String(model));
  }
});
