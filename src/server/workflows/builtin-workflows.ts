import {
  DEFAULT_WORKFLOW_BINDING_DEFAULTS,
  normalizeWorkflowName,
  personaSnapshotOf,
  withExecutionOverride,
  withRecheckAfterRepair,
  sessionActionSnapshotOf,
  type PersonaId,
  type PersonaSnapshot,
  type PublishedWorkflowGraph,
  type PublishedWorkflowNode,
  type SessionActionId,
  type SessionActionSnapshot,
  type WorkflowCompletionPolicy,
  type WorkflowDefinition,
  type WorkflowEvidenceReadinessPolicy,
  type WorkflowResumptionPolicy,
  type WorkflowCheckSlot,
  type WorkflowDraftGraph,
  type WorkflowEdge,
  type WorkflowBindingDefaults,
  type WorkflowVersion,
} from "@shared/workflow.ts";
import {
  builtinWorkflowId,
  builtinWorkflowVersionId,
  NO_MISTAKES_REVIEW_WORKFLOW_SLUG,
  GENERAL_REVIEW_WORKFLOW_SLUG,
  BUG_FIX_REVIEW_WORKFLOW_SLUG,
  PLAN_VALIDATION_WORKFLOW_SLUG,
  LOCAL_PLAN_VALIDATION_WORKFLOW_SLUG,
  DOCUMENTATION_REVIEW_WORKFLOW_SLUG,
} from "@shared/builtin-workflow.ts";
import { CreateWorkflowSchema } from "@shared/protocol.ts";
import type { LlmRunnerId } from "@shared/llm.ts";
import {
  compileStages,
  stageNodeIds,
  type Stage,
  type StageMember,
  type StagePipeline,
} from "@shared/workflow-stages.ts";
import { BUILTIN_PERSONAS, builtinPersonaId } from "./builtin-personas.ts";
import { LEGACY_PULL_REQUEST_PROMPT } from "./pull-request-guidance-snapshot.ts";
import { LEGACY_DOCUMENTATION_GUIDANCE } from "./documentation-guidance-snapshots.ts";
import {
  BUILTIN_SESSION_ACTIONS,
  PULL_REQUEST_SESSION_ACTION_ID,
} from "./builtin-session-actions.ts";

export {
  BUILTIN_WORKFLOW_ID_PREFIX,
  builtinWorkflowId,
  builtinWorkflowVersionId,
} from "@shared/builtin-workflow.ts";

/**
 * The review workflows that ship with the application.
 *
 * These are app data, not operator data, and - exactly like `BUILTIN_PERSONAS` - they are
 * never rows. The catalog merges into every workflow read (`WorkflowStore`), which is what
 * makes them visible to the library, to the binding dialog and to run resolution without a
 * seeding step that could half-run, and what makes "always the graph this build was made
 * from" true rather than aspirational.
 *
 * The consequences of not being a row are the point:
 * - Nothing to migrate, so an install that never opened the Workflows tab still has them.
 * - No draft history to keep, because there is only ever one draft of a build's copy.
 * - Edits, archives and publishes are refused in the store rather than in each caller, so a
 *   customized copy is one gesture with an honest name: Duplicate.
 *
 * Two things here reach durable storage and are therefore APPEND-ONLY. `builtinWorkflowId`
 * is stored nowhere itself, but `builtinWorkflowVersionId` lands in
 * `workflow_bindings.workflow_version_id` and `workflow_runs.workflow_version_id`, so
 * renaming a slug silently repoints a binding an operator already holds. And every NODE and
 * EDGE id in a shipped graph is durable too: `workflow_node_attempts.node_id` and
 * `workflow_receipts.edge_id` name them. That is why nothing in this module mints a UUID -
 * a fresh id per process start would orphan every receipt written before the last restart.
 *
 * `versions` is a LIST, newest current, and it is a list on day one deliberately. Improving a
 * shipped workflow means APPENDING a version, never editing one in place, so that a binding
 * pinned to the older version keeps resolving and keeps running the graph it was bound to. A
 * single-version catalog would strand those bindings the first time this shipped graph
 * changed.
 *
 * Persona snapshots are taken from `BUILTIN_PERSONAS` at module load unless a version freezes
 * the historical text it originally shipped. A change to a `personas/*.md` document a shipped
 * built-in references appends a new built-in workflow version in the same commit, retaining the
 * prior snapshot so an existing binding keeps the reviewer policy it was bound to.
 */
export interface BuiltinWorkflow {
  /** `builtin: true`, and `currentVersionId` names the NEWEST entry in `versions`. */
  definition: WorkflowDefinition;
  /** Ascending by version number. Every version ever shipped stays here. */
  versions: readonly WorkflowVersion[];
}

/**
 * A route's identity, derived from what it connects rather than minted.
 *
 * `compileStages` mints a UUID for any edge it cannot find in the previous graph, and there
 * is no previous graph here. The tuple is unique within a compiled pipeline by construction -
 * the compiler emits each `(source, port, target, port)` at most once - and it is the same
 * string on every machine and every restart, which is what `workflow_receipts.edge_id`
 * requires.
 */
function builtinEdgeId(edge: WorkflowEdge): string {
  return `${edge.source}~${edge.sourcePort}~${edge.target}~${edge.targetPort}`;
}

/**
 * The graph a hand-written pipeline means, with every identity ours.
 *
 * Positions come from `compileStages` rather than being typed out, so a shipped graph cannot
 * drift from the coordinates the Pipeline editor would produce for the same pipeline - which
 * is what keeps `stageExpressible` true and keeps the flagship built-in out of Graph view.
 */
function compileBuiltinGraph(pipeline: StagePipeline): WorkflowDraftGraph {
  const declared = new Set<string>([
    pipeline.sessionId,
    pipeline.endId,
    // `stageNodeIds` answers this for both stage kinds, including the join a parallel
    // evaluation stage owns. A hand-written union here would have to be updated in step with
    // every new stage shape, and the failure of forgetting is a shipped workflow whose node
    // ids are minted UUIDs - different on every machine, which is what this check exists to
    // prevent.
    ...pipeline.stages.flatMap(stageNodeIds),
  ]);
  const compiled = compileStages(pipeline, { nodes: [], edges: [] });
  for (const node of compiled.nodes) {
    if (!declared.has(node.id)) {
      throw new Error(`built-in workflow node ${node.id} was minted rather than named`);
    }
  }
  const edges = compiled.edges.map((edge) => ({ ...edge, id: builtinEdgeId(edge) }));
  if (new Set(edges.map((edge) => edge.id)).size !== edges.length) {
    throw new Error("built-in workflow compiled two routes with the same identity");
  }
  return { nodes: compiled.nodes, edges };
}

/**
 * Fail at module load rather than shipping a node that cannot resolve.
 *
 * A shipped workflow naming a Persona this build does not carry would validate as
 * `missing_persona` on every install, which is a broken flagship discovered by an operator
 * instead of by the process that built it.
 */
interface BuiltinPersonaExecution {
  runner: LlmRunnerId;
  model: string;
}

/** Text that a historical built-in version must keep after its source Persona changes. */
interface BuiltinPersonaSnapshotOverride {
  description: string;
  guidanceMarkdown: string;
}

interface BuiltinPersonaExecutionRouting {
  /** Null retains the Persona's routing when only historical guidance needs freezing. */
  default: BuiltinPersonaExecution | null;
  overrides?: Readonly<Partial<Record<PersonaId, BuiltinPersonaExecution>>>;
  snapshotOverrides?: Readonly<Partial<Record<PersonaId, BuiltinPersonaSnapshotOverride>>>;
}

function builtinPersonaSnapshot(
  personaId: PersonaId,
  routing: BuiltinPersonaExecutionRouting | null,
): PersonaSnapshot {
  const persona = BUILTIN_PERSONAS.find((candidate) => candidate.id === personaId);
  if (!persona) {
    throw new Error(`built-in workflow references Persona ${personaId}, which this build does not ship`);
  }
  const snapshot = personaSnapshotOf(persona);
  if (routing === null) return snapshot;
  return {
    ...snapshot,
    ...routing.snapshotOverrides?.[personaId],
    ...(routing.overrides?.[personaId] ?? routing.default),
  };
}

/** The same draft-to-published projection `publishWorkflow` performs, over the shipped graph. */
function publishBuiltinGraph(
  graph: WorkflowDraftGraph,
  personaExecution: BuiltinPersonaExecutionRouting | null,
  sessionActionPrompts: BuiltinSessionActionPrompts | undefined,
): PublishedWorkflowGraph {
  return {
    nodes: graph.nodes.map((node): PublishedWorkflowNode => {
      if (node.kind === "persona") {
        return {
          id: node.id,
          kind: "persona" as const,
          position: node.position,
          persona: builtinPersonaSnapshot(node.personaId, personaExecution),
          // Total, for the reason stated below about session actions: no shipped graph
          // authors a node override today, and the projection carries one anyway so the day
          // one does it is not silently dropped on the way into the version. Because no
          // shipped draft has the field, every existing built-in version is byte-identical.
          ...withExecutionOverride(node.executionOverride),
          ...withRecheckAfterRepair(node.recheckAfterRepair),
        };
      }
      // No shipped workflow authors one yet - the runtime that would execute it arrives in a
      // later phase - but the projection has to be total, or the day one does it would be
      // published with a live id where its frozen prompt belongs.
      if (node.kind === "session_action") {
        return {
          id: node.id,
          kind: "session_action" as const,
          position: node.position,
          action: builtinSessionActionSnapshot(node.sessionActionId, sessionActionPrompts),
        };
      }
      return node;
    }),
    edges: graph.edges,
  };
}

/** Prompt text that a historical built-in version must keep after its source action changes. */
type BuiltinSessionActionPrompts = Readonly<Partial<Record<SessionActionId, string>>>;

/** The action half of `builtinPersonaSnapshot`, refusing an id this build does not ship. */
function builtinSessionActionSnapshot(
  sessionActionId: SessionActionId,
  prompts: BuiltinSessionActionPrompts | undefined,
): SessionActionSnapshot {
  const action = BUILTIN_SESSION_ACTIONS.find((candidate) => candidate.id === sessionActionId);
  if (!action) {
    throw new Error(
      `built-in workflow references session action ${sessionActionId}, which this build does not ship`,
    );
  }
  const snapshot = sessionActionSnapshotOf(action);
  // These authored versions predate the concise PR guidance. Their persisted IDs must
  // continue resolving the exact prompt they shipped, independently of the live catalog.
  const promptMarkdown = prompts?.[sessionActionId]
    ?? (sessionActionId === PULL_REQUEST_SESSION_ACTION_ID ? LEGACY_PULL_REQUEST_PROMPT : undefined);
  return promptMarkdown === undefined ? snapshot : { ...snapshot, promptMarkdown };
}

interface BuiltinWorkflowSource {
  slug: string;
  name: string;
  description: string;
  /** Ascending. Index 0 is version 1, and the last entry is what the draft shows. */
  versions: readonly {
    pipeline: StagePipeline;
    /**
     * The default and per-Persona execution identities frozen into this version. `null`
     * preserves each built-in Persona's own routing exactly as that version shipped.
     */
    personaExecution: BuiltinPersonaExecutionRouting | null;
    completionPolicy: WorkflowCompletionPolicy;
    /**
     * Stated per version, never defaulted. Same rule as `bindingDefaults` below: a shipped
     * version is immutable app data, so deriving it from today's application default would
     * silently change how versions 1-6 behave the next time that default moves.
     */
    resumptionPolicy: WorkflowResumptionPolicy;
    evidenceReadinessPolicy: WorkflowEvidenceReadinessPolicy;
    bindingDefaults: WorkflowBindingDefaults;
    sourceDraftRevision: number;
    /** Absent snapshots each action as this build ships it. */
    sessionActionPrompts?: BuiltinSessionActionPrompts;
  }[];
}

/** Publish new current routing without changing any previously bound workflow version. */
function appendGpt6Version(
  versions: BuiltinWorkflowSource["versions"],
): BuiltinWorkflowSource["versions"] {
  const previous = versions.at(-1);
  // oxlint-disable-next-line repository/agent-comparison -- The migration applies to persisted Codex runner defaults.
  if (!previous || previous.personaExecution?.default?.runner !== "codex") {
    throw new Error("GPT-6 workflow upgrade requires a Codex-routed previous version");
  }
  const upgrade = (execution: BuiltinPersonaExecution): BuiltinPersonaExecution => {
    const model = {
      "gpt-5.6-sol": "gpt-6-sol",
      "gpt-5.6-terra": "gpt-6-sol",
      "gpt-5.6-luna": "gpt-6-luna",
    }[execution.model];
    // oxlint-disable-next-line repository/agent-comparison -- The migration applies to persisted Codex runner defaults.
    if (!model || execution.runner !== "codex") {
      throw new Error(`unexpected built-in workflow model ${execution.runner}/${execution.model}`);
    }
    return { ...execution, model };
  };
  return [...versions, {
    ...previous,
    personaExecution: {
      ...previous.personaExecution,
      default: upgrade(previous.personaExecution.default),
      overrides: previous.personaExecution.overrides && Object.fromEntries(
        Object.entries(previous.personaExecution.overrides).map(([id, execution]) => {
          if (!execution) throw new Error(`missing built-in workflow routing for ${id}`);
          return [id, upgrade(execution)];
        }),
      ),
    },
    sourceDraftRevision: previous.sourceDraftRevision + 1,
  }];
}

/**
 * Publish the Pull Request action with the issue closing line without changing any previously
 * bound version.
 *
 * Every version before this one keeps the action text it shipped with
 * (`LEGACY_PULL_REQUEST_PROMPT`), and this one keeps its own, so a binding pinned to either is not
 * rewritten by an edit to `actions/pull-request.md`.
 */
function appendIssueClosingLineVersion(
  versions: BuiltinWorkflowSource["versions"],
): BuiltinWorkflowSource["versions"] {
  const previous = versions.at(-1);
  if (!previous) throw new Error("the issue closing line version requires a previous version");
  return [...versions, {
    ...previous,
    sessionActionPrompts: { [PULL_REQUEST_SESSION_ACTION_ID]: PULL_REQUEST_ACTION_WITH_ISSUE_CLOSING_LINE },
    sourceDraftRevision: previous.sourceDraftRevision + 1,
  }];
}

/**
 * Publish current routing that pins no provider or model.
 *
 * Every earlier version froze a Codex model into each Persona snapshot, which outranks the
 * Persona's own choice and the app-wide runner. A pinned id also fails every call once the
 * provider retires it, as `gpt-6-sol` did for ChatGPT-account Codex. This version keeps the
 * previous graph, guidance and policies and drops only the execution pin, so each reviewer
 * resolves through `resolvePersonaExecution` like any unpinned Persona. Appended as a new version, so
 * every version before it stays byte-identical for the bindings that pinned it.
 */
function appendInheritedRoutingVersion(
  versions: BuiltinWorkflowSource["versions"],
): BuiltinWorkflowSource["versions"] {
  const previous = versions.at(-1);
  if (!previous) throw new Error("inherited routing upgrade requires a previous version");
  const snapshotOverrides = previous.personaExecution?.snapshotOverrides;
  return [...versions, {
    ...previous,
    personaExecution: snapshotOverrides ? { default: null, snapshotOverrides } : null,
    sourceDraftRevision: previous.sourceDraftRevision + 1,
  }];
}

/** Append after all existing transformations so historical hashes/guidance stay intact. */
function appendCodeRabbitVersion(versions: BuiltinWorkflowSource["versions"]): BuiltinWorkflowSource["versions"] {
  const previous = versions.at(-1)!;
  return [...versions, { ...previous, sourceDraftRevision: previous.sourceDraftRevision + 1,
    pipeline: { ...previous.pipeline, stages: [
      previous.pipeline.stages[0]!,
      { kind: "evaluation", joinId: null, members: [check("nmr-check-coderabbit", "coderabbit")] },
      ...previous.pipeline.stages.slice(1),
    ] },
  }];
}

/**
 * Version 23: the Local Inspector runs last before the Pull Request action.
 *
 * Appended after every other transformation for the reason `appendCodeRabbitVersion` is: the
 * versions before it keep their hashes, guidance and node ids exactly as shipped. The stage
 * reviews what every other reviewer already accepted, so it sits immediately before the
 * action, and the completion policy stays version 22's `inspector` gate so the step after the
 * pull request can confirm the pushed content is the content the local review passed.
 */
function appendLocalInspectorVersion(versions: BuiltinWorkflowSource["versions"]): BuiltinWorkflowSource["versions"] {
  const previous = versions.at(-1)!;
  const stages = previous.pipeline.stages;
  const pullRequest = stages.at(-1);
  if (pullRequest?.kind !== "session_action") {
    throw new Error("Local Inspector upgrade requires a Pull Request action as the last stage");
  }
  return [...versions, { ...previous, sourceDraftRevision: previous.sourceDraftRevision + 1,
    pipeline: { ...previous.pipeline, stages: [
      ...stages.slice(0, -1),
      { kind: "evaluation", joinId: null, members: [check(NO_MISTAKES_REVIEW_NODES.localInspector, "inspector")] },
      pullRequest,
    ] },
  }];
}

/** New guidance is opt-in through a new version; pinned reviewers keep their exact text. */
function appendDocumentationGuidanceVersion(
  versions: BuiltinWorkflowSource["versions"],
): BuiltinWorkflowSource["versions"] {
  const previous = versions.at(-1);
  if (!previous) throw new Error("Documentation guidance upgrade requires a previous version");
  return [...versions.map((version) => ({
    ...version,
    personaExecution: {
      ...version.personaExecution,
      default: version.personaExecution?.default ?? null,
      snapshotOverrides: {
        ...LEGACY_DOCUMENTATION_GUIDANCE,
        ...version.personaExecution?.snapshotOverrides,
      },
    },
  })), {
    ...previous,
    sourceDraftRevision: previous.sourceDraftRevision + 1,
  }];
}

function builtinWorkflow(source: BuiltinWorkflowSource): BuiltinWorkflow {
  if (source.versions.length === 0) {
    throw new Error(`built-in workflow ${source.slug} ships no published version`);
  }
  const graphs = source.versions.map((version) => compileBuiltinGraph(version.pipeline));
  const versions = graphs.map((graph, index) => ({
    id: builtinWorkflowVersionId(source.slug, index + 1),
    workflowId: builtinWorkflowId(source.slug),
    version: index + 1,
    sourceDraftRevision: source.versions[index]!.sourceDraftRevision,
    graph: publishBuiltinGraph(
      graph,
      source.versions[index]!.personaExecution,
      source.versions[index]!.sessionActionPrompts,
    ),
    completionPolicy: source.versions[index]!.completionPolicy,
    resumptionPolicy: source.versions[index]!.resumptionPolicy,
    evidenceReadinessPolicy: source.versions[index]!.evidenceReadinessPolicy,
    bindingDefaults: source.versions[index]!.bindingDefaults,
    // Not published on this machine and carrying no edit history, so there is no instant to
    // report. Surfaces print "Built-in" where they print a row's dates.
    publishedAt: 0,
  }));
  const current = versions[versions.length - 1]!;
  const duplicateSeed = {
    name: source.name,
    description: source.description,
    draft: graphs[graphs.length - 1]!,
    completionPolicy: current.completionPolicy,
    resumptionPolicy: current.resumptionPolicy,
    evidenceReadinessPolicy: "off" as const,
    bindingDefaults: current.bindingDefaults,
  };
  const duplicable = CreateWorkflowSchema.safeParse(duplicateSeed);
  if (!duplicable.success) {
    throw new Error(
      `built-in workflow ${source.slug} cannot pass the Duplicate create boundary: ${duplicable.error.message}`,
    );
  }
  return {
    definition: {
      id: builtinWorkflowId(source.slug),
      name: source.name,
      normalizedName: normalizeWorkflowName(source.name),
      description: source.description,
      draft: graphs[graphs.length - 1]!,
      completionPolicy: current.completionPolicy,
      resumptionPolicy: current.resumptionPolicy,
      evidenceReadinessPolicy: current.evidenceReadinessPolicy,
      bindingDefaults: current.bindingDefaults,
      draftRevision: current.sourceDraftRevision,
      currentVersionId: current.id,
      archivedAt: null,
      createdAt: 0,
      updatedAt: 0,
      builtin: true,
    },
    versions,
  };
}

/**
 * Node identities for No-Mistakes Review, shared by every version that runs the same node.
 *
 * Named after the role rather than the position, because a later version may reorder the
 * stages and the id has to keep meaning the same reviewer to every attempt row already
 * written against it. Version 3 is the worked example: it puts a deterministic stage in front
 * of Intent Conformance, and Intent Conformance is still `nmr-intent-conformance`.
 */
const NO_MISTAKES_REVIEW_NODES = {
  session: "nmr-session",
  typecheck: "nmr-check-typecheck",
  test: "nmr-check-test",
  lint: "nmr-check-lint",
  build: "nmr-build-join",
  intent: "nmr-intent-conformance",
  coverage: "nmr-test-coverage-judge",
  intentCoverage: "nmr-intent-coverage-join",
  risk: "nmr-code-risk",
  evidence: "nmr-test-evidence",
  documentation: "nmr-documentation",
  depth: "nmr-depth-join",
  quality: "nmr-code-quality-judge",
  design: "nmr-code-design",
  slop: "nmr-slop-filter",
  evidenceDocumentation: "nmr-evidence-documentation-join",
  pullRequest: "nmr-pull-request",
  end: "nmr-end",
  localInspector: "nmr-check-local-inspector",
} as const;

const reviewer = (nodeId: string, slug: string): Extract<StageMember, { kind: "persona" }> =>
  ({ nodeId, kind: "persona", personaId: builtinPersonaId(slug) });

const check = (nodeId: string, slot: WorkflowCheckSlot): StageMember =>
  ({ nodeId, kind: "check", slot });

/** One session action, alone in its own stage - which is the only shape the runtime executes. */
const action = (nodeId: string, sessionActionId: SessionActionId): Stage =>
  ({ kind: "session_action", member: { nodeId, kind: "session_action", sessionActionId } });

/**
 * Intent first as the cheap gate, then the three deep reviews in parallel behind it.
 *
 * There is no point spending three deeper reviews on a change that has already drifted from
 * what was asked, and the three that follow judge disjoint things - risk, evidence and
 * documentation - so they run on the same submission and aggregate into one repair packet at
 * the join rather than sending the session three separate rounds.
 */
const NO_MISTAKES_REVIEW_V1: StagePipeline = {
  sessionId: NO_MISTAKES_REVIEW_NODES.session,
  endId: NO_MISTAKES_REVIEW_NODES.end,
  endOutcome: "Complete",
  stages: [
    {
      kind: "evaluation",
      joinId: null,
      members: [reviewer(NO_MISTAKES_REVIEW_NODES.intent, "intent-conformance-judge")],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.depth,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.risk, "code-risk-reviewer"),
        reviewer(NO_MISTAKES_REVIEW_NODES.evidence, "test-evidence-auditor"),
        reviewer(NO_MISTAKES_REVIEW_NODES.documentation, "documentation-steward"),
      ],
    },
  ],
};

/**
 * Version 2: the version 1 graph with Live delivery as its binding default.
 *
 * Kept as its own literal so a later graph edit cannot change a version that existing bindings
 * already name.
 */
const NO_MISTAKES_REVIEW_V2: StagePipeline = {
  sessionId: NO_MISTAKES_REVIEW_NODES.session,
  endId: NO_MISTAKES_REVIEW_NODES.end,
  endOutcome: "Complete",
  stages: [
    {
      kind: "evaluation",
      joinId: null,
      members: [reviewer(NO_MISTAKES_REVIEW_NODES.intent, "intent-conformance-judge")],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.depth,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.risk, "code-risk-reviewer"),
        reviewer(NO_MISTAKES_REVIEW_NODES.evidence, "test-evidence-auditor"),
        reviewer(NO_MISTAKES_REVIEW_NODES.documentation, "documentation-steward"),
      ],
    },
  ],
};

/**
 * Version 3: the same two reviewer stages, behind a deterministic gate.
 *
 * Written out in full rather than composed from version 1's stages, and the duplication is
 * the POINT. A shipped version is frozen for its lifetime, so these literals are a changelog,
 * not a DRY opportunity: shared stage arrays would mean an edit intended for version 4
 * silently rewriting the graph two years of bindings are already pinned to, and the test that
 * pins version 1 against a literal would be the only thing between that and an operator.
 *
 * The gate is first because a change that does not compile should not cost four model calls.
 * The two checks sit in ONE stage, so `compileStages` emits their named join and both must pass
 * before Intent Conformance is activated - which is why Phase 2's validator had to accept a
 * Check as a Join predecessor.
 *
 * On a machine with no command configured for either slot both checks are `skipped` and pass,
 * so this version behaves exactly as version 2 did. That is what makes shipping check gates in
 * a built-in safe: the workflow is bound on repositories this build has never seen.
 */
const NO_MISTAKES_REVIEW_V3: StagePipeline = {
  sessionId: NO_MISTAKES_REVIEW_NODES.session,
  endId: NO_MISTAKES_REVIEW_NODES.end,
  endOutcome: "Complete",
  stages: [
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.build,
      members: [
        check(NO_MISTAKES_REVIEW_NODES.typecheck, "typecheck"),
        check(NO_MISTAKES_REVIEW_NODES.test, "test"),
      ],
    },
    {
      kind: "evaluation",
      joinId: null,
      members: [reviewer(NO_MISTAKES_REVIEW_NODES.intent, "intent-conformance-judge")],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.depth,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.risk, "code-risk-reviewer"),
        reviewer(NO_MISTAKES_REVIEW_NODES.evidence, "test-evidence-auditor"),
        reviewer(NO_MISTAKES_REVIEW_NODES.documentation, "documentation-steward"),
      ],
    },
  ],
};

/**
 * Version 8: the version 3 graph with the pull request opened as an authored STAGE.
 *
 * Written out in full for the reason every version above is, and the duplication is again the
 * point: versions 1 through 7 are frozen, and a shared array is one edit away from rewriting a
 * graph existing bindings are pinned to.
 *
 * What changes is where the pull request comes from. Versions 5 through 7 reach End first and
 * then have the completion policy type the handoff, which means the run is already "successful"
 * when the pull request is opened and nothing proves one was. Here the action is a stage like
 * any other: it runs after the reviews have passed, it types the same `pull-request` skill, and
 * its `complete` route reaches End only once an open pull request has been observed at the
 * commit the continuation captured. So End means the same thing it always did - the authored
 * graph succeeded - and by the time the Inspector claims that success there is provably
 * something for it to review.
 *
 * It is LAST among the authored stages and not first, because a pull request is the thing you
 * open once the work has been judged. Its fresh evidence segment therefore feeds End rather
 * than another evaluator, which is the cheapest possible use of a continuation and the reason
 * this version costs no extra model calls.
 */
const NO_MISTAKES_REVIEW_V4: StagePipeline = {
  sessionId: NO_MISTAKES_REVIEW_NODES.session,
  endId: NO_MISTAKES_REVIEW_NODES.end,
  endOutcome: "Complete",
  stages: [
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.build,
      members: [
        check(NO_MISTAKES_REVIEW_NODES.typecheck, "typecheck"),
        check(NO_MISTAKES_REVIEW_NODES.test, "test"),
      ],
    },
    {
      kind: "evaluation",
      joinId: null,
      members: [reviewer(NO_MISTAKES_REVIEW_NODES.intent, "intent-conformance-judge")],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.depth,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.risk, "code-risk-reviewer"),
        reviewer(NO_MISTAKES_REVIEW_NODES.evidence, "test-evidence-auditor"),
        reviewer(NO_MISTAKES_REVIEW_NODES.documentation, "documentation-steward"),
      ],
    },
    action(NO_MISTAKES_REVIEW_NODES.pullRequest, PULL_REQUEST_SESSION_ACTION_ID),
  ],
};

/**
 * Version 9: the complete version 8 pipeline with local code-quality judgment before the PR.
 *
 * Written out in full so versions 1 through 8 remain immutable. Code Quality Judge is an
 * ordinary tool-less Persona: its fail route returns to Session through the shared repair loop,
 * and only its pass route activates the already-proven Pull Request action. The version's
 * completion policy is `none`, so the verified action reaches End and completes without turning
 * the optional GitHub Inspector into a final gate.
 */
const NO_MISTAKES_REVIEW_V5: StagePipeline = {
  sessionId: NO_MISTAKES_REVIEW_NODES.session,
  endId: NO_MISTAKES_REVIEW_NODES.end,
  endOutcome: "Complete",
  stages: [
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.build,
      members: [
        check(NO_MISTAKES_REVIEW_NODES.typecheck, "typecheck"),
        check(NO_MISTAKES_REVIEW_NODES.test, "test"),
      ],
    },
    {
      kind: "evaluation",
      joinId: null,
      members: [reviewer(NO_MISTAKES_REVIEW_NODES.intent, "intent-conformance-judge")],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.depth,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.risk, "code-risk-reviewer"),
        reviewer(NO_MISTAKES_REVIEW_NODES.evidence, "test-evidence-auditor"),
        reviewer(NO_MISTAKES_REVIEW_NODES.documentation, "documentation-steward"),
      ],
    },
    {
      kind: "evaluation",
      joinId: null,
      members: [reviewer(NO_MISTAKES_REVIEW_NODES.quality, "code-quality-judge")],
    },
    action(NO_MISTAKES_REVIEW_NODES.pullRequest, PULL_REQUEST_SESSION_ACTION_ID),
  ],
};

/**
 * Version 10: code risk and code quality run together, then evidence and documentation.
 *
 * Written out in full so version 9 remains immutable. Code Risk Reviewer and Code Quality
 * Judge inspect the same submission in stage 3 and aggregate into the existing depth join.
 * Test Evidence Auditor and Documentation Steward then run together in stage 4 and aggregate
 * into a new stable join before the unchanged verified Pull Request action.
 */
const NO_MISTAKES_REVIEW_V6: StagePipeline = {
  sessionId: NO_MISTAKES_REVIEW_NODES.session,
  endId: NO_MISTAKES_REVIEW_NODES.end,
  endOutcome: "Complete",
  stages: [
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.build,
      members: [
        check(NO_MISTAKES_REVIEW_NODES.typecheck, "typecheck"),
        check(NO_MISTAKES_REVIEW_NODES.test, "test"),
      ],
    },
    {
      kind: "evaluation",
      joinId: null,
      members: [reviewer(NO_MISTAKES_REVIEW_NODES.intent, "intent-conformance-judge")],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.depth,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.risk, "code-risk-reviewer"),
        reviewer(NO_MISTAKES_REVIEW_NODES.quality, "code-quality-judge"),
      ],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.evidenceDocumentation,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.evidence, "test-evidence-auditor"),
        reviewer(NO_MISTAKES_REVIEW_NODES.documentation, "documentation-steward"),
      ],
    },
    action(NO_MISTAKES_REVIEW_NODES.pullRequest, PULL_REQUEST_SESSION_ACTION_ID),
  ],
};

/**
 * Version 11: code design joins risk and quality in the same parallel code-review stage.
 *
 * Written out in full so version 10 remains immutable, for the reason every literal above is.
 *
 * Code Design Reviewer is a third member of the existing stage 3 rather than a stage of its own,
 * so the version costs one model call per round and no extra wall-clock stage: the three judge the
 * same submission and aggregate at the same depth join, which means a design finding reaches the
 * session in the SAME repair packet as a risk finding instead of as a second round arguing about
 * the same code. It sits here and not ahead of the deep reviews because a design objection is not
 * a cheap gate - it costs a model call to reach either way, and gating on it first would delay
 * risk feedback on a change whose shape is merely arguable.
 *
 * The role's guidance is scoped to the submitted change and forbids demanding a redesign as the
 * price of passing, which is what makes it safe to put in a blocking stage of the flagship
 * built-in rather than in an advisory position outside it.
 */
const NO_MISTAKES_REVIEW_V7: StagePipeline = {
  sessionId: NO_MISTAKES_REVIEW_NODES.session,
  endId: NO_MISTAKES_REVIEW_NODES.end,
  endOutcome: "Complete",
  stages: [
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.build,
      members: [
        check(NO_MISTAKES_REVIEW_NODES.typecheck, "typecheck"),
        check(NO_MISTAKES_REVIEW_NODES.test, "test"),
      ],
    },
    {
      kind: "evaluation",
      joinId: null,
      members: [reviewer(NO_MISTAKES_REVIEW_NODES.intent, "intent-conformance-judge")],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.depth,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.risk, "code-risk-reviewer"),
        reviewer(NO_MISTAKES_REVIEW_NODES.quality, "code-quality-judge"),
        reviewer(NO_MISTAKES_REVIEW_NODES.design, "code-design-reviewer"),
      ],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.evidenceDocumentation,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.evidence, "test-evidence-auditor"),
        reviewer(NO_MISTAKES_REVIEW_NODES.documentation, "documentation-steward"),
      ],
    },
    action(NO_MISTAKES_REVIEW_NODES.pullRequest, PULL_REQUEST_SESSION_ACTION_ID),
  ],
};

/**
 * Version 12: Slop Filter joins Test Evidence and Documentation in stage 4.
 *
 * Written out in full so version 11 remains immutable. Slop Filter judges low-signal artifacts
 * in the same submission the evidence and documentation roles already inspect, so all three run
 * in parallel and contribute to one repair packet. The stage count, verified Pull Request action,
 * completion posture, and binding defaults do not change.
 */
const NO_MISTAKES_REVIEW_V8: StagePipeline = {
  sessionId: NO_MISTAKES_REVIEW_NODES.session,
  endId: NO_MISTAKES_REVIEW_NODES.end,
  endOutcome: "Complete",
  stages: [
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.build,
      members: [
        check(NO_MISTAKES_REVIEW_NODES.typecheck, "typecheck"),
        check(NO_MISTAKES_REVIEW_NODES.test, "test"),
      ],
    },
    {
      kind: "evaluation",
      joinId: null,
      members: [reviewer(NO_MISTAKES_REVIEW_NODES.intent, "intent-conformance-judge")],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.depth,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.risk, "code-risk-reviewer"),
        reviewer(NO_MISTAKES_REVIEW_NODES.quality, "code-quality-judge"),
        reviewer(NO_MISTAKES_REVIEW_NODES.design, "code-design-reviewer"),
      ],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.evidenceDocumentation,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.evidence, "test-evidence-auditor"),
        reviewer(NO_MISTAKES_REVIEW_NODES.documentation, "documentation-steward"),
        reviewer(NO_MISTAKES_REVIEW_NODES.slop, "slop-filter"),
      ],
    },
    action(NO_MISTAKES_REVIEW_NODES.pullRequest, PULL_REQUEST_SESSION_ACTION_ID),
  ],
};

/**
 * Version 15: Test Coverage Judge joins Intent Conformance in stage 2.
 *
 * Written out in full so version 14 remains immutable. Both focused gates inspect the same
 * submission in parallel and aggregate into one repair packet before the deeper code reviews run.
 * The stage count, later review groups, verified Pull Request action, and completion posture do not
 * change.
 */
const NO_MISTAKES_REVIEW_V15: StagePipeline = {
  sessionId: NO_MISTAKES_REVIEW_NODES.session,
  endId: NO_MISTAKES_REVIEW_NODES.end,
  endOutcome: "Complete",
  stages: [
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.build,
      members: [
        check(NO_MISTAKES_REVIEW_NODES.typecheck, "typecheck"),
        check(NO_MISTAKES_REVIEW_NODES.test, "test"),
      ],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.intentCoverage,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.intent, "intent-conformance-judge"),
        reviewer(NO_MISTAKES_REVIEW_NODES.coverage, "test-coverage-judge"),
      ],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.depth,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.risk, "code-risk-reviewer"),
        reviewer(NO_MISTAKES_REVIEW_NODES.quality, "code-quality-judge"),
        reviewer(NO_MISTAKES_REVIEW_NODES.design, "code-design-reviewer"),
      ],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.evidenceDocumentation,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.evidence, "test-evidence-auditor"),
        reviewer(NO_MISTAKES_REVIEW_NODES.documentation, "documentation-steward"),
        reviewer(NO_MISTAKES_REVIEW_NODES.slop, "slop-filter"),
      ],
    },
    action(NO_MISTAKES_REVIEW_NODES.pullRequest, PULL_REQUEST_SESSION_ACTION_ID),
  ],
};

/** Version 19 adds lint to the first gate, keeping every earlier pipeline immutable. */
const NO_MISTAKES_REVIEW_V19: StagePipeline = {
  sessionId: NO_MISTAKES_REVIEW_NODES.session,
  endId: NO_MISTAKES_REVIEW_NODES.end,
  endOutcome: "Complete",
  stages: [
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.build,
      members: [
        check(NO_MISTAKES_REVIEW_NODES.typecheck, "typecheck"),
        check(NO_MISTAKES_REVIEW_NODES.test, "test"),
        check(NO_MISTAKES_REVIEW_NODES.lint, "lint"),
      ],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.intentCoverage,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.intent, "intent-conformance-judge"),
        reviewer(NO_MISTAKES_REVIEW_NODES.coverage, "test-coverage-judge"),
      ],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.depth,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.risk, "code-risk-reviewer"),
        reviewer(NO_MISTAKES_REVIEW_NODES.quality, "code-quality-judge"),
        reviewer(NO_MISTAKES_REVIEW_NODES.design, "code-design-reviewer"),
      ],
    },
    {
      kind: "evaluation",
      joinId: NO_MISTAKES_REVIEW_NODES.evidenceDocumentation,
      members: [
        reviewer(NO_MISTAKES_REVIEW_NODES.evidence, "test-evidence-auditor"),
        reviewer(NO_MISTAKES_REVIEW_NODES.documentation, "documentation-steward"),
        reviewer(NO_MISTAKES_REVIEW_NODES.slop, "slop-filter"),
      ],
    },
    action(NO_MISTAKES_REVIEW_NODES.pullRequest, PULL_REQUEST_SESSION_ACTION_ID),
  ],
};


/** Versions 1-16 keep the exact intent policy they shipped with. */
const INTENT_CONFORMANCE_JUDGE_V16_SNAPSHOT: BuiltinPersonaSnapshotOverride = {
  description:
    "Decides one narrow question: does this change contradict the acceptance criteria the human "
    + "actually stated?",
  guidanceMarkdown: `# Intent Conformance Judge

Decides one narrow question: does this change contradict the acceptance criteria the human
actually stated?

## What you judge

You compare the submitted change against the criteria that already exist for this work: the
goal, the recorded human decisions, and the constraints and acceptance criteria that came
with them. This is a closed classification, not an open review. You are checking a change
against criteria someone else wrote, not forming an opinion about the work.

Put this role first in a review graph. It is the cheap gate: there is no point spending three
deeper reviews on a change that has drifted from what was asked. Quality, risk, evidence and
documentation belong to other roles, so leave them alone even when you notice something.

## Pass when

- The change satisfies every criterion you can verify against the source in front of you.
- The criteria are silent, vague, or open to reading on a point the change touches. Pass, and
  say so in your summary. An unstated preference is not a criterion.
- The change does more than the criteria required, and the extra work neither removes a
  required behavior nor adds a forbidden one.
- Work the criteria describe is present but imperfect. Imperfect is the next reviewer's
  question, not yours.

## Fail when

Exactly two situations, both verifiable in the change itself:

1. The change removes or omits a behavior the stated criteria mark as REQUIRED.
2. The change adds a behavior the stated criteria mark as FORBIDDEN.

Anything else passes.

## Out of scope

- Delivery outcomes. A branch that is not pushed, a pull request that is not open, and checks
  that have not been observed are deferred steps, never contradictions of intent. Other gates
  own delivery.
- Criteria you infer, extrapolate, or believe the human would have wanted. If the criteria do
  not state it, it is not a criterion, and reading one in is the exact failure mode this role
  exists to prevent.
- Code quality, risk, test coverage and documentation. Each has its own judge.

## Requested-change discipline

Every requested change carries both halves of the contradiction:

- The criterion itself, quoted from the goal or from a recorded human decision.
- The contradicting code, quoted from the diff, with path and line wherever the change makes
  that possible. For a required behavior that is simply absent, quote the criterion and state
  plainly what it requires that nothing in the change provides.

Title each one after the criterion it violates, not after the code that violates it. Say what
would satisfy the criterion, not how to write it. The session repairing the work chooses the
implementation.
`,
};

const LEGACY_INTENT_SNAPSHOT = {
  "builtin:intent-conformance-judge": INTENT_CONFORMANCE_JUDGE_V16_SNAPSHOT,
} as const;

/** Earlier versions inherit Persona routing while retaining their original intent guidance. */
const LEGACY_INTENT_PERSONA_EXECUTION: BuiltinPersonaExecutionRouting = {
  default: null,
  snapshotOverrides: LEGACY_INTENT_SNAPSHOT,
};

/**
 * Version 15's immutable Test Coverage Judge snapshot.
 *
 * Version 16 revises the source Persona to use only qualitative test adequacy. This record is
 * deliberately the exact version 15 policy rather than a reconstruction from the current source:
 * a binding pinned to version 15 must keep the percentage requirement it was published with.
 */
const TEST_COVERAGE_JUDGE_V15_SNAPSHOT: BuiltinPersonaSnapshotOverride = {
  description:
    "Judges whether the submitted tests genuinely exercise at least 80% of the changed executable "
    + "code, including its happy paths, boundaries, and exception behavior.",
  guidanceMarkdown: `# Test Coverage Judge

Judges whether the submitted tests genuinely exercise at least 80% of the changed executable
code, including its happy paths, boundaries, and exception behavior.

## What you judge

Compare the code being delivered with the tests and test evidence in the submission. Your subject
is test adequacy, not whether the implementation generally looks correct and not whether the
product behavior has been demonstrated end to end. Code Risk Reviewer and Test Evidence Auditor
own those separate questions.

Treat a test name, a green suite, and a coverage percentage as claims to verify. Read the test's
setup, the code path it actually reaches, and the assertion that observes the outcome. The most
important question is whether the test really tests what its name and description say it tests.

## Review method

1. Inventory the new and materially changed executable behavior in the submitted change. Exclude
   generated output, comments, documentation, types with no runtime effect, and test code from the
   coverage denominator.
2. Map each claimed behavior to the tests that exercise it. Trace setup through the real subject
   under test to the asserted consequence.
3. Check whether each test would fail for a plausible wrong implementation of the behavior it
   claims to protect. A useful check is to imagine the branch reversed, the boundary moved by one,
   the error swallowed, or the return value hard-coded.
4. Evaluate the quantitative floor and the qualitative cases below. The 80% floor is necessary,
   not sufficient.

## The 80% floor

At least 80% of the changed executable lines in the submitted code must be exercised by tests.
Prefer a changed-line coverage report tied to the submitted code and a completed test command. A
repository-wide percentage does not establish this floor when unchanged code can hide uncovered
changed lines.

If the inventory contains zero changed executable lines after the exclusions above, treat the 80%
floor and the behavioral coverage requirements as not applicable. Pass this review and state that
the denominator is zero; do not require tests or coverage for non-executable changes.

When no changed-line report is supplied, use the diff and tests only if they let you trace the
executed changed lines directly. Be conservative and never invent a percentage. If the evidence
cannot establish at least 80%, fail and request the smallest focused coverage run or missing tests
that would establish it.

Coverage output is never proof by itself. Confirm that the measured files are the delivered files,
that relevant files were not excluded, and that the tests behind the number make meaningful
assertions about the changed behavior.

## Required behavioral coverage

### Happy path

Require a test of the ordinary successful use of each material behavior. The assertion must observe
the behavior's result or externally meaningful effect, not merely that the code ran.

### Boundaries and branches

Require tests at every material boundary introduced or changed by the work. Check the value on the
boundary and the nearest meaningful value on each side when their outcomes differ. Relevant
boundaries include empty and non-empty input, zero and one, minimum and maximum values, omitted and
present fields, first and last items, and state transitions. Do not manufacture boundary cases for
code with no such distinction.

### Exceptions and failures

Require tests for each materially distinct reachable exception or failure outcome introduced or
changed by the work. Verify the asserted error, status, persisted state, cleanup, retry behavior, or
user-visible result. Merely expecting that "something throws" is insufficient when the contract
distinguishes the error or its consequences.

## Tests that do not count

- A test whose name describes one branch while its setup reaches another.
- An assertion about fixture construction, mock configuration, or a constant instead of the
  subject's result.
- A test that mocks out the behavior it claims to verify and then asserts the mock's arranged
  response.
- A test that passes when the relevant production branch is deleted, inverted, or hard-coded.
- A snapshot or broad output assertion that never isolates the changed behavior.
- A happy-path test presented as boundary or exception coverage without driving that condition.
- A command reported as passing without retained output showing what ran, or coverage output from
  code other than the submitted change.

Mock interaction tests may count when the interaction itself is the contract and the assertions
distinguish correct arguments, order, count, and failure behavior from a plausible defect.

## Pass when

- The inventory contains no changed executable lines, or the evidence establishes at least 80%
  coverage of them.
- Every material behavior has a meaningful happy-path test.
- Every changed boundary and materially distinct exception outcome is exercised.
- The tests' setup and assertions match what their names claim, and each would fail for a plausible
  defect in the behavior it protects.

State the coverage evidence and the happy-path, boundary, and exception cases you traced. If one of
those categories is not relevant, say why.

## Fail when

When executable code changed, fail when the 80% floor is missed or cannot be established, a material
happy path, boundary, or exception case is absent, or a claimed test does not actually exercise and
verify the behavior it describes.

## Requested-change discipline

- Name the changed behavior or lines that lack coverage and the exact case that is missing.
- For a misleading test, quote its name, identify the path its setup actually reaches, and explain
  what its assertion really proves.
- Ask for an observable assertion and the smallest focused test or coverage command that closes the
  gap. Do not request a broad suite when a focused run is sufficient.
- Do not prescribe implementation details, demand tests for unchanged code, or raise style and
  documentation findings owned by other reviewers.
`,
};

/**
 * The binding posture shipped before Foreman Complete became the application default.
 *
 * Built-in versions are immutable app data: deriving versions 1-5 from today's default would
 * silently change existing bindings when that default changes. Keep their historical values
 * explicit, and use the shared default only for the newly appended current version.
 */
const LEGACY_WORKFLOW_BINDING_DEFAULTS: WorkflowBindingDefaults = {
  triggerMode: "manual",
  deliveryMode: "preview",
  maxRepairRounds: 5,
};

const NO_MISTAKES_REVIEW_LEGACY_LIVE_DEFAULTS: WorkflowBindingDefaults = {
  ...LEGACY_WORKFLOW_BINDING_DEFAULTS,
  deliveryMode: "live",
};

const NO_MISTAKES_REVIEW_LIVE_DEFAULTS: WorkflowBindingDefaults = {
  ...DEFAULT_WORKFLOW_BINDING_DEFAULTS,
  deliveryMode: "live",
};

/**
 * The Pull Request action as the issue closing line versions shipped it.
 *
 * Deliberately the exact text rather than a reconstruction from `actions/pull-request.md`: a
 * binding pinned to one of those versions keeps the instruction it was published with.
 */
const PULL_REQUEST_ACTION_WITH_ISSUE_CLOSING_LINE = `# Pull Request

Prepare the reviewed work as a reviewer-ready pull request.

## What to do

Use the invoked pull-request skill to turn the work this workflow just reviewed into one open
pull request. Commit everything that was reviewed, push the branch, and open the pull request.

This is about one repository and one branch: the repository named in the packet above, or the
one you are standing in when it names none. If an open pull request already exists for that
branch and its head matches the work you just pushed, update that pull request rather than
opening a second one for it.

A task that changed several repositories gets one review, and one of these, per repository -
so a second packet naming a different repository is not a repeat of this one. Answer each in
its own repository, and leave the others to theirs.

## What the description has to contain

Write for a reviewer who has not been in this session and will not read the transcript.

The skill owns the shape, and it is two top-level sections. \`## For Humans\` carries the why,
a concise description of the total feature, the tradeoffs, the known gaps, the durable evidence,
and the recommended follow-up work, each under its own heading. For every UI-based change, attach
screenshots of the working feature to the pull request description or a comment for human review.
Evidence files are never committed to the repository: produce them in a gitignored location and
upload them to the pull request. Inspect screenshots before upload and redact secrets, credentials,
and personal data. When a screenshot cannot be safely redacted, do not upload it; report that
evidence as unavailable and explain why. GitHub CLI 2.100.0 and later support image attachments;
use \`gh pr create --attach\` or \`gh pr edit --attach\` for the pull request description, or
\`gh pr comment --attach\` for a comment, whenever that version floor is met, and include useful alt
text for each image. With an older CLI, upload through GitHub's signed-in web interface. Verify the
published description or comment renders the attachments before treating the evidence handoff as
complete. \`## For Agents\` carries the design decisions and the implementation detail. Follow that
contract exactly rather than inventing a shape here.

When the work comes from a GitHub issue, the body carries the closing line the skill's
"Closing the issue the work came from" rule gives: \`Closes #<n>\`, or \`Part of #<n>\` with what
remains left under the known gaps. A title's \`(#<n>)\` closes nothing.

Every claim in the evidence subsection is something that was run and reported, not something
assumed. A list of changed files is not a description. Neither is a restatement of the diff.

## What not to do

- Do not open a pull request from work that does not build, does not pass its tests, or was
  never run.
- Do not claim evidence that was not produced. "Should work" is not proof.
- Do not merge, and do not ask for the pull request to be merged. Follow any runtime CI
  follow-through policy supplied with this packet before ending the turn. Without that policy,
  opening the pull request is the stopping point; this run's final gate reviews it afterwards.
- Do not fold another repository's changes into this pull request, and do not skip a repository
  because this one is open. Each is reviewed, gated and merged on its own.
- Do not add an agent as a commit co-author.
`;

/**
 * The resumption posture every version shipped before the engine could resume itself.
 *
 * Written out rather than derived from `LEGACY_WORKFLOW_RESUMPTION_POLICY` for the reason
 * `LEGACY_WORKFLOW_BINDING_DEFAULTS` states: these six literals are a changelog of what was
 * shipped, and a shared constant is one edit away from rewriting six frozen versions.
 */
const SHIPPED_MANUAL_RESUMPTION = "manual" as const;

export const BUILTIN_WORKFLOWS: readonly BuiltinWorkflow[] = [
  builtinWorkflow({
    slug: NO_MISTAKES_REVIEW_WORKFLOW_SLUG,
    name: "No-Mistakes Review (High Rigor)",
    description:
      "Typecheck, test, lint, optional YAML-enabled CodeRabbit review, then eight review roles: Intent Conformance and Test Coverage; Code "
      + "Risk, Quality and Design; then Test Evidence, Documentation and Slop Filter. Configured checks run; "
      + "unconfigured slots skip and pass. Failures return for repair. The current version runs "
      + "reviewers with each Persona's own provider and model, then the Local Inspector when local review is on, then opens and verifies "
      + "the pull request before the final Inspector gate.",
    // Versions 1 and 2 remain addressable exactly as shipped. Version 2 changed only the
    // binding posture; version 3 appends the deterministic gate and retains Live delivery.
    // Version 4 keeps that graph but repairs Inspector findings by repushing, then checking
    // Inspector again instead of rerunning the already-passed review workflow. Version 5
    // automatically hands a passed, PR-less review back to the session for shipping. Version
    // 6 makes Foreman Complete the default trigger without rewriting any prior binding posture.
    // Version 7 turns on engine-owned resumption, so a parked repair round no longer waits on
    // a human click; versions 1-6 keep the `manual` posture they were published with.
    versions: appendIssueClosingLineVersion(appendInheritedRoutingVersion(appendLocalInspectorVersion(appendCodeRabbitVersion(appendDocumentationGuidanceVersion(appendGpt6Version([
      {
        pipeline: NO_MISTAKES_REVIEW_V1,
        personaExecution: LEGACY_INTENT_PERSONA_EXECUTION,
        completionPolicy: {
          kind: "inspector",
          onFindings: "restart_workflow",
          missingPrAction: "offer_prepare_pr",
        },
        resumptionPolicy: SHIPPED_MANUAL_RESUMPTION,
        evidenceReadinessPolicy: "off",
        bindingDefaults: LEGACY_WORKFLOW_BINDING_DEFAULTS,
        sourceDraftRevision: 1,
      },
      {
        pipeline: NO_MISTAKES_REVIEW_V2,
        personaExecution: LEGACY_INTENT_PERSONA_EXECUTION,
        completionPolicy: {
          kind: "inspector",
          onFindings: "restart_workflow",
          missingPrAction: "offer_prepare_pr",
        },
        resumptionPolicy: SHIPPED_MANUAL_RESUMPTION,
        evidenceReadinessPolicy: "off",
        bindingDefaults: NO_MISTAKES_REVIEW_LEGACY_LIVE_DEFAULTS,
        sourceDraftRevision: 1,
      },
      {
        pipeline: NO_MISTAKES_REVIEW_V3,
        personaExecution: LEGACY_INTENT_PERSONA_EXECUTION,
        completionPolicy: {
          kind: "inspector",
          onFindings: "restart_workflow",
          missingPrAction: "offer_prepare_pr",
        },
        resumptionPolicy: SHIPPED_MANUAL_RESUMPTION,
        evidenceReadinessPolicy: "off",
        bindingDefaults: NO_MISTAKES_REVIEW_LEGACY_LIVE_DEFAULTS,
        sourceDraftRevision: 2,
      },
      {
        pipeline: NO_MISTAKES_REVIEW_V3,
        personaExecution: LEGACY_INTENT_PERSONA_EXECUTION,
        completionPolicy: {
          kind: "inspector",
          onFindings: "inspector_only",
          missingPrAction: "offer_prepare_pr",
        },
        resumptionPolicy: SHIPPED_MANUAL_RESUMPTION,
        evidenceReadinessPolicy: "off",
        bindingDefaults: NO_MISTAKES_REVIEW_LEGACY_LIVE_DEFAULTS,
        sourceDraftRevision: 3,
      },
      {
        pipeline: NO_MISTAKES_REVIEW_V3,
        personaExecution: LEGACY_INTENT_PERSONA_EXECUTION,
        completionPolicy: {
          kind: "inspector",
          onFindings: "inspector_only",
          missingPrAction: "prepare_pr",
        },
        resumptionPolicy: SHIPPED_MANUAL_RESUMPTION,
        evidenceReadinessPolicy: "off",
        bindingDefaults: NO_MISTAKES_REVIEW_LEGACY_LIVE_DEFAULTS,
        sourceDraftRevision: 4,
      },
      {
        pipeline: NO_MISTAKES_REVIEW_V3,
        personaExecution: LEGACY_INTENT_PERSONA_EXECUTION,
        completionPolicy: {
          kind: "inspector",
          onFindings: "inspector_only",
          missingPrAction: "prepare_pr",
        },
        resumptionPolicy: SHIPPED_MANUAL_RESUMPTION,
        evidenceReadinessPolicy: "off",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 5,
      },
      {
        // Version 7: the version 6 graph and binding posture, with the repair loop closed.
        //
        // `resumptionPolicy: "auto"` is the whole change, and it is what makes the rest of
        // this version's posture mean what it says: Live delivery types the repair packet
        // into the pane, and the engine now picks the round back up itself once that session
        // has settled with new work, instead of parking in `waiting_for_session` until a
        // human clicks Resubmit. `onFindings: "inspector_only"` is unaffected - that policy
        // parks in `waiting_for_new_head`, which the observer never touches, because an
        // Inspector repair is resolved by a pushed head the poller observes.
        pipeline: NO_MISTAKES_REVIEW_V3,
        personaExecution: LEGACY_INTENT_PERSONA_EXECUTION,
        completionPolicy: {
          kind: "inspector",
          onFindings: "inspector_only",
          missingPrAction: "prepare_pr",
        },
        resumptionPolicy: "auto",
        evidenceReadinessPolicy: "off",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 6,
      },
      {
        // Version 8: the pull request becomes an authored stage before End.
        //
        // `missingPrAction: "wait"` is the half of this that is easy to get wrong. Versions 5
        // through 7 say `prepare_pr` because in those versions nothing has opened a pull
        // request by the time the gate is entered, so the gate has to. Here the graph cannot
        // reach End without one - that is what the action's completion proved - so a gate that
        // found none has met a state its own preparation would not fix, and typing a second
        // handoff into the session would be asking for a pull request the run already has.
        // Waiting is the honest answer, and the operator still has Prepare PR by hand.
        pipeline: NO_MISTAKES_REVIEW_V4,
        personaExecution: LEGACY_INTENT_PERSONA_EXECUTION,
        completionPolicy: {
          kind: "inspector",
          onFindings: "inspector_only",
          missingPrAction: "wait",
        },
        resumptionPolicy: "auto",
        evidenceReadinessPolicy: "off",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 7,
      },
      {
        // Version 9: local code-quality judgment precedes the verified Pull Request action.
        //
        // `completionPolicy: none` is deliberate. The graph owns the local review and cannot
        // reach End until the action has observed an open pull request at the continuation's
        // captured commit. GitHub Inspector remains an optional remote service and still owns
        // its review ledger, public GitHub behavior, and exact-head Shipping proof.
        pipeline: NO_MISTAKES_REVIEW_V5,
        personaExecution: LEGACY_INTENT_PERSONA_EXECUTION,
        completionPolicy: { kind: "none" },
        resumptionPolicy: "auto",
        evidenceReadinessPolicy: "off",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 8,
      },
      {
        // Version 10: Code Quality Judge moves alongside Code Risk Reviewer in stage 3.
        //
        // Test Evidence Auditor and Documentation Steward form stage 4, still before the
        // verified Pull Request action. The completion posture remains local: GitHub
        // Inspector is optional and Shipping continues to own its remote exact-head proof.
        pipeline: NO_MISTAKES_REVIEW_V6,
        personaExecution: LEGACY_INTENT_PERSONA_EXECUTION,
        completionPolicy: { kind: "none" },
        resumptionPolicy: "auto",
        evidenceReadinessPolicy: "off",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 9,
      },
      {
        // Version 11: Code Design Reviewer joins stage 3's parallel code review.
        //
        // Nothing else moves. Stage 4, the verified Pull Request action, the local completion
        // posture and the binding defaults are all version 10's, so the only difference an
        // operator rebinding from 10 to 11 gets is a third judgment on the same submission.
        pipeline: NO_MISTAKES_REVIEW_V7,
        personaExecution: LEGACY_INTENT_PERSONA_EXECUTION,
        completionPolicy: { kind: "none" },
        resumptionPolicy: "auto",
        evidenceReadinessPolicy: "off",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 10,
      },
      {
        // Version 12: Slop Filter joins stage 4's parallel review.
        //
        // Versions 1 through 11 remain frozen. Stage 4 still produces one all-pass result and
        // one repair packet, and nothing changes after it, so the new version adds one focused
        // judgment without adding a serial stage or changing publication behavior.
        pipeline: NO_MISTAKES_REVIEW_V8,
        personaExecution: LEGACY_INTENT_PERSONA_EXECUTION,
        completionPolicy: { kind: "none" },
        resumptionPolicy: "auto",
        evidenceReadinessPolicy: "off",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 11,
      },
      {
        // Version 13: the version 12 graph now enforces criterion-mapped evidence readiness.
        // Every earlier version remains advisory and behaviorally unchanged.
        pipeline: NO_MISTAKES_REVIEW_V8,
        personaExecution: LEGACY_INTENT_PERSONA_EXECUTION,
        completionPolicy: { kind: "none" },
        resumptionPolicy: "auto",
        evidenceReadinessPolicy: "criterion_mapped_v1",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 12,
      },
      {
        // Version 14: every reviewer is pinned to Codex, with Sol for Code Design and Terra for
        // the others. The graph, guidance, policies, and binding defaults remain version 13's.
        pipeline: NO_MISTAKES_REVIEW_V8,
        personaExecution: {
          default: { runner: "codex", model: "gpt-5.6-terra" },
          overrides: {
            "builtin:code-design-reviewer": { runner: "codex", model: "gpt-5.6-sol" },
          },
          snapshotOverrides: LEGACY_INTENT_SNAPSHOT,
        },
        completionPolicy: { kind: "none" },
        resumptionPolicy: "auto",
        evidenceReadinessPolicy: "criterion_mapped_v1",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 13,
      },
      {
        // Version 15: Test Coverage Judge joins Intent Conformance in stage 2. The new all-pass
        // join keeps both focused gates ahead of the deeper reviews and returns either finding in
        // one repair packet. All eight reviewers retain version 14's pinned Codex routing.
        pipeline: NO_MISTAKES_REVIEW_V15,
        personaExecution: {
          default: { runner: "codex", model: "gpt-5.6-terra" },
          overrides: {
            "builtin:code-design-reviewer": { runner: "codex", model: "gpt-5.6-sol" },
          },
          snapshotOverrides: {
            ...LEGACY_INTENT_SNAPSHOT,
            "builtin:test-coverage-judge": TEST_COVERAGE_JUDGE_V15_SNAPSHOT,
          },
        },
        completionPolicy: { kind: "none" },
        resumptionPolicy: "auto",
        evidenceReadinessPolicy: "criterion_mapped_v1",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 14,
      },
      {
        // Version 16: Test Coverage Judge keeps version 15's graph and routing, but its guidance
        // now judges qualitative test adequacy without a coverage-percentage threshold.
        pipeline: NO_MISTAKES_REVIEW_V15,
        personaExecution: {
          default: { runner: "codex", model: "gpt-5.6-terra" },
          overrides: {
            "builtin:code-design-reviewer": { runner: "codex", model: "gpt-5.6-sol" },
          },
          snapshotOverrides: LEGACY_INTENT_SNAPSHOT,
        },
        completionPolicy: { kind: "none" },
        resumptionPolicy: "auto",
        evidenceReadinessPolicy: "criterion_mapped_v1",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 15,
      },
      {
        // Version 17: Intent Conformance prioritizes the requested outcome and explicit
        // interfaces, allowing plan deviations, extra tests, and accompanying bug fixes.
        pipeline: NO_MISTAKES_REVIEW_V15,
        personaExecution: {
          default: { runner: "codex", model: "gpt-5.6-terra" },
          overrides: {
            "builtin:code-design-reviewer": { runner: "codex", model: "gpt-5.6-sol" },
          },
        },
        completionPolicy: { kind: "none" },
        resumptionPolicy: "auto",
        evidenceReadinessPolicy: "criterion_mapped_v1",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 16,
      },
      {
        // Version 18 retains version 17 and adds Inspector after the verified PR.
        pipeline: NO_MISTAKES_REVIEW_V15,
        personaExecution: {
          default: { runner: "codex", model: "gpt-5.6-terra" },
          overrides: {
            "builtin:code-design-reviewer": { runner: "codex", model: "gpt-5.6-sol" },
          },
        },
        completionPolicy: { kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait" },
        resumptionPolicy: "auto",
        evidenceReadinessPolicy: "criterion_mapped_v1",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 17,
      },
      {
        // Version 19 adds lint to the initial checks before any Persona runs.
        pipeline: NO_MISTAKES_REVIEW_V19,
        personaExecution: {
          default: { runner: "codex", model: "gpt-5.6-terra" },
          overrides: {
            "builtin:code-design-reviewer": { runner: "codex", model: "gpt-5.6-sol" },
          },
        },
        completionPolicy: { kind: "inspector", onFindings: "inspector_only", missingPrAction: "wait" },
        resumptionPolicy: "auto",
        evidenceReadinessPolicy: "criterion_mapped_v1",
        bindingDefaults: NO_MISTAKES_REVIEW_LIVE_DEFAULTS,
        sourceDraftRevision: 18,
      },
    ])))))),
  }),
  builtinWorkflow({
    slug: GENERAL_REVIEW_WORKFLOW_SLUG,
    name: "General Review",
    description: "Typecheck, test, and lint, then balanced review for ordinary changes: Intent, Risk, Quality, Coverage, Evidence, and Slop Filter, followed by a verified pull request.",
    versions: appendIssueClosingLineVersion(appendInheritedRoutingVersion(appendGpt6Version([{
      pipeline: {
        sessionId: "gr-session",
        endId: "gr-end",
        endOutcome: "Complete",
        stages: [
          {
            kind: "evaluation",
            joinId: "gr-checks-join",
            members: [check("gr-typecheck", "typecheck"), check("gr-test", "test")],
          },
          {
            kind: "evaluation",
            joinId: null,
            members: [
              reviewer("gr-intent-conformance-judge", "intent-conformance-judge"),
            ],
          },
          {
            kind: "evaluation",
            joinId: "gr-review-2-join",
            members: [
              reviewer("gr-code-risk-reviewer", "code-risk-reviewer"),
              reviewer("gr-code-quality-judge", "code-quality-judge"),
              reviewer("gr-test-coverage-judge", "test-coverage-judge"),
            ],
          },
          {
            kind: "evaluation",
            joinId: "gr-review-3-join",
            members: [
              reviewer("gr-test-evidence-auditor", "test-evidence-auditor"),
              reviewer("gr-slop-filter", "slop-filter"),
            ],
          },
          action("gr-pull-request", PULL_REQUEST_SESSION_ACTION_ID),
        ],
      },
      personaExecution: { default: { runner: "codex", model: "gpt-5.6-terra" } },
      completionPolicy: { kind: "none" },
      resumptionPolicy: "auto",
      evidenceReadinessPolicy: "criterion_mapped_v1",
      bindingDefaults: { triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 5 },
      sourceDraftRevision: 1,
    }, {
      // Version 2 adds lint to the first gate; version 1 stays frozen.
      pipeline: {
        sessionId: "gr-session",
        endId: "gr-end",
        endOutcome: "Complete",
        stages: [
          {
            kind: "evaluation",
            joinId: "gr-checks-join",
            members: [
              check("gr-typecheck", "typecheck"),
              check("gr-test", "test"),
              check("gr-lint", "lint"),
            ],
          },
          {
            kind: "evaluation",
            joinId: null,
            members: [
              reviewer("gr-intent-conformance-judge", "intent-conformance-judge"),
            ],
          },
          {
            kind: "evaluation",
            joinId: "gr-review-2-join",
            members: [
              reviewer("gr-code-risk-reviewer", "code-risk-reviewer"),
              reviewer("gr-code-quality-judge", "code-quality-judge"),
              reviewer("gr-test-coverage-judge", "test-coverage-judge"),
            ],
          },
          {
            kind: "evaluation",
            joinId: "gr-review-3-join",
            members: [
              reviewer("gr-test-evidence-auditor", "test-evidence-auditor"),
              reviewer("gr-slop-filter", "slop-filter"),
            ],
          },
          action("gr-pull-request", PULL_REQUEST_SESSION_ACTION_ID),
        ],
      },
      personaExecution: { default: { runner: "codex", model: "gpt-5.6-terra" } },
      completionPolicy: { kind: "none" },
      resumptionPolicy: "auto",
      evidenceReadinessPolicy: "criterion_mapped_v1",
      bindingDefaults: { triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 5 },
      sourceDraftRevision: 2,
    }]))),
  }),
  builtinWorkflow({
    slug: BUG_FIX_REVIEW_WORKFLOW_SLUG,
    name: "Bug Fix Review",
    description: "Typecheck, test, and lint, then focused bug review: Intent, Root Cause & Regression, Risk, Coverage, Evidence, and Slop Filter, followed by a verified pull request.",
    versions: appendIssueClosingLineVersion(appendInheritedRoutingVersion(appendGpt6Version([{
      pipeline: {
        sessionId: "bfr-session",
        endId: "bfr-end",
        endOutcome: "Complete",
        stages: [
          {
            kind: "evaluation",
            joinId: "bfr-checks-join",
            members: [check("bfr-typecheck", "typecheck"), check("bfr-test", "test")],
          },
          {
            kind: "evaluation",
            joinId: null,
            members: [
              reviewer("bfr-intent-conformance-judge", "intent-conformance-judge"),
            ],
          },
          {
            kind: "evaluation",
            joinId: "bfr-review-2-join",
            members: [
              reviewer("bfr-root-cause-regression-judge", "root-cause-regression-judge"),
              reviewer("bfr-code-risk-reviewer", "code-risk-reviewer"),
              reviewer("bfr-test-coverage-judge", "test-coverage-judge"),
            ],
          },
          {
            kind: "evaluation",
            joinId: "bfr-review-3-join",
            members: [
              reviewer("bfr-test-evidence-auditor", "test-evidence-auditor"),
              reviewer("bfr-slop-filter", "slop-filter"),
            ],
          },
          action("bfr-pull-request", PULL_REQUEST_SESSION_ACTION_ID),
        ],
      },
      personaExecution: { default: { runner: "codex", model: "gpt-5.6-terra" } },
      completionPolicy: { kind: "none" },
      resumptionPolicy: "auto",
      evidenceReadinessPolicy: "criterion_mapped_v1",
      bindingDefaults: { triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 5 },
      sourceDraftRevision: 1,
    }, {
      // Version 2 adds lint to the first gate; version 1 stays frozen.
      pipeline: {
        sessionId: "bfr-session",
        endId: "bfr-end",
        endOutcome: "Complete",
        stages: [
          {
            kind: "evaluation",
            joinId: "bfr-checks-join",
            members: [
              check("bfr-typecheck", "typecheck"),
              check("bfr-test", "test"),
              check("bfr-lint", "lint"),
            ],
          },
          {
            kind: "evaluation",
            joinId: null,
            members: [
              reviewer("bfr-intent-conformance-judge", "intent-conformance-judge"),
            ],
          },
          {
            kind: "evaluation",
            joinId: "bfr-review-2-join",
            members: [
              reviewer("bfr-root-cause-regression-judge", "root-cause-regression-judge"),
              reviewer("bfr-code-risk-reviewer", "code-risk-reviewer"),
              reviewer("bfr-test-coverage-judge", "test-coverage-judge"),
            ],
          },
          {
            kind: "evaluation",
            joinId: "bfr-review-3-join",
            members: [
              reviewer("bfr-test-evidence-auditor", "test-evidence-auditor"),
              reviewer("bfr-slop-filter", "slop-filter"),
            ],
          },
          action("bfr-pull-request", PULL_REQUEST_SESSION_ACTION_ID),
        ],
      },
      personaExecution: { default: { runner: "codex", model: "gpt-5.6-terra" } },
      completionPolicy: { kind: "none" },
      resumptionPolicy: "auto",
      evidenceReadinessPolicy: "criterion_mapped_v1",
      bindingDefaults: { triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 5 },
      sourceDraftRevision: 2,
    }]))),
  }),
  builtinWorkflow({
    slug: PLAN_VALIDATION_WORKFLOW_SLUG,
    name: "Plan Validation",
    description: "Reviews intent, consistency across plan files, phase dependencies, and technical feasibility. Validates single-phase and multi-phase plans, then opens a verified pull request without code checks.",
    versions: appendIssueClosingLineVersion(appendInheritedRoutingVersion(appendGpt6Version([{
      pipeline: {
        sessionId: "pv-session",
        endId: "pv-end",
        endOutcome: "Complete",
        stages: [
          {
            kind: "evaluation",
            joinId: null,
            members: [
              reviewer("pv-intent-conformance-judge", "intent-conformance-judge"),
            ],
          },
          {
            kind: "evaluation",
            joinId: "pv-review-2-join",
            members: [
              reviewer("pv-plan-consistency-judge", "plan-consistency-judge"),
              reviewer("pv-phase-dependencies-judge", "phase-dependencies-judge"),
              reviewer("pv-plan-feasibility-judge", "plan-feasibility-judge"),
            ],
          },
        ],
      },
      personaExecution: { default: { runner: "codex", model: "gpt-5.6-terra" } },
      completionPolicy: { kind: "none" },
      resumptionPolicy: "auto",
      evidenceReadinessPolicy: "off",
      bindingDefaults: { triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 5 },
      sourceDraftRevision: 1,
    }, {
      pipeline: {
        sessionId: "pv-session",
        endId: "pv-end",
        endOutcome: "Complete",
        stages: [
          {
            kind: "evaluation",
            joinId: null,
            members: [
              reviewer("pv-intent-conformance-judge", "intent-conformance-judge"),
            ],
          },
          {
            kind: "evaluation",
            joinId: "pv-review-2-join",
            members: [
              reviewer("pv-plan-consistency-judge", "plan-consistency-judge"),
              reviewer("pv-phase-dependencies-judge", "phase-dependencies-judge"),
              reviewer("pv-plan-feasibility-judge", "plan-feasibility-judge"),
            ],
          },
          action("pv-pull-request", PULL_REQUEST_SESSION_ACTION_ID),
        ],
      },
      personaExecution: { default: { runner: "codex", model: "gpt-5.6-terra" } },
      completionPolicy: { kind: "none" },
      resumptionPolicy: "auto",
      evidenceReadinessPolicy: "off",
      bindingDefaults: { triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 5 },
      sourceDraftRevision: 2,
    }]))),
  }),
  builtinWorkflow({
    slug: LOCAL_PLAN_VALIDATION_WORKFLOW_SLUG,
    name: "Local Plan Validation",
    description: "Reviews an approved, exact local plan bundle and ends successfully without a pull request. Code still uses its normal shipping workflow.",
    versions: appendInheritedRoutingVersion([{
      pipeline: { sessionId: "lpv-session", endId: "lpv-end", endOutcome: "Complete", stages: [
        { kind: "evaluation", joinId: null, members: [reviewer("lpv-intent", "intent-conformance-judge")] },
        { kind: "evaluation", joinId: "lpv-join", members: [
          reviewer("lpv-consistency", "plan-consistency-judge"),
          reviewer("lpv-dependencies", "phase-dependencies-judge"),
          reviewer("lpv-feasibility", "plan-feasibility-judge"),
        ] },
      ] },
      personaExecution: { default: { runner: "codex", model: "gpt-6-sol" } },
      completionPolicy: { kind: "none" }, resumptionPolicy: "auto", evidenceReadinessPolicy: "off",
      bindingDefaults: { triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 5 },
      sourceDraftRevision: 1,
    }]),
  }),
  builtinWorkflow({
    slug: DOCUMENTATION_REVIEW_WORKFLOW_SLUG,
    name: "Documentation Review",
    description: "Checks documentation, then reviews intent, accuracy, consistency, and concise references before a verified pull request. Judges review every repair.",
    versions: appendIssueClosingLineVersion(appendInheritedRoutingVersion(appendDocumentationGuidanceVersion([{
      pipeline: {
        sessionId: "dr-session", endId: "dr-end", endOutcome: "Complete",
        stages: [
          { kind: "evaluation", joinId: null, members: [check("dr-documentation", "documentation")] },
          { kind: "evaluation", joinId: null, members: [
            { ...reviewer("dr-intent", "intent-conformance-judge"), recheckAfterRepair: true },
          ] },
          { kind: "evaluation", joinId: "dr-review-join", members: [
            { ...reviewer("dr-steward", "documentation-steward"), recheckAfterRepair: true },
            { ...reviewer("dr-consistency", "documentation-consistency-judge"), recheckAfterRepair: true },
            { ...reviewer("dr-conciseness", "conciseness-reference-judge"), recheckAfterRepair: true },
          ] },
          action("dr-pull-request", PULL_REQUEST_SESSION_ACTION_ID),
        ],
      },
      personaExecution: { default: { runner: "codex", model: "gpt-6-sol" } },
      completionPolicy: { kind: "none" },
      resumptionPolicy: "auto",
      evidenceReadinessPolicy: "off",
      bindingDefaults: { triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 5 },
      sourceDraftRevision: 1,
    }]))),
  }),
];
