// The three non-blocking warnings (C5 in docs/plans/mcp-workflow-authoring/phased-plan.md): each
// appears only when its input is passed, carries the node it is about, and never changes `valid`.
import assert from "node:assert/strict";
import test from "node:test";
import { NEW_WORKFLOW_DRAFT } from "../src/shared/protocol.ts";
import { WORKFLOW_DIAGNOSTIC_CODES, emptyWorkflowCommandView, personaSnapshotOf, sessionActionSnapshotOf } from "../src/shared/workflow.ts";
import type { Persona, PublishedWorkflowGraph, SessionAction, WorkflowDraftGraph } from "../src/shared/workflow.ts";
import {
  staleSnapshotsOf,
  validateWorkflowGraph,
  workflowCommandReadiness,
  workflowGraphWarnings,
} from "../src/shared/workflow-graph.ts";
import { compileStages } from "../src/shared/workflow-stages.ts";

const persona: Persona = {
  id: "reviewer",
  name: "Reviewer",
  normalizedName: "reviewer",
  description: "",
  guidanceMarkdown: "# Review",
  runner: null,
  model: null,
  effort: null,
  revision: 1,
  builtin: false,
  archivedAt: null,
  createdAt: 0,
  updatedAt: 0,
  provenance: null,
} as unknown as Persona;

/** A valid pipeline: one Persona, a `test` check and an `inspector` check in one stage. */
const draft: WorkflowDraftGraph = compileStages({
  sessionId: "session", endId: "end", endOutcome: "Complete",
  stages: [{ kind: "evaluation", joinId: "join", members: [
    { nodeId: "judge", kind: "persona", personaId: persona.id },
    { nodeId: "tests", kind: "check", slot: "test" },
    { nodeId: "local", kind: "check", slot: "inspector" },
  ] }],
}, NEW_WORKFLOW_DRAFT);

const codes = (graph: WorkflowDraftGraph, inputs: Parameters<typeof workflowGraphWarnings>[1]) =>
  workflowGraphWarnings(graph, inputs).map((item) => [item.code, item.severity, item.nodeId ?? null]);

test("the three codes are appended to the diagnostic list, after every earlier code", () => {
  assert.deepEqual(WORKFLOW_DIAGNOSTIC_CODES.slice(-3), [
    "check_command_unconfigured",
    "check_slot_not_offered",
    "published_snapshot_outdated",
  ]);
  assert.equal(WORKFLOW_DIAGNOSTIC_CODES.indexOf("session_action_not_a_stage"), WORKFLOW_DIAGNOSTIC_CODES.length - 4);
});

test("no input, no warning: a caller that passes none validates exactly as before", () => {
  const result = validateWorkflowGraph({ graph: draft, personas: [persona] });
  assert.deepEqual(result, { valid: true, diagnostics: [] });
});

test("check_command_unconfigured needs an exit-code slot with no default and no override", () => {
  const empty = workflowCommandReadiness([emptyWorkflowCommandView("test"), emptyWorkflowCommandView("inspector")]);
  assert.deepEqual(codes(draft, { commands: empty }), [["check_command_unconfigured", "warning", "tests"]],
    "Local Inspector does not run a command, so an empty slot is not a warning");

  const withDefault = workflowCommandReadiness([{ ...emptyWorkflowCommandView("test"), defaultCommand: ["npm", "test"] }]);
  assert.deepEqual(codes(draft, { commands: withDefault }), []);
  const withOverride = workflowCommandReadiness([{ ...emptyWorkflowCommandView("test"),
    overrides: [{ repoRoot: "/repo", command: ["make", "test"] }] }]);
  assert.deepEqual(codes(draft, { commands: withOverride }), []);
  // A slot the catalog does not list is a slot nobody wrote.
  assert.deepEqual(codes(draft, { commands: [] }), [["check_command_unconfigured", "warning", "tests"]]);
});

test("check_slot_not_offered names the hidden slot's node, and replaces the command warning for it", () => {
  assert.deepEqual(codes(draft, { offeredSlots: ["test", "lint"] }), [["check_slot_not_offered", "warning", "local"]]);
  assert.deepEqual(codes(draft, { offeredSlots: ["test", "inspector"] }), []);
  const hiddenTest = codes(draft, { offeredSlots: ["inspector"], commands: [] });
  assert.deepEqual(hiddenTest, [["check_slot_not_offered", "warning", "tests"]]);
});

test("published_snapshot_outdated is one warning per stale source, with no node", () => {
  const message = workflowGraphWarnings(draft, { staleSnapshots: [{ kind: "persona", sourceId: "reviewer", name: "Reviewer" }] });
  assert.deepEqual(message.map((item) => [item.code, item.nodeId ?? null]), [["published_snapshot_outdated", null]]);
  assert.match(message[0]!.message, /Persona “Reviewer”/);
  const action = workflowGraphWarnings(draft, { staleSnapshots: [{ kind: "session_action", sourceId: "wrap", name: "Wrap up" }] });
  assert.match(action[0]!.message, /Session Action “Wrap up”/);
});

test("warnings never change valid, with or without errors", () => {
  const inputs = {
    commands: [],
    offeredSlots: ["test" as const],
    staleSnapshots: [{ kind: "persona" as const, sourceId: "reviewer", name: "Reviewer" }],
  };
  const clean = validateWorkflowGraph({ graph: draft, personas: [persona], ...inputs });
  assert.equal(clean.valid, true);
  assert.deepEqual(clean.diagnostics.map((item) => item.code).sort(), [
    "check_command_unconfigured",
    "check_slot_not_offered",
    "published_snapshot_outdated",
  ]);
  assert.equal(clean.diagnostics.length, 3);
  assert.ok(clean.diagnostics.every((item) => item.severity === "warning"));

  const broken = validateWorkflowGraph({ graph: draft, personas: [], ...inputs });
  assert.equal(broken.valid, false);
  const severities = broken.diagnostics.map((item) => item.severity);
  assert.deepEqual(severities, [...severities].sort(), "errors come first, then warnings");
});

test("staleSnapshotsOf uses Version history's staleness rules, once per source", () => {
  const action: SessionAction = {
    id: "wrap", name: "Wrap up", normalizedName: "wrap up", description: "", promptMarkdown: "Wrap up.",
    requiredSkillId: null, completion: { kind: "session_turn" }, revision: 1, builtin: false, archivedAt: null,
    createdAt: 0, updatedAt: 0,
  } as unknown as SessionAction;
  const graph = {
    nodes: [
      { id: "a", kind: "persona", persona: personaSnapshotOf(persona), position: { x: 0, y: 0 } },
      { id: "b", kind: "persona", persona: personaSnapshotOf(persona), position: { x: 0, y: 0 } },
      { id: "c", kind: "session_action", action: sessionActionSnapshotOf(action), position: { x: 0, y: 0 } },
    ],
    edges: [],
  } as unknown as PublishedWorkflowGraph;
  assert.deepEqual(staleSnapshotsOf({ graph }, [persona], [action]), []);
  assert.deepEqual(staleSnapshotsOf(null, [persona], [action]), []);
  assert.deepEqual(staleSnapshotsOf({ graph }, [{ ...persona, revision: 2 }], [{ ...action, revision: 3 }]), [
    { kind: "persona", sourceId: "reviewer", name: "Reviewer" },
    { kind: "session_action", sourceId: "wrap", name: "Wrap up" },
  ]);
  assert.deepEqual(staleSnapshotsOf({ graph }, [], [action]), [{ kind: "persona", sourceId: "reviewer", name: "Reviewer" }],
    "a deleted source is outdated");
});
