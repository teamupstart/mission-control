import { createHash } from "node:crypto";
import { PERSONA_REPOSITORY_ACCESS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { isLlmRunnerId, type LlmRunnerId } from "@shared/llm.ts";
import { coreModelId, isClaudeModelFamily, type ProviderModelCatalogIds } from "@shared/model.ts";
import { PublishedWorkflowGraphSchema } from "@shared/protocol.ts";
import { canonicalJson } from "@shared/shaping.ts";
import type { ThinkingLevel } from "@shared/types.ts";
import { workflowCommandReadiness, workflowGraphWarnings } from "@shared/workflow-graph.ts";
import { layoutMissingPositions, type WorkflowLayoutInput } from "@shared/workflow-layout.ts";
import { importedName } from "@shared/workflow-names.ts";
import {
  personaContent, sessionActionContent, WORKFLOW_SHARE_FORMAT, WORKFLOW_SHARE_VERSION,
  type ImportWorkflow, type ShareDecision, type SharePersona, type SharePersonaPreview, type ShareSessionAction,
  type ShareSessionActionPreview, type ShareStageMember, type ShareWarning, type ShareWarningCode, type WorkflowImported,
  type WorkflowShare, type WorkflowSharePreview,
} from "@shared/workflow-v2/share.ts";
import { workflowStages } from "@shared/workflow-v2/walk.ts";
import {
  DEFAULT_WORKFLOW_JUDGE_REPAIR_POLICY, normalizePersonaName, personaEffortLevels, personaSnapshotOf, sessionActionSnapshotOf,
  WORKFLOW_BODY_MAX_BYTES, WORKFLOW_LIMITS, workflowCommandName, workflowEngineOf, type Persona, type SessionAction,
  type WorkflowDraftGraph, type WorkflowNodeExecutionOverride,
} from "@shared/workflow.ts";
import { inTransaction } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { daemonProviderModelIds, ensureProviderModelCatalogs } from "../harness/model-catalog-service.ts";
import { liveLlmRunnerAvailable, llmRunnerChoice } from "../llm/config.ts";
import { readCatalog } from "../skills/catalog.ts";
import { SERVICE_VERSION } from "../version.ts";
import {
  getWorkflowPolicy, holdingEffects, offeredSlots, type PersonaManager, type SessionActionManager, type WorkflowLibraryManager,
} from "./library.ts";

// Sharing a workflow as a file (plan section 8): export, the preview, and the import itself.
//
// The preview and the import work the same plan out. The import does it again inside its
// transaction, so what is saved is what was shown, or nothing is.

export interface ShareDeps {
  workflows: WorkflowLibraryManager;
  personas: PersonaManager;
  sessionActions: SessionActionManager;
  /** The models each provider has, where that is known. */
  models?: () => ProviderModelCatalogIds | undefined;
  /** Finds out the models of these providers. */
  askModels?: (runners: readonly LlmRunnerId[]) => Promise<void>;
}

const sha256 = (value: unknown): string => createHash("sha256").update(canonicalJson(value)).digest("hex");

// ---- Export ----

export type Exported = { ok: true; share: WorkflowShare } | { ok: false; status: 404 | 409; message: string };

type Source = {
  graph: WorkflowDraftGraph;
  personas: Map<string, Pick<Persona, "name" | "description" | "guidanceMarkdown" | "runner" | "model" | "effort" | "repositoryAccess">>;
  actions: Map<string, Pick<SessionAction, "name" | "description" | "promptMarkdown" | "requiredSkillId" | "completion">>;
};

/** The saved draft, or one published version with the texts it froze. */
export function exportShare(deps: Pick<ShareDeps, "workflows">, id: string, version: number | null, now = Date.now()): Exported {
  const { store } = deps.workflows;
  const workflow = store.getWorkflow(id);
  if (!workflow) return { ok: false, status: 404, message: "There is no such workflow." };
  if (workflowEngineOf(workflow) !== "v2") return { ok: false, status: 409, message: "Only a V2 workflow can be exported." };
  const published = version === null ? null : store.getWorkflowVersion(id, version);
  if (version !== null && !published) return { ok: false, status: 404, message: `This workflow has no version ${version}.` };

  const personas = store.personaCatalog();
  const actions = store.sessionActionCatalog();
  const source: Source = { graph: workflow.draft, personas: new Map(), actions: new Map() };
  if (published) {
    source.graph = {
      edges: published.graph.edges,
      nodes: published.graph.nodes.map((node) => {
        if (node.kind === "persona") {
          const { persona, ...rest } = node;
          source.personas.set(persona.sourcePersonaId, { ...persona, effort: persona.effort ?? null });
          return { ...rest, personaId: persona.sourcePersonaId };
        }
        if (node.kind !== "session_action") return node;
        const { action, ...rest } = node;
        source.actions.set(action.sourceSessionActionId, action);
        return { ...rest, sessionActionId: action.sourceSessionActionId };
      }),
    };
  } else {
    for (const persona of personas) source.personas.set(persona.id, persona);
    for (const action of actions) source.actions.set(action.id, action);
  }

  const builtinId = (list: readonly { id: string; builtin: boolean }[], from: string): string | null =>
    list.some((item) => item.id === from && item.builtin) ? from : null;
  const shared = { personas: new Map<string, SharePersona>(), actions: new Map<string, ShareSessionAction>() };
  let missing: string | null = null;
  const nodes = source.graph.nodes.map((node): WorkflowShare["workflow"]["graph"]["nodes"][number] => {
    switch (node.kind) {
      case "persona": {
        const persona = source.personas.get(node.personaId);
        if (!persona) missing = "Persona";
        else if (!shared.personas.has(node.personaId)) {
          const content = personaContent(persona);
          shared.personas.set(node.personaId, {
            key: `p${shared.personas.size + 1}`, sha256: sha256(content), builtinId: builtinId(personas, node.personaId),
            name: persona.name, description: persona.description, ...content,
            requests: { repositoryAccess: persona.repositoryAccess ?? "none" },
          });
        }
        return {
          id: node.id, kind: node.kind, personaId: shared.personas.get(node.personaId)?.key ?? "", position: node.position,
          ...(node.executionOverride ? { executionOverride: node.executionOverride } : {}),
          ...(node.recheckAfterRepair === undefined ? {} : { recheckAfterRepair: node.recheckAfterRepair }),
        };
      }
      case "session_action": {
        const action = source.actions.get(node.sessionActionId);
        if (!action) missing = "Session Action";
        else if (!shared.actions.has(node.sessionActionId)) {
          const content = sessionActionContent(action);
          shared.actions.set(node.sessionActionId, {
            key: `a${shared.actions.size + 1}`, sha256: sha256(content), builtinId: builtinId(actions, node.sessionActionId),
            name: action.name, description: action.description, ...content,
          });
        }
        return { id: node.id, kind: node.kind, sessionActionId: shared.actions.get(node.sessionActionId)?.key ?? "", position: node.position };
      }
      case "check":
        return { id: node.id, kind: node.kind, slot: node.slot, position: node.position };
      case "end":
        return { id: node.id, kind: node.kind, outcome: node.outcome, position: node.position };
      case "session":
      case "all_pass":
        return { id: node.id, kind: node.kind, position: node.position };
    }
  });
  if (missing) {
    return { ok: false, status: 409, message: `A step of this workflow uses a ${missing} that isn't there any more. Choose another one, then export it.` };
  }

  const defaults = (published ?? workflow).bindingDefaults;
  const limit = defaults.judgeRepairPolicy ?? DEFAULT_WORKFLOW_JUDGE_REPAIR_POLICY;
  const body = {
    format: WORKFLOW_SHARE_FORMAT,
    formatVersion: WORKFLOW_SHARE_VERSION,
    exportedAt: new Date(now).toISOString(),
    appVersion: SERVICE_VERSION,
    workflow: {
      engine: "v2",
      name: workflow.name,
      description: workflow.description,
      graph: { nodes, edges: source.graph.edges },
      settings: {
        start: defaults.triggerMode === "manual" ? "manual" : "automatic",
        delivery: defaults.deliveryMode,
        maxRepairRounds: defaults.maxRepairRounds,
        // oxlint-disable-next-line unicorn/no-thenable -- the file format's own name, and never a function
        judgeLimit: { rounds: limit.maxRounds, then: limit.exhaustion },
      },
    },
    personas: [...shared.personas.values()],
    sessionActions: [...shared.actions.values()],
  } satisfies Omit<WorkflowShare, "sha256">;
  const share: WorkflowShare = { ...body, sha256: sha256(body) };
  return Buffer.byteLength(JSON.stringify(share)) > WORKFLOW_BODY_MAX_BYTES
    ? { ok: false, status: 409, message: "This workflow's texts are too long to export as one file." }
    : { ok: true, share };
}

// ---- What this Mission Control has ----

interface Execution { runner: string | null; model: string | null; effort: string | null }
interface FittingExecution { runner: LlmRunnerId | null; model: string | null; effort: ThinkingLevel | null }
interface Fitted extends FittingExecution { cleared: Array<{ code: ShareWarningCode; what: string }> }

/** Clear a provider, model or effort that isn't here, so that the default is used instead. */
function fitExecution({ runner, model, effort }: Execution, models: ProviderModelCatalogIds | undefined): Fitted {
  if (runner !== null && !(isLlmRunnerId(runner) && liveLlmRunnerAvailable(runner))) {
    return { runner: null, model: null, effort: null, cleared: [{ code: "provider_cleared", what: `the provider “${runner}”` }] };
  }
  const cleared: Fitted["cleared"] = [];
  const provider = runner ?? llmRunnerChoice().id;
  const known = models?.[provider];
  // "sonnet" and the like are in no list. Claude always has them, and no other provider ever does.
  const here = model === null || (isClaudeModelFamily(model)
    ? provider === "claude"
    : !known || known.some((id) => coreModelId(id).toLowerCase() === coreModelId(model).toLowerCase()));
  if (!here) cleared.push({ code: "model_cleared", what: `the model “${model}”` });
  const kept = here ? model : null;
  const level = personaEffortLevels(runner, kept).find((item) => item === effort) ?? null;
  if (effort !== null && level === null) cleared.push({ code: "effort_cleared", what: `the effort “${effort}”` });
  return { runner, model: kept, effort: level, cleared };
}

/**
 * Ask the providers a file names for their models first. A plan is worked out without waiting. The
 * preview and the import both ask, or a restart in between would look like a change.
 */
export async function readyModels(deps: ShareDeps, share: WorkflowShare): Promise<void> {
  const chosen: Execution[] = [
    ...share.personas,
    ...share.workflow.graph.nodes.flatMap((node) =>
      node.kind === "persona" && node.executionOverride ? [{ effort: null, ...node.executionOverride }] : []),
  ];
  const runners = chosen.filter((item) => item.model !== null).map((item) => item.runner ?? llmRunnerChoice().id);
  await (deps.askModels ?? ensureProviderModelCatalogs)([...new Set(runners)].filter((runner): runner is LlmRunnerId => isLlmRunnerId(runner) && liveLlmRunnerAvailable(runner)));
}

interface Owned { id: string; name: string; normalizedName: string; builtin: boolean; archivedAt: number | null; createdAt: number }

/**
 * Yours with the same content, or nothing. The contents are tried in order: as the file has it,
 * then as it would be saved here. Of several, the same built-in comes first, then the same name,
 * then the oldest.
 */
function ownedLike<T extends Owned>(
  owned: ReadonlyMap<string, readonly T[]>,
  contents: readonly unknown[],
  item: { name: string; builtinId: string | null },
): T | null {
  for (const content of contents) {
    const same = owned.get(sha256(content));
    if (!same) continue;
    const name = normalizePersonaName(item.name);
    return same.find((one) => one.builtin && one.id === item.builtinId)
      ?? same.find((one) => one.normalizedName === name)
      ?? same.reduce((oldest, one) => (one.createdAt < oldest.createdAt ? one : oldest));
  }
  return null;
}

function byContent<T extends Owned>(items: readonly T[], contentOf: (item: T) => unknown): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    if (item.archivedAt !== null) continue;
    const hash = sha256(contentOf(item));
    grouped.set(hash, [...(grouped.get(hash) ?? []), item]);
  }
  return grouped;
}

// ---- The plan ----

/**
 * Stands for a row that isn't saved yet. As long as a real id, so the published size is right, and
 * numbered, because two keys can look the same once they are padded.
 */
const placeholderId = (index: number): string => `new:${index}`.padEnd(36, "-");

/** The row of each key in the file. A Persona and a Session Action may have the same key. */
interface Rows { personas: ReadonlyMap<string, string>; sessionActions: ReadonlyMap<string, string> }

interface Plan {
  preview: WorkflowSharePreview;
  /** The draft once each key in the file has its row. */
  draft: (rows: Rows) => WorkflowDraftGraph;
  /** The new Personas' settings, by key. */
  executions: ReadonlyMap<string, FittingExecution>;
}

export function planShare(deps: ShareDeps, share: WorkflowShare, raw: unknown): Plan {
  const { store } = deps.workflows;
  const models = (deps.models ?? daemonProviderModelIds)();
  const allPersonas = store.personaCatalog();
  const allActions = store.sessionActionCatalog();
  const warnings: ShareWarning[] = [];
  const warn = (code: ShareWarningCode, message: string): void => { warnings.push({ code, message }); };

  const { sha256: said, ...body } = raw as Record<string, unknown>;
  if (sha256(body) !== said) warn("edited", "This file was edited after it was exported.");

  const skills = readCatalog();
  const filesOn = featureEnabled(PERSONA_REPOSITORY_ACCESS_FLAG_ID);
  const names = (items: readonly Owned[]): Set<string> => new Set(items.map((item) => item.normalizedName));
  /** What a new one is called, and what to say about it. */
  const nameNew = (item: { name: string; builtinId: string | null }, taken: Set<string>, max: number, owned: readonly Owned[]): string => {
    const name = importedName(item.name, taken, max);
    taken.add(normalizePersonaName(name));
    if (item.builtinId !== null && owned.some((one) => one.builtin && one.id === item.builtinId)) {
      warn("builtin_differs", `“${item.name}” is built in, but its text here is different. The file's own is added as “${name}”.`);
    } else if (name !== item.name) {
      warn("renamed", `You already have another “${item.name}”, so the file's is added as “${name}”.`);
    }
    return name;
  };
  const checkEdited = (item: { name: string; sha256: string }, content: unknown): void => {
    if (sha256(content) !== item.sha256) warn("edited", `“${item.name}” was edited after it was exported.`);
  };

  const ownedPersonas = byContent(allPersonas, personaContent);
  const personaNames = names(allPersonas);
  const executions = new Map<string, FittingExecution>();
  const personas = share.personas.map((item): SharePersonaPreview => {
    checkEdited(item, personaContent(item));
    const { cleared, ...fitting } = fitExecution(item, models);
    const { guidanceMarkdown } = item;
    const same = ownedLike(ownedPersonas, [
      personaContent(item),
      { guidanceMarkdown, ...fitting },
      // The provider doesn't say which models it has just now. An import that did know may have
      // cleared this one.
      ...(fitting.model !== null && !models?.[fitting.runner ?? llmRunnerChoice().id]
        ? [{ guidanceMarkdown, runner: fitting.runner, model: null, effort: personaEffortLevels(fitting.runner, null).find((level) => level === fitting.effort) ?? null }]
        : []),
    ], item);
    const asksForFiles = item.requests.repositoryAccess === "read";
    const common = { key: item.key, fileName: item.name, guidanceMarkdown, asksForFiles };
    if (same) {
      return {
        ...common, name: same.name, description: same.description, runner: same.runner, model: same.model, effort: same.effort,
        decision: { kind: "reuse", id: same.id, builtin: same.builtin }, files: same.repositoryAccess ?? "none",
      };
    }
    for (const { code, what } of cleared) warn(code, `“${item.name}” uses ${what}, which isn't here. It will use the default.`);
    executions.set(item.key, fitting);
    return {
      ...common, ...fitting, name: nameNew(item, personaNames, WORKFLOW_LIMITS.personaName, allPersonas), description: item.description,
      decision: { kind: "create" }, files: asksForFiles && filesOn ? "offered" : "off",
    };
  });

  const ownedActions = byContent(allActions, sessionActionContent);
  const actionNames = names(allActions);
  const sessionActions = share.sessionActions.map((item): ShareSessionActionPreview => {
    const content = sessionActionContent(item);
    checkEdited(item, content);
    const same = ownedLike(ownedActions, [content], item);
    if (item.requiredSkillId !== null && skills.readable && !skills.present.has(item.requiredSkillId)) {
      warn("skill_missing", `“${item.name}” needs the skill “${item.requiredSkillId}”, which isn't here.`);
    }
    const common = { key: item.key, fileName: item.name, ...content };
    return same
      ? { ...common, name: same.name, description: same.description, decision: { kind: "reuse", id: same.id, builtin: same.builtin } }
      : {
        ...common, name: nameNew(item, actionNames, WORKFLOW_LIMITS.sessionActionName, allActions), description: item.description,
        decision: { kind: "create" },
      };
  });

  const { workflow } = share;
  const fileName = workflow.name;
  const name = importedName(fileName, names(store.listWorkflows(true)
    .filter((one) => workflowEngineOf(one) === "v2")
    .map((one) => ({ ...one, builtin: one.builtin ?? false }))), WORKFLOW_LIMITS.workflowName);
  if (name !== fileName) warn("renamed", `You already have a V2 workflow called “${fileName}”, so this one is added as “${name}”.`);

  const personaNamesByKey = new Map(personas.map((item) => [item.key, item.name]));
  const overrides = new Map<string, WorkflowNodeExecutionOverride>();
  for (const node of workflow.graph.nodes) {
    if (node.kind !== "persona" || !node.executionOverride) continue;
    const { runner, model, effort, cleared } = fitExecution({ effort: null, ...node.executionOverride }, models);
    if (runner !== null && model !== null) overrides.set(node.id, { runner, model, ...(effort ? { effort } : {}) });
    for (const { code, what } of cleared) {
      warn(code, `This workflow runs “${personaNamesByKey.get(node.personaId)}” with ${what}, which isn't here. ${
        code === "effort_cleared" ? "It will use the default." : "It will use the Persona's own choice."}`);
    }
  }
  const draft = (rows: Rows): WorkflowDraftGraph => layoutMissingPositions({
    edges: workflow.graph.edges,
    nodes: workflow.graph.nodes.map((node) => {
      if (node.kind === "session_action") return { ...node, sessionActionId: rows.sessionActions.get(node.sessionActionId)! };
      if (node.kind !== "persona") return node;
      const { executionOverride: _asked, ...rest } = node;
      const override = overrides.get(node.id);
      return { ...rest, personaId: rows.personas.get(node.personaId)!, ...(override ? { executionOverride: override } : {}) };
    }),
  } satisfies WorkflowLayoutInput, null);

  // What the workflow would be once saved, checked as Publish checks it.
  const idsOf = (items: ReadonlyArray<{ key: string; decision: ShareDecision }>): Map<string, string> =>
    new Map(items.map((item, index) => [item.key, item.decision.kind === "reuse" ? item.decision.id : placeholderId(index)]));
  const ids: Rows = { personas: idsOf(personas), sessionActions: idsOf(sessionActions) };
  const row = { revision: 1, archivedAt: null, createdAt: 0, updatedAt: 0, builtin: false } as const;
  const personaRows = new Map<string, Persona>(allPersonas.map((one) => [one.id, one]));
  for (const item of personas) {
    const execution = executions.get(item.key);
    if (!execution) continue;
    const id = ids.personas.get(item.key)!;
    personaRows.set(id, {
      ...row, ...execution, id, name: item.name, normalizedName: normalizePersonaName(item.name), description: item.description,
      guidanceMarkdown: item.guidanceMarkdown, provenance: null, repositoryAccess: item.files === "offered" ? "read" : "none",
    });
  }
  const actionRows = new Map<string, SessionAction>(allActions.map((one) => [one.id, one]));
  for (const item of sessionActions) {
    if (item.decision.kind === "reuse") continue;
    const id = ids.sessionActions.get(item.key)!;
    actionRows.set(id, {
      ...row, id, name: item.name, normalizedName: normalizePersonaName(item.name), description: item.description,
      promptMarkdown: item.promptMarkdown, requiredSkillId: item.requiredSkillId, completion: item.completion,
    });
  }
  const graph = draft(ids);
  const problems = store.validateDraft(
    { draft: graph, completionPolicy: { kind: "none" }, engine: "v2" },
    { personas: [...personaRows.values()], sessionActions: [...actionRows.values()] },
  ).diagnostics.filter((item) => item.severity === "error").map((item) => item.message);
  const published = PublishedWorkflowGraphSchema.safeParse({
    edges: graph.edges,
    nodes: graph.nodes.map((node) => {
      if (node.kind === "persona") {
        const { personaId, ...rest } = node;
        return { ...rest, persona: personaSnapshotOf(personaRows.get(personaId)!) };
      }
      if (node.kind !== "session_action") return node;
      const { sessionActionId, ...rest } = node;
      return { ...rest, action: sessionActionSnapshotOf(actionRows.get(sessionActionId)!) };
    }),
  });
  // Each part was read as strictly as this already. Only the size of them all together is new.
  if (!published.success) {
    problems.push(`This workflow is too large to publish. Each judge gets its own copy of its Persona's text, and all of it together can be ${
      WORKFLOW_LIMITS.graphJsonBytes / 1_000} KB.`);
  }

  for (const { message } of workflowGraphWarnings(graph, {
    commands: workflowCommandReadiness(store.workflowCommandCatalog()), offeredSlots: offeredSlots(),
  })) warn("command_missing", message);
  if (workflow.settings.delivery === "live") {
    const policy = getWorkflowPolicy();
    if (!policy.liveEnabled) {
      warn("live_delivery", "This workflow types its findings into the session, but Live delivery is off here. Turn it on in Settings > Workflows before you bind it.");
    } else if (policy.repoAllowlist.length === 0) {
      warn("live_delivery", "This workflow types its findings into the session, but no repository is trusted for that here. Trust one in Settings > Trust before you bind it.");
    }
  }

  const actionNamesByKey = new Map(sessionActions.map((item) => [item.key, item.name]));
  const nodes = new Map(workflow.graph.nodes.map((node) => [node.id, node]));
  const stages = workflowStages(graph).map((members) => members.map(({ nodeId, kind }): ShareStageMember => {
    const node = nodes.get(nodeId)!;
    const override = overrides.get(nodeId);
    return {
      kind,
      name: node.kind === "persona" ? personaNamesByKey.get(node.personaId)!
        : node.kind === "session_action" ? actionNamesByKey.get(node.sessionActionId)!
        : node.kind === "check" ? workflowCommandName(node.slot) : node.id,
      ...(override ? { override } : {}),
      ...(node.kind === "persona" && node.recheckAfterRepair ? { recheckAfterRepair: true } : {}),
    };
  }));

  const shown: Omit<WorkflowSharePreview, "fingerprint"> = {
    exportedAt: share.exportedAt, appVersion: share.appVersion, name, fileName, description: workflow.description,
    settings: workflow.settings, stages, personas, sessionActions, warnings: uniqueBy(warnings, (item) => item.message),
    problems: uniqueBy(problems, (item) => item),
  };
  return { preview: { ...shown, fingerprint: sha256({ file: raw, shown }) }, draft, executions };
}

const uniqueBy = <T>(items: readonly T[], keyOf: (item: T) => string): T[] =>
  [...new Map(items.map((item) => [keyOf(item), item])).values()];

// ---- The import ----

export type ImportResult =
  | { status: "imported"; imported: WorkflowImported }
  /** Something here changed since the preview, so this is what would happen now. */
  | { status: "changed" | "blocked"; preview: WorkflowSharePreview }
  | { status: "not_offered" };

export function importShare(deps: ShareDeps, share: WorkflowShare, input: ImportWorkflow): ImportResult {
  const { result, release } = holdingEffects(() => inTransaction((): ImportResult => {
    const { preview, draft, executions } = planShare(deps, share, input.file);
    if (preview.fingerprint !== input.fingerprint) return { status: "changed", preview };
    if (preview.problems.length > 0) return { status: "blocked", preview };
    const allowed = new Set(input.allowFiles);
    for (const key of allowed) {
      if (preview.personas.find((item) => item.key === key)?.files !== "offered") return { status: "not_offered" };
    }

    const rows = { personas: new Map<string, string>(), sessionActions: new Map<string, string>() };
    const created = { personas: 0, sessionActions: 0 };
    for (const item of preview.personas) {
      if (item.decision.kind === "reuse") {
        rows.personas.set(item.key, item.decision.id);
        continue;
      }
      const { name, description, guidanceMarkdown } = item;
      const made = saved(deps.personas.create({
        name, description, guidanceMarkdown, ...executions.get(item.key)!, repositoryAccess: allowed.has(item.key) ? "read" : "none",
      }));
      rows.personas.set(item.key, made.persona.id);
      created.personas += 1;
    }
    for (const item of preview.sessionActions) {
      if (item.decision.kind === "reuse") {
        rows.sessionActions.set(item.key, item.decision.id);
        continue;
      }
      const { name, description, promptMarkdown, requiredSkillId, completion } = item;
      rows.sessionActions.set(item.key, saved(deps.sessionActions.create({ name, description, promptMarkdown, requiredSkillId, completion })).action.id);
      created.sessionActions += 1;
    }
    const { settings } = preview;
    const { workflow } = saved(deps.workflows.create({
      name: preview.name,
      description: preview.description,
      draft: draft(rows),
      completionPolicy: { kind: "none" },
      bindingDefaults: {
        triggerMode: settings.start === "manual" ? "manual" : "foreman_complete",
        deliveryMode: settings.delivery,
        maxRepairRounds: settings.maxRepairRounds,
        judgeRepairPolicy: { maxRounds: settings.judgeLimit.rounds, exhaustion: settings.judgeLimit.then },
      },
      engine: "v2",
    }));
    const { summary } = saved(deps.workflows.publish(workflow.id, workflow.draftRevision, undefined, undefined, { source: "library" }));
    return { status: "imported", imported: { summary, created } };
  }));
  release();
  return result;
}

/** The plan was checked in this transaction, so a refusal here is a fault, and undoes everything. */
function saved<T extends { ok: boolean }>(made: T): Extract<T, { ok: true }> {
  if (!made.ok) throw new Error(`An import could not be saved: ${(made as { reason?: string }).reason ?? "unknown"}`);
  return made as Extract<T, { ok: true }>;
}
