import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { GEMINI_INTEGRATION_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { tempDir } from "./temp-root.mjs";

// What is at stake: a preview provider has to be choosable when its flag is on and has to
// stop running work the moment the flag goes off - WITHOUT losing the operator's choice. The
// stored config is the operator's; the flag decides only what runs. So every assertion here
// is a pair: what resolves, and what is still stored.
//
// Real db and the real flag store, so the ladders are exercised as the daemon runs them.

const home = tempDir("mission-gemini-llm-cfg-");
process.env.HARNESS_HOME = join(home, "state");

const { openDb, getAppConfig, setAppConfig } = await import("../src/server/db.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const {
  geminiTransportChoice,
  getLlmConfig,
  liveLlmRunnerAvailable,
  llmJobModel,
  llmJobRunner,
  llmRunnerChoice,
  setLlmConfig,
} = await import("../src/server/llm/config.ts");
const { llmStatus } = await import("../src/server/llm/status.ts");
const { foremanGroupRunnerResolved, foremanRoleRunner, setForemanConfig } = await import("../src/server/foreman/config.ts");
const { inspectorRunner, setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { resolvePersonaExecution, resolveWorkflowNodeExecution } = await import("../src/server/workflows/personas.ts");
const { resolveEvaluatorExecution } = await import("../src/server/ensembles/reviews/execution.ts");
const { availableRunnersFromStatus } = await import("../src/server/foreman/client.ts");
const {
  DEFAULT_GEMINI_TRANSPORT,
  GEMINI_TRANSPORT_ENV_VAR,
  GEMINI_TRANSPORTS,
  EVERY_LLM_RUNNER,
  honourStoredLlmRunner,
  LLM_RUNNER_IDS,
  llmRunnerHonoured,
  pickableLlmProviders,
  pickableLlmRunners,
  visibleLlmRunners,
} = await import("../src/shared/llm.ts");
const { resolveForemanRunner } = await import("../src/shared/foreman-models.ts");
const { LlmConfigPatchSchema, LlmConfigSchema } = await import("../src/shared/protocol.ts");
const { guardProviderModel, MODEL_CATALOG, providerModelDefault, providerOwningModel } = await import("../src/shared/model.ts");
const { voiceRoutingWithoutProvider, VOICE_ROUTING_JOB_RUNGS } = await import("../src/shared/voice-decide.ts");
const { isRepositoryReviewProvider } = await import("../src/shared/repository-access.ts");

function setGemini(enabled: boolean): void {
  applyFeatureFlagIntent({ kind: "flag", id: GEMINI_INTEGRATION_FLAG_ID, enabled });
}

beforeEach(() => {
  openDb().exec(`DELETE FROM app_config WHERE key != '${APP_CONFIG_ENTRIES.featureFlags}'`);
  delete process.env.MISSION_LLM_RUNNER;
  delete process.env.MISSION_GEMINI_TRANSPORT;
  setGemini(false);
});

test("Gemini is appended to the runner ids and ships headless by default", () => {
  assert.deepEqual([...LLM_RUNNER_IDS], ["claude", "codex", "gemini"], "append-only: never reordered");
  assert.deepEqual([...GEMINI_TRANSPORTS], ["headless", "sdk"]);
  assert.equal(DEFAULT_GEMINI_TRANSPORT, "headless");
  assert.equal(GEMINI_TRANSPORT_ENV_VAR, "MISSION_GEMINI_TRANSPORT");
});

test("Gemini transport resolves config, then env, then the headless default", () => {
  assert.equal(geminiTransportChoice(), "headless");
  process.env.MISSION_GEMINI_TRANSPORT = "sdk";
  assert.equal(geminiTransportChoice(), "sdk", "the environment fallback was ignored");
  setLlmConfig({ geminiTransport: "headless" });
  assert.equal(geminiTransportChoice(), "headless", "the stored choice must beat the environment");
  setLlmConfig({ geminiTransport: "" });
  assert.equal(geminiTransportChoice(), "sdk", "clearing the stored choice falls back to the environment");
  process.env.MISSION_GEMINI_TRANSPORT = "future-wire";
  assert.equal(geminiTransportChoice(), "headless");
});

test("an unreadable stored Gemini transport degrades, and a patch refuses one", () => {
  setAppConfig(APP_CONFIG_ENTRIES.llm, { geminiTransport: "future-wire" } as never);
  assert.doesNotThrow(() => getLlmConfig());
  assert.equal(getLlmConfig().geminiTransport, "");
  assert.equal(geminiTransportChoice(), DEFAULT_GEMINI_TRANSPORT);
  assert.equal(LlmConfigPatchSchema.safeParse({ geminiTransport: "future-wire" }).success, false);
  assert.equal(LlmConfigPatchSchema.safeParse({ geminiTransport: "sdk" }).success, true);
  assert.equal(LlmConfigPatchSchema.safeParse({ runner: "gemini", runners: { goal: "gemini" } }).success, true);
  // A blob written by a build that predates the field still parses, and gains the default.
  assert.equal(LlmConfigSchema.parse({ runner: "codex" }).geminiTransport, "");
});

test("a stored app-wide Gemini choice runs only while the flag is on, and is never erased", () => {
  setLlmConfig({ runner: "gemini" });
  assert.deepEqual(llmRunnerChoice(), { id: "claude", source: "default", unknown: "gemini" },
    "flag off: the default runs, and the dropped choice is reported");
  assert.equal(getLlmConfig().runner, "gemini", "flag off must not rewrite the stored preference");

  setGemini(true);
  assert.deepEqual(llmRunnerChoice(), { id: "gemini", source: "config", unknown: null });

  setGemini(false);
  assert.equal(llmRunnerChoice().id, "claude");
  assert.equal((getAppConfig(APP_CONFIG_ENTRIES.llm) as { runner?: string }).runner, "gemini");
});

test("MISSION_LLM_RUNNER=gemini follows the same gate", () => {
  process.env.MISSION_LLM_RUNNER = "gemini";
  assert.deepEqual(llmRunnerChoice(), { id: "claude", source: "default", unknown: "gemini" });
  setGemini(true);
  assert.deepEqual(llmRunnerChoice(), { id: "gemini", source: "env", unknown: null });
});

test("a per-job Gemini override inherits the app-wide provider while the flag is off", () => {
  setLlmConfig({ runner: "codex", runners: { goal: "gemini" }, models: { goal: "gemini-2.5-flash" } });
  assert.deepEqual(llmJobRunner("goal"), { id: "codex", source: "config", unknown: "gemini" });
  // The Gemini model it was pinned with is refused for Codex rather than handed to it.
  const model = llmJobModel("goal");
  assert.equal(model.unsupported, "gemini-2.5-flash");
  assert.equal(MODEL_CATALOG.codex.some((choice) => choice.id === model.id), true);
  assert.equal(getLlmConfig().runners.goal, "gemini");

  setGemini(true);
  assert.deepEqual(llmJobRunner("goal"), { id: "gemini", source: "config", unknown: null });
  assert.deepEqual({ id: llmJobModel("goal").id, unsupported: llmJobModel("goal").unsupported },
    { id: "gemini-2.5-flash", unsupported: null });
});

test("Foreman roles and the Inspector walk past Gemini while the flag is off", () => {
  setForemanConfig({ runner: "gemini", triageRunner: "gemini" });
  setInspectorConfig({ runner: "gemini" });
  assert.equal(foremanRoleRunner("triage").id, "claude");
  assert.equal(foremanRoleRunner("triage").unknown, "gemini");
  assert.equal(foremanGroupRunnerResolved().id, "claude");
  assert.equal(inspectorRunner().id, "claude");
  assert.equal(inspectorRunner().unknown, "gemini");
  setGemini(true);
  assert.equal(foremanRoleRunner("triage").id, "gemini");
  assert.equal(foremanGroupRunnerResolved().id, "gemini");
  assert.equal(inspectorRunner().id, "gemini");
});

test("the Foreman worker applies the daemon's availability to its own role ladder", () => {
  const appWide = { id: "claude" as const, source: "default" as const, unknown: null };
  const cfg = { triageRunner: "gemini", runner: "codex" };
  const available = availableRunnersFromStatus([
    { id: "claude", label: "Claude Code", available: true },
    { id: "codex", label: "Codex", available: true },
    { id: "gemini", label: "Gemini", available: false },
  ]);
  assert.deepEqual(available, ["claude", "codex"]);
  assert.deepEqual(resolveForemanRunner("triage", cfg, appWide, (r) => available.includes(r)),
    { id: "codex", source: "config", unknown: "gemini" }, "an unavailable role provider falls to the group's");
  // A daemon that predates the field names every provider as available, as it was there.
  assert.deepEqual(availableRunnersFromStatus([{ id: "claude", label: "Claude Code" }]), ["claude"]);
  assert.deepEqual(availableRunnersFromStatus(undefined), [...LLM_RUNNER_IDS]);
});

test("a Persona or Ensemble judge pinned to Gemini falls back while the flag is off", () => {
  const persona = { runner: "gemini", model: null } as const;
  const appRunner = { id: "codex" as const, source: "config" as const, unknown: null };
  assert.equal(resolvePersonaExecution(persona, appRunner, null).runner.id, "claude");
  assert.equal(resolvePersonaExecution(persona, appRunner, null).runner.unknown, "gemini");
  setGemini(true);
  assert.equal(resolvePersonaExecution(persona, appRunner, null).runner.id, "gemini");
  assert.equal(resolvePersonaExecution(persona, appRunner, null).model.id, "gemini-2.5-flash",
    "a Gemini Persona with no model uses the balanced Gemini default");

  setGemini(false);
  const judge = resolveEvaluatorExecution({ kind: "builtin" } as never, { runner: "gemini", model: null }, {
    appRunner, personaEnvModel: null, jobRunner: appRunner, jobModel: () => "gpt-6-luna", available: liveLlmRunnerAvailable,
  });
  assert.equal(judge.runnerId, "claude");
});

test("a Gemini model pinned beside a fallen-back provider is never handed to that provider", () => {
  const appRunner = { id: "codex" as const, source: "config" as const, unknown: null };
  const persona = { runner: "gemini", model: "gemini-2.5-pro" } as const;
  const off = resolvePersonaExecution(persona, appRunner, null);
  assert.equal(off.runner.id, "claude");
  assert.equal(off.model.id, "claude-sonnet-5-5", "the fallback provider runs its own Persona default");
  assert.equal(off.model.source, "default");
  assert.deepEqual(persona, { runner: "gemini", model: "gemini-2.5-pro" }, "the saved pair is untouched");

  // An inheriting Persona whose app-wide provider fell back carries the same risk.
  const fellBack = { id: "codex" as const, source: "config" as const, unknown: "gemini" };
  const inheriting = resolvePersonaExecution({ runner: null, model: "gemini-2.5-pro" }, fellBack, null);
  assert.equal(providerOwningModel(inheriting.model.id), "codex");

  const judge = resolveEvaluatorExecution({ kind: "builtin" } as never, { runner: "gemini", model: "gemini-2.5-pro" }, {
    appRunner, personaEnvModel: null, jobRunner: appRunner, jobModel: () => "gpt-6-luna", available: liveLlmRunnerAvailable,
  });
  assert.deepEqual([judge.runnerId, judge.modelId], ["claude", providerModelDefault("claude", "balanced")]);

  setGemini(true);
  assert.equal(resolvePersonaExecution(persona, appRunner, null).model.id, "gemini-2.5-pro");
  const on = resolveEvaluatorExecution({ kind: "builtin" } as never, { runner: "gemini", model: "gemini-2.5-pro" }, {
    appRunner, personaEnvModel: null, jobRunner: appRunner, jobModel: () => "gpt-6-luna", available: liveLlmRunnerAvailable,
  });
  assert.deepEqual([on.runnerId, on.modelId], ["gemini", "gemini-2.5-pro"]);
});

test("a published workflow node pinned to Gemini falls back to its Persona while the flag is off", () => {
  // The override lives in an immutable published graph, so it is kept; it is just not honoured
  // until the flag is back. The node runs as its Persona would and names the dropped id.
  const appRunner = { id: "codex" as const, source: "config" as const, unknown: null };
  const node = {
    persona: { runner: "claude" as const, model: "claude-sonnet-5-5" },
    executionOverride: { runner: "gemini" as const, model: "gemini-2.5-pro" },
  };
  const persona = (p: typeof node.persona) => resolvePersonaExecution(p, appRunner, null);
  const off = resolveWorkflowNodeExecution(node, persona);
  assert.equal(off.runner.id, "claude", "the Persona's own provider runs instead");
  assert.equal(off.runner.unknown, "gemini", "and the dropped override is reported");
  assert.equal(off.model.id, "claude-sonnet-5-5", "with the Persona's model, never Gemini's");

  // An inheriting Persona falls back further, to the app-wide provider.
  const inheriting = resolveWorkflowNodeExecution({ ...node, persona: { runner: null, model: null } }, (p) =>
    resolvePersonaExecution(p, appRunner, null));
  assert.equal(inheriting.runner.id, "codex");
  assert.equal(inheriting.runner.unknown, "gemini");

  setGemini(true);
  const on = resolveWorkflowNodeExecution(node, persona);
  assert.deepEqual([on.runner.id, on.runner.unknown, on.model.id], ["gemini", null, "gemini-2.5-pro"]);
});

test("the status reports every provider with its live availability and the Gemini transport", () => {
  const off = llmStatus();
  assert.deepEqual(off.runners.map((r) => [r.id, r.available]), [["claude", true], ["codex", true], ["gemini", false]]);
  assert.equal(off.runners.find((r) => r.id === "gemini")?.label, "Gemini");
  assert.equal(off.geminiTransport, "headless");
  setGemini(true);
  setLlmConfig({ geminiTransport: "sdk", runner: "gemini" });
  const on = llmStatus();
  assert.equal(on.runners.find((r) => r.id === "gemini")?.available, true);
  assert.equal(on.geminiTransport, "sdk");
  assert.equal(on.runner.id, "gemini");
});

test("pickers hide Gemini while the flag is off but keep a saved Gemini choice", () => {
  assert.deepEqual(visibleLlmRunners(false), ["claude", "codex"]);
  assert.deepEqual(visibleLlmRunners(true), ["claude", "codex", "gemini"]);
  assert.deepEqual(pickableLlmRunners(false, "gemini"), ["claude", "codex", "gemini"]);
  assert.deepEqual(pickableLlmRunners(false, "codex"), ["claude", "codex"]);
  const providers = [{ id: "claude" as const, label: "Claude Code" }, { id: "gemini" as const, label: "Gemini" }];
  assert.deepEqual(pickableLlmProviders(providers, false, "").map((p) => p.id), ["claude"]);
  assert.deepEqual(pickableLlmProviders(providers, false, "gemini").map((p) => p.id), ["claude", "gemini"]);
});

test("switching the app-wide provider to Gemini pins inheriting jobs to the outgoing provider", () => {
  setGemini(true);
  setLlmConfig({ models: { "task-title": "claude-haiku-4-5" } });
  setLlmConfig({ runner: "gemini" });
  assert.equal(getLlmConfig().runners["task-title"], "claude", "a Claude model must not be reinterpreted against Gemini");
});

test("a stored Gemini default under a disabled flag pins to the provider that was really running", () => {
  // The outgoing provider is the one IN FORCE: with the flag off a stored `gemini` was running
  // its jobs on Claude, so moving to Codex pins a Claude-chosen model to Claude, not Gemini.
  setLlmConfig({ runner: "gemini" });
  setLlmConfig({ models: { "task-title": "claude-haiku-4-5" } });
  setLlmConfig({ runner: "codex" });
  assert.equal(getLlmConfig().runners["task-title"], "claude");
});

test("every ladder shares one gate, which keeps and reports what it drops", () => {
  const inherit = () => ({ id: "codex" as const, source: "env" as const, unknown: null });
  const off = (runner: string) => runner !== "gemini";
  assert.equal(llmRunnerHonoured("gemini", EVERY_LLM_RUNNER), true);
  assert.equal(llmRunnerHonoured("gemini", off), false);
  assert.equal(llmRunnerHonoured("ollama", EVERY_LLM_RUNNER), false);
  assert.deepEqual(honourStoredLlmRunner("claude", "config", off, inherit), { id: "claude", source: "config", unknown: null });
  assert.deepEqual(honourStoredLlmRunner("gemini", "config", off, inherit), { id: "codex", source: "env", unknown: "gemini" });
  assert.deepEqual(honourStoredLlmRunner("ollama", "config", EVERY_LLM_RUNNER, inherit), { id: "codex", source: "env", unknown: "ollama" });
});

test("Gemini model defaults and the provider guard keep the three catalogs apart", () => {
  assert.equal(providerModelDefault("gemini", "deep"), "gemini-2.5-pro");
  assert.equal(providerModelDefault("gemini", "balanced"), "gemini-2.5-flash");
  assert.equal(providerModelDefault("gemini", "cheap"), "gemini-2.5-flash-lite");
  for (const tier of ["deep", "balanced", "cheap"] as const) {
    assert.ok(MODEL_CATALOG.gemini.some((choice) => choice.id === providerModelDefault("gemini", tier)), tier);
  }
  assert.deepEqual(guardProviderModel("gemini", "claude-opus-5-5", "deep"), { id: "gemini-2.5-pro", unsupported: "claude-opus-5-5" });
  assert.deepEqual(guardProviderModel("gemini", "gpt-6-luna"), { id: "gemini-2.5-flash-lite", unsupported: "gpt-6-luna" });
  assert.deepEqual(guardProviderModel("claude", "gemini-2.5-flash"), { id: "claude-haiku-4-5", unsupported: "gemini-2.5-flash" });
  assert.deepEqual(guardProviderModel("codex", "gemini-2.5-pro", "deep"), { id: "gpt-6.2-sol", unsupported: "gemini-2.5-pro" });
  assert.deepEqual(guardProviderModel("gemini", "gemini-3-flash-preview"), { id: "gemini-3-flash-preview", unsupported: null });
  assert.equal(providerOwningModel("gemini-2.5-flash"), "gemini");
});

test("voice routing on Gemini ships off, and the roster sentence is unchanged", () => {
  assert.equal(VOICE_ROUTING_JOB_RUNGS.gemini.enabled, false);
  assert.equal(
    voiceRoutingWithoutProvider(),
    voiceRoutingWithoutProvider({ claude: VOICE_ROUTING_JOB_RUNGS.claude, codex: VOICE_ROUTING_JOB_RUNGS.codex } as typeof VOICE_ROUTING_JOB_RUNGS),
    "a provider reached only through the mixed-roster rule must not add a roster clause",
  );
  assert.doesNotMatch(voiceRoutingWithoutProvider(), /Gemini/);
});

test("only Claude Code and Codex can run a repository-reading Persona review, while Local Inspector allows Gemini", () => {
  assert.equal(isRepositoryReviewProvider("claude"), true);
  assert.equal(isRepositoryReviewProvider("codex"), true);
  assert.equal(isRepositoryReviewProvider("gemini"), false);
  assert.equal(isRepositoryReviewProvider("gemini", "persona_review"), false);
  assert.equal(isRepositoryReviewProvider("gemini", "inspector_review"), true);
  assert.equal(isRepositoryReviewProvider("claude", "inspector_review"), true);
  assert.equal(isRepositoryReviewProvider("codex", "inspector_review"), true);
});
