import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MODEL_WORD, LAUNCHER_AGENTS, defaultModelLabel, launcherModels, resolveNamedAgent, resolveNamedModel } from "../src/shared/launcher-choices.ts";

const AGENTS = [
  { value: "claude" as const, label: "Claude Code", defaultModel: "Opus 5.5" },
  { value: "codex" as const, label: "Codex", defaultModel: null },
];

test("the chip offers Claude Code and Codex, and each agent's shipped catalog", () => {
  assert.deepEqual([...LAUNCHER_AGENTS], ["claude", "codex"]);
  assert.equal(launcherModels("claude")[0]?.value, "claude-fable-5-1");
  assert.equal(launcherModels("codex").every((model) => !model.value.startsWith("claude")), true);
});

test("the Default choice names the model the agent runs, or stays plain when the harness decides", () => {
  assert.equal(defaultModelLabel("Opus 5.5"), "Default (Opus 5.5)");
  assert.equal(defaultModelLabel(null), DEFAULT_MODEL_WORD);
});

test("an agent is found by id or label, case aside, among those that can run", () => {
  assert.deepEqual(resolveNamedAgent("CODEX", AGENTS), AGENTS[1]);
  assert.deepEqual(resolveNamedAgent("claude code", AGENTS), AGENTS[0]);
  const refused = resolveNamedAgent("pi", AGENTS);
  assert.ok("refusal" in refused && refused.refusal.includes("Claude Code, Codex"));
  assert.ok("refusal" in resolveNamedAgent("claude", []), "with none able to run, none is valid");
});

test("a model is found by id or label for its own agent only, and Default is no model", () => {
  assert.deepEqual(resolveNamedModel("Opus 5.5", "claude"), { model: "claude-opus-5-5" });
  assert.deepEqual(resolveNamedModel("gpt-6.2-sol", "codex"), { model: "gpt-6.2-sol" });
  assert.deepEqual(resolveNamedModel("default", "codex"), { model: null });
  const other = resolveNamedModel("gpt-6.2-sol", "claude");
  assert.ok("refusal" in other && other.refusal.includes("is not a Claude Code model") && other.refusal.includes("Opus 5.5"));
  const unknown = resolveNamedModel("nope", "codex");
  assert.ok("refusal" in unknown && unknown.refusal.includes("is not a model Codex offers"));
});
