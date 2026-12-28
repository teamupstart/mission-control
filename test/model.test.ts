import { test } from "node:test";
import { residentModelSpendAvailable } from "../src/shared/resident-spend.ts";
import { capabilitiesFor, launchEffortLevels } from "../src/shared/harness-capabilities.ts";
import assert from "node:assert/strict";
import {
  CLAUDE_MODEL_FAMILIES,
  defaultWindowForModel,
  effectiveContextWindow,
  guardProviderModel,
  isLongContext,
  MODEL_CATALOG,
  modelBelongsToAnotherHarness,
  modelLabel,
  newestClaudeFamilyModel,
  parseContextWindowSize,
  providerModelDefault,
  providerOwningModel,
  voiceRoutingModelDefault,
} from "../src/shared/model.ts";

test("Claude catalog leads with current Fable and Opus while preserving older choices", () => {
  assert.deepEqual(MODEL_CATALOG.claude.slice(0, 2).map(({ id }) => id), [
    "claude-fable-5-1", "claude-opus-5-6",
  ]);
  const opus5 = MODEL_CATALOG.claude.findIndex((choice) => choice.id === "claude-opus-5");
  const opus48 = MODEL_CATALOG.claude.findIndex((choice) => choice.id === "claude-opus-4-8");

  assert.ok(opus5 >= 0);
  assert.equal(MODEL_CATALOG.claude[opus5]?.label, "Opus 5");
  assert.ok(MODEL_CATALOG.claude.some((choice) => choice.id === "claude-fable-5"));
  assert.equal(opus48, opus5 + 1);
  assert.equal(MODEL_CATALOG.claude[opus48]?.hint, "previous-generation Opus");
});

for (const [id, label] of [
  ["claude-sonnet-5-5", "Sonnet 5.5"],
  ["claude-opus-5-6", "Opus 5.6"],
  ["claude-sonnet-5-6", "Sonnet 5.6"],
  ["claude-haiku-5-5", "Haiku 5.5"],
] as const) {
  test(`${label} is selectable with Claude effort levels, long context and reported spend`, () => {
    assert.equal(MODEL_CATALOG.claude.find(choice => choice.id === id)?.label, label);
    assert.equal(modelLabel(id), label);
    assert.deepEqual(parseContextWindowSize(id), { size: 1_000_000, longContext: true });
    assert.deepEqual(launchEffortLevels("claude", id), ["low", "medium", "high", "xhigh", "max"]);
    assert.equal(residentModelSpendAvailable("claude", id), true);
  });
}

test("Claude 5.6 advisor compatibility follows the model families", () => {
  const advisor = capabilitiesFor("claude").advisor!;
  assert.equal(advisor.weakerThan("opus", "claude-sonnet-5-6"), false);
  assert.equal(advisor.weakerThan("sonnet", "claude-opus-5-6"), true);
});

test("Claude deep calls default to Opus 5.5 and cheap calls default to latest Haiku", () => {
  assert.equal(providerModelDefault("claude", "deep"), "claude-opus-5-5");
  assert.equal(providerModelDefault("claude", "balanced"), "claude-sonnet-5");
  assert.equal(providerModelDefault("claude", "cheap"), "claude-haiku-5-5");
  assert.equal(
    providerModelDefault("claude", "cheap", { claude: ["claude-haiku-4-5-20251001", "claude-haiku-5-5-20261101", "claude-haiku-5-5"] }),
    "claude-haiku-5-5",
  );
  assert.equal(
    providerModelDefault("claude", "cheap", { claude: ["claude-haiku-5-5", "claude-haiku-5-6", "claude-haiku-6-0-preview"] }),
    "claude-haiku-5-6",
  );
  const haiku55 = MODEL_CATALOG.claude.findIndex((choice) => choice.id === "claude-haiku-5-5");
  const haiku45 = MODEL_CATALOG.claude.findIndex((choice) => choice.id === "claude-haiku-4-5");
  assert.ok(haiku55 >= 0 && haiku45 === haiku55 + 1);
  assert.equal(MODEL_CATALOG.claude[haiku45]?.hint, "previous-generation Haiku");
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
  assert.equal(providerModelDefault("codex", "cheap", ["gpt-6-luna", "gpt-6.2-luna", "gpt-6.1-luna"]), "gpt-6.2-luna");
  assert.equal(providerModelDefault("codex", "cheap", { codex: ["gpt-6-luna", "gpt-6.10-luna", "gpt-6.2-luna"] }), "gpt-6.10-luna");
  assert.deepEqual(guardProviderModel("codex", "gpt-5.6-sol", "deep", live), {
    id: "gpt-5.6-sol", unsupported: null,
  });
  assert.deepEqual(guardProviderModel("codex", "claude-sonnet-5", "deep", live), {
    id: "gpt-6.10-sol", unsupported: "claude-sonnet-5",
  });
});

test("voiceRoutingModelDefault picks latest Haiku, Luna, or Hydrogen per provider", () => {
  assert.equal(voiceRoutingModelDefault("claude"), "claude-haiku-5-5");
  assert.equal(voiceRoutingModelDefault("codex"), "gpt-6-luna");
  assert.equal(voiceRoutingModelDefault("gemini"), "gemini-4-hydrogen");
  assert.equal(
    voiceRoutingModelDefault("claude", { claude: ["claude-haiku-5-5", "claude-haiku-5-6"] }),
    "claude-haiku-5-6",
  );
  assert.equal(
    voiceRoutingModelDefault("codex", { codex: ["gpt-6-luna", "gpt-6.2-luna", "gpt-6.2-sol"] }),
    "gpt-6.2-luna",
  );
  assert.equal(
    voiceRoutingModelDefault("gemini", { gemini: ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4.5-hydrogen"] }),
    "gemini-4.5-hydrogen",
  );
  assert.equal(providerOwningModel("gemini-4-hydrogen"), "gemini");
  assert.deepEqual(guardProviderModel("claude", "gemini-4-hydrogen"), {
    id: "claude-haiku-5-5",
    unsupported: "gemini-4-hydrogen",
  });
  // Discovered IDs owned by another provider are rejected rather than leaking across providers,
  // while same-provider discovered IDs and unknown custom IDs stay untouched.
  const discovered = {
    claude: ["claude-haiku-5-6"],
    codex: ["gpt-6.2-luna"],
    gemini: ["gemini-4.5-hydrogen", "claude-opus-5-5"],
  };
  assert.deepEqual(guardProviderModel("codex", "claude-haiku-5-6", "cheap", discovered), {
    id: "gpt-6.2-luna",
    unsupported: "claude-haiku-5-6",
  });
  assert.deepEqual(guardProviderModel("claude", "claude-haiku-5-6", "cheap", discovered), {
    id: "claude-haiku-5-6",
    unsupported: null,
  });
  assert.deepEqual(guardProviderModel("codex", "gemini-4.5-hydrogen", "cheap", discovered), {
    id: "gpt-6.2-luna",
    unsupported: "gemini-4.5-hydrogen",
  });
  assert.deepEqual(guardProviderModel("gemini", "claude-opus-5-5", "deep", discovered), {
    id: "gemini-2.5-pro",
    unsupported: "claude-opus-5-5",
  });
  assert.deepEqual(guardProviderModel("codex", "custom-model-id", "cheap", discovered), {
    id: "custom-model-id",
    unsupported: null,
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

test("explicit context markers win over every family default in either direction", () => {
  for (const model of ["gpt-6.1-terra", "openai/gpt-7-sol", "gpt-8-astra", "claude-haiku-4-5", "gemini-5-pro", "unknown"]) {
    assert.deepEqual(parseContextWindowSize(model + "[200k]"), { size: 200_000, longContext: false }, model);
    assert.deepEqual(parseContextWindowSize(model + " (2M)"), { size: 2_000_000, longContext: true }, model);
  }
  assert.deepEqual(parseContextWindowSize("claude-opus-4-8[1m]"), { size: 1_000_000, longContext: true });
  assert.equal(defaultWindowForModel("claude-opus-5[200k]"), 200_000, "SDK compaction reads the size directly");
});

test("isLongContext keys off the 1M threshold", () => {
  assert.equal(isLongContext(1_000_000), true);
  assert.equal(isLongContext(258_400), false);
  assert.equal(isLongContext(200_000), false);
  assert.equal(isLongContext(null), false);
});

test("Terra, Sol and Astra default to 1M for bare GPT aliases, versioned IDs and provider prefixes", () => {
  for (const family of ["terra", "sol", "astra"]) {
    for (const version of [null, "5.6", "6", "6.1", "7.12.3", "10"]) {
      const id = version === null ? `gpt-${family}` : `gpt-${version}-${family}`;
      assert.deepEqual(parseContextWindowSize(id), { size: 1_000_000, longContext: true }, id);
      assert.equal(defaultWindowForModel(`openai/${id}-20270101`), 1_000_000, id);
    }
  }
  assert.equal(defaultWindowForModel("GPT-8-Sol-preview"), 1_000_000);
});

test("all Claude families default to 1M, including older and unlisted models", () => {
  for (const id of [
    ...MODEL_CATALOG.claude.map(choice => choice.id),
    "opus", "sonnet", "haiku", "fable",
    "claude-opus-3", "claude-opus-4-5", "claude-sonnet-4-5", "claude-3-5-haiku-20241022",
    "anthropic/claude-future-9", "amazon-bedrock/anthropic.claude-sonnet-4-5-20250929-v1:0",
  ]) {
    assert.deepEqual(parseContextWindowSize(id), { size: 1_000_000, longContext: true }, id);
  }
});

test("Gemini 2.5 patch versions retain the family window without matching 2.50", () => {
  assert.deepEqual(parseContextWindowSize("gemini-2.5.1-pro"), { size: 1_048_576, longContext: true });
  assert.deepEqual(parseContextWindowSize("google/gemini-2.5.1-pro[200k]"), { size: 200_000, longContext: false });
  assert.deepEqual(parseContextWindowSize("gemini-2.50-pro"), { size: 200_000, longContext: false });
});

test("Gemini 4 and later share the 1,048,576-token default with known Gemini 2.5 and 3 models", () => {
  for (const id of ["gemini-2.5-pro", "gemini-3.1-pro-preview", "gemini-4-neon-high", "gemini-5", "google/gemini-10.2.1-flash"]) {
    assert.deepEqual(parseContextWindowSize(id), { size: 1_048_576, longContext: true }, id);
  }
});

test("absent, unknown and unrelated ids keep the conservative 200k fallback", () => {
  for (const id of [
    null, undefined, "", "custom", "not-claude-5", "gemini-2.0-flash", "gemini-latest",
    "gpt-5-codex", "gpt-6-luna", "openai/gpt-7.2", "gpt-8-mini-sol", "gpt-8-solar",
    "gpt-8-astral", "gpt-8-terraform", "other-7-terra",
  ]) {
    assert.deepEqual(parseContextWindowSize(id), { size: 200_000, longContext: false }, String(id));
  }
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

test("Claude family aliases label as latest, belong only to Claude, and support future versions for spend caps", () => {
  assert.deepEqual(
    CLAUDE_MODEL_FAMILIES.map((family) => [family, modelLabel(family)]),
    [
      ["fable", "Fable (latest)"],
      ["opus", "Opus (latest)"],
      ["sonnet", "Sonnet (latest)"],
      ["haiku", "Haiku (latest)"],
    ],
  );
  for (const family of CLAUDE_MODEL_FAMILIES) {
    assert.equal(modelBelongsToAnotherHarness("claude", family), false, family);
    assert.equal(modelBelongsToAnotherHarness("codex", family), true, family);
    assert.equal(modelBelongsToAnotherHarness("gemini", family), true, family);
    assert.equal(providerOwningModel(family), "claude", family);
    assert.equal(guardProviderModel("codex", family, "balanced").unsupported, family);
    assert.equal(residentModelSpendAvailable("claude", family), true, family);
  }
  assert.equal(newestClaudeFamilyModel(["claude-sonnet-5-5", "claude-sonnet-5-6", "claude-sonnet-5-7"], "sonnet"), "claude-sonnet-5-7");
  assert.equal(newestClaudeFamilyModel(["claude-opus-5-6", "claude-opus-6-0"], "opus"), "claude-opus-6-0");
  assert.equal(newestClaudeFamilyModel(["claude-fable-5-1", "claude-fable-5-2"], "fable"), "claude-fable-5-2");
  for (const newer of ["claude-sonnet-5-7", "claude-opus-5-7", "claude-haiku-5-6", "claude-fable-5-2"]) {
    assert.equal(residentModelSpendAvailable("claude", newer), true, newer);
  }
  assert.equal(residentModelSpendAvailable("claude", "unknown-new-model"), false);
});
