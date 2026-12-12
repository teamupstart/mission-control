import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveEvaluatorExecution, type ComparativeExecutionDeps } from "../src/server/ensembles/reviews/execution.ts";
import type { EnsembleEvaluatorGuidance } from "../src/shared/ensemble.ts";
import { EnsembleEvaluatorGuidanceSchema } from "../src/shared/protocol.ts";
import { EVERY_LLM_RUNNER } from "../src/shared/llm.ts";

const deps: ComparativeExecutionDeps = {
  appRunner: { id: "claude", source: "default", unknown: null },
  personaEnvModel: null,
  jobRunner: { id: "codex", source: "config", unknown: null },
  jobModel: () => "gpt-6-luna",
  jobEffort: "high",
  available: EVERY_LLM_RUNNER,
};
const pins = { runner: null, model: null };
const builtin = { kind: "builtin", rubricId: "comparison" } satisfies EnsembleEvaluatorGuidance;
const persona = {
  kind: "persona",
  personaId: "judge",
  revision: 2,
  name: "Judge",
  guidanceMarkdown: "Check the evidence.",
  runner: "codex",
  model: "gpt-6-sol",
  effort: "low",
} satisfies EnsembleEvaluatorGuidance;

test("ensemble effort uses the background job unless the pinned Persona supplied an effort", () => {
  assert.deepEqual(resolveEvaluatorExecution(builtin, pins, deps), {
    runnerId: "codex", modelId: "gpt-6-luna", unknownRunner: null, effort: "high",
  });
  assert.deepEqual(resolveEvaluatorExecution(EnsembleEvaluatorGuidanceSchema.parse(persona), pins, deps), {
    runnerId: "codex", modelId: "gpt-6-sol", unknownRunner: null, effort: "low",
  });
  assert.equal(resolveEvaluatorExecution({ ...persona, effort: "max", model: "gpt-5.6-test" }, pins, deps).effort, undefined);
});

test("a Claude runner-only Persona pin keeps the ensemble balanced model", () => {
  const execution = resolveEvaluatorExecution({ ...persona, runner: "claude", model: null }, pins, deps);
  assert.equal(execution.modelId, "claude-sonnet-5");
});

test("a Codex runner-only ensemble judge inherits the live Sol and keeps explicit models", () => {
  const inherited = { ...persona, model: null };
  const live = { ...deps, codexModels: ["gpt-6.1-sol", "gpt-6.10-sol"] };
  assert.equal(resolveEvaluatorExecution(inherited, pins, live).modelId, "gpt-6.10-sol");
  assert.equal(resolveEvaluatorExecution(inherited, pins, deps).modelId, "gpt-6.2-sol");
  assert.equal(resolveEvaluatorExecution(persona, pins, live).modelId, "gpt-6-sol");
  assert.equal(resolveEvaluatorExecution(builtin, pins, live).modelId, "gpt-6-luna");
});
