// `POST /mcp/workflow-library`: the daemon side of the `workflow_library` MCP tool (C2 in
// `docs/plans/mcp-workflow-authoring/phased-plan.md`). It checks the machine token, then the
// signed caller, then the preview flag, then the operation name and its input, and only then
// dispatches. Reads project from the same store and managers the Library's `/api` routes use, so
// a session and the builder see the same workflow. The existing Copilot gate middleware has
// already refused anything a wake turn may not call before this route runs.
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import { LOCAL_INSPECTOR_FLAG_ID, WORKFLOW_MCP_AUTHORING_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { NEW_WORKFLOW_DRAFT } from "@shared/protocol.ts";
import { kindsDefaultingToWorkflow } from "@shared/task.ts";
import {
  WORKFLOW_BODY_MAX_BYTES,
  WORKFLOW_CHECK_SLOTS,
  WORKFLOW_COMMAND_INTERPRETERS,
  personaSnapshotIsOutdated,
  sessionActionIsStage,
  sessionActionSnapshotIsOutdated,
  workflowCommandName,
} from "@shared/workflow.ts";
import type {
  Persona,
  SessionAction,
  WorkflowCompletionPolicy,
  WorkflowDefinition,
  WorkflowDiagnostic,
  WorkflowDraftGraph,
} from "@shared/workflow.ts";
import {
  staleSnapshotsOf,
  workflowCommandReadiness,
  workflowGraphWarnings,
  type WorkflowWarningInputs,
} from "@shared/workflow-graph.ts";
import { WORKFLOW_MCP_RESULT_MAX_BYTES } from "@shared/workflow-mcp.ts";
import {
  WORKFLOW_LIBRARY_ROUTE,
  WorkflowLibraryToolInputSchema,
  compactStages,
  pipelineViewOf,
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
} from "@shared/workflow-library-mcp.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import type { Registry } from "../registry.ts";
import { getWorkflowPolicy } from "./config.ts";
import type { WorkflowManager } from "./manager.ts";
import { callerFor } from "./mcp.ts";
import type { PersonaManager } from "./personas.ts";
import { sessionActionCapabilities } from "./session-action-adapters.ts";
import type { SessionActionManager } from "./session-actions.ts";
import type { WorkflowStore } from "./store.ts";

export interface WorkflowLibraryMcpDeps {
  registry: Registry;
  workflows: () => WorkflowManager | null;
  personas: () => PersonaManager | null;
  sessionActions: () => SessionActionManager | null;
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
function offeredSlots(): WorkflowWarningInputs["offeredSlots"] {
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

/** The settings a workflow's draft carries beside its graph, for a read. */
function workflowFields(workflow: WorkflowDefinition, publishedVersion: number | null) {
  return {
    id: workflow.id,
    name: workflow.name,
    description: workflow.description,
    builtin: workflow.builtin,
    archived: workflow.archivedAt !== null,
    archivedAt: workflow.archivedAt,
    draftRevision: workflow.draftRevision,
    currentVersionId: workflow.currentVersionId,
    publishedVersion,
    completionPolicy: workflow.completionPolicy,
    resumptionPolicy: workflow.resumptionPolicy,
    evidenceReadinessPolicy: workflow.evidenceReadinessPolicy,
    bindingDefaults: workflow.bindingDefaults,
    ...(workflow.shippedMaxRepairRounds !== undefined ? { shippedMaxRepairRounds: workflow.shippedMaxRepairRounds } : {}),
    ...(workflow.shippedJudgeRepairPolicy !== undefined ? { shippedJudgeRepairPolicy: workflow.shippedJudgeRepairPolicy } : {}),
    createdAt: workflow.createdAt,
    updatedAt: workflow.updatedAt,
  };
}

type Handlers = { [N in WorkflowLibraryOperationName]: (input: WorkflowLibraryInput<N>) => Reply };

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
      const listed = page(library.listWorkflows(input.includeArchived ?? false), input);
      if (!listed) return invalidCursor();
      return ok({
        workflows: listed.items.map((workflow) => {
          const summary = library.summary(workflow);
          return {
            id: workflow.id,
            name: workflow.name,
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
      const bindings = library.listBindings(false).filter((binding) => versionNumbers.has(binding.workflowVersionId));
      const perVersion = new Map<number, number>();
      for (const binding of bindings) {
        const version = versionNumbers.get(binding.workflowVersionId)!;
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
      return ok({
        version: {
          id: version.id,
          workflowId: version.workflowId,
          version: version.version,
          current: version.id === workflow.currentVersionId,
          sourceDraftRevision: version.sourceDraftRevision,
          publishedAt: version.publishedAt,
          completionPolicy: version.completionPolicy,
          resumptionPolicy: version.resumptionPolicy,
          evidenceReadinessPolicy: version.evidenceReadinessPolicy,
          bindingDefaults: version.bindingDefaults,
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
      const { completionPolicy, ...draftInput } = input.candidate;
      const resolved = resolveWorkflowDraftInput(draftInput, workflow?.draft ?? NEW_WORKFLOW_DRAFT, names);
      if (!resolved.ok) {
        return refuse(resolved.code === "graph_only_draft" ? 409 : 400, workflowLibraryFailure(resolved.code, resolved.message,
          resolved.blockers ? { blockers: resolved.blockers } : {}));
      }
      const policy: WorkflowCompletionPolicy = completionPolicy ?? workflow?.completionPolicy ?? { kind: "none" };
      const result = library.validateDraft({ draft: resolved.graph, completionPolicy: policy }, names);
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
    editable: !action.builtin || action.editable === true,
  };
}

/** The signed caller, or the refusal: 401 without the machine token, `caller_required` without a credential. */
function libraryCaller(c: Context, registry: Registry): Response | null {
  const auth = callerFor(c, registry);
  if (!auth.response) return null;
  if (auth.response.status === 401) return auth.response;
  return c.json(workflowLibraryFailure("caller_required", "A current signed session credential is required.", {
    hint: "Call this tool from a Mission Control session's own MCP server.",
  }), 403);
}

export function registerWorkflowLibraryMcpRoute(app: Hono, deps: WorkflowLibraryMcpDeps): void {
  const run = handlers(deps);
  const budget = deps.resultMaxBytes ?? WORKFLOW_MCP_RESULT_MAX_BYTES;
  app.post(WORKFLOW_LIBRARY_ROUTE, bodyLimit({
    maxSize: WORKFLOW_BODY_MAX_BYTES,
    onError: (c) => c.json(workflowLibraryFailure("invalid_input", `The request is larger than ${WORKFLOW_BODY_MAX_BYTES} bytes.`), 400),
  }), async (c) => {
    const refused = libraryCaller(c, deps.registry);
    if (refused) return refused;
    if (!featureEnabled(WORKFLOW_MCP_AUTHORING_FLAG_ID)) {
      return c.json(workflowLibraryFailure("flag_disabled", "Workflow authoring through MCP is off.", {
        hint: "Only the operator can turn on the Workflow authoring through MCP preview, in Settings > Advanced.",
      }), 403);
    }
    const parsed = await parseBody(c, WorkflowLibraryToolInputSchema, { strict: true });
    if (!parsed.ok) {
      return c.json(workflowLibraryFailure("invalid_input", parsed.error,
        parsed.issues ? { issues: workflowLibraryIssues(parsed.issues as readonly z.core.$ZodIssue[], "") } : {}), 400);
    }
    // Reading the body yields: check the signed caller again before reading any state.
    const current = libraryCaller(c, deps.registry);
    if (current) return current;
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
    const handler = run[operation.name as WorkflowLibraryOperationName] as (value: unknown) => Reply;
    const reply = handler(input.data);
    // The tool returns this JSON as MCP text, which escapes it again: measure the frame it becomes.
    const text = JSON.stringify(reply.body);
    if (Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text }], isError: reply.status !== 200 })) > budget) {
      return c.json(workflowLibraryResultTooLarge(), 413);
    }
    return c.body(text, reply.status, { "content-type": "application/json" });
  });
}
