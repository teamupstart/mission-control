import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BUILTIN_PERSONAS } from "../src/server/workflows/builtin-personas.ts";
import { BUILTIN_WORKFLOWS } from "../src/server/workflows/builtin-workflows.ts";
import { resolvePersonaExecution, resolveWorkflowNodeExecution } from "../src/server/workflows/personas.ts";
import type { PublishedWorkflowNode } from "../src/shared/workflow.ts";

type PersonaNode = Extract<PublishedWorkflowNode, { kind: "persona" }>;

const CLAUDE = { id: "claude", source: "config", unknown: null } as const;
const CODEX = { id: "codex", source: "config", unknown: null } as const;

// Every version each built-in shipped before inherited routing, captured from the catalog
// before it was appended. Bindings pinned to these versions must keep every byte.
const PINNED_HISTORY: Record<string, { count: number; digest: string; current: number }> = {
  "builtin-workflow:no-mistakes-review": { count: 23, current: 24, digest: "4de70914c0dde66e69ba9afbd14aaeb9dbb5561de0cf779f669128841e6e0790" },
  "builtin-workflow:general-review": { count: 3, current: 4, digest: "3622b8955b625334d54afcc3ffc5e920ad7c9e5fc83c21e98805c56d49089599" },
  "builtin-workflow:bug-fix-review": { count: 3, current: 4, digest: "6fcb1de96f3e890c7721e6bc79aa2c0e0b7c7721d411c9224ae2982f6509a6db" },
  "builtin-workflow:plan-validation": { count: 3, current: 4, digest: "66fe5c3d95f053444c30d6d213fbc864a54cd0e813557e3a5469fac3f04ddb30" },
  "builtin-workflow:local-plan-validation": { count: 1, current: 2, digest: "55229a7b57a7d204ea2a3ccd99d4b2193d23ab747f63c1ffaddcb0faf9cf36ed" },
  "builtin-workflow:documentation-review": { count: 2, current: 3, digest: "87c7208a3a82c952bdae0d8073db8dee51f0243acf36ebe9a80bc2f59c75ecf0" },
};

const personaNodes = (nodes: readonly PublishedWorkflowNode[]): PersonaNode[] =>
  nodes.filter((node): node is PersonaNode => node.kind === "persona");

test("every built-in workflow is covered by the inherited-routing contract", () => {
  assert.deepEqual(
    BUILTIN_WORKFLOWS.map((workflow) => workflow.definition.id).sort(),
    Object.keys(PINNED_HISTORY).sort(),
  );
});

for (const workflow of BUILTIN_WORKFLOWS) {
  const id = workflow.definition.id;

  test(`${id}: the current version pins no reviewer provider or model`, () => {
    const history = PINNED_HISTORY[id]!;
    const current = workflow.versions.at(-1)!;
    assert.equal(current.version, history.current);
    assert.equal(workflow.definition.currentVersionId, current.id);
    const reviewers = personaNodes(current.graph.nodes);
    assert.ok(reviewers.length > 0);
    for (const node of reviewers) {
      const source = BUILTIN_PERSONAS.find((persona) => persona.id === node.persona.sourcePersonaId)!;
      assert.equal(node.persona.runner, source.runner, `${node.id} runner follows its Persona`);
      assert.equal(node.persona.model, source.model, `${node.id} model follows its Persona`);
      assert.equal(node.persona.runner, null);
      assert.equal(node.persona.model, null);
      assert.equal(node.executionOverride, undefined);
    }
  });

  test(`${id}: the current version changes only reviewer routing`, () => {
    const previous = workflow.versions.at(-2)!;
    const current = workflow.versions.at(-1)!;
    assert.equal(current.sourceDraftRevision, previous.sourceDraftRevision + 1);
    assert.deepEqual(current.completionPolicy, previous.completionPolicy);
    assert.equal(current.resumptionPolicy, previous.resumptionPolicy);
    assert.equal(current.evidenceReadinessPolicy, previous.evidenceReadinessPolicy);
    assert.deepEqual(current.bindingDefaults, previous.bindingDefaults);
    assert.deepEqual(current.graph.edges, previous.graph.edges);
    assert.equal(current.graph.nodes.length, previous.graph.nodes.length);
    for (const node of current.graph.nodes) {
      const old = previous.graph.nodes.find((candidate) => candidate.id === node.id)!;
      assert.ok(old, `${node.id} existed in the previous version`);
      if (node.kind !== "persona" || old.kind !== "persona") {
        assert.deepEqual(node, old);
        continue;
      }
      assert.equal(old.persona.runner, "codex", `${node.id} was pinned before`);
      assert.equal(old.persona.model, "gpt-6-sol");
      const { runner: _r, model: _m, effort: _e, ...rest } = node.persona;
      const { runner: _or, model: _om, effort: _oe, ...oldRest } = old.persona;
      assert.deepEqual(rest, oldRest, `${node.id} keeps its guidance and identity`);
    }
  });

  test(`${id}: every earlier version keeps its pinned routing byte for byte`, () => {
    const history = PINNED_HISTORY[id]!;
    assert.equal(workflow.versions.length, history.count + 1);
    assert.equal(
      createHash("sha256").update(JSON.stringify(workflow.versions.slice(0, history.count))).digest("hex"),
      history.digest,
      "a previously published version changed",
    );
  });

  test(`${id}: current reviewers follow the app provider while the previous pin ignores it`, () => {
    const resolveUnder = (runner: typeof CLAUDE | typeof CODEX) => (persona: PersonaNode["persona"]) =>
      resolvePersonaExecution(persona, runner, undefined);
    for (const node of personaNodes(workflow.versions.at(-1)!.graph.nodes)) {
      const underClaude = resolveWorkflowNodeExecution(node, resolveUnder(CLAUDE));
      assert.equal(underClaude.runner.id, "claude");
      assert.equal(underClaude.model.id, "claude-sonnet-5");
      assert.equal(underClaude.model.source, "default");
      assert.equal(resolveWorkflowNodeExecution(node, resolveUnder(CODEX)).runner.id, "codex");
    }
    for (const node of personaNodes(workflow.versions.at(-2)!.graph.nodes)) {
      const pinned = resolveWorkflowNodeExecution(node, resolveUnder(CLAUDE));
      assert.deepEqual([pinned.runner.id, pinned.model.id], ["codex", "gpt-6-sol"]);
    }
  });
}
