// The `workflow_library` MCP tool's contract (C1 and C3 in
// `docs/plans/mcp-workflow-authoring/phased-plan.md`): the tool's fixed input and description,
// the operation registry `describe` renders, and the draft-input resolver every path that turns
// a stage list or a position-less graph into a draft goes through.
//
// Browser-safe and free of `node:` imports, so the MCP client, the daemon route and tests share
// one spelling. A later phase adds an operation by APPENDING an entry here; names and inputs
// never change, and the tool's own schema and description never change at all.
import { z } from "zod";
import {
  ArchivePersonaSchema,
  ArchiveSessionActionSchema,
  CreatePersonaSchema,
  CreateSessionActionSchema,
  CreateWorkflowSchema,
  NEW_WORKFLOW_DRAFT,
  UpdatePersonaRepositoryAccessSchema,
  UpdatePersonaSchema,
  UpdateBuiltinWorkflowRoundLimitSchema,
  UpdateSessionActionSchema,
  UpdateWorkflowSchema,
  ValidateWorkflowSchema,
  WorkflowCompletionPolicySchema,
  WorkflowEdgeSchema,
  WorkflowLayoutNodeSchema,
  WorkflowNodeExecutionOverrideSchema,
} from "./protocol.ts";
import type { PrimaryAction } from "./telemetry-sources/primary-actions.ts";
import type { ReviewActor } from "./types.ts";
import type { WorkflowAction } from "./workflow-actions.ts";
import { WORKFLOW_CHECK_SLOTS, WORKFLOW_LIMITS } from "./workflow.ts";
import type {
  WorkflowCheckSlot,
  WorkflowDiagnostic,
  WorkflowDraftGraph,
  WorkflowNodeExecutionOverride,
} from "./workflow.ts";
import {
  compileStages,
  nodeLabel,
  projectStages,
  stageBlockers,
  type Stage,
  type StageGraph,
  type StageMember,
  type StagePersonaNames,
  type StagePipeline,
  type StageSessionActionNames,
} from "./workflow-stages.ts";
import { layoutMissingPositions, type WorkflowLayoutNode } from "./workflow-layout.ts";
import { boundedRecord } from "./zod-shapes.ts";

/** The tool's name, as `src/mcp/server.ts` registers it and a call tag spells it. */
export const WORKFLOW_LIBRARY_TOOL = "workflow_library";
/** The daemon route the tool forwards every call to (C2). */
export const WORKFLOW_LIBRARY_ROUTE = "/mcp/workflow-library";
/** How many top-level fields one operation's `input` may carry. */
export const WORKFLOW_LIBRARY_INPUT_MAX_KEYS = 32;

/**
 * The tool's whole input, fixed for good. `operation` is a bounded string rather than an enum, so
 * appending an operation never grows the definition every session pays for; the daemon checks the
 * name against the registry and `input` against that operation's own schema.
 */
export const WorkflowLibraryToolInputSchema = z.strictObject({
  operation: z.string().min(1).max(40).regex(/^[a-z_]+$/)
    .describe("Operation name; call describe to list them"),
  input: boundedRecord(z.string().max(100), z.unknown(), WORKFLOW_LIBRARY_INPUT_MAX_KEYS).optional()
    .describe("The operation's fields, per describe"),
});
export type WorkflowLibraryToolInput = z.infer<typeof WorkflowLibraryToolInputSchema>;

/** The tool's description: what it covers and how to discover the rest. Under 600 bytes. */
export const WORKFLOW_LIBRARY_TOOL_DESCRIPTION =
  "Mission Control's workflow library: workflows and their published versions, Personas, Session Actions "
  + "and Commands. Call operation describe with no input to list operations, then describe with input "
  + "{\"operation\": name} for its input schema, example and result before first using it. Put the "
  + "operation's fields in input. Follow nextCursor to page lists. Failures return {ok:false, code, message}, "
  + "with issues for invalid input. Needs the operator's Workflow authoring through MCP flag.";

/** Whether an operation reads, writes directly, or writes only on a human's approval. */
export const WORKFLOW_LIBRARY_GATES = ["read", "direct", "carded", "direct_or_carded"] as const;
export type WorkflowLibraryGate = (typeof WORKFLOW_LIBRARY_GATES)[number];

/** Every failure code the route returns (C2). Append only. */
export const WORKFLOW_LIBRARY_ERROR_CODES = [
  "invalid_input",
  "caller_required",
  "flag_disabled",
  "not_found",
  "revision_conflict",
  "graph_only_draft",
  "library_result_too_large",
  "unavailable",
  // Phase 3: the store's and managers' own refusals of a direct write, under their own names.
  "name_conflict",
  "builtin",
  "archived",
  "not_archived",
  "active_binding",
  "kind_default",
  "published",
  "unsupported_effort",
  "persona_in_use",
  // Phase 4: a publish request for a draft with errors, which no card could apply.
  "validation",
] as const;
export type WorkflowLibraryErrorCode = (typeof WORKFLOW_LIBRARY_ERROR_CODES)[number];

/** One problem with a request, with its path into the tool's arguments. */
export interface WorkflowLibraryIssue {
  path: string;
  message: string;
}

/** The failure envelope every refusal shares (C2). */
export interface WorkflowLibraryFailure {
  ok: false;
  code: WorkflowLibraryErrorCode;
  message: string;
  hint?: string;
  issues?: WorkflowLibraryIssue[];
  diagnostics?: WorkflowDiagnostic[];
  current?: unknown;
  blockers?: string[];
}

export function workflowLibraryFailure(
  code: WorkflowLibraryErrorCode,
  message: string,
  extra: Omit<WorkflowLibraryFailure, "ok" | "code" | "message"> = {},
): WorkflowLibraryFailure {
  return { ok: false, code, message, ...extra };
}

/** The refusal for a result that would overflow the client's stdio buffer. */
export function workflowLibraryResultTooLarge(): WorkflowLibraryFailure {
  return workflowLibraryFailure("library_result_too_large", "This result is too large to return over MCP.", {
    hint: "Narrow the request: drop detail \"full\", includeGuidance or includeInstruction, or pass a smaller limit.",
  });
}

/** Zod issues as `{path, message}`, with paths written from the tool's `input` field down. */
export function workflowLibraryIssues(issues: readonly z.core.$ZodIssue[], prefix = "input"): WorkflowLibraryIssue[] {
  return issues.slice(0, 20).map((issue) => ({
    path: [prefix, ...issue.path.map(String)].filter(Boolean).join("."),
    message: issue.message,
  }));
}

// --- Input building blocks ----------------------------------------------------------------

const LibraryIdSchema = z.string().trim().min(1).max(200);
const NodeIdSchema = z.string().min(1).max(200);
const CursorSchema = z.string().min(1).max(512);
/** A name a read returned. Accepted and ignored on input, so a read can be sent back as is. */
const EchoedNameSchema = z.string().max(400).optional();
const DetailSchema = z.enum(["compact", "full"]).optional()
  .describe("compact (default) omits positions; full adds the exact graph");

const ListInputSchema = z.strictObject({
  includeArchived: z.boolean().optional(),
  query: z.string().trim().max(200).optional().describe("Case-insensitive match on name or description"),
  cursor: CursorSchema.optional().describe("nextCursor from the previous page"),
  limit: z.number().int().min(1).max(100).optional().describe("Default 50"),
});

/** A Persona or Command in an evaluation stage. `nodeId` keeps an existing node's identity. */
export const LibraryStageMemberSchema = z.union([
  z.strictObject({
    persona: LibraryIdSchema,
    nodeId: NodeIdSchema.optional(),
    name: EchoedNameSchema,
    executionOverride: WorkflowNodeExecutionOverrideSchema.strict().optional(),
    recheckAfterRepair: z.boolean().optional(),
  }),
  z.strictObject({ check: z.enum(WORKFLOW_CHECK_SLOTS), nodeId: NodeIdSchema.optional(), name: EchoedNameSchema }),
]);

/** An evaluation stage (members review together) or a Session Action stage (runs alone). */
export const LibraryStageSchema = z.union([
  z.strictObject({
    members: z.array(LibraryStageMemberSchema).min(1).max(WORKFLOW_LIMITS.graphNodes),
    joinId: NodeIdSchema.optional(),
  }),
  z.strictObject({ action: LibraryIdSchema, nodeId: NodeIdSchema.optional(), name: EchoedNameSchema }),
]);
export type LibraryStage = z.infer<typeof LibraryStageSchema>;

/** A draft node whose position may be left out for the daemon to fill. */
const LibraryGraphNodeSchema: z.ZodType<WorkflowLayoutNode> = WorkflowLayoutNodeSchema;

/** A route whose id may be left out: it becomes `${source}~${sourcePort}~${target}~${targetPort}`. */
const LibraryGraphEdgeSchema = WorkflowEdgeSchema.extend({ id: WorkflowEdgeSchema.shape.id.optional() }).strict();

export const LibraryGraphSchema = z.strictObject({
  nodes: z.array(LibraryGraphNodeSchema).max(WORKFLOW_LIMITS.graphNodes),
  edges: z.array(LibraryGraphEdgeSchema).max(WORKFLOW_LIMITS.graphEdges),
});

/** Which engine runs a workflow. It is chosen when the workflow is made, and never changes. */
const EngineSchema = CreateWorkflowSchema.shape.engine
  .describe("v1 (default) or v2, for good. v2 needs the Workflows V2 preview, and has no completionPolicy, resumptionPolicy, evidenceReadinessPolicy or optionalForRecovery");

/** A draft written as a stage list (linear workflows) or a full graph (anything else) (C3). */
export const WorkflowDraftInputSchema = z.strictObject({
  stages: z.array(LibraryStageSchema).max(WORKFLOW_LIMITS.graphNodes).optional()
    .describe("Linear pipeline, in order. Send stages or graph, not both"),
  graph: LibraryGraphSchema.optional().describe("Full graph; node ids required, positions and edge ids optional"),
  confirmReplaceGraph: z.boolean().optional()
    .describe("Allow stages to replace a draft only Graph view can show"),
});
export type WorkflowDraftInput = z.infer<typeof WorkflowDraftInputSchema>;

// --- Operation inputs ---------------------------------------------------------------------

export const LibraryDescribeInputSchema = z.strictObject({
  operation: z.string().min(1).max(40).optional().describe("Omit to list every operation"),
});
export const LibraryListWorkflowsInputSchema = ListInputSchema;
export const LibraryGetWorkflowInputSchema = z.strictObject({ workflowId: LibraryIdSchema, detail: DetailSchema });
export const LibraryGetVersionInputSchema = z.strictObject({
  workflowId: LibraryIdSchema,
  version: z.number().int().min(1),
  detail: DetailSchema,
});
export const LibraryValidateInputSchema = z.strictObject({
  workflowId: LibraryIdSchema.optional().describe("A stored draft, or the draft a candidate is compiled against"),
  expectedDraftRevision: z.number().int().positive().optional(),
  candidate: WorkflowDraftInputSchema.extend({
    completionPolicy: WorkflowCompletionPolicySchema.optional(),
    engine: EngineSchema,
  }).optional().describe("A draft to check without saving it"),
}).superRefine((value, ctx) => {
  if (value.candidate) return;
  if (value.workflowId === undefined) {
    ctx.addIssue({ code: "custom", path: ["workflowId"], message: "Send workflowId and expectedDraftRevision, or a candidate" });
  }
  if (value.expectedDraftRevision === undefined) {
    ctx.addIssue({ code: "custom", path: ["expectedDraftRevision"], message: "Required to validate a stored draft" });
  }
});
export const LibraryListPersonasInputSchema = ListInputSchema;
export const LibraryGetPersonaInputSchema = z.strictObject({
  personaId: LibraryIdSchema,
  includeGuidance: z.boolean().optional(),
});
export const LibraryListSessionActionsInputSchema = ListInputSchema;
export const LibraryGetSessionActionInputSchema = z.strictObject({
  sessionActionId: LibraryIdSchema,
  includeInstruction: z.boolean().optional(),
});
export const LibraryListCommandsInputSchema = z.strictObject({});

// Phase 3: direct writes. Every field reuses the schema the Library's own `/api` route parses, so
// a value one surface accepts the other accepts too; only the target id and the draft input
// (stages or graph, C3) are this tool's own.

/** The draft as a stage list or a graph, never both: the resolver refuses both with invalid_input. */
const DraftFields = {
  stages: WorkflowDraftInputSchema.shape.stages,
  graph: WorkflowDraftInputSchema.shape.graph,
};
/** The settings a workflow carries beside its draft. */
const WorkflowSettingFields = {
  completionPolicy: UpdateWorkflowSchema.shape.completionPolicy,
  resumptionPolicy: UpdateWorkflowSchema.shape.resumptionPolicy,
  evidenceReadinessPolicy: UpdateWorkflowSchema.shape.evidenceReadinessPolicy,
  bindingDefaults: UpdateWorkflowSchema.shape.bindingDefaults,
};
const DraftRevisionSchema = ValidateWorkflowSchema.shape.expectedDraftRevision;

/** Refuse a patch that names nothing to change beside its target and revision. */
function editsSomething<T extends Record<string, unknown>>(fixed: readonly string[], noun: string) {
  return (value: T, ctx: z.RefinementCtx) => {
    if (Object.keys(value).some((key) => !fixed.includes(key) && value[key] !== undefined)) return;
    ctx.addIssue({ code: "custom", path: [], message: `${noun} update has no editable fields` });
  };
}

/** A V1-only setting, as the tool spells it, with what it is. */
const V1_ONLY_SETTINGS = [
  ["completionPolicy", "a final gate"],
  ["resumptionPolicy", "repair resumption"],
  ["evidenceReadinessPolicy", "an evidence preflight"],
] as const;

/**
 * Why a V2 workflow can't take this input, in one sentence that names the setting, or null. A
 * setting that V2 would ignore is refused, so nobody relies on it.
 */
export function v1OnlySetting(input: Record<string, unknown>): { field: string; message: string } | null {
  for (const [field, what] of V1_ONLY_SETTINGS) {
    if (input[field] !== undefined) return { field, message: `A V2 workflow doesn't have ${what}, so leave out ${field}.` };
  }
  const graph = input.graph as { nodes?: ReadonlyArray<{ optionalForRecovery?: boolean }> } | undefined;
  return graph?.nodes?.some((node) => node.optionalForRecovery === true)
    ? { field: "graph", message: "A V2 workflow doesn't let a member be skipped after an error, so leave out optionalForRecovery." }
    : null;
}

export const LibraryCreateWorkflowInputSchema = z.strictObject({
  name: CreateWorkflowSchema.shape.name,
  description: UpdateWorkflowSchema.shape.description,
  engine: EngineSchema,
  ...DraftFields,
  ...WorkflowSettingFields,
});
export const LibraryDuplicateWorkflowInputSchema = z.strictObject({
  sourceWorkflowId: LibraryIdSchema.describe("A built-in or custom workflow"),
  name: CreateWorkflowSchema.shape.name.describe("Required: names are unique, so a retry cannot make a second copy"),
});
export const LibraryUpdateWorkflowInputSchema = z.strictObject({
  workflowId: LibraryIdSchema,
  expectedDraftRevision: DraftRevisionSchema,
  name: UpdateWorkflowSchema.shape.name,
  description: UpdateWorkflowSchema.shape.description,
  engine: EngineSchema.describe("The engine it already has. Another one is refused: make a new workflow for that"),
  ...DraftFields,
  confirmReplaceGraph: WorkflowDraftInputSchema.shape.confirmReplaceGraph,
  ...WorkflowSettingFields,
}).superRefine(editsSomething(["workflowId", "expectedDraftRevision", "confirmReplaceGraph", "engine"], "Workflow"));
/** Delete, archive and restore name the workflow and the draft revision they were decided on. */
export const LibraryWorkflowLifecycleInputSchema = z.strictObject({
  workflowId: LibraryIdSchema,
  expectedDraftRevision: DraftRevisionSchema,
});
export const LibraryCreatePersonaInputSchema = z.strictObject({ ...CreatePersonaSchema.shape });
export const LibraryUpdatePersonaInputSchema = z.strictObject({
  personaId: LibraryIdSchema,
  ...UpdatePersonaSchema.shape,
}).superRefine(editsSomething(["personaId", "expectedRevision"], "Persona"));
export const LibraryArchivePersonaInputSchema = z.strictObject({
  personaId: LibraryIdSchema,
  expectedRevision: ArchivePersonaSchema.shape.expectedRevision,
});
export const LibrarySetPersonaRepositoryAccessInputSchema = z.strictObject({
  personaId: LibraryIdSchema,
  ...UpdatePersonaRepositoryAccessSchema.shape,
});
export const LibraryCreateSessionActionInputSchema = z.strictObject({ ...CreateSessionActionSchema.shape });
export const LibraryUpdateSessionActionInputSchema = z.strictObject({
  sessionActionId: LibraryIdSchema,
  ...UpdateSessionActionSchema.shape,
}).superRefine(editsSomething(["sessionActionId", "expectedRevision"], "Session action"));
export const LibraryArchiveSessionActionInputSchema = z.strictObject({
  sessionActionId: LibraryIdSchema,
  expectedRevision: ArchiveSessionActionSchema.shape.expectedRevision,
});

// Phase 4: carded writes. The request returns at once; a person's answer on the Inbox card applies it.
export const LibraryRequestPublishInputSchema = z.strictObject({
  workflowId: LibraryIdSchema,
  expectedDraftRevision: DraftRevisionSchema,
  rebindMyBinding: z.boolean().optional()
    .describe("Also move your own active binding of this workflow to the new version, cancelling its active run"),
});
export const LibraryRequestRoundLimitInputSchema = z.strictObject({
  workflowId: LibraryIdSchema.describe("A built-in workflow"),
  ...UpdateBuiltinWorkflowRoundLimitSchema.shape,
});
export const LibraryResetSessionActionInputSchema = z.strictObject({
  sessionActionId: LibraryIdSchema.describe("An editable built-in, such as Grill"),
  expectedRevision: ArchiveSessionActionSchema.shape.expectedRevision,
});
export const LibraryGetProposalInputSchema = z.strictObject({
  reviewId: LibraryIdSchema.describe("The reviewId a carded request returned"),
});

// --- The registry -------------------------------------------------------------------------

const WORKFLOW_WRITE_RESULT = "{workflow: {id, name, engine, builtin, archived, draftRevision, publishedVersion, policies (v1), bindingDefaults, ...}, draftRevision, stages | null, pipelineView: {available, blockers}, validation: {valid, errors, warnings}}";
const PERSONA_WRITE_RESULT = "{persona: {id, name, description, revision, builtin, archived, runner, model, effort, repositoryAccess, repositoryAccessRevision}}";
const SESSION_ACTION_WRITE_RESULT = "{sessionAction: {id, name, description, revision, builtin, archived, completion, requiredSkillId, addableAsStage, workflowEngine?, editable}}";
/** What a carded request returns. The outcome arrives later as a message, or from get_proposal. */
const PENDING_RESULT = "{status: \"pending_approval\", reviewId, superseded: reviewId | null, message}";

export interface WorkflowLibraryOperation<N extends string = string, S extends z.ZodType = z.ZodType> {
  readonly name: N;
  readonly gate: WorkflowLibraryGate;
  /** One line, for the operation index. */
  readonly summary: string;
  /** What the daemon parses `input` with; `describe` renders it with `z.toJSONSchema`. */
  readonly input: S;
  readonly example: Record<string, unknown>;
  /** The result's shape, in a line or two. */
  readonly result: string;
}

function operation<N extends string, S extends z.ZodType>(
  entry: WorkflowLibraryOperation<N, S> & { example: z.input<S> & Record<string, unknown> },
): WorkflowLibraryOperation<N, S> {
  return entry;
}

/**
 * Every operation, in the order `describe` lists them (C1). Append only: a later phase adds its
 * operations to the end, and may change a carded entry's gate and summary, never a name or input.
 */
export const WORKFLOW_LIBRARY_OPERATIONS = [
  operation({
    name: "describe",
    gate: "read",
    summary: "List operations, or return one operation's input schema, example and result.",
    input: LibraryDescribeInputSchema,
    example: { operation: "get_workflow" },
    result: "{operations: [{name, gate, summary}]} or {operation: {name, gate, summary, input, example, result}}",
  }),
  operation({
    name: "list_workflows",
    gate: "read",
    summary: "List workflows, built-ins included, by name.",
    input: LibraryListWorkflowsInputSchema,
    example: { query: "review", limit: 20 },
    result: "{workflows: [{id, name, engine, description, builtin, archived, draftRevision, publishedVersion, errorCount, warningCount, nodeCount}], nextCursor}",
  }),
  operation({
    name: "get_workflow",
    gate: "read",
    summary: "Read one workflow's draft as a stage list, with diagnostics, usage and recent versions.",
    input: LibraryGetWorkflowInputSchema,
    example: { workflowId: "builtin-workflow:no-mistakes-review" },
    result: "{workflow: {id, name, engine, policies (v1), bindingDefaults, draftRevision, ...}, draft: {stages | null, pipelineView: {available, blockers}, nodeCount, edgeCount, graph?}, validation: {valid, errors, warnings}, usage: {kindDefaults, activeBindings, bindingsByVersion}, versions: [newest 10], versionCount}",
  }),
  operation({
    name: "get_version",
    gate: "read",
    summary: "Read one published version: stages, frozen Persona and Action snapshots and whether each is outdated.",
    input: LibraryGetVersionInputSchema,
    example: { workflowId: "builtin-workflow:no-mistakes-review", version: 1 },
    result: "{version: {id, version, engine, current, sourceDraftRevision, publishedAt, policies (v1), bindingDefaults}, stages | null, pipelineView, snapshots: {personas: [...], sessionActions: [...]}, graph?}",
  }),
  operation({
    name: "validate",
    gate: "read",
    summary: "Dry-run validate a stored draft, or a candidate stage list or graph, without saving anything.",
    input: LibraryValidateInputSchema,
    example: { workflowId: "00000000-0000-4000-8000-000000000000", candidate: { stages: [{ members: [{ persona: "builtin:code-quality-judge" }, { check: "test" }] }] } },
    result: "{valid, errors: [{code, severity, message, nodeId?, edgeId?, stage?, member?}], warnings: [...], pipelineView: {available, blockers}, stages | null}",
  }),
  operation({
    name: "list_personas",
    gate: "read",
    summary: "List Personas with their routing, repository access and whether anything uses them.",
    input: LibraryListPersonasInputSchema,
    example: { includeArchived: false, limit: 50 },
    result: "{personas: [{id, name, description, revision, builtin, archived, runner, model, effort, repositoryAccess, repositoryAccessRevision, inUse: {residents, tasks}}], nextCursor}",
  }),
  operation({
    name: "get_persona",
    gate: "read",
    summary: "Read one Persona, the residents and open tasks that use it, and its guidance on request.",
    input: LibraryGetPersonaInputSchema,
    example: { personaId: "builtin:code-quality-judge", includeGuidance: true },
    result: "{persona: {...list fields, guidanceBytes, guidanceMarkdown?}, uses: {residents: [{profileId, name}], tasks: [{taskId, title, status}]}}",
  }),
  operation({
    name: "list_session_actions",
    gate: "read",
    summary: "List Session Actions with their completion, required skill and whether a stage may run them.",
    input: LibraryListSessionActionsInputSchema,
    example: { limit: 50 },
    result: "{sessionActions: [{id, name, description, revision, builtin, archived, completion, requiredSkillId, addableAsStage, workflowEngine?, editable}], nextCursor}",
  }),
  operation({
    name: "get_session_action",
    gate: "read",
    summary: "Read one Session Action, and its instruction on request.",
    input: LibraryGetSessionActionInputSchema,
    example: { sessionActionId: "builtin:grill", includeInstruction: true },
    result: "{sessionAction: {...list fields, customized, instructionBytes, promptMarkdown?}}",
  }),
  operation({
    name: "list_commands",
    gate: "read",
    summary: "List the Command slots a check node can name, whether each is offered, and what it runs.",
    input: LibraryListCommandsInputSchema,
    example: {},
    result: "{commands: [{slot, name, interpreter, offered, defaultCommand, overrideRepoRoots, maxRuns, timeoutMs, onUnavailable, onBudgetExhausted, revision}]}",
  }),
  // Phase 3: direct writes. Each checks its revision token and is audited and counted.
  operation({
    name: "create_workflow",
    gate: "direct",
    summary: "Create a custom workflow draft from a stage list or a graph; positions are filled in.",
    input: LibraryCreateWorkflowInputSchema,
    example: { name: "Quality gate", stages: [{ members: [{ persona: "builtin:code-quality-judge" }, { check: "test" }] }] },
    result: WORKFLOW_WRITE_RESULT,
  }),
  operation({
    name: "duplicate_workflow",
    gate: "direct",
    summary: "Copy a built-in or custom workflow into a new draft you can edit. Evidence preflight starts off.",
    input: LibraryDuplicateWorkflowInputSchema,
    example: { sourceWorkflowId: "builtin-workflow:no-mistakes-review", name: "No-mistakes review (copy)" },
    result: `${WORKFLOW_WRITE_RESULT.slice(0, -1)}, evidenceReadinessReset}`,
  }),
  operation({
    name: "update_workflow",
    gate: "direct",
    summary: "Edit a custom draft: name, description, stages or graph, policies or binding defaults.",
    input: LibraryUpdateWorkflowInputSchema,
    example: { workflowId: "00000000-0000-4000-8000-000000000000", expectedDraftRevision: 3, stages: [{ members: [{ check: "test" }] }] },
    result: WORKFLOW_WRITE_RESULT,
  }),
  operation({
    name: "delete_workflow",
    gate: "direct",
    summary: "Delete a custom workflow that was never published.",
    input: LibraryWorkflowLifecycleInputSchema,
    example: { workflowId: "00000000-0000-4000-8000-000000000000", expectedDraftRevision: 1 },
    result: "{deletedWorkflowId}",
  }),
  operation({
    name: "archive_workflow",
    gate: "direct",
    summary: "Archive a custom workflow. Refused while a session is bound to it or a task kind defaults to it.",
    input: LibraryWorkflowLifecycleInputSchema,
    example: { workflowId: "00000000-0000-4000-8000-000000000000", expectedDraftRevision: 4 },
    result: "{workflow: {id, name, archived, draftRevision, ...}, draftRevision}",
  }),
  operation({
    name: "restore_workflow",
    gate: "direct",
    summary: "Restore an archived custom workflow.",
    input: LibraryWorkflowLifecycleInputSchema,
    example: { workflowId: "00000000-0000-4000-8000-000000000000", expectedDraftRevision: 5 },
    result: "{workflow: {id, name, archived, draftRevision, ...}, draftRevision}",
  }),
  operation({
    name: "create_persona",
    gate: "direct",
    summary: "Create a Persona from guidance text. Repository access needs the operator's preview flag.",
    input: LibraryCreatePersonaInputSchema,
    example: { name: "Migration reviewer", description: "Checks schema migrations.", guidanceMarkdown: "# Review\nCheck every migration runs on an existing database.\n" },
    result: PERSONA_WRITE_RESULT,
  }),
  operation({
    name: "update_persona",
    gate: "direct_or_carded",
    summary: "Edit a custom Persona. While a resident or open task uses it, raises an Inbox card instead.",
    input: LibraryUpdatePersonaInputSchema,
    example: { personaId: "00000000-0000-4000-8000-000000000000", expectedRevision: 2, guidanceMarkdown: "# Review\nAlso check rollbacks.\n" },
    result: `${PERSONA_WRITE_RESULT}, or ${PENDING_RESULT} while it is in use`,
  }),
  operation({
    name: "archive_persona",
    gate: "direct_or_carded",
    summary: "Archive a custom Persona. While a resident or open task uses it, raises an Inbox card instead.",
    input: LibraryArchivePersonaInputSchema,
    example: { personaId: "00000000-0000-4000-8000-000000000000", expectedRevision: 2 },
    result: `${PERSONA_WRITE_RESULT}, or ${PENDING_RESULT} while it is in use`,
  }),
  operation({
    name: "set_persona_repository_access",
    gate: "direct_or_carded",
    summary: "Set a custom Persona's repository access to none or read. While it is in use, raises an Inbox card instead.",
    input: LibrarySetPersonaRepositoryAccessInputSchema,
    example: { personaId: "00000000-0000-4000-8000-000000000000", expectedAccessRevision: 1, repositoryAccess: "read" },
    result: `${PERSONA_WRITE_RESULT}, or ${PENDING_RESULT} while it is in use`,
  }),
  operation({
    name: "create_session_action",
    gate: "direct",
    summary: "Create a custom Session Action: an instruction a workflow stage sends its session.",
    input: LibraryCreateSessionActionInputSchema,
    example: { name: "Update the changelog", promptMarkdown: "Add a changelog entry for this change.", completion: { kind: "session_turn" } },
    result: SESSION_ACTION_WRITE_RESULT,
  }),
  operation({
    name: "update_session_action",
    gate: "direct_or_carded",
    summary: "Edit a custom Session Action. An edit to Grill raises an Inbox card instead; other built-ins are refused.",
    input: LibraryUpdateSessionActionInputSchema,
    example: { sessionActionId: "00000000-0000-4000-8000-000000000000", expectedRevision: 1, promptMarkdown: "Add a changelog entry and link the pull request." },
    result: `${SESSION_ACTION_WRITE_RESULT}, or ${PENDING_RESULT} for Grill`,
  }),
  operation({
    name: "archive_session_action",
    gate: "direct",
    summary: "Archive a custom Session Action.",
    input: LibraryArchiveSessionActionInputSchema,
    example: { sessionActionId: "00000000-0000-4000-8000-000000000000", expectedRevision: 2 },
    result: SESSION_ACTION_WRITE_RESULT,
  }),
  // Phase 4: writes that reach live consumers wait for a person's answer on an Inbox card.
  operation({
    name: "request_publish",
    gate: "carded",
    summary: "Ask the operator to publish a workflow's draft as its next version, optionally moving your own binding to it.",
    input: LibraryRequestPublishInputSchema,
    example: { workflowId: "00000000-0000-4000-8000-000000000000", expectedDraftRevision: 4, rebindMyBinding: true },
    result: `${PENDING_RESULT}, or {status: "already_published", version} when this exact snapshot is already a version`,
  }),
  operation({
    name: "request_round_limit",
    gate: "carded",
    summary: "Ask the operator to change a built-in workflow's repair round limits. Null puts a value back on what ships.",
    input: LibraryRequestRoundLimitInputSchema,
    example: { workflowId: "builtin-workflow:no-mistakes-review", maxRepairRounds: 3 },
    result: PENDING_RESULT,
  }),
  operation({
    name: "reset_session_action",
    gate: "carded",
    summary: "Ask the operator to put Grill back on its shipped instruction.",
    input: LibraryResetSessionActionInputSchema,
    example: { sessionActionId: "builtin:grill", expectedRevision: 3 },
    result: PENDING_RESULT,
  }),
  operation({
    name: "get_proposal",
    gate: "read",
    summary: "Read where one of your own carded requests stands, and its outcome once the operator answers.",
    input: LibraryGetProposalInputSchema,
    example: { reviewId: "00000000-0000-4000-8000-000000000000" },
    result: "{proposal: {reviewId, kind, targetId, status: pending | applied | declined | stale | superseded | withdrawn, message, revisionAfter?, version?, rebind?, settledBy?, settledAt?}}",
  }),
] as const;

export type WorkflowLibraryOperationName = (typeof WORKFLOW_LIBRARY_OPERATIONS)[number]["name"];
export type WorkflowLibraryInput<N extends WorkflowLibraryOperationName> =
  z.infer<Extract<(typeof WORKFLOW_LIBRARY_OPERATIONS)[number], { name: N }>["input"]>;

/** The registry entry an operation name names, or null. */
export function workflowLibraryOperation(name: string): WorkflowLibraryOperation | null {
  return (WORKFLOW_LIBRARY_OPERATIONS as readonly WorkflowLibraryOperation[]).find((entry) => entry.name === name) ?? null;
}

/** The call tags (`workflow_library:<operation>`) of every operation behind `gate`. */
export function workflowLibraryCallTags(gate: WorkflowLibraryGate): `workflow_library:${string}`[] {
  return (WORKFLOW_LIBRARY_OPERATIONS as readonly WorkflowLibraryOperation[])
    .filter((entry) => entry.gate === gate)
    .map((entry) => `workflow_library:${entry.name}` as const);
}

/**
 * The action each write records (C9), keyed by operation because one route carries them all.
 * Workflow and Persona writes reuse the Library's `workflow.*` and `persona.*` ids
 * (`WORKFLOW_ACTION_ROUTES`), and Session Action writes reuse the `library.action_*` ids its
 * `/api/session-actions` routes already record, so an MCP write and a Library click count as the
 * same action and differ only in surface (`mcp`) and actor (`agent`). Phase 4 appends the carded
 * writes, recorded once when the request is made: `pending` while the card is open.
 */
export const WORKFLOW_LIBRARY_ACTIONS = {
  create_workflow: "workflow.create",
  duplicate_workflow: "workflow.create",
  update_workflow: "workflow.edit",
  delete_workflow: "workflow.delete",
  archive_workflow: "workflow.archive",
  restore_workflow: "workflow.unarchive",
  create_persona: "persona.create",
  update_persona: "persona.edit",
  archive_persona: "persona.archive",
  set_persona_repository_access: "persona.edit",
  create_session_action: "library.action_create",
  update_session_action: "library.action_edit",
  archive_session_action: "library.action_archive",
  request_publish: "workflow.publish",
  request_round_limit: "workflow.round_limit",
  reset_session_action: "library.action_reset",
} as const satisfies Partial<Record<WorkflowLibraryOperationName, WorkflowAction | PrimaryAction>>;
export type WorkflowLibraryWriteOperation = keyof typeof WORKFLOW_LIBRARY_ACTIONS;

/** The session event every library write leaves (C7). */
export const WORKFLOW_LIBRARY_WRITE_EVENT = "workflow_library_write";
/** What became of a write. Phase 3 logs the first two; Phase 4 logs the card outcomes. */
export const WORKFLOW_LIBRARY_WRITE_OUTCOMES = [
  "applied",
  "refused",
  "pending_approval",
  "superseded",
  "withdrawn",
  "declined",
  "stale",
  "refused_actor",
] as const;
export type WorkflowLibraryWriteOutcome = (typeof WORKFLOW_LIBRARY_WRITE_OUTCOMES)[number];
export type WorkflowLibraryTargetKind = "workflow" | "persona" | "session_action";

/** One `workflow_library_write` event's payload. The session it is logged under is not repeated. */
export interface WorkflowLibraryWriteRecord {
  /** Who caused this outcome: `session:<id>` for a session's own call, the answerer for a card. */
  actor: ReviewActor;
  operation: string;
  targetKind: WorkflowLibraryTargetKind;
  /** Null when a create was refused before anything had an id. */
  targetId: string | null;
  /** The draft revision, Persona revision or Action revision before the write, when there was one. */
  revisionBefore: number | null;
  /** The revision the write produced. Null for a refusal, a delete or a pending card. */
  revisionAfter: number | null;
  proposalReviewId?: string;
  outcome: WorkflowLibraryWriteOutcome;
  /** The refusal's error code, for a refused write. */
  code?: WorkflowLibraryErrorCode;
}

/**
 * What `describe` returns: the index, or one operation rendered from the very schema the daemon
 * validates against, so the description cannot drift from what is enforced. Null for an unknown
 * operation name.
 */
export function renderLibraryDescribe(name?: string):
  | { operations: Array<{ name: string; gate: WorkflowLibraryGate; summary: string }>; next: string }
  | { operation: { name: string; gate: WorkflowLibraryGate; summary: string; input: unknown; example: Record<string, unknown>; result: string } }
  | null {
  const operations = WORKFLOW_LIBRARY_OPERATIONS as readonly WorkflowLibraryOperation[];
  if (name === undefined) {
    return {
      operations: operations.map(({ name: entry, gate, summary }) => ({ name: entry, gate, summary })),
      next: "Call describe with input {\"operation\": name} for an operation's input schema before using it.",
    };
  }
  const entry = workflowLibraryOperation(name);
  if (!entry) return null;
  return {
    operation: {
      name: entry.name,
      gate: entry.gate,
      summary: entry.summary,
      input: z.toJSONSchema(entry.input, { io: "input", unrepresentable: "any" }),
      example: entry.example,
      result: entry.result,
    },
  };
}

// --- Draft input (C3) ---------------------------------------------------------------------

/** The names blockers and compact stages are written with. */
export interface WorkflowDraftCatalogs {
  personas: StagePersonaNames;
  sessionActions: StageSessionActionNames;
}

/** Whether Pipeline view can show a graph, and if not, why not. */
export interface PipelineViewState {
  available: boolean;
  blockers: string[];
}

export type WorkflowDraftResolution =
  | { ok: true; graph: WorkflowDraftGraph; pipelineView: PipelineViewState }
  | { ok: false; code: "invalid_input" | "graph_only_draft"; message: string; blockers?: string[] };

export function pipelineViewOf(graph: StageGraph, catalogs: WorkflowDraftCatalogs): PipelineViewState {
  const blockers = stageBlockers(graph, catalogs.personas, catalogs.sessionActions);
  return { available: blockers.length === 0, blockers };
}

/** The id an edge without one gets: the convention the built-in workflows use. */
/** The longest edge id `WorkflowEdgeSchema` accepts. */
const EDGE_ID_MAX = WorkflowEdgeSchema.shape.id.maxLength ?? 200;

/** A short deterministic hex digest (two FNV-1a passes), browser-safe so this module stays shared. */
function shortDigest(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ code, 0x811c9dc5) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

/**
 * The id a route sent without one gets: `${source}~${sourcePort}~${target}~${targetPort}` when that
 * fits the edge id limit, and otherwise its prefix plus a digest of the whole, so two node ids near
 * their own 200-character limit still yield a schema-valid id.
 */
export function libraryEdgeId(edge: { source: string; sourcePort: string; target: string; targetPort: string }): string {
  const readable = `${edge.source}~${edge.sourcePort}~${edge.target}~${edge.targetPort}`;
  if (readable.length <= EDGE_ID_MAX) return readable;
  const digest = shortDigest(readable);
  return `${readable.slice(0, EDGE_ID_MAX - digest.length - 1)}#${digest}`;
}

/** Fills each missing edge id, never reusing an id another edge in the graph already holds. */
function fillEdgeIds<E extends { id?: string; source: string; sourcePort: string; target: string; targetPort: string }>(
  edges: readonly E[],
): Array<E & { id: string }> {
  const taken = new Set(edges.flatMap((edge) => edge.id === undefined ? [] : [edge.id]));
  return edges.map((edge) => {
    if (edge.id !== undefined) return { ...edge, id: edge.id };
    const base = libraryEdgeId(edge);
    let id = base;
    for (let n = 2; taken.has(id); n++) {
      const suffix = `~${n}`;
      id = `${base.slice(0, EDGE_ID_MAX - suffix.length)}${suffix}`;
    }
    taken.add(id);
    return { ...edge, id };
  });
}

type MemberInput = z.infer<typeof LibraryStageMemberSchema>;

/** The identity an input member or action stage would share with an existing node. */
function memberKey(member: MemberInput | { action: string }): string {
  if ("action" in member) return `action:${member.action}`;
  if ("check" in member) return `check:${member.check}`;
  return `persona:${member.persona}`;
}

function existingMemberKey(member: StageMember | { kind: "session_action"; sessionActionId: string }): string {
  if (member.kind === "session_action") return `action:${member.sessionActionId}`;
  if (member.kind === "check") return `check:${member.slot}`;
  return `persona:${member.personaId}`;
}

/**
 * Turn a draft written as a stage list or a graph into the exact graph the builder would hold.
 *
 * - **Stages** are mapped onto `projectStages(current)`: a member keeps the `nodeId` it names,
 *   and one that names none reuses an unclaimed existing node for the same Persona, Command or
 *   Action, so an edit that leaves ids out does not remint every node. `compileStages` then
 *   places every node on the builder's grid and keeps every route id it can.
 * - **A graph** gets each missing edge id from `libraryEdgeId` and each missing position from
 *   `layoutMissingPositions`, which keeps every node's existing position.
 * - **Stages on a graph-only draft** would flatten it, so they are refused with
 *   `graph_only_draft` and the reasons, unless `confirmReplaceGraph` is set.
 * - **Both, or neither** is `invalid_input`.
 *
 * The one path from a stage list to a graph: `validate` and every workflow write call it.
 */
export function resolveWorkflowDraftInput(
  input: WorkflowDraftInput,
  current: WorkflowDraftGraph = NEW_WORKFLOW_DRAFT,
  catalogs: WorkflowDraftCatalogs = { personas: [], sessionActions: [] },
): WorkflowDraftResolution {
  if (input.stages && input.graph) {
    return { ok: false, code: "invalid_input", message: "Send stages or graph, not both." };
  }
  if (input.graph) {
    const edges = fillEdgeIds(input.graph.edges);
    const graph = layoutMissingPositions({ nodes: input.graph.nodes, edges }, current);
    return { ok: true, graph, pipelineView: pipelineViewOf(graph, catalogs) };
  }
  if (!input.stages) {
    return { ok: false, code: "invalid_input", message: "Send stages or graph." };
  }
  const existing = projectStages(current);
  if (!existing && !input.confirmReplaceGraph) {
    return {
      ok: false,
      code: "graph_only_draft",
      message: "This draft can only be shown in Graph view, so a stage list would replace its graph. Send graph instead, or set confirmReplaceGraph to replace it.",
      blockers: stageBlockers(current, catalogs.personas, catalogs.sessionActions),
    };
  }
  const session = existing?.sessionId ?? current.nodes.find((node) => node.kind === "session")?.id ?? "session";
  const end = current.nodes.find((node) => node.kind === "end");
  const endId = existing?.endId ?? end?.id ?? "end";
  const endOutcome = existing?.endOutcome ?? (end?.kind === "end" ? end.outcome : "Complete");

  // Explicit ids first: no two members may claim one, and none may claim Session or End.
  const claimed = new Set<string>();
  const explicit = input.stages.flatMap((stage) => "members" in stage
    ? [...stage.members.map((member) => member.nodeId), stage.joinId]
    : [stage.nodeId]).filter((id): id is string => id !== undefined);
  for (const id of explicit) {
    if (id === session || id === endId) {
      return { ok: false, code: "invalid_input", message: `nodeId ${id} is the draft's ${id === session ? "Session" : "End"} node.` };
    }
    if (claimed.has(id)) return { ok: false, code: "invalid_input", message: `nodeId ${id} appears more than once.` };
    claimed.add(id);
  }
  // Unclaimed existing nodes, by what they run, in pipeline order.
  const pool = new Map<string, string[]>();
  const joins = new Map<string, string>();
  for (const stage of existing?.stages ?? []) {
    const members = stage.kind === "session_action" ? [stage.member] : stage.members;
    for (const member of members) {
      if (member.nodeId === null || claimed.has(member.nodeId)) continue;
      const key = existingMemberKey(member);
      pool.set(key, [...(pool.get(key) ?? []), member.nodeId]);
    }
    if (stage.kind === "evaluation" && stage.joinId) {
      for (const member of stage.members) if (member.nodeId) joins.set(member.nodeId, stage.joinId);
    }
  }
  const take = (key: string): string | null => {
    const ids = pool.get(key);
    const id = ids?.shift() ?? null;
    if (id) claimed.add(id);
    return id;
  };
  const stages: Stage[] = input.stages.map((stage) => {
    if (!("members" in stage)) {
      return {
        kind: "session_action",
        member: { nodeId: stage.nodeId ?? take(memberKey(stage)), kind: "session_action", sessionActionId: stage.action },
      };
    }
    const members: StageMember[] = stage.members.map((member) => {
      const nodeId = member.nodeId ?? take(memberKey(member));
      if ("check" in member) return { nodeId, kind: "check", slot: member.check as WorkflowCheckSlot };
      return {
        nodeId,
        kind: "persona",
        personaId: member.persona,
        ...(member.executionOverride ? { executionOverride: member.executionOverride as WorkflowNodeExecutionOverride } : {}),
        ...(member.recheckAfterRepair !== undefined ? { recheckAfterRepair: member.recheckAfterRepair } : {}),
      };
    });
    let joinId: string | null = stage.joinId ?? null;
    if (joinId === null && members.length > 1) {
      // Keep the join of the existing stage these members came from, once.
      for (const member of members) {
        const join = member.nodeId ? joins.get(member.nodeId) : undefined;
        if (join && !claimed.has(join)) {
          joinId = join;
          claimed.add(join);
          break;
        }
      }
    }
    return { kind: "evaluation", joinId, members };
  });
  const pipeline: StagePipeline = { sessionId: session, endId, endOutcome, stages };
  const graph = compileStages(pipeline, current);
  return { ok: true, graph, pipelineView: pipelineViewOf(graph, catalogs) };
}

// --- Compact projections ------------------------------------------------------------------

/** One evaluation member as a read returns it: the same fields the stage input takes, plus a name. */
export type CompactStageMember =
  | {
      persona: string;
      nodeId: string;
      name: string;
      executionOverride?: WorkflowNodeExecutionOverride;
      recheckAfterRepair?: boolean;
    }
  | { check: WorkflowCheckSlot; nodeId: string; name: string };

/** One stage as a read returns it. Sent back as `stages`, it compiles to the same graph. */
export type CompactStage =
  | { members: CompactStageMember[]; joinId?: string }
  | { action: string; nodeId: string; name: string };

/** The stage list a draft or published graph expresses, or null when only Graph view can show it. */
export function compactStages(graph: StageGraph, catalogs: WorkflowDraftCatalogs): CompactStage[] | null {
  const pipeline = projectStages(graph);
  if (!pipeline) return null;
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const name = (nodeId: string | null) => {
    const node = nodeId ? byId.get(nodeId) : undefined;
    return node ? nodeLabel(graph, node, catalogs.personas, catalogs.sessionActions) : "";
  };
  return pipeline.stages.map((stage): CompactStage => {
    if (stage.kind === "session_action") {
      return { action: stage.member.sessionActionId, nodeId: stage.member.nodeId ?? "", name: name(stage.member.nodeId) };
    }
    return {
      members: stage.members.map((member): CompactStageMember => member.kind === "check"
        ? { check: member.slot, nodeId: member.nodeId ?? "", name: name(member.nodeId) }
        : {
            persona: member.personaId,
            nodeId: member.nodeId ?? "",
            name: name(member.nodeId),
            ...(member.executionOverride ? { executionOverride: member.executionOverride } : {}),
            ...(member.recheckAfterRepair !== undefined ? { recheckAfterRepair: member.recheckAfterRepair } : {}),
          }),
      ...(stage.joinId ? { joinId: stage.joinId } : {}),
    };
  });
}

/** A diagnostic as a read returns it: with its stage and member index when the draft is a pipeline. */
export type LocatedDiagnostic = WorkflowDiagnostic & { stage?: number; member?: number };

/** Errors and warnings in separate lists, each located in the stage list when there is one. */
export function splitDiagnostics(
  diagnostics: readonly WorkflowDiagnostic[],
  graph: StageGraph,
): { valid: boolean; errors: LocatedDiagnostic[]; warnings: LocatedDiagnostic[] } {
  const pipeline = projectStages(graph);
  const located = new Map<string, { stage: number; member?: number }>();
  pipeline?.stages.forEach((stage, index) => {
    if (stage.kind === "session_action") {
      if (stage.member.nodeId) located.set(stage.member.nodeId, { stage: index, member: 0 });
      return;
    }
    stage.members.forEach((member, memberIndex) => {
      if (member.nodeId) located.set(member.nodeId, { stage: index, member: memberIndex });
    });
    if (stage.joinId) located.set(stage.joinId, { stage: index });
  });
  const locate = (diagnostic: WorkflowDiagnostic): LocatedDiagnostic => {
    const at = diagnostic.nodeId ? located.get(diagnostic.nodeId) : undefined;
    return at ? { ...diagnostic, ...at } : { ...diagnostic };
  };
  const errors = diagnostics.filter((item) => item.severity === "error").map(locate);
  const warnings = diagnostics.filter((item) => item.severity === "warning").map(locate);
  return { valid: errors.length === 0, errors, warnings };
}
