// `POST /mcp/workflow-library`: the daemon side of the `workflow_library` MCP tool (C2 in
// `docs/plans/mcp-workflow-authoring/phased-plan.md`). It checks the machine token, then the
// signed caller, then the preview flag, then the operation name and its input, and only then
// dispatches. Reads project from the same store and managers the Library's `/api` routes use, so
// a session and the builder see the same workflow. Writes (Phase 3) go through those same
// managers, which check revisions, publish the events an open builder reloads from and refresh
// workflow summaries; each one also leaves a `workflow_library_write` audit event, committed in
// the same transaction as the write, and records one telemetry action. Phase 4's carded writes
// (publishing, a built-in's round limits, an in-use Persona, Grill) raise an Inbox card through
// `authoring-proposals.ts` instead, and a person's answer applies them. The existing Copilot gate
// middleware has already refused anything a wake turn may not call before this route runs.
import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import { COPILOT_WAKE_CANNOT_ACT } from "@shared/copilot-show.ts";
import { LOCAL_INSPECTOR_FLAG_ID, WORKFLOW_MCP_AUTHORING_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { SCOUT_SUBMISSION_CREDENTIAL_HEADER } from "@shared/harness-runtime.mjs";
import { MISSION_MCP_TOOL_HEADER, missionMcpCallTag } from "@shared/mission-mcp-calls.ts";
import {
  CreateWorkflowSchema,
  NEW_WORKFLOW_DRAFT,
  UpdateBuiltinWorkflowRoundLimitSchema,
  UpdateWorkflowSchema,
} from "@shared/protocol.ts";
import { TASK_KIND_INFO, kindsDefaultingToWorkflow, type HarnessLaunchedTaskKind } from "@shared/task.ts";
import {
  WORKFLOW_BODY_MAX_BYTES,
  WORKFLOW_CHECK_SLOTS,
  WORKFLOW_COMMAND_INTERPRETERS,
  personaSnapshotIsOutdated,
  sessionActionIsStage,
  sessionActionSnapshotIsOutdated,
  workflowCommandName,
  workflowDuplicateInput,
  workflowEngineOf,
} from "@shared/workflow.ts";
import type {
  Persona,
  PublishedWorkflowGraph,
  SessionAction,
  WorkflowCompletionPolicy,
  WorkflowDefinition,
  WorkflowDiagnostic,
  WorkflowDraftGraph,
  WorkflowEngine,
} from "@shared/workflow.ts";
import {
  staleSnapshotsOf,
  workflowCommandReadiness,
  workflowGraphWarnings,
  type WorkflowWarningInputs,
} from "@shared/workflow-graph.ts";
import { workflowDisplayName } from "@shared/workflow-v2/label.ts";
import { isWorkflowV2Id } from "@shared/workflow-v2/lists.ts";
import { WORKFLOW_MCP_RESULT_MAX_BYTES } from "@shared/workflow-mcp.ts";
import { WORKFLOW_AUTHORING_QUOTE_LIMITS, fitsOnCard, lineDiff } from "@shared/workflow-authoring-cards.ts";
import { summarizeWorkflowChange, type WorkflowChangeSide } from "@shared/workflow-change-summary.ts";
import {
  WORKFLOW_LIBRARY_ACTIONS,
  WORKFLOW_LIBRARY_ROUTE,
  WorkflowLibraryToolInputSchema,
  compactStages,
  pipelineViewOf,
  v1OnlySetting,
  renderLibraryDescribe,
  resolveWorkflowDraftInput,
  splitDiagnostics,
  workflowLibraryFailure,
  workflowLibraryIssues,
  workflowLibraryOperation,
  workflowLibraryResultTooLarge,
  type WorkflowDraftCatalogs,
  type WorkflowLibraryFailure,
  type WorkflowLibraryInput,
  type WorkflowLibraryOperationName,
  type WorkflowLibraryTargetKind,
  type WorkflowLibraryWriteOperation,
} from "@shared/workflow-library-mcp.ts";
import { missionMcpCredential, systemResidentCredential } from "../copilot/caller.ts";
import { inTransaction } from "../db.ts";
import { COPILOT_TOOL_NOT_ALLOWED, copilotWakeTurn } from "../copilot/tool-gate.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import { recordWorkflowLibraryAction } from "../telemetry/workflow-actions.ts";
import { trialWrite, type AuthoringProposals, type AuthoringRequest, type PersonaEditOperation } from "./authoring-proposals.ts";
import { repositoryAccessRule } from "./authoring-rules.ts";
import { getWorkflowPolicy, offeredWorkflows } from "./config.ts";
import { LibraryAuditWriteError, logLibraryWrite } from "./library-audit.ts";
import { workflowErrorCode, workflowLog } from "./log.ts";
import type { WorkflowManager } from "./manager.ts";
import { callerFor } from "./mcp.ts";
import type { PersonaManager, PersonaUses } from "./personas.ts";
import { sessionActionCapabilities } from "./session-action-adapters.ts";
import { holdingEffects } from "./post-commit.ts";
import type { SessionActionManager } from "./session-actions.ts";
import type { WorkflowStore } from "./store.ts";

export interface WorkflowLibraryMcpDeps {
  registry: Registry;
  workflows: () => WorkflowManager | null;
  personas: () => PersonaManager | null;
  sessionActions: () => SessionActionManager | null;
  /** Phase 4's card store. Null where the daemon runs without reviews, which refuses carded writes. */
  proposals?: () => AuthoringProposals | null;
  /** The largest serialized tool result to return. Tests lower it; the daemon uses the stdio budget. */
  resultMaxBytes?: number;
}

type Reply = { status: 200 | 400 | 403 | 404 | 409 | 503; body: { ok: true } & Record<string, unknown> | WorkflowLibraryFailure };

const ok = (body: Record<string, unknown>): Reply => ({ status: 200, body: { ok: true, ...body } });
const refuse = (status: Exclude<Reply["status"], 200>, failure: WorkflowLibraryFailure): Reply => ({ status, body: failure });
const notFound = (what: string, id: string): Reply =>
  refuse(404, workflowLibraryFailure("not_found", `No ${what} has the id ${id}.`));
const unavailable = (what: string): Reply =>
  refuse(503, workflowLibraryFailure("unavailable", `The ${what} is not available in this daemon.`));

/** List order: by normalized name, then id, so paging is stable across calls. */
interface Listed { normalizedName: string; id: string; name: string; description: string }

/**
 * One page of `items`, filtered by `query` and sorted by name. The cursor is the last item's
 * sort key, so an item added or removed between calls never repeats or skips the rest.
 */
function page<T extends Listed>(
  items: readonly T[],
  input: { query?: string; cursor?: string; limit?: number },
): { items: T[]; nextCursor: string | null } | null {
  let after: [string, string] | null = null;
  if (input.cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")) as unknown;
      if (!Array.isArray(decoded) || decoded.length !== 2 || !decoded.every((part) => typeof part === "string")) return null;
      after = decoded as [string, string];
    } catch {
      return null;
    }
  }
  const query = input.query?.toLocaleLowerCase();
  const compare = (a: readonly [string, string], b: readonly [string, string]) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
  const sorted = items
    .filter((item) => !query || item.name.toLocaleLowerCase().includes(query)
      || item.description.toLocaleLowerCase().includes(query))
    .sort((a, b) => compare([a.normalizedName, a.id], [b.normalizedName, b.id]))
    .filter((item) => !after || compare([item.normalizedName, item.id], after) > 0);
  const limit = input.limit ?? 50;
  const pageItems = sorted.slice(0, limit);
  const last = pageItems.at(-1);
  const nextCursor = sorted.length > limit && last
    ? Buffer.from(JSON.stringify([last.normalizedName, last.id]), "utf8").toString("base64url")
    : null;
  return { items: pageItems, nextCursor };
}

const invalidCursor = (): Reply => refuse(400, workflowLibraryFailure("invalid_input", "The cursor is not one this daemon issued.", {
  issues: [{ path: "input.cursor", message: "Pass nextCursor from the previous page, unchanged." }],
}));

function catalogs(store: WorkflowStore): WorkflowDraftCatalogs & { personas: Persona[]; sessionActions: SessionAction[] } {
  return { personas: store.personaCatalog(), sessionActions: store.sessionActionCatalog() };
}

/** The check slots this build offers. Local Inspector is hidden while its flag is off. */
export function offeredSlots(): NonNullable<WorkflowWarningInputs["offeredSlots"]> {
  const inspectorOffered = featureEnabled(LOCAL_INSPECTOR_FLAG_ID);
  return WORKFLOW_CHECK_SLOTS.filter((slot) => slot !== "inspector" || inspectorOffered);
}

/**
 * All three warning inputs (C5), for a workflow when there is one. The stale snapshots come from
 * the workflow's current published version, so a candidate with no workflow has none.
 */
function warningInputs(
  store: WorkflowStore,
  workflow: WorkflowDefinition | null,
  names: { personas: readonly Persona[]; sessionActions: readonly SessionAction[] },
): WorkflowWarningInputs {
  const current = workflow?.currentVersionId ? store.getWorkflowVersionById(workflow.currentVersionId) : null;
  return {
    commands: workflowCommandReadiness(store.workflowCommandCatalog()),
    offeredSlots: offeredSlots(),
    staleSnapshots: staleSnapshotsOf(current, names.personas, names.sessionActions),
  };
}

/**
 * The store's own diagnostics, which drive publish and stay free of warnings, followed by the
 * warnings the builder shows for the same draft.
 */
function withWarnings(
  diagnostics: readonly WorkflowDiagnostic[],
  graph: Pick<WorkflowDraftGraph, "nodes">,
  inputs: WorkflowWarningInputs,
): WorkflowDiagnostic[] {
  return [...diagnostics, ...workflowGraphWarnings(graph, inputs)];
}

/** V1's settings, for a read. A V2 workflow has none of them, so none are shown or taken back. */
function policyFields(
  workflow: Pick<WorkflowDefinition, "engine">,
  policies: Pick<WorkflowDefinition, "completionPolicy" | "resumptionPolicy" | "evidenceReadinessPolicy">,
) {
  if (workflowEngineOf(workflow) === "v2") return {};
  const { completionPolicy, resumptionPolicy, evidenceReadinessPolicy } = policies;
  return { completionPolicy, resumptionPolicy, evidenceReadinessPolicy };
}

/** A setting V2 doesn't have, or an engine the workflow can't change to, as a refusal. */
function engineRefusal(
  engine: WorkflowEngine,
  input: Record<string, unknown> & { engine?: WorkflowEngine },
  path = "input",
): Reply | null {
  const refused = (field: string, message: string): Reply =>
    refuse(400, workflowLibraryFailure("invalid_input", message, { issues: [{ path: `${path}.${field}`, message }] }));
  if (input.engine !== undefined && input.engine !== engine) {
    return refused("engine", `This is a ${engine.toUpperCase()} workflow for good. Make a new one with create_workflow and engine "${input.engine}".`);
  }
  const setting = engine === "v2" ? v1OnlySetting(input) : null;
  return setting && refused(setting.field, setting.message);
}

/** V2's bindings. V1's are in its store, and these only in what the engine reports to the registry. */
function v2Bindings(registry: Registry) {
  return registry.snapshot().workflowBindingSummaries.filter((binding) => isWorkflowV2Id(binding.id) && binding.state !== "archived");
}

/** The version each active binding of a workflow holds. */
function boundVersions(
  registry: Registry,
  library: WorkflowStore,
  workflow: WorkflowDefinition,
  versions: ReadonlyMap<string, number>,
): number[] {
  const bindings: ReadonlyArray<{ workflowVersionId: string }> = workflowEngineOf(workflow) === "v2"
    ? v2Bindings(registry)
    : library.listBindings(false);
  return bindings.flatMap((binding) => versions.get(binding.workflowVersionId) ?? []);
}

/** The settings a workflow's draft carries beside its graph, for a read. */
function workflowFields(workflow: WorkflowDefinition, publishedVersion: number | null) {
  return {
    id: workflow.id,
    name: workflow.name,
    engine: workflowEngineOf(workflow),
    description: workflow.description,
    builtin: workflow.builtin,
    archived: workflow.archivedAt !== null,
    archivedAt: workflow.archivedAt,
    draftRevision: workflow.draftRevision,
    currentVersionId: workflow.currentVersionId,
    publishedVersion,
    ...policyFields(workflow, workflow),
    bindingDefaults: workflow.bindingDefaults,
    ...(workflow.shippedMaxRepairRounds !== undefined ? { shippedMaxRepairRounds: workflow.shippedMaxRepairRounds } : {}),
    ...(workflow.shippedJudgeRepairPolicy !== undefined ? { shippedJudgeRepairPolicy: workflow.shippedJudgeRepairPolicy } : {}),
    createdAt: workflow.createdAt,
    updatedAt: workflow.updatedAt,
  };
}

type ReadOperationName = Exclude<WorkflowLibraryOperationName, WorkflowLibraryWriteOperation>;
type Handlers = { [N in ReadOperationName]: (input: WorkflowLibraryInput<N>, caller: string) => Reply };

function handlers(deps: WorkflowLibraryMcpDeps): Handlers {
  const store = (): WorkflowStore | null => deps.workflows()?.store ?? null;
  return {
    describe: (input) => {
      const rendered = renderLibraryDescribe(input.operation);
      return rendered ? ok(rendered) : refuse(400, workflowLibraryFailure("invalid_input", `There is no operation named ${input.operation}.`, {
        issues: [{ path: "input.operation", message: "Call describe with no input to list operations." }],
      }));
    },

    list_workflows: (input) => {
      const library = store();
      if (!library) return unavailable("workflow library");
      const listed = page(offeredWorkflows(library.listWorkflows(input.includeArchived ?? false)), input);
      if (!listed) return invalidCursor();
      return ok({
        workflows: listed.items.map((workflow) => {
          const summary = library.summary(workflow);
          return {
            id: workflow.id,
            name: workflow.name,
            engine: workflowEngineOf(workflow),
            description: workflow.description,
            builtin: workflow.builtin,
            archived: workflow.archivedAt !== null,
            draftRevision: workflow.draftRevision,
            publishedVersion: summary.publishedVersion,
            errorCount: summary.errorCount,
            warningCount: summary.warningCount,
            nodeCount: summary.nodeCount,
          };
        }),
        nextCursor: listed.nextCursor,
      });
    },

    get_workflow: (input) => {
      const library = store();
      if (!library) return unavailable("workflow library");
      const workflow = library.getWorkflow(input.workflowId);
      if (!workflow) return notFound("workflow", input.workflowId);
      const names = catalogs(library);
      const versions = library.listWorkflowVersionMetadata(workflow.id);
      const versionNumbers = new Map(versions.map((version) => [version.id, version.version]));
      const bindings = boundVersions(deps.registry, library, workflow, versionNumbers);
      const perVersion = new Map<number, number>();
      for (const version of bindings) {
        perVersion.set(version, (perVersion.get(version) ?? 0) + 1);
      }
      const published = workflow.currentVersionId ? versionNumbers.get(workflow.currentVersionId) ?? null : null;
      const validation = library.validateDraft(workflow, names);
      return ok({
        workflow: workflowFields(workflow, published),
        draft: {
          stages: compactStages(workflow.draft, names),
          pipelineView: pipelineViewOf(workflow.draft, names),
          nodeCount: workflow.draft.nodes.length,
          edgeCount: workflow.draft.edges.length,
          ...(input.detail === "full" ? { graph: workflow.draft } : {}),
        },
        validation: splitDiagnostics(
          withWarnings(validation.diagnostics, workflow.draft, warningInputs(library, workflow, names)),
          workflow.draft,
        ),
        usage: {
          kindDefaults: kindsDefaultingToWorkflow(workflow.id, getWorkflowPolicy().kindWorkflowDefaults),
          activeBindings: bindings.length,
          bindingsByVersion: [...perVersion].sort((a, b) => b[0] - a[0]).map(([version, count]) => ({ version, bindings: count })),
        },
        versions: versions.slice(0, 10).map((version) => ({
          id: version.id,
          version: version.version,
          sourceDraftRevision: version.sourceDraftRevision,
          publishedAt: version.publishedAt,
          current: version.id === workflow.currentVersionId,
          ...(version.publishedBy ? { publishedBy: version.publishedBy } : {}),
        })),
        versionCount: versions.length,
      });
    },

    get_version: (input) => {
      const library = store();
      if (!library) return unavailable("workflow library");
      const workflow = library.getWorkflow(input.workflowId);
      if (!workflow) return notFound("workflow", input.workflowId);
      const version = library.getWorkflowVersion(workflow.id, input.version);
      if (!version) {
        return refuse(404, workflowLibraryFailure("not_found", `${workflow.name} has no version ${input.version}.`));
      }
      const names = catalogs(library);
      // The version before this one, which the change summary compares against.
      const earlier = library.listWorkflowVersionMetadata(workflow.id)
        .filter((entry) => entry.version < version.version)
        .sort((a, b) => b.version - a.version)[0];
      const previous = earlier ? library.getWorkflowVersion(workflow.id, earlier.version) : null;
      const change = summarizeWorkflowChange(previous, version, names);
      return ok({
        version: {
          id: version.id,
          workflowId: version.workflowId,
          version: version.version,
          engine: workflowEngineOf(workflow),
          current: version.id === workflow.currentVersionId,
          sourceDraftRevision: version.sourceDraftRevision,
          publishedAt: version.publishedAt,
          ...(version.publishedBy ? { publishedBy: version.publishedBy } : {}),
          ...policyFields(workflow, version),
          bindingDefaults: version.bindingDefaults,
        },
        changeSummary: {
          comparedWith: previous?.version ?? null,
          lines: change.lines,
          truncated: change.truncated,
        },
        stages: compactStages(version.graph, names),
        pipelineView: pipelineViewOf(version.graph, names),
        snapshots: {
          personas: version.graph.nodes.flatMap((node) => node.kind === "persona" ? [{
            nodeId: node.id,
            sourcePersonaId: node.persona.sourcePersonaId,
            sourceRevision: node.persona.sourceRevision,
            name: node.persona.name,
            repositoryAccess: node.persona.repositoryAccess ?? "none",
            outdated: personaSnapshotIsOutdated(node.persona, library.getPersona(node.persona.sourcePersonaId)),
          }] : []),
          sessionActions: version.graph.nodes.flatMap((node) => node.kind === "session_action" ? [{
            nodeId: node.id,
            sourceSessionActionId: node.action.sourceSessionActionId,
            sourceRevision: node.action.sourceRevision,
            name: node.action.name,
            outdated: sessionActionSnapshotIsOutdated(node.action, library.getSessionAction(node.action.sourceSessionActionId)),
          }] : []),
        },
        ...(input.detail === "full" ? { graph: version.graph } : {}),
      });
    },

    validate: (input) => {
      const library = store();
      if (!library) return unavailable("workflow library");
      const names = catalogs(library);
      let workflow: WorkflowDefinition | null = null;
      if (input.workflowId !== undefined) {
        workflow = library.getWorkflow(input.workflowId);
        if (!workflow) return notFound("workflow", input.workflowId);
        if (input.expectedDraftRevision !== undefined && workflow.draftRevision !== input.expectedDraftRevision) {
          return refuse(409, workflowLibraryFailure("revision_conflict", `The draft is at revision ${workflow.draftRevision}, not ${input.expectedDraftRevision}.`, {
            current: { draftRevision: workflow.draftRevision },
            hint: "Read the workflow again with get_workflow.",
          }));
        }
      }
      if (!input.candidate) {
        // The store's own validation, as the Library's validate route and Publish run it.
        const stored = workflow!;
        const result = library.validateDraft(stored, names);
        return ok({
          workflowId: stored.id,
          draftRevision: stored.draftRevision,
          ...splitDiagnostics(
            withWarnings(result.diagnostics, stored.draft, warningInputs(library, stored, names)),
            stored.draft,
          ),
          pipelineView: pipelineViewOf(stored.draft, names),
          stages: compactStages(stored.draft, names),
        });
      }
      const { completionPolicy, engine: asked, ...draftInput } = input.candidate;
      const engine = workflow ? workflowEngineOf(workflow) : asked ?? "v1";
      const refused = engineRefusal(engine, input.candidate, "input.candidate");
      if (refused) return refused;
      const resolved = resolveWorkflowDraftInput(draftInput, workflow?.draft ?? NEW_WORKFLOW_DRAFT, names);
      if (!resolved.ok) {
        return refuse(resolved.code === "graph_only_draft" ? 409 : 400, workflowLibraryFailure(resolved.code, resolved.message,
          resolved.blockers ? { blockers: resolved.blockers } : {}));
      }
      const policy: WorkflowCompletionPolicy = completionPolicy ?? workflow?.completionPolicy ?? { kind: "none" };
      const result = library.validateDraft({ draft: resolved.graph, completionPolicy: policy, engine }, names);
      return ok({
        ...(workflow ? { workflowId: workflow.id, draftRevision: workflow.draftRevision } : {}),
        ...splitDiagnostics(
          withWarnings(result.diagnostics, resolved.graph, warningInputs(library, workflow, names)),
          resolved.graph,
        ),
        pipelineView: resolved.pipelineView,
        stages: compactStages(resolved.graph, names),
      });
    },

    list_personas: (input) => {
      const personas = deps.personas();
      if (!personas) return unavailable("Persona library");
      const listed = page(personas.list(input.includeArchived ?? false), input);
      if (!listed) return invalidCursor();
      return ok({
        personas: listed.items.map((persona) => {
          const uses = personas.uses(persona.id);
          return { ...personaFields(persona), inUse: { residents: uses.residents.length, tasks: uses.tasks.length } };
        }),
        nextCursor: listed.nextCursor,
      });
    },

    get_persona: (input) => {
      const personas = deps.personas();
      if (!personas) return unavailable("Persona library");
      const persona = personas.get(input.personaId);
      if (!persona) return notFound("Persona", input.personaId);
      const uses = personas.uses(persona.id);
      return ok({
        persona: {
          ...personaFields(persona),
          inUse: { residents: uses.residents.length, tasks: uses.tasks.length },
          effective: {
            runner: persona.execution.runner.id,
            model: persona.execution.model.id,
            effort: persona.execution.effort?.level ?? null,
          },
          guidanceBytes: Buffer.byteLength(persona.guidanceMarkdown),
          ...(input.includeGuidance ? { guidanceMarkdown: persona.guidanceMarkdown } : {}),
        },
        uses,
      });
    },

    list_session_actions: (input) => {
      const actions = deps.sessionActions();
      if (!actions) return unavailable("Session Action library");
      const listed = page(actions.list(input.includeArchived ?? false), input);
      if (!listed) return invalidCursor();
      const available = availableCompletions();
      return ok({ sessionActions: listed.items.map((action) => actionFields(action, available)), nextCursor: listed.nextCursor });
    },

    get_session_action: (input) => {
      const actions = deps.sessionActions();
      if (!actions) return unavailable("Session Action library");
      const action = actions.get(input.sessionActionId);
      if (!action) return notFound("Session Action", input.sessionActionId);
      return ok({
        sessionAction: {
          ...actionFields(action, availableCompletions()),
          customized: action.customized === true,
          instructionBytes: Buffer.byteLength(action.promptMarkdown),
          ...(input.includeInstruction ? { promptMarkdown: action.promptMarkdown } : {}),
        },
      });
    },

    get_proposal: (input, caller) => {
      const proposals = deps.proposals?.() ?? null;
      if (!proposals) return unavailable("workflow authoring card store");
      // Only the caller's own: another session's request reads as not found, not as refused.
      const proposal = proposals.get(input.reviewId, caller);
      if (!proposal) return notFound("request of yours", input.reviewId);
      return ok({ proposal });
    },

    list_commands: () => {
      const library = store();
      if (!library) return unavailable("Command catalog");
      const offered = new Set(offeredSlots());
      return ok({
        commands: library.workflowCommandCatalog().map((view) => ({
          slot: view.slot,
          name: workflowCommandName(view.slot),
          interpreter: WORKFLOW_COMMAND_INTERPRETERS[view.slot],
          // A check node naming a slot this build hides never runs it.
          offered: offered.has(view.slot),
          defaultCommand: view.defaultCommand,
          overrideRepoRoots: view.overrides.map((override) => override.repoRoot),
          maxRuns: view.maxRuns,
          timeoutMs: view.timeoutMs,
          onUnavailable: view.onUnavailable,
          onBudgetExhausted: view.onBudgetExhausted,
          revision: view.revision,
        })),
      });
    },
  };
}

// --- Direct writes (Phase 3) ------------------------------------------------------------------

/** What a write's audit event names, beside its operation, outcome and actor (C7). */
interface WriteTarget {
  targetKind: WorkflowLibraryTargetKind;
  targetId: string | null;
  revisionBefore: number | null;
  revisionAfter: number | null;
}
/** A card a carded write asks `runWrite` to raise once its checks' transaction has committed. */
type CardRequest = Omit<AuthoringRequest, "caller">;
/**
 * A write's reply, with what its audit event names. `audit: null` is a reply that wrote nothing
 * and was refused nothing (`already_published`), so it leaves no audit event or action. `card` asks
 * for an Inbox card in place of the write.
 */
type WriteReply = Reply & { audit: WriteTarget | null; card?: CardRequest };
type WriteHandlers = { [N in WorkflowLibraryWriteOperation]: (input: WorkflowLibraryInput<N>, caller: string) => WriteReply };

/** A manager's or store's refusal: every catalog shares this shape and most of its reasons. */
interface ManagerRefusal {
  reason: string;
  current: unknown;
  kinds?: readonly HarnessLaunchedTaskKind[];
}

const NOUN: Record<WorkflowLibraryTargetKind, string> = {
  workflow: "workflow",
  persona: "Persona",
  session_action: "Session Action",
};
const READ_AGAIN: Record<WorkflowLibraryTargetKind, string> = {
  workflow: "Read it again with get_workflow and retry against its draftRevision.",
  persona: "Read it again with get_persona and retry against its revision.",
  session_action: "Read it again with get_session_action and retry against its revision.",
};
const BUILTIN: Record<WorkflowLibraryTargetKind, { message: string; hint: string }> = {
  workflow: {
    message: "This workflow ships with Mission Control and cannot be edited, archived, restored or deleted.",
    hint: "Copy it with duplicate_workflow, then edit the copy.",
  },
  persona: {
    message: "This Persona ships with Mission Control and cannot be changed.",
    hint: "Create your own with create_persona.",
  },
  session_action: {
    message: "This Session Action ships with Mission Control and cannot be changed through this tool.",
    hint: "Create your own with create_session_action. Only Grill, the one editable built-in, takes an edit here, and that edit waits for the operator's approval.",
  },
};

/** The live state a revision or name conflict reports, so the caller can retry without a read. */
function conflictState(kind: WorkflowLibraryTargetKind, current: unknown): Record<string, unknown> | undefined {
  if (!current || typeof current !== "object") return undefined;
  if (kind === "workflow") {
    const workflow = current as WorkflowDefinition;
    return { id: workflow.id, name: workflow.name, engine: workflowEngineOf(workflow), draftRevision: workflow.draftRevision, archived: workflow.archivedAt !== null };
  }
  if (kind === "persona") {
    const persona = current as Persona;
    return {
      id: persona.id, name: persona.name, revision: persona.revision,
      repositoryAccess: persona.repositoryAccess ?? "none", repositoryAccessRevision: persona.repositoryAccessRevision ?? null,
      archived: persona.archivedAt !== null,
    };
  }
  const action = current as SessionAction;
  return { id: action.id, name: action.name, revision: action.revision, archived: action.archivedAt !== null };
}

/**
 * A manager or store refusal as the tool's error (C2). The reasons keep their names; only the
 * sentence and the status are this route's, and `current` carries what a retry needs.
 */
function managerRefusal(kind: WorkflowLibraryTargetKind, id: string | null, result: ManagerRefusal): Reply {
  const noun = NOUN[kind];
  const state = conflictState(kind, result.current);
  switch (result.reason) {
    case "not_found":
      return notFound(noun, id ?? "");
    case "revision_conflict":
      return refuse(409, workflowLibraryFailure("revision_conflict", `The ${noun} changed since you read it.`, {
        ...(state ? { current: state } : {}),
        hint: READ_AGAIN[kind],
      }));
    case "name_conflict":
      return refuse(409, workflowLibraryFailure("name_conflict", `A ${noun} with this name already exists${state ? `: ${String(state.id)}` : ""}.`, {
        ...(state ? { current: state } : {}),
        hint: "Choose another name. A create retried after it succeeded lands here, naming the one it made.",
      }));
    case "builtin":
      return refuse(409, workflowLibraryFailure("builtin", BUILTIN[kind].message, { hint: BUILTIN[kind].hint }));
    case "archived":
      return refuse(409, workflowLibraryFailure("archived", `This ${noun} is archived.`,
        kind === "workflow" ? { hint: "Restore it with restore_workflow first." } : {}));
    case "not_archived":
      return refuse(409, workflowLibraryFailure("not_archived", `This ${noun} is not archived.`));
    case "active_binding":
      return refuse(409, workflowLibraryFailure("active_binding", "A session is bound to a version of this workflow.", {
        hint: "It can be archived once no session is bound to it.",
      }));
    case "published":
      return refuse(409, workflowLibraryFailure("published", "This workflow has published versions, so it cannot be deleted.", {
        hint: "Archive it with archive_workflow instead.",
      }));
    case "kind_default": {
      const kinds = [...(result.kinds ?? [])];
      return refuse(409, workflowLibraryFailure("kind_default",
        `This workflow is the dispatch default for ${kinds.map((value) => TASK_KIND_INFO[value].label).join(", ")}.`, {
          current: { kinds },
          hint: "Only the operator can choose another dispatch default, in Settings > Workflows.",
        }));
    }
    case "flag_disabled":
      return refuse(403, workflowLibraryFailure("flag_disabled", "Persona repository access is turned off.", {
        hint: "Only the operator can turn on the Persona repository access preview, in Settings > Feature flags.",
      }));
    case "engine_off":
      return refuse(403, workflowLibraryFailure("flag_disabled", "Workflows V2 is turned off.", {
        hint: "Only the operator can turn on the Workflows V2 preview, in Settings > Feature flags.",
      }));
    case "unsupported_effort":
      return refuse(400, workflowLibraryFailure("unsupported_effort", "This provider and model do not offer that reasoning effort.", {
        hint: "Choose another effort, or leave it out to inherit the default.",
      }));
    default:
      // A reason this tool's operations never produce, such as `not_builtin` or `not_imported`.
      return refuse(409, workflowLibraryFailure("invalid_input", `The ${noun} refused this write (${result.reason}).`));
  }
}

/** Parse a manager's input with the very schema its `/api` route uses, as `invalid_input` on failure. */
function managerInput<S extends z.ZodType>(schema: S, value: unknown, what: string): { ok: true; data: z.output<S> } | { ok: false; reply: Reply } {
  const parsed = schema.safeParse(value);
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, reply: refuse(400, workflowLibraryFailure("invalid_input", `The ${what} is not one the Library accepts.`, {
    issues: workflowLibraryIssues(parsed.error.issues),
  })) };
}

/** Drop fields left out, so a patch names only what it changes. */
function defined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}

/** The draft-input resolver's refusal (C3). */
function draftRefusal(resolved: Extract<ReturnType<typeof resolveWorkflowDraftInput>, { ok: false }>): Reply {
  return refuse(resolved.code === "graph_only_draft" ? 409 : 400, workflowLibraryFailure(resolved.code, resolved.message,
    resolved.blockers ? { blockers: resolved.blockers } : {}));
}

const inUse = (uses: PersonaUses) => uses.residents.length > 0 || uses.tasks.length > 0;

/** The fields a patch names, beside its target and revision token, for a card. */
function changedFields(patch: Record<string, unknown>, fixed: readonly string[]): string[] {
  return Object.keys(patch).filter((key) => !fixed.includes(key) && patch[key] !== undefined);
}

/** The long texts a card shows as a diff of their own rather than as an old → new value. */
const DIFFED_FIELDS = new Set(["guidanceMarkdown", "promptMarkdown"]);

/**
 * Each changed field as `field: old → new`, for a card to quote: the operator approves values, not
 * field names. Values are one line and never clipped, so a value too long to show whole fails
 * `fitsOnCard` and the request is refused; the card quotes the lines in a fence, since a name or
 * description is session-written.
 */
function fieldChanges(fields: readonly string[], before: object, after: object): string[] {
  const shown = (value: unknown): string => {
    const text = value === null || value === undefined ? "(none)" : typeof value === "string" ? value : JSON.stringify(value);
    return text.replace(/\s+/g, " ").trim() || "(empty)";
  };
  return fields.filter((field) => !DIFFED_FIELDS.has(field)).map((field) =>
    `${field}: ${shown((before as Record<string, unknown>)[field])} → ${shown((after as Record<string, unknown>)[field])}`);
}

/**
 * A card that cannot show its whole change is refused rather than raised: an approval must not
 * cover text that `quotedForCard` clipped away.
 */
function tooLargeForCard(): Reply {
  const { lines, chars } = WORKFLOW_AUTHORING_QUOTE_LIMITS;
  return refuse(409, workflowLibraryFailure("invalid_input",
    `This change is too large to show whole on an approval card (a card shows up to ${lines} lines and ${chars.toLocaleString("en-US")} characters of it).`,
    { hint: "Make the edit in smaller requests, each changing less text." }));
}

/** Every published graph's snapshot fields, as `summarizeWorkflowChange` compares them. */
function changeSide(graph: PublishedWorkflowGraph, settings: Omit<WorkflowChangeSide, "graph">): WorkflowChangeSide {
  return { graph, ...settings };
}

function writeHandlers(deps: WorkflowLibraryMcpDeps): WriteHandlers {
  const workflowTarget = (targetId: string | null, revisionBefore: number | null, revisionAfter: number | null = null): WriteTarget =>
    ({ targetKind: "workflow", targetId, revisionBefore, revisionAfter });
  const personaTarget = (targetId: string | null, revisionBefore: number | null, revisionAfter: number | null = null): WriteTarget =>
    ({ targetKind: "persona", targetId, revisionBefore, revisionAfter });
  const actionTarget = (targetId: string | null, revisionBefore: number | null, revisionAfter: number | null = null): WriteTarget =>
    ({ targetKind: "session_action", targetId, revisionBefore, revisionAfter });
  const audited = (reply: Reply, audit: WriteTarget): WriteReply => ({ ...reply, audit });

  /** A written workflow as every workflow write returns it: what `get_workflow` shows of its draft. */
  const workflowResult = (manager: WorkflowManager, workflow: WorkflowDefinition, publishedVersion: number | null, extra: Record<string, unknown> = {}) => {
    const library = manager.store;
    const names = catalogs(library);
    const validation = library.validateDraft(workflow, names);
    return ok({
      workflow: workflowFields(workflow, publishedVersion),
      draftRevision: workflow.draftRevision,
      stages: compactStages(workflow.draft, names),
      pipelineView: pipelineViewOf(workflow.draft, names),
      validation: splitDiagnostics(
        withWarnings(validation.diagnostics, workflow.draft, warningInputs(library, workflow, names)),
        workflow.draft,
      ),
      ...extra,
    });
  };

  /** Archive, restore and delete: the manager owns every refusal, the kind-default rule included. */
  const lifecycle = (
    input: { workflowId: string; expectedDraftRevision: number },
    write: (manager: WorkflowManager) => ReturnType<WorkflowManager["archive"]>,
  ): WriteReply => {
    const manager = deps.workflows();
    if (!manager) return audited(unavailable("workflow library"), workflowTarget(input.workflowId, null));
    const result = write(manager);
    if (!result.ok) {
      return audited(managerRefusal("workflow", input.workflowId, result), workflowTarget(input.workflowId, input.expectedDraftRevision));
    }
    return audited(ok({ workflow: workflowFields(result.workflow, result.summary.publishedVersion), draftRevision: result.workflow.draftRevision }),
      workflowTarget(result.workflow.id, input.expectedDraftRevision, result.workflow.draftRevision));
  };

  /**
   * A Persona edit (C10): written at once while nothing uses it, and raised as a card while a
   * resident or open task does, since they would see it at once. The check and the write run in
   * one synchronous call, with no `await` between them, so no use can appear in between.
   *
   * A carded edit is first written and rolled back (`trialWrite`), so a request the apply would
   * refuse anyway (a revision, name or effort refusal) is refused now and raises no card.
   */
  const personaEdit = (
    operation: PersonaEditOperation,
    personaId: string,
    revisionBefore: number,
    input: Record<string, unknown>,
    write: (personas: PersonaManager) => ReturnType<PersonaManager["update"]>,
    /** Which revision the write's token names: the Persona's own, or its repository access's. */
    revisionOf: (persona: Persona) => number | null = (persona) => persona.revision,
  ): WriteReply => {
    const target = personaTarget(personaId, revisionBefore);
    const personas = deps.personas();
    if (!personas) return audited(unavailable("Persona library"), target);
    const persona = personas.get(personaId);
    if (!persona) return audited(notFound("Persona", personaId), target);
    if (persona.builtin) return audited(managerRefusal("persona", personaId, { reason: "builtin", current: persona }), target);
    const uses = personas.uses(personaId);
    if (inUse(uses)) {
      const trial = trialWrite(() => write(personas));
      if (!trial.ok) return audited(managerRefusal("persona", personaId, trial), target);
      const guidance = typeof input.guidanceMarkdown === "string" ? input.guidanceMarkdown : null;
      const fields = operation === "update_persona"
        ? changedFields(input, ["expectedRevision"])
        : operation === "set_persona_repository_access" ? ["repositoryAccess"] : [];
      const values = fieldChanges(fields, persona, trial.persona);
      const guidanceDiff = guidance === null ? null : lineDiff(persona.guidanceMarkdown, guidance);
      if ((guidanceDiff !== null && !fitsOnCard(guidanceDiff)) || !fitsOnCard(values.join("\n"))) {
        return audited(tooLargeForCard(), target);
      }
      return {
        ...ok({}),
        audit: target,
        card: {
          proposal: {
            kind: "persona_edit",
            payload: {
              personaId,
              personaName: persona.name,
              operation,
              input,
              uses,
              changedFields: fields,
              fieldChanges: values,
              guidanceDiff,
            },
          },
          targetId: personaId,
          targetRevision: revisionOf(persona),
          revisionBefore,
        },
      };
    }
    const result = write(personas);
    if (!result.ok) return audited(managerRefusal("persona", personaId, result), target);
    return audited(ok({ persona: personaFields(result.persona) }), personaTarget(personaId, revisionBefore, revisionOf(result.persona)));
  };

  /**
   * A Session Action edit (C10). A custom one is written at once. Grill, the one editable
   * built-in, reaches every later Grill-me-first task, so its edit and its reset raise a card,
   * after a rolled-back trial write that also yields the text the card quotes. Every other
   * built-in is refused.
   */
  const actionEdit = (
    operation: "update_session_action" | "reset_session_action" | "archive_session_action",
    sessionActionId: string,
    revisionBefore: number,
    input: Record<string, unknown>,
    write: (actions: SessionActionManager) => ReturnType<SessionActionManager["update"]>,
  ): WriteReply => {
    const target = actionTarget(sessionActionId, revisionBefore);
    const actions = deps.sessionActions();
    if (!actions) return audited(unavailable("Session Action library"), target);
    const action = actions.get(sessionActionId);
    if (!action) return audited(notFound("Session Action", sessionActionId), target);
    const carded = action.builtin && action.editable === true && operation !== "archive_session_action";
    if (action.builtin && !carded) {
      return audited(managerRefusal("session_action", sessionActionId, { reason: "builtin", current: action }), target);
    }
    if (!action.builtin && operation === "reset_session_action") {
      return audited(refuse(409, workflowLibraryFailure("invalid_input", "Only an editable built-in, such as Grill, can be reset to what ships.", {
        hint: "Edit a custom Session Action with update_session_action.",
      })), target);
    }
    if (carded) {
      const trial = trialWrite(() => write(actions));
      if (!trial.ok) return audited(managerRefusal("session_action", sessionActionId, trial), target);
      const fields = changedFields(input, ["expectedRevision"]);
      const values = operation === "reset_session_action" ? [] : fieldChanges(fields, action, trial.action);
      const instructionDiff = lineDiff(action.promptMarkdown, trial.action.promptMarkdown);
      if (!fitsOnCard(instructionDiff) || !fitsOnCard(values.join("\n"))) return audited(tooLargeForCard(), target);
      return {
        ...ok({}),
        audit: target,
        card: {
          proposal: {
            kind: "grill_edit",
            payload: {
              sessionActionId,
              actionName: action.name,
              operation: operation as "update_session_action" | "reset_session_action",
              input,
              changedFields: fields,
              fieldChanges: values,
              instructionDiff,
            },
          },
          targetId: sessionActionId,
          targetRevision: action.revision,
          revisionBefore,
        },
      };
    }
    const result = write(actions);
    if (!result.ok) return audited(managerRefusal("session_action", sessionActionId, result), target);
    return audited(ok({ sessionAction: actionFields(result.action, availableCompletions()) }),
      actionTarget(sessionActionId, revisionBefore, result.action.revision));
  };

  return {
    create_workflow: (input) => {
      const manager = deps.workflows();
      if (!manager) return audited(unavailable("workflow library"), workflowTarget(null, null));
      const refused = engineRefusal(input.engine ?? "v1", input);
      if (refused) return audited(refused, workflowTarget(null, null));
      let draft: WorkflowDraftGraph = NEW_WORKFLOW_DRAFT;
      if (input.stages || input.graph) {
        const resolved = resolveWorkflowDraftInput({ stages: input.stages, graph: input.graph }, NEW_WORKFLOW_DRAFT, catalogs(manager.store));
        if (!resolved.ok) return audited(draftRefusal(resolved), workflowTarget(null, null));
        draft = resolved.graph;
      }
      const body = managerInput(CreateWorkflowSchema, defined({
        name: input.name,
        description: input.description,
        engine: input.engine,
        draft,
        completionPolicy: input.completionPolicy,
        resumptionPolicy: input.resumptionPolicy,
        evidenceReadinessPolicy: input.evidenceReadinessPolicy,
        bindingDefaults: input.bindingDefaults,
      }), "workflow");
      if (!body.ok) return audited(body.reply, workflowTarget(null, null));
      const result = manager.create(body.data);
      if (!result.ok) return audited(managerRefusal("workflow", null, result), workflowTarget(null, null));
      return audited(workflowResult(manager, result.workflow, result.summary.publishedVersion),
        workflowTarget(result.workflow.id, null, result.workflow.draftRevision));
    },

    duplicate_workflow: (input) => {
      const manager = deps.workflows();
      if (!manager) return audited(unavailable("workflow library"), workflowTarget(null, null));
      const source = manager.store.getWorkflow(input.sourceWorkflowId);
      if (!source) return audited(notFound("workflow", input.sourceWorkflowId), workflowTarget(null, null));
      // The one definition of Duplicate, shared with the builder's button.
      const { input: copy, evidenceReadinessReset } = workflowDuplicateInput(source, input.name);
      const body = managerInput(CreateWorkflowSchema, copy, "copy");
      if (!body.ok) return audited(body.reply, workflowTarget(null, null));
      const result = manager.create(body.data);
      if (!result.ok) return audited(managerRefusal("workflow", null, result), workflowTarget(null, null));
      return audited(workflowResult(manager, result.workflow, result.summary.publishedVersion, {
        sourceWorkflowId: source.id,
        evidenceReadinessReset,
      }), workflowTarget(result.workflow.id, null, result.workflow.draftRevision));
    },

    update_workflow: (input) => {
      const manager = deps.workflows();
      const target = workflowTarget(input.workflowId, input.expectedDraftRevision);
      if (!manager) return audited(unavailable("workflow library"), target);
      const workflow = manager.store.getWorkflow(input.workflowId);
      if (!workflow) return audited(notFound("workflow", input.workflowId), target);
      // Refused before the draft is resolved: no stage list is worth compiling against a draft
      // this write cannot change, or against a revision it was not read from.
      if (workflow.builtin) return audited(managerRefusal("workflow", workflow.id, { reason: "builtin", current: workflow }), target);
      if (workflow.archivedAt !== null) return audited(managerRefusal("workflow", workflow.id, { reason: "archived", current: workflow }), target);
      if (workflow.draftRevision !== input.expectedDraftRevision) {
        return audited(managerRefusal("workflow", workflow.id, { reason: "revision_conflict", current: workflow }), target);
      }
      const refused = engineRefusal(workflowEngineOf(workflow), input);
      if (refused) return audited(refused, target);
      let draft: WorkflowDraftGraph | undefined;
      if (input.stages || input.graph) {
        const resolved = resolveWorkflowDraftInput(
          { stages: input.stages, graph: input.graph, confirmReplaceGraph: input.confirmReplaceGraph },
          workflow.draft,
          catalogs(manager.store),
        );
        if (!resolved.ok) return audited(draftRefusal(resolved), target);
        draft = resolved.graph;
      }
      const body = managerInput(UpdateWorkflowSchema, defined({
        expectedDraftRevision: input.expectedDraftRevision,
        name: input.name,
        description: input.description,
        draft,
        completionPolicy: input.completionPolicy,
        resumptionPolicy: input.resumptionPolicy,
        evidenceReadinessPolicy: input.evidenceReadinessPolicy,
        bindingDefaults: input.bindingDefaults,
      }), "edit");
      if (!body.ok) return audited(body.reply, target);
      const result = manager.update(workflow.id, body.data);
      if (!result.ok) return audited(managerRefusal("workflow", workflow.id, result), target);
      return audited(workflowResult(manager, result.workflow, result.summary.publishedVersion),
        workflowTarget(workflow.id, input.expectedDraftRevision, result.workflow.draftRevision));
    },

    delete_workflow: (input) => {
      const manager = deps.workflows();
      const target = workflowTarget(input.workflowId, input.expectedDraftRevision);
      if (!manager) return audited(unavailable("workflow library"), target);
      const result = manager.remove(input.workflowId, input.expectedDraftRevision);
      if (!result.ok) return audited(managerRefusal("workflow", input.workflowId, result), target);
      return audited(ok({ deletedWorkflowId: result.id }), target);
    },

    archive_workflow: (input) => lifecycle(input, (manager) => manager.archive(input.workflowId, input.expectedDraftRevision)),

    restore_workflow: (input) => lifecycle(input, (manager) => manager.unarchive(input.workflowId, input.expectedDraftRevision)),

    create_persona: (input) => {
      const personas = deps.personas();
      if (!personas) return audited(unavailable("Persona library"), personaTarget(null, null));
      // Guidance text only: there is no import from a path through this tool.
      const result = personas.create(input);
      if (!result.ok) return audited(managerRefusal("persona", null, result), personaTarget(null, null));
      return audited(ok({ persona: personaFields(result.persona) }), personaTarget(result.persona.id, null, result.persona.revision));
    },

    update_persona: ({ personaId, ...patch }) =>
      personaEdit("update_persona", personaId, patch.expectedRevision, defined(patch),
        (personas) => personas.update(personaId, defined(patch) as typeof patch)),

    archive_persona: (input) =>
      personaEdit("archive_persona", input.personaId, input.expectedRevision, { expectedRevision: input.expectedRevision },
        (personas) => personas.archive(input.personaId, input.expectedRevision)),

    set_persona_repository_access: ({ personaId, ...access }) => {
      // The preview flag first, as the manager checks it, so a refusal while it is off never
      // depends on the row or its uses.
      const flag = repositoryAccessRule("set", access.repositoryAccess);
      if (flag) return audited(managerRefusal("persona", personaId, { ...flag, current: null }), personaTarget(personaId, null));
      return personaEdit("set_persona_repository_access", personaId, access.expectedAccessRevision, { ...access },
        (personas) => personas.setRepositoryAccess(personaId, access),
        (persona) => persona.repositoryAccessRevision ?? null);
    },

    create_session_action: (input) => {
      const actions = deps.sessionActions();
      if (!actions) return audited(unavailable("Session Action library"), actionTarget(null, null));
      const result = actions.create(input);
      if (!result.ok) return audited(managerRefusal("session_action", null, result), actionTarget(null, null));
      return audited(ok({ sessionAction: actionFields(result.action, availableCompletions()) }),
        actionTarget(result.action.id, null, result.action.revision));
    },

    update_session_action: ({ sessionActionId, ...patch }) =>
      actionEdit("update_session_action", sessionActionId, patch.expectedRevision, defined(patch),
        (actions) => actions.update(sessionActionId, defined(patch) as typeof patch)),

    archive_session_action: (input) =>
      actionEdit("archive_session_action", input.sessionActionId, input.expectedRevision, { expectedRevision: input.expectedRevision },
        (actions) => actions.archive(input.sessionActionId, input.expectedRevision)),

    reset_session_action: (input) =>
      actionEdit("reset_session_action", input.sessionActionId, input.expectedRevision, { expectedRevision: input.expectedRevision },
        (actions) => actions.reset(input.sessionActionId, input.expectedRevision)),

    request_publish: (input, caller) => {
      const manager = deps.workflows();
      const target = workflowTarget(input.workflowId, input.expectedDraftRevision);
      if (!manager) return audited(unavailable("workflow library"), target);
      const library = manager.store;
      const preview = library.publishPreview(input.workflowId, input.expectedDraftRevision);
      if (!preview.ok) {
        if (preview.reason === "validation") {
          return audited(refuse(400, workflowLibraryFailure("validation", "The draft has errors, so it cannot be published.", {
            diagnostics: preview.diagnostics ?? [],
            hint: "Fix the errors with update_workflow, then check the draft with validate.",
          })), target);
        }
        if (preview.reason === "builtin") {
          return audited(refuse(409, workflowLibraryFailure("builtin", "A built-in workflow ships published and has no draft to publish.", {
            hint: "Copy it with duplicate_workflow and publish the copy, or change its repair rounds with request_round_limit.",
          })), target);
        }
        return audited(managerRefusal("workflow", input.workflowId, preview), target);
      }
      const { workflow } = preview;
      if (preview.alreadyPublished) {
        // Nothing to ask: this draft revision and this exact snapshot are already that version.
        return { ...ok({ status: "already_published", version: preview.version }), audit: null };
      }
      const session = deps.registry.getSession(caller);
      if (!session) return audited(refuse(403, workflowLibraryFailure("caller_required", "Your session is not registered with this daemon.")), target);
      const names = catalogs(library);
      // The versions of this workflow, so a binding can be told apart from another workflow's.
      const versions = new Map(library.listWorkflowVersionMetadata(workflow.id).map((version) => [version.id, version.version]));
      const bindings = boundVersions(deps.registry, library, workflow, versions);
      const noteKey = noteKeyFor(session);
      const mine = library.activeBindingForNote(noteKey);
      const mineHere = mine && versions.has(mine.workflowVersionId) ? mine : null;
      const mineOnV2 = v2Bindings(deps.registry).some((binding) => binding.noteKey === noteKey
        && binding.state !== "orphaned" && versions.has(binding.workflowVersionId));
      if (input.rebindMyBinding && mineOnV2) {
        return audited(refuse(400, workflowLibraryFailure("invalid_input", "A V2 binding can't be moved to the new version from here yet.", {
          issues: [{ path: "input.rebindMyBinding", message: "Leave it out. Once the version is published, bind the session to it from the dashboard." }],
        })), target);
      }
      if (input.rebindMyBinding && !mineHere) {
        return audited(refuse(400, workflowLibraryFailure("invalid_input", "You have no active binding of this workflow to move.", {
          issues: [{ path: "input.rebindMyBinding", message: "Leave it out, or bind this session to a version of this workflow first." }],
        })), target);
      }
      const current = workflow.currentVersionId ? library.getWorkflowVersionById(workflow.currentVersionId) : null;
      const change = summarizeWorkflowChange(
        current,
        changeSide(preview.graph, {
          completionPolicy: workflow.completionPolicy,
          resumptionPolicy: workflow.resumptionPolicy,
          evidenceReadinessPolicy: workflow.evidenceReadinessPolicy,
          bindingDefaults: workflow.bindingDefaults,
        }),
        names,
      );
      const warnings = workflowGraphWarnings(workflow.draft, warningInputs(library, workflow, names)).map((warning) => warning.message);
      return {
        ...ok({}),
        audit: target,
        card: {
          proposal: {
            kind: "publish",
            payload: {
              workflowId: workflow.id,
              requesterName: session.name,
              workflowName: workflowDisplayName(workflow),
              expectedDraftRevision: input.expectedDraftRevision,
              version: preview.version,
              fingerprint: preview.fingerprint,
              previousVersion: current?.version ?? null,
              changeLines: change.lines.length ? change.lines : ["No change to the stages, members or settings."],
              warnings,
              impact: {
                kindDefaults: kindsDefaultingToWorkflow(workflow.id, getWorkflowPolicy().kindWorkflowDefaults)
                  .map((kind) => TASK_KIND_INFO[kind].label),
                olderBindings: bindings.length,
                requesterBound: mineHere !== null || mineOnV2,
              },
              rebind: input.rebindMyBinding && mineHere
                ? { bindingId: mineHere.id, noteKey, fromVersion: versions.get(mineHere.workflowVersionId)! }
                : null,
            },
          },
          targetId: workflow.id,
          targetRevision: input.expectedDraftRevision,
          fingerprint: preview.fingerprint,
          revisionBefore: input.expectedDraftRevision,
        },
      };
    },

    request_round_limit: ({ workflowId, ...limits }) => {
      const manager = deps.workflows();
      const target = workflowTarget(workflowId, null);
      if (!manager) return audited(unavailable("workflow library"), target);
      const workflow = manager.store.getWorkflow(workflowId);
      if (!workflow) return audited(notFound("workflow", workflowId), target);
      if (!workflow.builtin) {
        return audited(refuse(409, workflowLibraryFailure("invalid_input", "Only a built-in workflow's round limits are changed this way.", {
          hint: "Change a custom workflow's bindingDefaults with update_workflow.",
        })), target);
      }
      // The very schema the Library's round-limit route parses.
      const body = managerInput(UpdateBuiltinWorkflowRoundLimitSchema, limits, "round limit");
      if (!body.ok) return audited(body.reply, target);
      const proposed = body.data;
      // The manager's own rules, run and rolled back, so a change its apply would refuse raises no card.
      const trial = trialWrite(() => manager.setBuiltinRoundLimit(workflowId, proposed.maxRepairRounds, Date.now(), proposed.judgeRepairPolicy));
      if (!trial.ok) return audited(managerRefusal("workflow", workflowId, trial), target);
      return {
        ...ok({}),
        audit: target,
        card: {
          proposal: {
            kind: "round_limit",
            payload: {
              workflowId,
              workflowName: workflow.name,
              current: {
                maxRepairRounds: workflow.bindingDefaults.maxRepairRounds,
                judgeRepairPolicy: workflow.bindingDefaults.judgeRepairPolicy ?? null,
              },
              proposed: {
                maxRepairRounds: proposed.maxRepairRounds,
                ...(proposed.judgeRepairPolicy !== undefined ? { judgeRepairPolicy: proposed.judgeRepairPolicy } : {}),
              },
              shipped: {
                maxRepairRounds: workflow.shippedMaxRepairRounds ?? null,
                judgeRepairPolicy: workflow.shippedJudgeRepairPolicy ?? null,
              },
            },
          },
          targetId: workflowId,
          targetRevision: null,
          revisionBefore: null,
        },
      };
    },
  };
}

function personaFields(persona: Persona) {
  return {
    id: persona.id,
    name: persona.name,
    description: persona.description,
    revision: persona.revision,
    builtin: persona.builtin,
    archived: persona.archivedAt !== null,
    runner: persona.runner,
    model: persona.model,
    effort: persona.effort,
    repositoryAccess: persona.repositoryAccess ?? "none",
    repositoryAccessRevision: persona.repositoryAccessRevision ?? null,
  };
}

/** The completion kinds this build can prove, which decide whether a stage may run an action. */
function availableCompletions(): ReadonlySet<string> {
  return new Set(sessionActionCapabilities().filter((capability) => capability.available).map((capability) => capability.kind));
}

function actionFields(action: SessionAction, available: ReadonlySet<string>) {
  return {
    id: action.id,
    name: action.name,
    description: action.description,
    revision: action.revision,
    builtin: action.builtin,
    archived: action.archivedAt !== null,
    completion: action.completion,
    requiredSkillId: action.requiredSkillId,
    addableAsStage: action.archivedAt === null && available.has(action.completion.kind) && sessionActionIsStage(action),
    ...(action.workflowEngine ? { workflowEngine: action.workflowEngine } : {}),
    editable: !action.builtin || action.editable === true,
  };
}

/** The signed caller, or the refusal: 401 without the machine token, `caller_required` without a credential. */
function libraryCaller(c: Context, registry: Registry): { caller: string; response?: never } | { response: Response } {
  const auth = callerFor(c, registry);
  if (!auth.response) return { caller: auth.caller };
  if (auth.response.status === 401) return { response: auth.response };
  return { response: c.json(workflowLibraryFailure("caller_required", "A current signed session credential is required.", {
    hint: "Call this tool from a Mission Control session's own MCP server.",
  }), 403) };
}

const WRITE_OPERATIONS: ReadonlySet<string> = new Set(Object.keys(WORKFLOW_LIBRARY_ACTIONS));

/** 403 `flag_disabled` while the flag is off, read when called. */
function authoringOff(c: Context): Response | null {
  if (featureEnabled(WORKFLOW_MCP_AUTHORING_FLAG_ID)) return null;
  return c.json(workflowLibraryFailure("flag_disabled", "Workflow authoring through MCP is off.", {
    hint: "Only the operator can turn on Workflow authoring through MCP, in Settings > Feature flags > Advanced.",
  }), 403);
}

/**
 * Copilot's write check at the route, as other Copilot write routes make it. The tool gate decides
 * on the call's tag before the body is read, and this route dispatches on the body's operation, so
 * a system resident's write must carry the tag of that same operation. Its turn is read again here
 * because it can change while the body is read. Every other caller passes untouched.
 */
function copilotWriteRefusal(c: Context, registry: Registry, operation: string): Response | null {
  // Either header may name the caller: `libraryCaller` reads the submission header, the gate the MCP one.
  const credentials = [c.req.header(SCOUT_SUBMISSION_CREDENTIAL_HEADER), missionMcpCredential(c)];
  if (!credentials.some((credential) => systemResidentCredential(registry, credential))) return null;
  const tag = missionMcpCallTag("workflow_library", { operation });
  if (c.req.header(MISSION_MCP_TOOL_HEADER) !== tag) {
    return c.json({ code: COPILOT_TOOL_NOT_ALLOWED, error: `Copilot must call \`${tag}\` to make this write.`, tool: tag }, 403);
  }
  if (copilotWakeTurn(c, registry)) {
    return c.json({ code: COPILOT_WAKE_CANNOT_ACT, error: `Copilot may not call \`${tag}\` on a wake turn: a wake only suggests.`, tool: tag }, 403);
  }
  return null;
}

/** What a write's telemetry refs name. */
function actionRefs(audit: WriteTarget): Record<string, string> {
  const refs: Record<string, string> = {};
  if (audit.targetId && audit.targetKind === "workflow") refs.workflow_id = audit.targetId;
  if (audit.targetId && audit.targetKind === "persona") refs.persona_id = audit.targetId;
  return refs;
}

/**
 * Run one write and account for it: the `workflow_library_write` audit event (C7) under the
 * caller's session, and one telemetry action (C9), whether the write applied or was refused.
 * Every refusal here comes after the input parsed; the route refuses malformed input before.
 *
 * The write and its audit row commit together or not at all: both run in one transaction, and
 * the managers' events, summary refreshes and check stops (`post-commit.ts`) are held until it
 * commits, so a failed audit write leaves no change and announces none. Telemetry follows the
 * commit too.
 *
 * A carded write's checks run in that transaction and write nothing; its card is raised after it
 * commits, in the card's own transaction, which also logs `pending_approval` (C7).
 */
function runWrite(
  deps: WorkflowLibraryMcpDeps,
  write: (value: unknown, caller: string) => WriteReply,
  operation: WorkflowLibraryWriteOperation,
  input: unknown,
  caller: string,
): Reply {
  const startedAt = Date.now();
  let reply: WriteReply;
  let release: () => void;
  try {
    ({ result: reply, release } = holdingEffects(() => inTransaction(() => {
      const written = write(input, caller);
      const applied = written.status === 200;
      if (written.audit && !written.card) {
        logLibraryWrite({
          sessionId: caller,
          actor: `session:${caller}`,
          operation,
          ...written.audit,
          revisionAfter: applied ? written.audit.revisionAfter : null,
          outcome: applied ? "applied" : "refused",
          ...(applied ? {} : { code: (written.body as WorkflowLibraryFailure).code }),
        });
      }
      return written;
    })));
  } catch (error) {
    // Only a failed audit row is this 503: the write was rolled back with it. Anything else is a
    // different failure, logged and left to the route's own error handling.
    workflowLog("error", { event: "workflow_library_write_failed", call: operation, error: workflowErrorCode(error) });
    if (!(error instanceof LibraryAuditWriteError)) throw error;
    return refuse(503, workflowLibraryFailure("unavailable", "The write could not be recorded, so nothing was changed.", {
      hint: "Try again. If it keeps failing, tell the operator.",
    }));
  }
  release();
  const action = WORKFLOW_LIBRARY_ACTIONS[operation];
  if (reply.card) {
    const proposals = deps.proposals?.() ?? null;
    const session = deps.registry.getSession(caller);
    if (!proposals || !session) return unavailable("workflow authoring card store");
    let receipt: ReturnType<AuthoringProposals["request"]>;
    try {
      receipt = proposals.request({ caller: session, ...reply.card });
    } catch (error) {
      workflowLog("error", { event: "workflow_library_card_failed", call: operation, error: workflowErrorCode(error) });
      if (!(error instanceof LibraryAuditWriteError)) throw error;
      return refuse(503, workflowLibraryFailure("unavailable", "The approval card could not be raised, so nothing was requested.", {
        hint: "Try again. If it keeps failing, tell the operator.",
      }));
    }
    // One action per request, keyed by its card: a `pending` outcome now, which the apply settles.
    recordWorkflowLibraryAction({ action, outcome: "pending", operationId: receipt.reviewId, startedAt,
      refs: actionRefs(reply.audit ?? { targetKind: "workflow", targetId: null, revisionBefore: null, revisionAfter: null }) });
    return ok({
      status: "pending_approval",
      reviewId: receipt.reviewId,
      superseded: receipt.superseded,
      message: "The operator has an Inbox card for this. Nothing changes until they approve it. "
        + "The operator's answer arrives as a message; read it any time with get_proposal, which also reports "
        + "a card a newer request for the same target replaced (superseded), since no message arrives for that.",
    });
  }
  if (reply.audit) {
    recordWorkflowLibraryAction({ action, outcome: reply.status === 200 ? "applied" : "refused",
      operationId: randomUUID(), startedAt, refs: actionRefs(reply.audit) });
  }
  return { status: reply.status, body: reply.body };
}

export function registerWorkflowLibraryMcpRoute(app: Hono, deps: WorkflowLibraryMcpDeps): void {
  const run = handlers(deps);
  const writes = writeHandlers(deps);
  const budget = deps.resultMaxBytes ?? WORKFLOW_MCP_RESULT_MAX_BYTES;
  // A literal, checked against the shared constant, so the telemetry manifest's route scan
  // (`test/telemetry-primary-actions.test.ts`) finds it.
  app.post("/mcp/workflow-library" satisfies typeof WORKFLOW_LIBRARY_ROUTE, bodyLimit({
    maxSize: WORKFLOW_BODY_MAX_BYTES,
    onError: (c) => c.json(workflowLibraryFailure("invalid_input", `The request is larger than ${WORKFLOW_BODY_MAX_BYTES} bytes.`), 400),
  }), async (c) => {
    const refused = libraryCaller(c, deps.registry);
    if (refused.response) return refused.response;
    const off = authoringOff(c);
    if (off) return off;
    const parsed = await parseBody(c, WorkflowLibraryToolInputSchema, { strict: true });
    if (!parsed.ok) {
      return c.json(workflowLibraryFailure("invalid_input", parsed.error,
        parsed.issues ? { issues: workflowLibraryIssues(parsed.issues as readonly z.core.$ZodIssue[], "") } : {}), 400);
    }
    // Reading the body yields: check the signed caller and the flag again before reading any state.
    // Nothing below awaits, so these hold when the operation dispatches.
    const current = libraryCaller(c, deps.registry);
    if (current.response) return current.response;
    const offNow = authoringOff(c);
    if (offNow) return offNow;
    const operation = workflowLibraryOperation(parsed.data.operation);
    if (!operation) {
      return c.json(workflowLibraryFailure("invalid_input", `There is no operation named ${parsed.data.operation}.`, {
        issues: [{ path: "operation", message: "Call describe with no input to list operations." }],
      }), 400);
    }
    const input = operation.input.safeParse(parsed.data.input ?? {});
    if (!input.success) {
      return c.json(workflowLibraryFailure("invalid_input", `The input does not match ${operation.name}'s schema.`, {
        issues: workflowLibraryIssues(input.error.issues),
        hint: `Call describe with input {"operation": "${operation.name}"} for its schema.`,
      }), 400);
    }
    if (WRITE_OPERATIONS.has(operation.name)) {
      const copilotRefusal = copilotWriteRefusal(c, deps.registry, operation.name);
      if (copilotRefusal) return copilotRefusal;
    }
    const reply = WRITE_OPERATIONS.has(operation.name)
      ? runWrite(deps, writes[operation.name as WorkflowLibraryWriteOperation] as (value: unknown, caller: string) => WriteReply,
        operation.name as WorkflowLibraryWriteOperation, input.data, current.caller)
      : (run[operation.name as ReadOperationName] as (value: unknown, caller: string) => Reply)(input.data, current.caller);
    // The tool returns this JSON as MCP text, which escapes it again: measure the frame it becomes.
    const text = JSON.stringify(reply.body);
    if (Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text }], isError: reply.status !== 200 })) > budget) {
      return c.json(workflowLibraryResultTooLarge(), 413);
    }
    return c.body(text, reply.status, { "content-type": "application/json" });
  });
}
