import assert from "node:assert/strict";
import test from "node:test";
import { resolveHarnessModelCatalog, shippedModelCatalogs } from "../src/web/model-catalog.tsx";
import { spokenDispatchEffort, spokenDispatchModel } from "../src/web/lib/voice-dispatch-selection.ts";
import type { AgentType } from "../src/shared/types.ts";

const catalogs = shippedModelCatalogs();
const agents = ["claude", "codex", "pi"] as const;
const models = (agent: AgentType) => resolveHarnessModelCatalog(catalogs[agent]);

test("resolves a full spoken model name and version across the available harnesses", () => {
  assert.deepEqual(
    spokenDispatchModel("GPT Sol 6 point 2", "Use GPT Sol 6 point 2 at high effort", "claude", agents, models),
    { agent: "codex", model: "gpt-6.2-sol" },
  );
  assert.equal(spokenDispatchModel("GPT 6.2 Sol", "Use GPT 6 Sol", "claude", agents, models), undefined);
  assert.equal(spokenDispatchModel("Sol", "Use Sol", "codex", agents, models), undefined);
  assert.equal(spokenDispatchModel("Gemini", "Use Gemini", "codex", agents, models), undefined);
});

test("requires a disambiguating harness or provider for a model offered in more than one catalog", () => {
  assert.equal(spokenDispatchModel("GPT 6 Sol", "Use GPT 6 Sol", "codex", agents, models), undefined);
  assert.deepEqual(
    spokenDispatchModel("GPT 6 Sol on Codex", "Use GPT 6 Sol on Codex", "pi", agents, models),
    { agent: "codex", model: "gpt-6-sol" },
  );
  assert.deepEqual(
    spokenDispatchModel("OpenAI GPT 6 Sol", "Use OpenAI GPT 6 Sol", "codex", agents, models),
    { agent: "pi", model: "openai/gpt-6-sol" },
  );
  assert.equal(spokenDispatchModel("GPT 6 Sol on Claude", "Use GPT 6 Sol on Claude", "claude", agents, models), undefined);
});

test("requires a spoken effort level that will survive native launch resolution", () => {
  assert.equal(spokenDispatchEffort("max", "at max effort", "claude", "claude-opus-4-8", models), "max");
  assert.equal(spokenDispatchEffort("max", "at max effort", "codex", "gpt-6.2-sol", models), undefined);
  assert.equal(spokenDispatchEffort("extra high", "at extra high effort", "codex", "gpt-5.4", models), "xhigh");
  assert.equal(spokenDispatchEffort("high", "at extra high effort", "codex", "gpt-5.4", models), undefined);
  assert.equal(spokenDispatchEffort("xhigh", "at extra high effort", "gemini", "gemini-4-neon", models), "xhigh");
  assert.equal(spokenDispatchEffort("xhigh", "at extra high effort", "gemini", "gemini-4-neon-high", models), "xhigh");
  assert.equal(spokenDispatchEffort("xhigh", "at extra high effort", "gemini", "gemini-3.1-pro-preview", models), undefined);
  assert.equal(spokenDispatchEffort("default", "use default effort", "codex", "gpt-5.4", models), "");
});

test("honors null clears only when the speaker explicitly requests that override be cleared", () => {
  assert.deepEqual(spokenDispatchModel(null, "actually clear the model override", "codex", agents, models),
    { agent: "codex", model: "" });
  assert.equal(spokenDispatchModel(null, "don't clear the model override", "codex", agents, models), undefined);
  assert.equal(spokenDispatchModel(null, "clear the effort override", "codex", agents, models), undefined);
  assert.equal(spokenDispatchEffort(null, "reset reasoning effort to default", "codex", "gpt-5.4", models), "");
  assert.equal(spokenDispatchEffort(null, "fix login", "codex", "gpt-5.4", models), undefined);
  assert.equal(spokenDispatchEffort(null, "clear the model override", "codex", "gpt-5.4", models), undefined);
});
