import { LEGACY_PULL_REQUEST_PROMPT } from "../src/server/workflows/pull-request-guidance-snapshot.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  NO_MISTAKES_REVIEW_WORKFLOW_ID,
  NO_MISTAKES_REVIEW_WORKFLOW_SLUG,
} from "../src/shared/builtin-workflow.ts";
import {
  DEFAULT_WORKFLOW_CONFIG,
  DEFAULT_WORKFLOW_BINDING_DEFAULTS,
  normalizeWorkflowName,
  personaSnapshotIsOutdated,
  sessionActionContinuationReachesOnlyEnd,
  workflowRequiresRepositoryCapture,
} from "../src/shared/workflow.ts";
import type {
  PublishedWorkflowGraph,
  WorkflowDraftGraph,
  WorkflowDraftNode,
} from "../src/shared/workflow.ts";
import { taskDefaultWorkflowId } from "../src/shared/task.ts";
import { validateWorkflowGraph } from "../src/shared/workflow-graph.ts";
import { compileStages, projectStages, stageBlockers } from "../src/shared/workflow-stages.ts";
import type { EvaluationStage, Stage } from "../src/shared/workflow-stages.ts";
import { WORKFLOW_CHECK_SLOTS } from "../src/shared/workflow.ts";
import { BUILTIN_PERSONAS } from "../src/server/workflows/builtin-personas.ts";
import { BUILTIN_SESSION_ACTIONS, PULL_REQUEST_SESSION_ACTION_ID } from "../src/server/workflows/builtin-session-actions.ts";
import {
  BUILTIN_WORKFLOWS,
  BUILTIN_WORKFLOW_ID_PREFIX,
  builtinWorkflowId,
  builtinWorkflowVersionId,
} from "../src/server/workflows/builtin-workflows.ts";

// What is at stake: the catalog is a promise that a fresh install has a WORKING review
// workflow, so every claim it makes has to be true of the shipped data rather than of the
// code that assembles it. A graph that fails validation is a flagship nobody can publish or
// bind. A graph that is not stage-expressible drops the flagship into Graph view, which is
// the surface the Pipeline editor exists to replace. A node or edge identity minted at module
// load orphans every attempt and receipt written before the last restart, because those
// columns are durable. And a version list that is not append-only strands the bindings an
// operator already holds the first time this workflow improves.

/** A published graph, read back as the draft it was published from. */
function asDraft(graph: PublishedWorkflowGraph): WorkflowDraftGraph {
  return {
    nodes: graph.nodes.map((node): WorkflowDraftNode => {
      if (node.kind === "persona") {
        return { id: node.id, kind: "persona", personaId: node.persona.sourcePersonaId, position: node.position };
      }
      if (node.kind === "session_action") {
        return {
          id: node.id,
          kind: "session_action",
          sessionActionId: node.action.sourceSessionActionId,
          position: node.position,
        };
      }
      return node;
    }),
    edges: [...graph.edges],
  };
}

test("No-Mistakes Review preserves evidence readiness from version 13 onward", () => {
  for (const builtin of [noMistakesReview()]) {
    assert.equal(builtin.definition.evidenceReadinessPolicy, "criterion_mapped_v1");
    assert.equal(builtin.versions.slice(0, 12).every((version) => version.evidenceReadinessPolicy === "off"), true);
    assert.equal(
      builtin.versions.slice(12).every((version) => version.evidenceReadinessPolicy === "criterion_mapped_v1"),
      true,
    );
  }
});

test("No-Mistakes Review terminates its Pull Request action directly at End", () => {
  const builtin = BUILTIN_WORKFLOWS[0]!;
  const current = builtin.versions.at(-1)!;
  const pullRequest = current.graph.nodes.find((node) =>
    node.kind === "session_action" && node.action.completion.kind === "pull_request");
  assert.ok(pullRequest && pullRequest.kind === "session_action");
  assert.equal(
    sessionActionContinuationReachesOnlyEnd(current.graph, pullRequest.id),
    true,
  );
  assert.ok(workflowRequiresRepositoryCapture(current.graph, true));
  assert.equal(workflowRequiresRepositoryCapture(current.graph, true, {
    refinementReason: "session_action", continuationNodeId: pullRequest.id,
  }), false);
});

test("an action continuation ignores Persona readers upstream and beyond the next action", () => {
  const { graph } = BUILTIN_WORKFLOWS[0]!.versions.at(-1)!;
  const action = graph.nodes.find(node => node.kind === "session_action")!;
  const persona = graph.nodes.find(node => node.kind === "persona")!;
  const upstream = { ...persona, id: "upstream", persona: { ...persona.persona, repositoryAccess: "read" as const } };
  const next = { ...action, id: "next" };
  const reviewer = { ...persona, id: "review", persona: { ...persona.persona, repositoryAccess: "none" as const } };
  const route: PublishedWorkflowGraph = {
    nodes: [upstream, action, reviewer, next, { ...upstream, id: "reader" }],
    edges: [
      { id: "up", source: upstream.id, sourcePort: "pass", target: action.id, targetPort: "activate" },
      { id: "child", source: action.id, sourcePort: "complete", target: reviewer.id, targetPort: "activate" },
      { id: "advance", source: reviewer.id, sourcePort: "pass", target: next.id, targetPort: "activate" },
      { id: "read", source: next.id, sourcePort: "complete", target: "reader", targetPort: "activate" },
    ],
  };
  const needsCapture = (continuationNodeId: string) =>
    workflowRequiresRepositoryCapture(route, false, { refinementReason: "session_action", continuationNodeId });
  assert.ok(workflowRequiresRepositoryCapture(route, false));
  assert.equal(needsCapture(action.id), false);
  assert.equal(needsCapture(next.id), true);
});

test("the shipped graph validates clean against the real built-in Persona catalog", () => {
  assert.ok(BUILTIN_WORKFLOWS.length > 0);
  for (const builtin of BUILTIN_WORKFLOWS) {
    for (const version of builtin.versions) {
      const result = validateWorkflowGraph({
        graph: asDraft(version.graph),
        personas: BUILTIN_PERSONAS,
        completionPolicy: version.completionPolicy,
      });
      assert.deepEqual(result.diagnostics, [], `${version.id} is not a publishable graph`);
      assert.equal(result.valid, true);
    }
    const draft = validateWorkflowGraph({
      graph: builtin.definition.draft,
      personas: BUILTIN_PERSONAS,
      completionPolicy: builtin.definition.completionPolicy,
    });
    assert.deepEqual(draft.diagnostics, [], `${builtin.definition.id}'s draft is not publishable`);
  }
});

test("every shipped version renders in the Pipeline editor and round-trips to itself", () => {
  for (const builtin of BUILTIN_WORKFLOWS) {
    // Two claims, and they are not the same one: `stageBlockers` says WHY the Pipeline cannot
    // draw a graph, and the compiler says the graph the editor would write back is the graph
    // that shipped. A shipped workflow that projected but did not round-trip would silently
    // rewrite its own durable node ids the first time somebody opened it.
    assert.deepEqual(
      stageBlockers(builtin.definition.draft, BUILTIN_PERSONAS),
      [],
      `${builtin.definition.id} would open in Graph view`,
    );
    const pipeline = projectStages(builtin.definition.draft);
    assert.notEqual(pipeline, null);
    assert.deepEqual(
      compileStages(pipeline!, builtin.definition.draft),
      builtin.definition.draft,
    );
  }
});

test("every node and route identity is derived, never minted", () => {
  // A UUID here would be a fresh id on every daemon start, and `workflow_node_attempts.node_id`
  // plus `workflow_receipts.edge_id` are durable columns: the run in flight across a restart
  // would stop recognising its own receipts.
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  for (const builtin of BUILTIN_WORKFLOWS) {
    const graphs = [builtin.definition.draft, ...builtin.versions.map((version) => version.graph)];
    for (const graph of graphs) {
      for (const node of graph.nodes) assert.doesNotMatch(node.id, uuid);
      for (const edge of graph.edges) {
        assert.doesNotMatch(edge.id, uuid);
        assert.equal(
          edge.id,
          `${edge.source}~${edge.sourcePort}~${edge.target}~${edge.targetPort}`,
        );
      }
    }
  }
});

test("every Persona node names a shipped Persona and only frozen snapshots may differ from it", () => {
  const shipped = new Map(BUILTIN_PERSONAS.map((persona) => [persona.id, persona]));
  for (const builtin of BUILTIN_WORKFLOWS) {
    for (const node of builtin.definition.draft.nodes) {
      if (node.kind !== "persona") continue;
      assert.ok(shipped.has(node.personaId), `${node.personaId} is not a shipped Persona`);
    }
    for (const version of builtin.versions) {
      const personaNodes = version.graph.nodes.filter((node) => node.kind === "persona");
      assert.ok(personaNodes.length > 0);
      for (const node of personaNodes) {
        if (node.kind !== "persona") continue;
        const current = shipped.get(node.persona.sourcePersonaId);
        assert.ok(current, `${node.persona.sourcePersonaId} is not a shipped Persona`);
        const frozenV15Coverage = version.id === builtinWorkflowVersionId(
          NO_MISTAKES_REVIEW_WORKFLOW_SLUG,
          15,
        ) && node.persona.sourcePersonaId === "builtin:test-coverage-judge";
        const frozenIntent = builtin.definition.id === builtinWorkflowId(NO_MISTAKES_REVIEW_WORKFLOW_SLUG)
          && version.version <= 16
          && node.persona.sourcePersonaId === "builtin:intent-conformance-judge";
        const frozenDocumentation = (builtin.definition.id === builtinWorkflowId(NO_MISTAKES_REVIEW_WORKFLOW_SLUG)
          && version.version <= 20 && node.persona.sourcePersonaId === "builtin:documentation-steward")
          || (builtin.definition.id === builtinWorkflowId("documentation-review") && version.version === 1
            && ["builtin:documentation-steward", "builtin:documentation-consistency-judge", "builtin:conciseness-reference-judge"]
              .includes(node.persona.sourcePersonaId));
        if (frozenV15Coverage || frozenIntent || frozenDocumentation) {
          assert.equal(personaSnapshotIsOutdated(node.persona, current), true);
          continue;
        }
        assert.equal(node.persona.guidanceMarkdown, current.guidanceMarkdown);
        assert.equal(personaSnapshotIsOutdated(node.persona, current), false);
      }
    }
  }
});

test("ids are prefixed, versions ascend, and the definition names the newest", () => {
  for (const builtin of BUILTIN_WORKFLOWS) {
    const { definition, versions } = builtin;
    assert.equal(definition.builtin, true);
    assert.equal(definition.archivedAt, null);
    assert.equal(
      definition.draftRevision,
      versions[versions.length - 1]!.sourceDraftRevision,
      "the draft revision matches the newest version's source draft",
    );
    assert.equal(definition.createdAt, 0);
    assert.equal(definition.updatedAt, 0);
    assert.equal(definition.normalizedName, normalizeWorkflowName(definition.name));
    assert.ok(definition.id.startsWith(BUILTIN_WORKFLOW_ID_PREFIX));
    // The prefix differs from the Persona catalog's, so a lookup that reached for the wrong
    // catalog finds nothing rather than finding a Persona where a workflow was meant.
    assert.ok(!definition.id.startsWith("builtin:"));

    const slug = definition.id.slice(BUILTIN_WORKFLOW_ID_PREFIX.length);
    assert.equal(builtinWorkflowId(slug), definition.id);
    assert.ok(versions.length > 0);
    versions.forEach((version, index) => {
      assert.equal(version.version, index + 1, "versions must ascend from 1 with no gaps");
      assert.equal(version.id, builtinWorkflowVersionId(slug, index + 1));
      assert.equal(version.workflowId, definition.id);
      assert.equal(version.publishedAt, 0);
    });
    assert.equal(definition.currentVersionId, versions[versions.length - 1]!.id);
    assert.deepEqual(
      definition.completionPolicy,
      versions[versions.length - 1]!.completionPolicy,
      "the definition exposes the newest version's completion policy",
    );
    const { triggerMode, deliveryMode } = versions[versions.length - 1]!.bindingDefaults;
    assert.deepEqual(definition.bindingDefaults, {
      ...DEFAULT_WORKFLOW_BINDING_DEFAULTS,
      triggerMode,
      deliveryMode,
    });
    // The draft is the newest version's graph with the snapshots taken back off, so opening
    // the built-in shows what a binding to its current version would run.
    assert.deepEqual(
      definition.draft.edges,
      versions[versions.length - 1]!.graph.edges,
    );
  }
  const ids = BUILTIN_WORKFLOWS.map((builtin) => builtin.definition.id);
  assert.equal(new Set(ids).size, ids.length);
  const names = BUILTIN_WORKFLOWS.map((builtin) => builtin.definition.normalizedName);
  assert.equal(new Set(names).size, names.length);
});

const noMistakesReview = () => {
  const builtin = BUILTIN_WORKFLOWS.find(
    (candidate) => candidate.definition.id === NO_MISTAKES_REVIEW_WORKFLOW_ID,
  );
  assert.ok(builtin, "the shipped slug is append-only; Phase 3 must not rename it");
  return builtin;
};

test("new tasks default to the newest immutable No-Mistakes Review version", () => {
  const builtin = noMistakesReview();
  assert.equal(taskDefaultWorkflowId("ship", DEFAULT_WORKFLOW_CONFIG.kindWorkflowDefaults), builtin.definition.id);
  assert.equal(builtin.definition.id, builtinWorkflowId(NO_MISTAKES_REVIEW_WORKFLOW_SLUG));
  assert.equal(
    builtin.definition.currentVersionId,
    builtinWorkflowVersionId(NO_MISTAKES_REVIEW_WORKFLOW_SLUG, 24),
  );
  assert.equal(
    builtin.definition.currentVersionId,
    builtin.versions.at(-1)!.id,
    "the stable task default must resolve through the definition's newest immutable version",
  );
});

/**
 * Narrows a stage to an evaluation wave rather than casting, so a stage that changed kind is
 * an assertion failure at the line that assumed otherwise instead of a confusing shape later.
 * Version 8 is the first shipped version to carry a stage that is NOT one - see `shapeOf`.
 */
const evaluation = (stage: Stage | undefined): EvaluationStage => {
  assert.ok(stage && stage.kind === "evaluation", "expected an evaluation wave");
  return stage;
};

/**
 * The members of each stage, named by Persona id, by slot, or by the action a singleton stage
 * runs, so a mixed pipeline reads as one list.
 *
 * The action arm is what stops a session action stage being INVISIBLE here: mapping only
 * evaluation members would have printed the same shape for version 3 and version 8, and the
 * whole difference between them is the stage this arm names.
 */
const shapeOf = (graph: WorkflowDraftGraph) => {
  const pipeline = projectStages(graph);
  assert.ok(pipeline, "a shipped version must render in the Pipeline editor");
  return pipeline.stages.map((stage) =>
    stage.kind === "session_action"
      ? [`action:${stage.member.sessionActionId}`]
      : stage.members.map((member) =>
        member.kind === "persona" ? member.personaId : `check:${member.slot}`));
};

test("No-Mistakes Review ships the adopted graph, defaults and Inspector completion", () => {
  const builtin = noMistakesReview();
  assert.equal(builtin.definition.name, "No-Mistakes Review (High Rigor)");
  assert.equal(builtin.versions.length, 24);
  assert.deepEqual(builtin.versions[0]!.bindingDefaults, {
    triggerMode: "manual",
    deliveryMode: "preview",
    maxRepairRounds: 5,
  });
  for (const historical of builtin.versions.slice(1, 5)) {
    assert.deepEqual(historical.bindingDefaults, {
      triggerMode: "manual",
      deliveryMode: "live",
      maxRepairRounds: 5,
    });
  }
  for (const recent of builtin.versions.slice(5)) {
    assert.deepEqual(recent.bindingDefaults, {
      triggerMode: "foreman_complete",
      deliveryMode: "live",
      maxRepairRounds: 5,
    });
  }
  assert.deepEqual(builtin.definition.bindingDefaults, DEFAULT_WORKFLOW_BINDING_DEFAULTS);
  assert.deepEqual(builtin.definition.completionPolicy, { kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait" });

  // Version 1's shape, read from version 1 rather than from the draft: the draft is now
  // version 3, and a test that kept reading it would silently stop checking v1 the moment a
  // new version appended - which is exactly the regression this phase can produce.
  const v1 = asDraft(builtin.versions[0]!.graph);
  const pipeline = projectStages(v1);
  assert.ok(pipeline);
  assert.equal(pipeline.endOutcome, "Complete");
  assert.deepEqual(
    shapeOf(v1),
    [
      ["builtin:intent-conformance-judge"],
      [
        "builtin:code-risk-reviewer",
        "builtin:test-evidence-auditor",
        "builtin:documentation-steward",
      ],
    ],
  );
  assert.equal(evaluation(pipeline.stages[0]).joinId, null, "one reviewer needs no join");
  assert.notEqual(evaluation(pipeline.stages[1]).joinId, null, "the parallel stage aggregates at a join");

  // The adopted edge table, spelled out: every fail returns to Session, both outcomes of each
  // parallel reviewer reach the join, and only the join's pass reaches End.
  const draft = v1;
  const session = pipeline.sessionId;
  const join = evaluation(pipeline.stages[1]).joinId!;
  const route = (source: string, port: string) =>
    draft.edges.filter((edge) => edge.source === source && edge.sourcePort === port)
      .map((edge) => `${edge.target}:${edge.targetPort}`).sort();
  const intent = evaluation(pipeline.stages[0]).members[0]!.nodeId!;
  assert.deepEqual(route(session, "submitted"), [`${intent}:activate`]);
  assert.deepEqual(route(intent, "fail"), [`${session}:return_for_changes`]);
  assert.deepEqual(
    route(intent, "pass"),
    evaluation(pipeline.stages[1]).members.map((member) => `${member.nodeId}:activate`).sort(),
  );
  for (const member of evaluation(pipeline.stages[1]).members) {
    assert.deepEqual(route(member.nodeId!, "pass"), [`${join}:result`]);
    assert.deepEqual(route(member.nodeId!, "fail"), [`${join}:result`]);
  }
  assert.deepEqual(route(join, "fail"), [`${session}:return_for_changes`]);
  assert.deepEqual(route(join, "pass"), [`${pipeline.endId}:terminal`]);
});

// ---- Version 1 is history, and history does not get rewritten ----
//
// This is the single most important compatibility fact in the phase that added the check gate.
// Bindings and runs store `builtin-workflow:no-mistakes-review@1` durably, and the graph they
// resolve has to be the graph they were bound to. Asserting it against a LITERAL rather than
// against the builder is the point: a future edit to the current pipeline, or to
// `compileStages`' layout, would otherwise rewrite version 1 underneath every existing
// binding and every test here would still pass.

const NO_MISTAKES_REVIEW_V1_NODES = [
  ["nmr-session", "session", 60, 60],
  ["nmr-intent-conformance", "persona", 340, 60],
  ["nmr-code-risk", "persona", 620, 60],
  ["nmr-test-evidence", "persona", 620, 230],
  ["nmr-documentation", "persona", 620, 400],
  ["nmr-depth-join", "all_pass", 900, 230],
  ["nmr-end", "end", 1180, 60],
];

const NO_MISTAKES_REVIEW_V1_EDGES = [
  "nmr-session~submitted~nmr-intent-conformance~activate",
  "nmr-intent-conformance~fail~nmr-session~return_for_changes",
  "nmr-intent-conformance~pass~nmr-code-risk~activate",
  "nmr-intent-conformance~pass~nmr-test-evidence~activate",
  "nmr-intent-conformance~pass~nmr-documentation~activate",
  "nmr-code-risk~pass~nmr-depth-join~result",
  "nmr-code-risk~fail~nmr-depth-join~result",
  "nmr-test-evidence~pass~nmr-depth-join~result",
  "nmr-test-evidence~fail~nmr-depth-join~result",
  "nmr-documentation~pass~nmr-depth-join~result",
  "nmr-documentation~fail~nmr-depth-join~result",
  "nmr-depth-join~fail~nmr-session~return_for_changes",
  "nmr-depth-join~pass~nmr-end~terminal",
];

test("version 1 of No-Mistakes Review is frozen, asserted against a literal", () => {
  const version = noMistakesReview().versions[0]!;
  assert.equal(version.id, builtinWorkflowVersionId("no-mistakes-review", 1));
  assert.equal(version.version, 1);
  assert.equal(version.sourceDraftRevision, 1);
  assert.deepEqual(
    version.graph.nodes.map((node) => [node.id, node.kind, node.position.x, node.position.y]),
    NO_MISTAKES_REVIEW_V1_NODES,
  );
  assert.deepEqual(version.graph.edges.map((edge) => edge.id), NO_MISTAKES_REVIEW_V1_EDGES);
  // No check node reached version 1. Adding the gates was an APPEND, and a version 1 that
  // grew them would be a graph an existing binding never agreed to run commands under.
  assert.equal(version.graph.nodes.filter((node) => node.kind === "check").length, 0);
  assert.deepEqual(shapeOf(asDraft(version.graph)), [
    ["builtin:intent-conformance-judge"],
    [
      "builtin:code-risk-reviewer",
      "builtin:test-evidence-auditor",
      "builtin:documentation-steward",
    ],
  ]);
});

test("version 5 adds automatic PR preparation after the Inspector-only repair policy", () => {
  const builtin = noMistakesReview();
  assert.equal(builtin.versions.length, 24, "one workflow, twenty-four versions");
  for (const priorVersion of builtin.versions.slice(0, 3)) {
    assert.deepEqual(priorVersion.completionPolicy, {
      kind: "inspector",
      onFindings: "restart_workflow",
      missingPrAction: "offer_prepare_pr",
    });
  }
  const prior = builtin.versions[1]!;
  assert.equal(prior.sourceDraftRevision, 1);
  assert.equal(prior.graph.nodes.filter((node) => node.kind === "check").length, 0);
  assert.deepEqual(prior.graph, builtin.versions[0]!.graph);

  const version = builtin.versions[2]!;
  assert.equal(version.sourceDraftRevision, 2);

  // The adopted stage order: the cheap deterministic gate, the cheap intent gate, the fan-out.
  // Both checks sit in ONE stage, so `compileStages` mints a join and both must pass before a
  // single model call is spent - which is the whole reason this version exists.
  const draft = asDraft(version.graph);
  assert.deepEqual(shapeOf(draft), [
    ["check:typecheck", "check:test"],
    ["builtin:intent-conformance-judge"],
    [
      "builtin:code-risk-reviewer",
      "builtin:test-evidence-auditor",
      "builtin:documentation-steward",
    ],
  ]);
  const pipeline = projectStages(draft)!;
  assert.notEqual(evaluation(pipeline.stages[0]).joinId, null, "two checks aggregate at an all-pass join");
  assert.equal(pipeline.endOutcome, "Complete");

  // Every slot named is one this build ships. A version naming a slot the vocabulary does not
  // carry is a gate that can never be configured and silently always skips.
  const slots = version.graph.nodes.flatMap((node) => node.kind === "check" ? [node.slot] : []);
  assert.deepEqual(slots, ["typecheck", "test"]);
  for (const slot of slots) assert.ok(WORKFLOW_CHECK_SLOTS.includes(slot), `${slot} is not a shipped slot`);

  // A check node carries its slot and NOTHING else. An argv baked into a shipped version
  // would be executable content reaching every install through the version export route, and
  // it would be wrong on every repository that is not the one it was written in - the
  // operator describes the machine, the version describes the gate.
  for (const node of version.graph.nodes) {
    if (node.kind !== "check") continue;
    assert.deepEqual(
      Object.keys(node).sort(),
      ["id", "kind", "position", "slot"],
      "a check node carries no command",
    );
  }

  // The reviewers kept their identities across the version bump, so an attempt row written
  // against a prior version's Intent Conformance still names the same node in version 3.
  for (const id of ["nmr-intent-conformance", "nmr-code-risk", "nmr-test-evidence", "nmr-documentation"]) {
    assert.ok(version.graph.nodes.some((node) => node.id === id), `${id} was re-identified`);
  }
  const inspectorOnly = builtin.versions[3]!;
  assert.equal(inspectorOnly.sourceDraftRevision, 3);
  assert.deepEqual(inspectorOnly.graph, version.graph, "policy changes append without rewriting v3");
  assert.deepEqual(inspectorOnly.completionPolicy, {
    kind: "inspector",
    onFindings: "inspector_only",
    missingPrAction: "offer_prepare_pr",
  });
  const current = builtin.versions[4]!;
  assert.equal(current.sourceDraftRevision, 4);
  assert.deepEqual(current.graph, inspectorOnly.graph, "v5 changes policy without rewriting v4");
  assert.deepEqual(current.completionPolicy, {
    kind: "inspector",
    onFindings: "inspector_only",
    missingPrAction: "prepare_pr",
  });
  // And the draft the library opens is the NEWEST version, whichever that has become, still
  // round-tripping through the Pipeline compiler without reminting an identity.
  assert.deepEqual(builtin.definition.draft.edges, builtin.versions.at(-1)!.graph.edges);
  assert.deepEqual(
    compileStages(projectStages(builtin.definition.draft)!, builtin.definition.draft),
    builtin.definition.draft,
  );
});

test("version 6 defaults submission to Foreman complete without rewriting history", () => {
  const builtin = noMistakesReview();
  for (const historical of builtin.versions.slice(0, 5)) {
    assert.equal(historical.bindingDefaults.triggerMode, "manual");
  }
  const previous = builtin.versions[4]!;
  const current = builtin.versions[5]!;
  assert.equal(current.sourceDraftRevision, 5);
  assert.deepEqual(current.graph, previous.graph, "v6 changes defaults without rewriting v5");
  assert.deepEqual(current.completionPolicy, previous.completionPolicy);
  assert.deepEqual(current.bindingDefaults, {
    triggerMode: "foreman_complete",
    deliveryMode: "live",
    maxRepairRounds: 5,
  });
});

test("version 7 turns on engine-owned resumption and leaves every prior version manual", () => {
  const builtin = noMistakesReview();
  // The whole point of appending rather than editing: a binding pinned to any earlier version
  // keeps the posture it was published with, so upgrading this build cannot start resubmitting
  // runs on somebody's machine.
  for (const historical of builtin.versions.slice(0, 6)) {
    assert.equal(historical.resumptionPolicy, "manual");
  }
  const previous = builtin.versions[5]!;
  const version7 = builtin.versions[6]!;
  assert.equal(version7.id, builtinWorkflowVersionId("no-mistakes-review", 7));
  assert.equal(version7.sourceDraftRevision, 6);
  assert.equal(version7.resumptionPolicy, "auto");
  assert.deepEqual(version7.graph, previous.graph, "v7 changes policy without rewriting v6");
  assert.deepEqual(version7.completionPolicy, {
    kind: "inspector",
    onFindings: "inspector_only",
    missingPrAction: "prepare_pr",
  });
  assert.deepEqual(version7.bindingDefaults, {
    triggerMode: "foreman_complete",
    deliveryMode: "live",
    maxRepairRounds: 5,
  });
  assert.equal(builtin.definition.resumptionPolicy, "auto");
});

// ---- Version 8: the pull request becomes an authored stage ----
//
// The literal node and edge tables below are the same device version 1's are: asserted against
// a written-out list rather than against the builder, so an edit to `compileStages`' layout or
// to a later pipeline cannot rewrite this version underneath a binding already pinned to it.

const NO_MISTAKES_V8_NODES = [
  ["nmr-session", "session", 60, 60],
  ["nmr-check-typecheck", "check", 340, 60],
  ["nmr-check-test", "check", 340, 230],
  ["nmr-build-join", "all_pass", 620, 145],
  ["nmr-intent-conformance", "persona", 900, 60],
  ["nmr-code-risk", "persona", 1180, 60],
  ["nmr-test-evidence", "persona", 1180, 230],
  ["nmr-documentation", "persona", 1180, 400],
  ["nmr-depth-join", "all_pass", 1460, 230],
  ["nmr-pull-request", "session_action", 1740, 60],
  ["nmr-end", "end", 2020, 60],
];

test("version 8 opens the pull request as a stage, and waits rather than preparing one", () => {
  const builtin = noMistakesReview();
  const version = builtin.versions[7]!;
  assert.equal(version.id, builtinWorkflowVersionId("no-mistakes-review", 8));
  assert.equal(version.version, 8);
  assert.equal(version.sourceDraftRevision, 7);
  assert.deepEqual(
    version.graph.nodes.map((node) => [node.id, node.kind, node.position.x, node.position.y]),
    NO_MISTAKES_V8_NODES,
  );

  // The action is LAST among the authored stages, and its complete route reaches End. That
  // ordering is the version's whole claim: End cannot be reached without a proven pull request.
  assert.deepEqual(shapeOf(asDraft(version.graph)), [
    ["check:typecheck", "check:test"],
    ["builtin:intent-conformance-judge"],
    [
      "builtin:code-risk-reviewer",
      "builtin:test-evidence-auditor",
      "builtin:documentation-steward",
    ],
    ["action:builtin:pull-request"],
  ]);
  const complete = version.graph.edges.filter((edge) => edge.source === "nmr-pull-request");
  assert.deepEqual(complete.map((edge) => [edge.sourcePort, edge.target, edge.targetPort]), [
    ["complete", "nmr-end", "terminal"],
  ]);
  // And nothing else reaches End: the depth join's pass now activates the action instead.
  assert.deepEqual(
    version.graph.edges.filter((edge) => edge.target === "nmr-end").map((edge) => edge.source),
    ["nmr-pull-request"],
  );
  assert.deepEqual(
    version.graph.edges
      .filter((edge) => edge.source === "nmr-depth-join" && edge.sourcePort === "pass")
      .map((edge) => `${edge.target}:${edge.targetPort}`),
    ["nmr-pull-request:activate"],
  );

  // The snapshot is the shipped built-in's, frozen into the version rather than resolved at
  // run time - which is what stops an edit to the shipped Markdown changing an in-flight run.
  const node = version.graph.nodes.find((candidate) => candidate.id === "nmr-pull-request");
  assert.ok(node && node.kind === "session_action");
  const shipped = BUILTIN_SESSION_ACTIONS.find((item) => item.id === "builtin:pull-request")!;
  assert.equal(node.action.sourceSessionActionId, "builtin:pull-request");
  assert.equal(node.action.sourceRevision, shipped.revision);
  assert.equal(node.action.promptMarkdown, LEGACY_PULL_REQUEST_PROMPT);
  assert.notEqual(node.action.promptMarkdown, shipped.promptMarkdown);
  assert.equal(node.action.requiredSkillId, "pull-request");
  assert.deepEqual(node.action.completion, { kind: "pull_request" });

  // `wait`, not `prepare_pr`. The graph cannot reach End without a pull request, so a gate
  // that found none has met a state its own preparation would not fix, and typing a second
  // handoff would ask for a pull request the run already has.
  assert.deepEqual(version.completionPolicy, {
    kind: "inspector",
    onFindings: "inspector_only",
    missingPrAction: "wait",
  });
  assert.equal(version.resumptionPolicy, "auto");
  assert.deepEqual(version.bindingDefaults, builtin.versions[6]!.bindingDefaults);
});

test("appending version 8 rewrote no earlier version", () => {
  // The compatibility assertion the whole phase turns on, stated once against every prior
  // version at once: none of them grew the action node, and each keeps the missing-PR posture
  // it was published with.
  const builtin = noMistakesReview();
  for (const [index, version] of builtin.versions.slice(0, 7).entries()) {
    assert.equal(
      version.graph.nodes.some((node) => node.kind === "session_action"),
      false,
      `version ${index + 1} must carry no session action node`,
    );
    assert.equal(
      version.completionPolicy.kind === "inspector" && version.completionPolicy.missingPrAction,
      index < 4 ? "offer_prepare_pr" : "prepare_pr",
      `version ${index + 1} must keep the missing-PR policy it was published with`,
    );
  }
});

// ---- Version 9: local Code Quality Judge before verified publication ----

const NO_MISTAKES_V9_NODES = [
  ["nmr-session", "session", 60, 60],
  ["nmr-check-typecheck", "check", 340, 60],
  ["nmr-check-test", "check", 340, 230],
  ["nmr-build-join", "all_pass", 620, 145],
  ["nmr-intent-conformance", "persona", 900, 60],
  ["nmr-code-risk", "persona", 1180, 60],
  ["nmr-test-evidence", "persona", 1180, 230],
  ["nmr-documentation", "persona", 1180, 400],
  ["nmr-depth-join", "all_pass", 1460, 230],
  ["nmr-code-quality-judge", "persona", 1740, 60],
  ["nmr-pull-request", "session_action", 2020, 60],
  ["nmr-end", "end", 2300, 60],
];

test("version 9 judges code quality before the verified PR action and completes locally", () => {
  const builtin = noMistakesReview();
  const version = builtin.versions[8]!;
  assert.equal(version.id, builtinWorkflowVersionId("no-mistakes-review", 9));
  assert.equal(version.version, 9);
  assert.equal(version.sourceDraftRevision, 8);
  assert.deepEqual(
    version.graph.nodes.map((node) => [node.id, node.kind, node.position.x, node.position.y]),
    NO_MISTAKES_V9_NODES,
  );
  assert.deepEqual(shapeOf(asDraft(version.graph)), [
    ["check:typecheck", "check:test"],
    ["builtin:intent-conformance-judge"],
    [
      "builtin:code-risk-reviewer",
      "builtin:test-evidence-auditor",
      "builtin:documentation-steward",
    ],
    ["builtin:code-quality-judge"],
    ["action:builtin:pull-request"],
  ]);

  const quality = version.graph.nodes.find((node) => node.id === "nmr-code-quality-judge");
  assert.ok(quality && quality.kind === "persona");
  const shippedQuality = BUILTIN_PERSONAS.find((item) => item.id === "builtin:code-quality-judge")!;
  assert.equal(quality.persona.sourcePersonaId, shippedQuality.id);
  assert.equal(quality.persona.guidanceMarkdown, shippedQuality.guidanceMarkdown);

  const pullRequest = version.graph.nodes.find((node) => node.id === "nmr-pull-request");
  assert.ok(pullRequest && pullRequest.kind === "session_action");
  const shippedAction = BUILTIN_SESSION_ACTIONS.find((item) => item.id === "builtin:pull-request")!;
  assert.equal(pullRequest.action.promptMarkdown, LEGACY_PULL_REQUEST_PROMPT);
  assert.notEqual(pullRequest.action.promptMarkdown, shippedAction.promptMarkdown);
  assert.deepEqual(pullRequest.action.completion, { kind: "pull_request" });

  const route = (source: string, port: string) => version.graph.edges
    .filter((edge) => edge.source === source && edge.sourcePort === port)
    .map((edge) => `${edge.target}:${edge.targetPort}`);
  assert.deepEqual(route("nmr-depth-join", "pass"), ["nmr-code-quality-judge:activate"]);
  assert.deepEqual(route("nmr-code-quality-judge", "fail"), ["nmr-session:return_for_changes"]);
  assert.deepEqual(route("nmr-code-quality-judge", "pass"), ["nmr-pull-request:activate"]);
  assert.deepEqual(route("nmr-pull-request", "complete"), ["nmr-end:terminal"]);

  assert.deepEqual(version.completionPolicy, { kind: "none" });
  assert.equal(version.resumptionPolicy, "auto");
  assert.deepEqual(version.bindingDefaults, builtin.versions[7]!.bindingDefaults);
  assert.deepEqual(builtin.definition.completionPolicy, { kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait" });
});

test("appending version 9 rewrote no earlier version", () => {
  const builtin = noMistakesReview();
  assert.equal(builtin.versions.length, 24);
  for (const [index, version] of builtin.versions.slice(0, 8).entries()) {
    assert.equal(
      version.graph.nodes.some((node) => node.id === "nmr-code-quality-judge"),
      false,
      `version ${index + 1} grew Code Quality Judge`,
    );
    assert.equal(version.completionPolicy.kind, "inspector", `version ${index + 1} lost its gate`);
  }
  assert.deepEqual(
    builtin.versions[7]!.graph.nodes.map((node) => [node.id, node.kind, node.position.x, node.position.y]),
    NO_MISTAKES_V8_NODES,
  );
});

// ---- Version 10: code review together, then evidence and documentation ----

const NO_MISTAKES_V10_NODES = [
  ["nmr-session", "session", 60, 60],
  ["nmr-check-typecheck", "check", 340, 60],
  ["nmr-check-test", "check", 340, 230],
  ["nmr-build-join", "all_pass", 620, 145],
  ["nmr-intent-conformance", "persona", 900, 60],
  ["nmr-code-risk", "persona", 1180, 60],
  ["nmr-code-quality-judge", "persona", 1180, 230],
  ["nmr-depth-join", "all_pass", 1460, 145],
  ["nmr-test-evidence", "persona", 1740, 60],
  ["nmr-documentation", "persona", 1740, 230],
  ["nmr-evidence-documentation-join", "all_pass", 2020, 145],
  ["nmr-pull-request", "session_action", 2300, 60],
  ["nmr-end", "end", 2580, 60],
];

test("version 10 reviews code in stage 3 and evidence and documentation in stage 4", () => {
  const builtin = noMistakesReview();
  const version = builtin.versions[9]!;
  assert.equal(version.id, builtinWorkflowVersionId("no-mistakes-review", 10));
  assert.equal(version.version, 10);
  assert.equal(version.sourceDraftRevision, 9);
  assert.deepEqual(
    version.graph.nodes.map((node) => [node.id, node.kind, node.position.x, node.position.y]),
    NO_MISTAKES_V10_NODES,
  );
  assert.deepEqual(shapeOf(asDraft(version.graph)), [
    ["check:typecheck", "check:test"],
    ["builtin:intent-conformance-judge"],
    ["builtin:code-risk-reviewer", "builtin:code-quality-judge"],
    ["builtin:test-evidence-auditor", "builtin:documentation-steward"],
    ["action:builtin:pull-request"],
  ]);

  const route = (source: string, port: string) => version.graph.edges
    .filter((edge) => edge.source === source && edge.sourcePort === port)
    .map((edge) => `${edge.target}:${edge.targetPort}`)
    .sort();
  assert.deepEqual(route("nmr-intent-conformance", "pass"), [
    "nmr-code-quality-judge:activate",
    "nmr-code-risk:activate",
  ]);
  for (const nodeId of ["nmr-code-risk", "nmr-code-quality-judge"]) {
    assert.deepEqual(route(nodeId, "pass"), ["nmr-depth-join:result"]);
    assert.deepEqual(route(nodeId, "fail"), ["nmr-depth-join:result"]);
  }
  assert.deepEqual(route("nmr-depth-join", "fail"), ["nmr-session:return_for_changes"]);
  assert.deepEqual(route("nmr-depth-join", "pass"), [
    "nmr-documentation:activate",
    "nmr-test-evidence:activate",
  ]);
  for (const nodeId of ["nmr-test-evidence", "nmr-documentation"]) {
    assert.deepEqual(route(nodeId, "pass"), ["nmr-evidence-documentation-join:result"]);
    assert.deepEqual(route(nodeId, "fail"), ["nmr-evidence-documentation-join:result"]);
  }
  assert.deepEqual(route("nmr-evidence-documentation-join", "fail"), [
    "nmr-session:return_for_changes",
  ]);
  assert.deepEqual(route("nmr-evidence-documentation-join", "pass"), [
    "nmr-pull-request:activate",
  ]);
  assert.deepEqual(route("nmr-pull-request", "complete"), ["nmr-end:terminal"]);

  assert.deepEqual(version.completionPolicy, { kind: "none" });
  assert.equal(version.resumptionPolicy, "auto");
  assert.deepEqual(version.bindingDefaults, builtin.versions[8]!.bindingDefaults);
  assert.deepEqual(
    builtin.versions[8]!.graph.nodes.map((node) => [node.id, node.kind, node.position.x, node.position.y]),
    NO_MISTAKES_V9_NODES,
    "appending v10 must not rewrite v9",
  );
});

// ---- Version 11: code design joins the parallel code-review stage ----

const NO_MISTAKES_V11_NODES = [
  ["nmr-session", "session", 60, 60],
  ["nmr-check-typecheck", "check", 340, 60],
  ["nmr-check-test", "check", 340, 230],
  ["nmr-build-join", "all_pass", 620, 145],
  ["nmr-intent-conformance", "persona", 900, 60],
  ["nmr-code-risk", "persona", 1180, 60],
  ["nmr-code-quality-judge", "persona", 1180, 230],
  ["nmr-code-design", "persona", 1180, 400],
  ["nmr-depth-join", "all_pass", 1460, 230],
  ["nmr-test-evidence", "persona", 1740, 60],
  ["nmr-documentation", "persona", 1740, 230],
  ["nmr-evidence-documentation-join", "all_pass", 2020, 145],
  ["nmr-pull-request", "session_action", 2300, 60],
  ["nmr-end", "end", 2580, 60],
];

test("version 11 reviews design alongside risk and quality in stage 3", () => {
  const builtin = noMistakesReview();
  const version = builtin.versions[10]!;
  assert.equal(version.id, builtinWorkflowVersionId("no-mistakes-review", 11));
  assert.equal(version.version, 11);
  assert.equal(version.sourceDraftRevision, 10);
  assert.deepEqual(
    version.graph.nodes.map((node) => [node.id, node.kind, node.position.x, node.position.y]),
    NO_MISTAKES_V11_NODES,
  );
  assert.deepEqual(shapeOf(asDraft(version.graph)), [
    ["check:typecheck", "check:test"],
    ["builtin:intent-conformance-judge"],
    [
      "builtin:code-risk-reviewer",
      "builtin:code-quality-judge",
      "builtin:code-design-reviewer",
    ],
    ["builtin:test-evidence-auditor", "builtin:documentation-steward"],
    ["action:builtin:pull-request"],
  ]);

  // The snapshot is THIS build's document, which is what keeps the shipped workflow from
  // reporting itself outdated against the shipped Persona it was assembled from.
  const design = version.graph.nodes.find((node) => node.id === "nmr-code-design");
  assert.ok(design && design.kind === "persona");
  const shippedDesign = BUILTIN_PERSONAS.find((item) => item.id === "builtin:code-design-reviewer")!;
  assert.equal(design.persona.sourcePersonaId, shippedDesign.id);
  assert.equal(design.persona.guidanceMarkdown, shippedDesign.guidanceMarkdown);
  assert.equal(personaSnapshotIsOutdated(design.persona, shippedDesign), false);

  const route = (source: string, port: string) => version.graph.edges
    .filter((edge) => edge.source === source && edge.sourcePort === port)
    .map((edge) => `${edge.target}:${edge.targetPort}`)
    .sort();
  // Design is activated by the same pass that activates the other two, so all three judge one
  // submission and one repair packet carries whatever they found.
  assert.deepEqual(route("nmr-intent-conformance", "pass"), [
    "nmr-code-design:activate",
    "nmr-code-quality-judge:activate",
    "nmr-code-risk:activate",
  ]);
  for (const nodeId of ["nmr-code-risk", "nmr-code-quality-judge", "nmr-code-design"]) {
    assert.deepEqual(route(nodeId, "pass"), ["nmr-depth-join:result"]);
    assert.deepEqual(route(nodeId, "fail"), ["nmr-depth-join:result"]);
  }
  assert.deepEqual(route("nmr-depth-join", "fail"), ["nmr-session:return_for_changes"]);
  assert.deepEqual(route("nmr-depth-join", "pass"), [
    "nmr-documentation:activate",
    "nmr-test-evidence:activate",
  ]);
  assert.deepEqual(route("nmr-evidence-documentation-join", "pass"), [
    "nmr-pull-request:activate",
  ]);
  assert.deepEqual(route("nmr-pull-request", "complete"), ["nmr-end:terminal"]);

  // Everything except stage 3's third member is version 10's posture, unchanged.
  assert.deepEqual(version.completionPolicy, { kind: "none" });
  assert.equal(version.resumptionPolicy, "auto");
  assert.deepEqual(version.bindingDefaults, builtin.versions[9]!.bindingDefaults);
});

test("appending version 11 rewrote no earlier version", () => {
  const builtin = noMistakesReview();
  assert.equal(builtin.versions.length, 24);
  for (const [index, version] of builtin.versions.slice(0, 10).entries()) {
    assert.equal(
      version.graph.nodes.some((node) => node.id === "nmr-code-design"),
      false,
      `version ${index + 1} grew Code Design Reviewer`,
    );
  }
  assert.deepEqual(
    builtin.versions[9]!.graph.nodes.map((node) => [node.id, node.kind, node.position.x, node.position.y]),
    NO_MISTAKES_V10_NODES,
    "appending v11 must not rewrite v10",
  );
});

// ---- Version 12: Slop Filter joins the parallel evidence and documentation stage ----

const NO_MISTAKES_V12_NODES = [
  ["nmr-session", "session", 60, 60],
  ["nmr-check-typecheck", "check", 340, 60],
  ["nmr-check-test", "check", 340, 230],
  ["nmr-build-join", "all_pass", 620, 145],
  ["nmr-intent-conformance", "persona", 900, 60],
  ["nmr-code-risk", "persona", 1180, 60],
  ["nmr-code-quality-judge", "persona", 1180, 230],
  ["nmr-code-design", "persona", 1180, 400],
  ["nmr-depth-join", "all_pass", 1460, 230],
  ["nmr-test-evidence", "persona", 1740, 60],
  ["nmr-documentation", "persona", 1740, 230],
  ["nmr-slop-filter", "persona", 1740, 400],
  ["nmr-evidence-documentation-join", "all_pass", 2020, 230],
  ["nmr-pull-request", "session_action", 2300, 60],
  ["nmr-end", "end", 2580, 60],
];

test("version 12 reviews slop alongside evidence and documentation in stage 4", () => {
  const builtin = noMistakesReview();
  const version = builtin.versions[11]!;
  assert.equal(version.id, builtinWorkflowVersionId("no-mistakes-review", 12));
  assert.equal(version.version, 12);
  assert.equal(version.sourceDraftRevision, 11);
  assert.deepEqual(
    version.graph.nodes.map((node) => [node.id, node.kind, node.position.x, node.position.y]),
    NO_MISTAKES_V12_NODES,
  );
  assert.deepEqual(shapeOf(asDraft(version.graph)), [
    ["check:typecheck", "check:test"],
    ["builtin:intent-conformance-judge"],
    [
      "builtin:code-risk-reviewer",
      "builtin:code-quality-judge",
      "builtin:code-design-reviewer",
    ],
    [
      "builtin:test-evidence-auditor",
      "builtin:documentation-steward",
      "builtin:slop-filter",
    ],
    ["action:builtin:pull-request"],
  ]);

  const slop = version.graph.nodes.find((node) => node.id === "nmr-slop-filter");
  assert.ok(slop && slop.kind === "persona");
  const shippedSlop = BUILTIN_PERSONAS.find((item) => item.id === "builtin:slop-filter")!;
  assert.equal(slop.persona.sourcePersonaId, shippedSlop.id);
  assert.equal(slop.persona.guidanceMarkdown, shippedSlop.guidanceMarkdown);
  assert.equal(personaSnapshotIsOutdated(slop.persona, shippedSlop), false);

  const route = (source: string, port: string) => version.graph.edges
    .filter((edge) => edge.source === source && edge.sourcePort === port)
    .map((edge) => `${edge.target}:${edge.targetPort}`)
    .sort();
  assert.deepEqual(route("nmr-depth-join", "pass"), [
    "nmr-documentation:activate",
    "nmr-slop-filter:activate",
    "nmr-test-evidence:activate",
  ]);
  for (const nodeId of ["nmr-test-evidence", "nmr-documentation", "nmr-slop-filter"]) {
    assert.deepEqual(route(nodeId, "pass"), ["nmr-evidence-documentation-join:result"]);
    assert.deepEqual(route(nodeId, "fail"), ["nmr-evidence-documentation-join:result"]);
  }
  assert.deepEqual(route("nmr-evidence-documentation-join", "fail"), [
    "nmr-session:return_for_changes",
  ]);
  assert.deepEqual(route("nmr-evidence-documentation-join", "pass"), [
    "nmr-pull-request:activate",
  ]);

  assert.deepEqual(version.completionPolicy, { kind: "none" });
  assert.equal(version.resumptionPolicy, "auto");
  assert.deepEqual(version.bindingDefaults, builtin.versions[10]!.bindingDefaults);
});

test("appending version 12 rewrote no earlier version", () => {
  const builtin = noMistakesReview();
  for (const [index, version] of builtin.versions.slice(0, 11).entries()) {
    assert.equal(
      version.graph.nodes.some((node) => node.id === "nmr-slop-filter"),
      false,
      `version ${index + 1} grew Slop Filter`,
    );
  }
  assert.deepEqual(
    builtin.versions[10]!.graph.nodes.map((node) => [
      node.id,
      node.kind,
      node.position.x,
      node.position.y,
    ]),
    NO_MISTAKES_V11_NODES,
    "appending v12 must not rewrite v11",
  );
});

test("version 13 changes only evidence readiness enforcement", () => {
  const builtin = noMistakesReview();
  const prior = builtin.versions[11]!;
  const version = builtin.versions[12]!;
  assert.equal(version.id, builtinWorkflowVersionId("no-mistakes-review", 13));
  assert.equal(version.version, 13);
  assert.equal(version.sourceDraftRevision, 12);
  assert.equal(version.evidenceReadinessPolicy, "criterion_mapped_v1");
  assert.equal(prior.evidenceReadinessPolicy, "off");
  assert.deepEqual(version.graph, prior.graph);
  assert.deepEqual(version.completionPolicy, prior.completionPolicy);
  assert.equal(version.resumptionPolicy, prior.resumptionPolicy);
  assert.deepEqual(version.bindingDefaults, prior.bindingDefaults);
});

test("version 14 pins Code Design to Codex Sol and every other reviewer to Codex Terra", () => {
  const builtin = noMistakesReview();
  const prior = builtin.versions[12]!;
  const version = builtin.versions[13]!;
  assert.equal(version.id, builtinWorkflowVersionId("no-mistakes-review", 14));
  assert.equal(version.version, 14);
  assert.equal(version.sourceDraftRevision, 13);
  assert.equal(version.evidenceReadinessPolicy, prior.evidenceReadinessPolicy);
  assert.deepEqual(version.completionPolicy, prior.completionPolicy);
  assert.equal(version.resumptionPolicy, prior.resumptionPolicy);
  assert.deepEqual(version.bindingDefaults, prior.bindingDefaults);
  assert.deepEqual(version.graph.edges, prior.graph.edges);

  const priorNodes = new Map(prior.graph.nodes.map((node) => [node.id, node]));
  const reviewerNodes = version.graph.nodes.filter((node) => node.kind === "persona");
  assert.equal(reviewerNodes.length, 7);
  for (const node of version.graph.nodes) {
    const earlier = priorNodes.get(node.id);
    assert.ok(earlier, `${node.id} was added in the routing-only version`);
    if (node.kind !== "persona") {
      assert.deepEqual(node, earlier);
      continue;
    }
    assert.equal(node.persona.runner, "codex");
    assert.equal(
      node.persona.model,
      node.persona.sourcePersonaId === "builtin:code-design-reviewer"
        ? "gpt-5.6-sol"
        : "gpt-5.6-terra",
    );
    assert.ok(earlier.kind === "persona");
    assert.equal(earlier.persona.runner, null);
    assert.equal(earlier.persona.model, null);
    assert.deepEqual(
      { ...node, persona: { ...node.persona, runner: null, model: null } },
      earlier,
      `${node.id} changed beyond its execution routing`,
    );
  }
});

// ---- Version 15: test coverage joins intent conformance in stage 2 ----

const NO_MISTAKES_V15_NODES = [
  ["nmr-session", "session", 60, 60],
  ["nmr-check-typecheck", "check", 340, 60],
  ["nmr-check-test", "check", 340, 230],
  ["nmr-build-join", "all_pass", 620, 145],
  ["nmr-intent-conformance", "persona", 900, 60],
  ["nmr-test-coverage-judge", "persona", 900, 230],
  ["nmr-intent-coverage-join", "all_pass", 1180, 145],
  ["nmr-code-risk", "persona", 1460, 60],
  ["nmr-code-quality-judge", "persona", 1460, 230],
  ["nmr-code-design", "persona", 1460, 400],
  ["nmr-depth-join", "all_pass", 1740, 230],
  ["nmr-test-evidence", "persona", 2020, 60],
  ["nmr-documentation", "persona", 2020, 230],
  ["nmr-slop-filter", "persona", 2020, 400],
  ["nmr-evidence-documentation-join", "all_pass", 2300, 230],
  ["nmr-pull-request", "session_action", 2580, 60],
  ["nmr-end", "end", 2860, 60],
];

test("version 15 reviews test coverage alongside intent conformance in stage 2", () => {
  const builtin = noMistakesReview();
  const prior = builtin.versions[13]!;
  const version = builtin.versions[14]!;
  assert.equal(version.id, builtinWorkflowVersionId("no-mistakes-review", 15));
  assert.equal(version.version, 15);
  assert.equal(version.sourceDraftRevision, 14);
  assert.deepEqual(
    version.graph.nodes.map((node) => [node.id, node.kind, node.position.x, node.position.y]),
    NO_MISTAKES_V15_NODES,
  );
  assert.deepEqual(shapeOf(asDraft(version.graph)), [
    ["check:typecheck", "check:test"],
    ["builtin:intent-conformance-judge", "builtin:test-coverage-judge"],
    [
      "builtin:code-risk-reviewer",
      "builtin:code-quality-judge",
      "builtin:code-design-reviewer",
    ],
    [
      "builtin:test-evidence-auditor",
      "builtin:documentation-steward",
      "builtin:slop-filter",
    ],
    ["action:builtin:pull-request"],
  ]);

  const coverage = version.graph.nodes.find((node) => node.id === "nmr-test-coverage-judge");
  assert.ok(coverage && coverage.kind === "persona");
  const shippedCoverage = BUILTIN_PERSONAS.find(
    (item) => item.id === "builtin:test-coverage-judge",
  )!;
  assert.equal(coverage.persona.sourcePersonaId, shippedCoverage.id);
  assert.match(coverage.persona.guidanceMarkdown, /At least 80% of the changed executable lines/);
  assert.match(coverage.persona.guidanceMarkdown, /## The 80% floor/);
  assert.notEqual(coverage.persona.guidanceMarkdown, shippedCoverage.guidanceMarkdown);
  assert.equal(coverage.persona.runner, "codex");
  assert.equal(coverage.persona.model, "gpt-5.6-terra");
  assert.equal(personaSnapshotIsOutdated(coverage.persona, shippedCoverage), true);

  const route = (source: string, port: string) => version.graph.edges
    .filter((edge) => edge.source === source && edge.sourcePort === port)
    .map((edge) => `${edge.target}:${edge.targetPort}`)
    .sort();
  assert.deepEqual(route("nmr-build-join", "pass"), [
    "nmr-intent-conformance:activate",
    "nmr-test-coverage-judge:activate",
  ]);
  for (const nodeId of ["nmr-intent-conformance", "nmr-test-coverage-judge"]) {
    assert.deepEqual(route(nodeId, "pass"), ["nmr-intent-coverage-join:result"]);
    assert.deepEqual(route(nodeId, "fail"), ["nmr-intent-coverage-join:result"]);
  }
  assert.deepEqual(route("nmr-intent-coverage-join", "fail"), [
    "nmr-session:return_for_changes",
  ]);
  assert.deepEqual(route("nmr-intent-coverage-join", "pass"), [
    "nmr-code-design:activate",
    "nmr-code-quality-judge:activate",
    "nmr-code-risk:activate",
  ]);

  const reviewerNodes = version.graph.nodes.filter((node) => node.kind === "persona");
  assert.equal(reviewerNodes.length, 8);
  for (const node of reviewerNodes) {
    assert.equal(node.persona.runner, "codex");
    assert.equal(
      node.persona.model,
      node.persona.sourcePersonaId === "builtin:code-design-reviewer"
        ? "gpt-5.6-sol"
        : "gpt-5.6-terra",
    );
  }

  assert.equal(version.evidenceReadinessPolicy, prior.evidenceReadinessPolicy);
  assert.deepEqual(version.completionPolicy, prior.completionPolicy);
  assert.equal(version.resumptionPolicy, prior.resumptionPolicy);
  assert.deepEqual(version.bindingDefaults, prior.bindingDefaults);
});

test("version 16 keeps the coverage stage but updates its frozen Persona snapshot", () => {
  const builtin = noMistakesReview();
  const prior = builtin.versions[14]!;
  const version = builtin.versions[15]!;
  assert.equal(version.id, builtinWorkflowVersionId("no-mistakes-review", 16));
  assert.equal(version.version, 16);
  assert.equal(version.sourceDraftRevision, 15);
  assert.deepEqual(asDraft(version.graph), asDraft(prior.graph));
  assert.deepEqual(version.completionPolicy, prior.completionPolicy);
  assert.equal(version.resumptionPolicy, prior.resumptionPolicy);
  assert.equal(version.evidenceReadinessPolicy, prior.evidenceReadinessPolicy);
  assert.deepEqual(version.bindingDefaults, prior.bindingDefaults);
  const priorCoverage = prior.graph.nodes.find((node) => node.id === "nmr-test-coverage-judge");
  assert.ok(priorCoverage && priorCoverage.kind === "persona");
  const coverage = version.graph.nodes.find((node) => node.id === "nmr-test-coverage-judge");
  assert.ok(coverage && coverage.kind === "persona");
  assert.notEqual(coverage.persona.guidanceMarkdown, priorCoverage.persona.guidanceMarkdown);
  assert.doesNotMatch(coverage.persona.guidanceMarkdown, /\b80%\b|percentage|quantitative floor/i);
  assert.match(coverage.persona.guidanceMarkdown, /appropriately cover the material changed behavior/);
});

test("version 17 changes only intent guidance and preserves every earlier intent snapshot", () => {
  const builtin = noMistakesReview();
  const prior = builtin.versions[15]!;
  const version = builtin.versions[16]!;
  const intentId = "builtin:intent-conformance-judge";
  const current = BUILTIN_PERSONAS.find((persona) => persona.id === intentId)!;
  assert.equal(version.id, builtinWorkflowVersionId("no-mistakes-review", 17));
  assert.equal(version.version, 17);
  assert.equal(version.sourceDraftRevision, 16);
  assert.deepEqual(version, {
    ...prior,
    id: version.id,
    version: 17,
    sourceDraftRevision: 16,
    graph: {
      ...prior.graph,
      nodes: prior.graph.nodes.map((node) => node.kind === "persona"
        && node.persona.sourcePersonaId === intentId
        ? { ...node, persona: {
          ...node.persona,
          description: current.description,
          guidanceMarkdown: current.guidanceMarkdown,
        } }
        : node),
    },
  });

  for (const historical of builtin.versions.slice(0, 16)) {
    const node = historical.graph.nodes.find((candidate) => candidate.kind === "persona"
      && candidate.persona.sourcePersonaId === intentId);
    assert.ok(node && node.kind === "persona");
    // Digest of the authored prompt before v17, independent of the snapshot override.
    assert.equal(
      createHash("sha256").update(node.persona.guidanceMarkdown).digest("hex"),
      "965d30119963306103a6cf3df68c5a326704dffbab7d7bf1746373d3fa7ad244",
      `version ${historical.version} changed its intent policy`,
    );
    assert.equal(node.persona.description,
      "Decides one narrow question: does this change contradict the acceptance criteria the human "
      + "actually stated?");
    assert.equal(node.persona.runner, historical.version < 14 ? null : "codex");
    assert.equal(node.persona.model, historical.version < 14 ? null : "gpt-5.6-terra");
  }
});

test("appending version 15 rewrote no earlier version", () => {
  const builtin = noMistakesReview();
  for (const [index, version] of builtin.versions.slice(0, 14).entries()) {
    assert.equal(
      version.graph.nodes.some((node) => node.id === "nmr-test-coverage-judge"),
      false,
      `version ${index + 1} grew Test Coverage Judge`,
    );
    assert.equal(
      version.graph.nodes.some((node) => node.id === "nmr-intent-coverage-join"),
      false,
      `version ${index + 1} grew the stage 2 all-pass join`,
    );
  }
  assert.deepEqual(
    builtin.versions[13]!.graph.nodes.map((node) => [
      node.id,
      node.kind,
      node.position.x,
      node.position.y,
    ]),
    NO_MISTAKES_V12_NODES,
    "appending v15 must not rewrite v14",
  );
});


test("the review presets ship the agreed judges and delivery boundaries", () => {
  const expected = {
    "general-review": [
      ["check:typecheck", "check:test", "check:lint"], ["builtin:intent-conformance-judge"],
      ["builtin:code-risk-reviewer", "builtin:code-quality-judge", "builtin:test-coverage-judge"],
      ["builtin:test-evidence-auditor", "builtin:slop-filter"], ["action:builtin:pull-request"],
    ],
    "bug-fix-review": [
      ["check:typecheck", "check:test", "check:lint"], ["builtin:intent-conformance-judge"],
      ["builtin:root-cause-regression-judge", "builtin:code-risk-reviewer", "builtin:test-coverage-judge"],
      ["builtin:test-evidence-auditor", "builtin:slop-filter"], ["action:builtin:pull-request"],
    ],
    "plan-validation": [
      ["builtin:intent-conformance-judge"],
      ["builtin:plan-consistency-judge", "builtin:phase-dependencies-judge", "builtin:plan-feasibility-judge"],
      ["action:builtin:pull-request"],
    ],
  };
  for (const [slug, stages] of Object.entries(expected)) {
    const builtin = BUILTIN_WORKFLOWS.find((entry) => entry.definition.id === builtinWorkflowId(slug))!;
    assert.ok(builtin, slug);
    assert.deepEqual(shapeOf(builtin.definition.draft), stages);
    assert.deepEqual(builtin.definition.completionPolicy, { kind: "none" });
    assert.deepEqual(builtin.definition.bindingDefaults, {
      ...DEFAULT_WORKFLOW_BINDING_DEFAULTS,
    });
  }
});

test("Plan Validation appends publication without changing its existing version", () => {
  const builtin = BUILTIN_WORKFLOWS.find((entry) => entry.definition.id === builtinWorkflowId("plan-validation"))!;
  assert.equal(builtin.versions.length, 4);
  assert.equal(createHash("sha256").update(JSON.stringify(builtin.versions[0])).digest("hex"),
    "a58d4a956619419b693461dffd9e48f42110a69545b2b2d39b216d6ef8995899");
  assert.equal(builtin.definition.currentVersionId, builtinWorkflowVersionId("plan-validation", 4));
  const graph = builtin.versions[1]!.graph;
  assert.ok(graph.nodes.some((node) => node.id === "pv-pull-request" && node.kind === "session_action"));
  assert.ok(graph.edges.some((edge) => edge.source === "pv-pull-request" && edge.sourcePort === "complete" && edge.target === "pv-end"));
});

test("version 18 adds only the Inspector gate to version 17", () => {
  const versions = noMistakesReview().versions;
  assert.deepEqual(versions[17], {
    ...versions[16]!,
    id: builtinWorkflowVersionId("no-mistakes-review", 18),
    version: 18,
    sourceDraftRevision: 17,
    completionPolicy: {
      kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait",
    },
  });
  assert.deepEqual(versions[16]!.completionPolicy, { kind: "none" });
  assert.deepEqual(versions[17]!.completionPolicy, {
    kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait",
  });
});

for (const [slug, versionNumber, lintId, historicalDigest] of [
  ["no-mistakes-review", 19, "nmr-check-lint",
    "de90dd1233bb86bbff1e822632ed3b080753c72b443271801f2d9f7d37eb9cbe"],
  ["general-review", 2, "gr-lint",
    "98650066089e1ad0b80d9e31f1d50f7a9203748cebe6727f2a1e43a6fe87a945"],
  ["bug-fix-review", 2, "bfr-lint",
    "92b3439ef78b9b2159dd6ed42679ac5aa110c08e7d220965d65de172745dd032"],
] as const) {
  test(`${slug} gates every reviewer on typecheck, test, and lint in its first stage`, () => {
    const builtin = BUILTIN_WORKFLOWS.find((entry) => entry.definition.id === builtinWorkflowId(slug))!;
    const version = builtin.versions[versionNumber - 1]!;
    assert.equal(version.version, versionNumber);
    if (slug !== "no-mistakes-review") assert.deepEqual(builtin.definition.draft, asDraft(version.graph));
    const pipeline = projectStages(asDraft(version.graph))!;
    assert.ok(pipeline.sessionId);
    const gate = evaluation(pipeline.stages[0]);
    assert.deepEqual(shapeOf(asDraft(version.graph))[0], [
      "check:typecheck", "check:test", "check:lint",
    ]);
    assert.ok(gate.joinId);
    assert.equal(gate.members[2]!.nodeId, lintId);
    const route = (source: string, port: string) => version.graph.edges
      .filter((edge) => edge.source === source && edge.sourcePort === port)
      .map((edge) => `${edge.target}:${edge.targetPort}`)
      .sort();
    assert.deepEqual(route(pipeline.sessionId, "submitted"),
      gate.members.map((member) => `${member.nodeId}:activate`).sort());
    for (const member of gate.members) {
      assert.ok(member.nodeId);
      for (const port of ["pass", "fail"]) {
        assert.deepEqual(route(member.nodeId, port), [`${gate.joinId}:result`]);
      }
    }
    assert.deepEqual(route(gate.joinId, "fail"), [`${pipeline.sessionId}:return_for_changes`]);
    assert.deepEqual(route(gate.joinId, "pass"),
      evaluation(pipeline.stages[1]).members.map((member) => `${member.nodeId}:activate`).sort());

    // Only lint and the join's layout change. Every earlier node, route, Persona snapshot,
    // later stage, and delivery policy keeps the previous version's semantics.
    const prior = builtin.versions[versionNumber - 2]!;
    const withoutPositions = (graph: PublishedWorkflowGraph) => graph.nodes
      .filter((node) => node.id !== lintId)
      .map(({ position: _position, ...node }) => node);
    assert.deepEqual(withoutPositions(version.graph), withoutPositions(prior.graph));
    assert.deepEqual(version.graph.edges.filter((edge) =>
      edge.source !== lintId && edge.target !== lintId), prior.graph.edges);
    assert.deepEqual(version.completionPolicy, prior.completionPolicy);
    assert.equal(version.resumptionPolicy, prior.resumptionPolicy);
    assert.equal(version.evidenceReadinessPolicy, prior.evidenceReadinessPolicy);
    assert.deepEqual(version.bindingDefaults, prior.bindingDefaults);
    assert.equal(version.sourceDraftRevision, prior.sourceDraftRevision + 1);
    // Captured from the shipped catalog before adding lint, including all snapshots and IDs.
    assert.equal(createHash("sha256")
      .update(JSON.stringify(builtin.versions.slice(0, versionNumber - 1)))
      .digest("hex"), historicalDigest, "a previously shipped version changed");
    for (const historical of builtin.versions.slice(0, versionNumber - 1)) {
      assert.equal(historical.graph.nodes.some((node) =>
        node.kind === "check" && node.slot === "lint"), false, historical.id);
    }
  });
}

test("the GPT-6 upgrade preserves each earlier GPT-5.6 binding", () => {
  for (const [slug, version] of [["no-mistakes-review", 20], ["general-review", 3], ["bug-fix-review", 3], ["plan-validation", 3]] as const) {
    const builtin = BUILTIN_WORKFLOWS.find((item) => item.definition.id === builtinWorkflowId(slug))!;
    const previous = builtin.versions[version - 2]!;
    const current = builtin.versions[version - 1]!;
    assert.equal(current.version, previous.version + 1);
    assert.equal(current.sourceDraftRevision, previous.sourceDraftRevision + 1);
    assert.deepEqual(asDraft(current.graph), asDraft(previous.graph));
    assert.deepEqual(current.graph.edges, previous.graph.edges);
    assert.deepEqual(current.completionPolicy, previous.completionPolicy);
    assert.equal(current.resumptionPolicy, previous.resumptionPolicy);
    assert.equal(current.evidenceReadinessPolicy, previous.evidenceReadinessPolicy);
    assert.deepEqual(current.bindingDefaults, previous.bindingDefaults);
    for (const graphNode of current.graph.nodes) {
      if (graphNode.kind !== "persona") continue;
      const old = previous.graph.nodes.find((node) => node.id === graphNode.id);
      assert.ok(old && old.kind === "persona");
      assert.equal(old.persona.model?.startsWith("gpt-5.6-"), true);
      assert.equal(graphNode.persona.runner, "codex");
      assert.equal(graphNode.persona.model, "gpt-6-sol");
      assert.deepEqual({ ...graphNode.persona, model: old.persona.model }, old.persona);
    }
  }
});


test("Local Plan Validation is append-only review work with no PR action or completion gate", () => {
  const local = BUILTIN_WORKFLOWS.find((workflow) => workflow.definition.id === "builtin-workflow:local-plan-validation")!;
  assert.ok(local);
  assert.equal(local.versions.length, 2);
  const current = local.versions[0]!;
  assert.equal(current.version, 1);
  assert.equal(current.completionPolicy.kind, "none");
  assert.equal(current.graph.nodes.some((node) => node.kind === "session_action"), false);
  assert.equal(current.graph.nodes.filter((node) => node.kind === "persona").length, 4);
});

// Digests captured from the reviewed catalog before the documentation guidance update.
for (const [slug, previousCount, historicalDigest] of [
  [
    "no-mistakes-review",
    20,
    "d231ce2d4031344875d9da3ea956c612b349d4b691ed484154d13d01369d5050"
  ],
  [
    "documentation-review",
    1,
    "3f2c313a32997b703443496aa46473deb6a848dedc3714d65b111090f9f65631"
  ]
] as const) {
  test(`documentation guidelines append a version without rewriting ${slug} bindings`, () => {
    const builtin = BUILTIN_WORKFLOWS.find((item) => item.definition.id === builtinWorkflowId(slug))!;
    // No-Mistakes appended CodeRabbit (22) and the Local Inspector (23) after this one, and
    // both workflows then appended inherited routing.
    assert.equal(builtin.versions.length, previousCount + (slug === "no-mistakes-review" ? 4 : 2));
    assert.equal(createHash("sha256").update(JSON.stringify(builtin.versions.slice(0, previousCount)))
      .digest("hex"), historicalDigest, "a previously published snapshot changed");
    const previous = builtin.versions[previousCount - 1]!;
    const current = builtin.versions[previousCount]!;
    if (slug !== "no-mistakes-review") assert.equal(builtin.versions.at(-2)!.id, current.id);
    assert.deepEqual(asDraft(current.graph), asDraft(previous.graph));
    assert.deepEqual(current.graph.edges, previous.graph.edges);
    assert.deepEqual(current.completionPolicy, previous.completionPolicy);
    assert.deepEqual(current.bindingDefaults, previous.bindingDefaults);
    assert.equal(current.resumptionPolicy, previous.resumptionPolicy);
    assert.equal(current.evidenceReadinessPolicy, previous.evidenceReadinessPolicy);
    assert.equal(current.sourceDraftRevision, previous.sourceDraftRevision + 1);
    const changed = [];
    for (const node of current.graph.nodes) {
      if (node.kind !== "persona") continue;
      const old = previous.graph.nodes.find((item) => item.id === node.id);
      assert.ok(old && old.kind === "persona");
      assert.deepEqual({ ...node.persona, guidanceMarkdown: old.persona.guidanceMarkdown }, old.persona);
      if (node.persona.guidanceMarkdown !== old.persona.guidanceMarkdown) {
        changed.push(node.persona.sourcePersonaId);
        const source = BUILTIN_PERSONAS.find((item) => item.id === node.persona.sourcePersonaId)!;
        assert.equal(node.persona.guidanceMarkdown, source.guidanceMarkdown);
      }
    }
    assert.deepEqual(changed, slug === "no-mistakes-review" ? ["builtin:documentation-steward"] : [
      "builtin:documentation-steward", "builtin:documentation-consistency-judge", "builtin:conciseness-reference-judge",
    ]);
  });
}

// Captured from the catalog before version 23 was appended. Versions 1 to 22 are what existing
// bindings run, so appending the Local Inspector must leave every byte of them alone.
const NO_MISTAKES_REVIEW_V1_TO_V22_DIGEST = "88dd18da7d70d5b869f76c019a649ae139c2159447ae49a0d64532e436a3a509";

test("version 23 runs the Local Inspector last before the Pull Request action and rewrites no earlier version", () => {
  const builtin = noMistakesReview();
  assert.equal(builtin.versions.length, 24);
  assert.equal(
    createHash("sha256").update(JSON.stringify(builtin.versions.slice(0, 22))).digest("hex"),
    NO_MISTAKES_REVIEW_V1_TO_V22_DIGEST,
    "a previously published No-Mistakes version changed",
  );
  const previous = builtin.versions[21]!;
  const current = builtin.versions[22]!;
  assert.equal(current.id, builtinWorkflowVersionId(NO_MISTAKES_REVIEW_WORKFLOW_SLUG, 23));
  assert.equal(current.sourceDraftRevision, previous.sourceDraftRevision + 1);
  // The completion policy is version 22's: the gate after the pull request stays, and is what
  // confirms the pushed content is the content the local review passed.
  assert.deepEqual(current.completionPolicy, previous.completionPolicy);
  assert.deepEqual(current.completionPolicy, { kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait" });
  assert.deepEqual(current.bindingDefaults, previous.bindingDefaults);
  assert.equal(current.resumptionPolicy, previous.resumptionPolicy);
  assert.equal(current.evidenceReadinessPolicy, previous.evidenceReadinessPolicy);

  const before = shapeOf(asDraft(previous.graph));
  const after = shapeOf(asDraft(current.graph));
  assert.deepEqual(after, [...before.slice(0, -1), ["check:inspector"], before.at(-1)!],
    "one stage, holding only the Local Inspector, immediately before the Pull Request action");
  assert.deepEqual(after.at(-1), [`action:${PULL_REQUEST_SESSION_ACTION_ID}`]);

  // A new node id, and every earlier node keeps its id and Persona snapshot.
  const inspectorNodes = current.graph.nodes.filter((node) => node.kind === "check" && node.slot === "inspector");
  assert.deepEqual(inspectorNodes.map((node) => node.id), ["nmr-check-local-inspector"]);
  for (const version of builtin.versions.slice(0, 22)) {
    assert.equal(version.graph.nodes.some((node) => node.id === "nmr-check-local-inspector"), false);
    assert.equal(version.graph.nodes.some((node) => node.kind === "check" && node.slot === "inspector"), false);
  }
  for (const node of previous.graph.nodes) {
    const same = current.graph.nodes.find((candidate) => candidate.id === node.id);
    assert.ok(same, `node ${node.id} survives into version 23`);
    if (node.kind === "persona") assert.deepEqual(same.kind === "persona" ? same.persona : null, node.persona);
  }
  // The stage's pass reaches the action and its fail returns to the session for repair, so a
  // run that spends its rounds on the Local Inspector never opens a pull request.
  const route = (port: string) => current.graph.edges
    .filter((edge) => edge.source === "nmr-check-local-inspector" && edge.sourcePort === port)
    .map((edge) => `${edge.target}:${edge.targetPort}`);
  assert.deepEqual(route("pass"), ["nmr-pull-request:activate"]);
  assert.deepEqual(route("fail"), ["nmr-session:return_for_changes"]);
});

test("every built-in workflow's current and historical Inspector findings policy is explicitly accounted for", () => {
  const expectedCurrent = new Map([
    [
      builtinWorkflowId("no-mistakes-review"),
      {
        version: 24,
        completionPolicy: { kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait" },
      },
    ],
    [builtinWorkflowId("general-review"), { version: 4, completionPolicy: { kind: "none" } }],
    [builtinWorkflowId("bug-fix-review"), { version: 4, completionPolicy: { kind: "none" } }],
    [builtinWorkflowId("plan-validation"), { version: 4, completionPolicy: { kind: "none" } }],
    [builtinWorkflowId("local-plan-validation"), { version: 2, completionPolicy: { kind: "none" } }],
    [builtinWorkflowId("documentation-review"), { version: 3, completionPolicy: { kind: "none" } }],
  ]);

  assert.deepEqual(
    BUILTIN_WORKFLOWS.map((entry) => entry.definition.id).sort(),
    [...expectedCurrent.keys()].sort(),
    "inventory every built-in workflow explicitly so a new preset cannot ship restart_workflow unnoticed",
  );

  for (const builtin of BUILTIN_WORKFLOWS) {
    const expected = expectedCurrent.get(builtin.definition.id)!;
    const current = builtin.versions.at(-1)!;
    assert.equal(current.version, expected.version, builtin.definition.id);
    assert.deepEqual(current.completionPolicy, expected.completionPolicy, current.id);
    assert.deepEqual(builtin.definition.completionPolicy, expected.completionPolicy, builtin.definition.id);
    assert.equal(
      current.completionPolicy.kind === "inspector" && current.completionPolicy.onFindings === "restart_workflow",
      false,
      `${current.id} must not publish restart_workflow on its current version`,
    );

    if (builtin.definition.id !== NO_MISTAKES_REVIEW_WORKFLOW_ID) {
      for (const version of builtin.versions) {
        assert.deepEqual(version.completionPolicy, { kind: "none" }, version.id);
      }
      continue;
    }

    for (const version of builtin.versions) {
      if (version.version <= 3) {
        assert.deepEqual(
          version.completionPolicy,
          { kind: "inspector", onFindings: "restart_workflow", missingPrAction: "offer_prepare_pr" },
          `${version.id} stays immutable for historical pinned bindings`,
        );
      } else if (version.version === 4) {
        assert.deepEqual(
          version.completionPolicy,
          { kind: "inspector", onFindings: "inspector_only", missingPrAction: "offer_prepare_pr" },
          version.id,
        );
      } else if (version.version <= 7) {
        assert.deepEqual(
          version.completionPolicy,
          { kind: "inspector", onFindings: "inspector_only", missingPrAction: "prepare_pr" },
          version.id,
        );
      } else if (version.version === 8 || version.version >= 18) {
        assert.deepEqual(
          version.completionPolicy,
          { kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait" },
          version.id,
        );
      } else {
        assert.deepEqual(version.completionPolicy, { kind: "none" }, version.id);
      }
    }
  }
});
