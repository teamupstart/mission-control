import assert from "node:assert/strict";
import test from "node:test";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { FACTORY_DROID_PREVIEW_FLAG_ID, GEMINI_INTEGRATION_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { harnessAvailable, plainInteractiveDispatch, resolveSessionRuntime } from "../src/shared/harness-capabilities.ts";
import { HarnessesConfigPatchSchema, HarnessModelChoiceSchema } from "../src/shared/protocol.ts";
import { THINKING_LEVELS } from "../src/shared/types.ts";
import { setAppConfig } from "../src/server/db.ts";
import { factoryDispatchReleaseVerified } from "../src/server/harness/factory-release.ts";
import { resolveDispatchRuntime } from "../src/server/harnesses.ts";

test("a release decision never substitutes for the independent preview flag or interactive surface", () => {
  const geminiOnly = (id: string) => id === GEMINI_INTEGRATION_FLAG_ID;
  const factoryOnly = (id: string) => id === FACTORY_DROID_PREVIEW_FLAG_ID;
  assert.equal(harnessAvailable("gemini", geminiOnly), true);
  assert.equal(harnessAvailable("factory", geminiOnly, true), false);
  assert.equal(harnessAvailable("factory", true, true), false, "legacy Gemini callers cannot enable Factory");
  assert.equal(harnessAvailable("factory", factoryOnly), false, "not a generic harness choice");
  assert.equal(harnessAvailable("factory", factoryOnly, factoryDispatchReleaseVerified()), false, "not released");
  assert.equal(harnessAvailable("factory", factoryOnly, true), true, "both gates plus a supported surface");
  assert.equal(plainInteractiveDispatch({ kind: "chat", repoRoot: "/repo", extraCount: 0, requiresLaunchOptions: false }), false);
});

test("account catalog effort lists are bounded by the reasoning vocabulary", () => {
  const choice = { id: "custom:fixture", label: "Custom fixture", hint: null, provider: null,
    contextWindow: null, reasoning: true, inputModes: ["text"], launchEfforts: [...THINKING_LEVELS] };
  assert.equal(HarnessModelChoiceSchema.safeParse(choice).success, true);
  assert.equal(HarnessModelChoiceSchema.safeParse({ ...choice, launchEfforts: [...choice.launchEfforts, "high"] }).success, false);
});

test("Factory cannot be pinned through settings intended for reusable model and effort defaults", () => {
  assert.equal(HarnessesConfigPatchSchema.safeParse({ defaultModel: { factory: "custom:fixture" } }).success, false);
  assert.equal(HarnessesConfigPatchSchema.safeParse({ defaultEffort: { factory: "high" } }).success, false);
  assert.equal(HarnessesConfigPatchSchema.safeParse({ defaultModel: { gemini: "gemini-4-neon-low" } }).success, true);
});

test("missing Factory runtime uses the SDK; an explicit persisted terminal runtime is refused only for Factory", () => {
  assert.equal(resolveSessionRuntime("factory", undefined).runtime, "sdk");
  assert.equal(resolveDispatchRuntime("factory"), "sdk");
  setAppConfig(APP_CONFIG_ENTRIES.harnesses, { sessionRuntime: { factory: "terminal", gemini: "terminal", pi: "terminal" } });
  assert.throws(() => resolveDispatchRuntime("factory"), /only supports the Agent SDK/);
  assert.equal(resolveDispatchRuntime("gemini"), "sdk");
  assert.equal(resolveDispatchRuntime("pi"), "terminal");
});
