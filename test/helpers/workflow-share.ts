import { rmSync } from "node:fs";
import { Hono } from "hono";
import type { ProviderModelCatalogIds } from "../../src/shared/model.ts";
import { NEW_WORKFLOW_DRAFT, type CreatePersona } from "../../src/shared/protocol.ts";
import type { WorkflowShare, WorkflowSharePreview } from "../../src/shared/workflow-v2/share.ts";
import type { WorkflowBindingDefaults, WorkflowCheckSlot, WorkflowDraftGraph, WorkflowNodeExecutionOverride } from "../../src/shared/workflow.ts";
import { stagedGraph } from "./workflow-v2-graph.ts";

// A Mission Control home with nothing in it, its Library, and the routes that share workflows.
// The test file sets MISSION_HOME before it calls this.

export type ShareMember =
  | { persona: string; override?: WorkflowNodeExecutionOverride; recheck?: boolean }
  | { action: string }
  | { slot: WorkflowCheckSlot };

let open: { stop: () => Promise<void> } | null = null;

/** Every call is another home: the database of the one before is gone. */
export async function emptyHome() {
  const { DB_PATH } = await import("../../src/server/config.ts");
  const { closeDb } = await import("../../src/server/db.ts");
  const { applyFeatureFlagIntent } = await import("../../src/server/feature-flags/index.ts");
  const { PERSONA_REPOSITORY_ACCESS_FLAG_ID, WORKFLOWS_V2_FLAG_ID } = await import("../../src/shared/feature-flag-registry.ts");
  const { Registry } = await import("../../src/server/registry.ts");
  const { patchWorkflowPolicy } = await import("../../src/server/workflows/config.ts");
  const { WorkflowCommandManager } = await import("../../src/server/workflows/commands.ts");
  const { WorkflowManager } = await import("../../src/server/workflows/manager.ts");
  const { PersonaManager } = await import("../../src/server/workflows/personas.ts");
  const { SessionActionManager } = await import("../../src/server/workflows/session-actions.ts");
  const { registerWorkflowShareRoutes } = await import("../../src/server/workflows-v2/share-routes.ts");

  await open?.stop();
  closeDb();
  for (const file of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) rmSync(file, { force: true });
  const flags = {
    v2: (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled }),
    files: (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: PERSONA_REPOSITORY_ACCESS_FLAG_ID, enabled }),
  };
  flags.v2(true);
  flags.files(true);
  patchWorkflowPolicy({ liveEnabled: true, repoAllowlist: ["/work/app"] });

  const registry = new Registry();
  const workflows = new WorkflowManager(registry);
  const personas = new PersonaManager(registry, workflows.store);
  const sessionActions = new SessionActionManager(registry, workflows.store);
  const commands = new WorkflowCommandManager(registry, workflows.store);
  /** What each provider says it has. Left out is not known. */
  const known: { models: ProviderModelCatalogIds | undefined; ask: () => void } = { models: undefined, ask: () => undefined };
  const app = new Hono();
  app.onError((error, c) => c.json({ error: error.message }, 500));
  registerWorkflowShareRoutes(app, () => ({ workflows, personas, sessionActions, models: () => known.models, askModels: async () => known.ask() }));
  const request = async <T = Record<string, unknown>>(path: string, body?: unknown): Promise<{ status: number; body: T & { error?: string; code?: string } }> => {
    const res = await app.request(`http://localhost${path}`, body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as T & { error?: string; code?: string } };
  };

  const home = {
    flags, registry, workflows, personas, sessionActions, commands, known, request,
    persona: (name: string, over: Partial<CreatePersona> = {}) => {
      const made = personas.create({
        name, description: `About ${name}.`, guidanceMarkdown: `# ${name}\n\nJudge it.\n`, runner: null, model: null, effort: null, ...over,
      });
      if (!made.ok) throw new Error(made.reason);
      return made.persona;
    },
    action: (name: string, over: Partial<Parameters<typeof sessionActions.create>[0]> = {}) => {
      const made = sessionActions.create({
        name, description: "", promptMarkdown: `Do ${name}.`, requiredSkillId: null, completion: { kind: "session_turn" }, ...over,
      });
      if (!made.ok) throw new Error(made.reason);
      return made.action;
    },
    workflow: (name: string, stages: ShareMember[][], defaults: Partial<WorkflowBindingDefaults> = {}) => {
      const members = new Map<string, ShareMember>();
      const graph = stagedGraph(stages.map((stage) => stage.map((member) => {
        const id = `n${members.size + 1}`;
        members.set(id, member);
        return "slot" in member ? { id, kind: "check", slot: member.slot } : { id, kind: "action" in member ? "session_action" : "persona" };
      })));
      const draft = {
        edges: graph.edges,
        nodes: graph.nodes.map((node, index) => {
          const member = members.get(node.id);
          return {
            ...node, position: { x: index * 100, y: 0 },
            ...(member && "persona" in member ? {
              personaId: member.persona,
              ...(member.override ? { executionOverride: member.override } : {}),
              ...(member.recheck ? { recheckAfterRepair: true } : {}),
            } : {}),
            ...(member && "action" in member ? { sessionActionId: member.action } : {}),
            ...(node.kind === "end" ? { outcome: "Complete" } : {}),
          };
        }),
      } as WorkflowDraftGraph;
      const made = workflows.create({
        name, description: `About ${name}.`, engine: "v2", completionPolicy: { kind: "none" }, draft: stages.length > 0 ? draft : NEW_WORKFLOW_DRAFT,
        bindingDefaults: { triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 7, judgeRepairPolicy: { maxRounds: 4, exhaustion: "pause" }, ...defaults },
      });
      if (!made.ok) throw new Error(made.reason);
      return made.workflow;
    },
    publish: (id: string) => {
      const published = workflows.publish(id, workflows.store.getWorkflow(id)!.draftRevision);
      if (!published.ok) throw new Error(published.reason);
      return published.version;
    },
    share: async (id: string, version?: number): Promise<WorkflowShare> => {
      const { status, body } = await request<WorkflowShare>(`/api/workflows/${id}/share${version ? `?version=${version}` : ""}`);
      if (status !== 200) throw new Error(body.error);
      return body;
    },
    preview: async (file: unknown): Promise<WorkflowSharePreview> => {
      const { status, body } = await request<WorkflowSharePreview>("/api/workflows/import/preview", { file });
      if (status !== 200) throw new Error(body.error);
      return body;
    },
    /** Look at a file and add it as it was shown. */
    import: async (file: unknown, allowFiles: string[] = []) => {
      const { fingerprint } = await home.preview(file);
      const { status, body } = await request<{ summary: { id: string; name: string }; created: { personas: number; sessionActions: number } }>(
        "/api/workflows/import", { file, fingerprint, allowFiles });
      if (status !== 201) throw new Error(body.error);
      return { ...body, workflow: workflows.store.getWorkflow(body.summary.id)! };
    },
    /** How many rows of its own the Library has. */
    counts: () => ({
      personas: workflows.store.personaCatalog().filter((item) => !item.builtin).length,
      sessionActions: workflows.store.sessionActionCatalog().filter((item) => !item.builtin).length,
      workflows: workflows.store.listWorkflows(true).filter((item) => !item.builtin).length,
    }),
    stop: () => workflows.stop(),
  };
  open = home;
  return home;
}

export type ShareHome = Awaited<ReturnType<typeof emptyHome>>;
