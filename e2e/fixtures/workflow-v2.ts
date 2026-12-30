import { mkdirSync } from "node:fs";
import { expect, type Locator, type Page } from "@playwright/test";
import type { Session, Task } from "../../src/shared/types.ts";
import type { UpdateWorkflowCommand } from "../../src/shared/protocol.ts";
import type { WorkflowCheckSlot, WorkflowCommandView } from "../../src/shared/workflow.ts";
import type { WorkflowV2RunDetails } from "../../src/shared/workflow-v2/details.ts";
import { stagedGraph } from "../../test/helpers/workflow-v2-graph.ts";
import { artifactsDir } from "./artifacts.ts";
import type { DaemonHandle } from "./daemon.ts";
import { setFeatureFlag } from "./feature-flags-advanced.ts";
import { WORKFLOWS_V2_FLAG_ID } from "./feature-flag-registry.ts";
import { api, dispatch } from "./session-control.ts";

/** Every V2 wait, a hundred times shorter: the sweep runs every 50 ms, and an idle session settles in 100. */
export const V2_FAST = { MISSION_WORKFLOWS_V2_TIME_SCALE: "0.01" };

export interface V2Workflow {
  name: string;
  /** The members, stage by stage: a judge by its name and the marker the fake Claude answers it by, a Command by its slot, or a step by its Library entry. */
  stages: Array<Array<{ name: string; marker: string } | { slot: WorkflowCheckSlot } | { name: string; action: string }>>;
  maxRepairRounds?: number;
  judgeRepairPolicy?: { maxRounds: number; exhaustion: "skip" | "pause" };
  deliveryMode?: "live" | "preview";
}

/** Turn the preview on, let this repository be typed into, and let Commands run in it. */
export async function allowV2(daemon: DaemonHandle): Promise<void> {
  await setFeatureFlag(daemon.baseURL, WORKFLOWS_V2_FLAG_ID, true);
  await api(daemon, "/api/workflows/config", { liveEnabled: true, checksEnabled: true, repoAllowlist: [daemon.repo] }, "PUT");
}

/** What the Library has for a Command, with these changes. */
export async function setCommand(daemon: DaemonHandle, slot: WorkflowCheckSlot, change: Partial<UpdateWorkflowCommand>): Promise<void> {
  const path = `/api/workflow-commands/${slot}`;
  const command = await api(daemon, path) as WorkflowCommandView;
  await api(daemon, path, { ...command, expectedRevision: command.revision, ...change }, "PUT");
}

/** A published V2 workflow, made through the routes the Library uses. Answers with its version id. */
export async function publishV2(daemon: DaemonHandle, input: V2Workflow): Promise<string> {
  return (await createV2(daemon, input)).versionId;
}

export async function createV2(daemon: DaemonHandle, input: V2Workflow): Promise<{ workflowId: string; versionId: string }> {
  const judges = new Map<string, string>();
  const steps = new Map<string, string>();
  for (const member of input.stages.flat()) {
    if ("slot" in member) continue;
    if ("action" in member) {
      steps.set(member.name, member.action);
      continue;
    }
    const { name, marker } = member;
    const persona = await api(daemon, "/api/personas", { name, guidanceMarkdown: `# ${name}\n\n${marker}` }) as { id: string };
    judges.set(name, persona.id);
  }
  const graph = stagedGraph(input.stages.map((stage) => stage.map((member) =>
    ("slot" in member ? { id: member.slot, kind: "check" as const, slot: member.slot }
      : "action" in member ? { id: member.name, kind: "session_action" as const } : member.name))));
  const created = await api(daemon, "/api/workflows", {
    name: input.name,
    engine: "v2",
    draft: {
      nodes: graph.nodes.map((node, index) => ({
        ...node,
        position: { x: index * 220, y: 0 },
        ...(node.kind === "persona" ? { personaId: judges.get(node.id) } : {}),
        ...(node.kind === "session_action" ? { sessionActionId: steps.get(node.id) } : {}),
        ...(node.kind === "end" ? { outcome: "Approved" } : {}),
      })),
      edges: graph.edges,
    },
    bindingDefaults: {
      triggerMode: "foreman_complete",
      deliveryMode: input.deliveryMode ?? "live",
      maxRepairRounds: input.maxRepairRounds ?? 5,
      ...(input.judgeRepairPolicy ? { judgeRepairPolicy: input.judgeRepairPolicy } : {}),
    },
  }) as { workflow: { id: string } };
  const { version } = await api(daemon, `/api/workflows/${created.workflow.id}/publish`, { expectedDraftRevision: 1 }) as { version: { id: string } };
  return { workflowId: created.workflow.id, versionId: version.id };
}

/** A task that names a V2 workflow, dispatched like any other. Nothing binds it by hand. */
export async function dispatchV2(daemon: DaemonHandle, title: string, workflowId: string, options: { also?: string; extraRepoRoots?: string[] } = {}): Promise<Task> {
  return api(daemon, "/api/tasks", {
    repoRoot: daemon.repo, extraRepoRoots: options.extraRepoRoots ?? [], title, kind: "ship", agent: "claude", workflowId,
    intent: `Write work.txt. E2E_SUBMIT_WORK ${options.also ?? ""}`,
  }) as Promise<Task>;
}

/** A session with a V2 workflow bound to it, before it has handed anything in. */
export async function bindV2(daemon: DaemonHandle, name: string, workflow: V2Workflow): Promise<Session> {
  const workflowVersionId = await publishV2(daemon, workflow);
  const session = await dispatch(daemon, name);
  await api(daemon, "/api/workflow-bindings", { workflowVersionId, sessionId: session.id });
  return session;
}

/**
 * Ask the session for its work. The fake agent writes a file and calls the real `submit_work`.
 *
 * `E2E_STEER_KEEP` has the fake classifier read this as steering. Without it the message opens an
 * intent card, which rightly holds the findings until somebody answers it.
 */
export async function askForWork(daemon: DaemonHandle, session: Session, also = ""): Promise<void> {
  await tell(daemon, session, `Write work.txt and hand it in. E2E_SUBMIT_WORK ${also}`);
}

/** Write to a session as you would, without opening an intent card. */
export async function tell(daemon: DaemonHandle, session: Session, text: string): Promise<void> {
  await api(daemon, `/api/sessions/${encodeURIComponent(session.id)}/send`, { text: `${text.trim()} E2E_STEER_KEEP`, submit: true, origin: "human" });
}

/** Open the newest run of a workflow the way a person does, from the list in Runs. */
export async function openRun(page: Page, daemon: DaemonHandle, workflowName: string): Promise<Locator> {
  await page.goto(`${daemon.baseURL}/#/runs`);
  await page.getByRole("button", { name: new RegExp(`${workflowName} \\(V2\\)`) }).first().click();
  const run = page.getByRole("article", { name: `${workflowName} run` });
  await expect(run).toBeVisible();
  return run;
}

/** What the daemon says about the run the page has open. */
export async function detailsOf(page: Page, daemon: DaemonHandle): Promise<WorkflowV2RunDetails> {
  const id = /#\/runs\/([^/?]+)/.exec(page.url())?.[1];
  return api(daemon, `/api/workflows-v2/runs/${id}`) as Promise<WorkflowV2RunDetails>;
}

export async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const button = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await button.click({ timeout: 3_000 });
    await expect(inbox).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

/** Screenshots for the pull request, only when asked for. */
export function capturer(topic: string): (page: Page, target: Locator | Page, name: string) => Promise<void> {
  const folder = artifactsDir(topic);
  return async (page, target, name) => {
    if (!process.env.MC_E2E_EVIDENCE) return;
    mkdirSync(folder, { recursive: true });
    await page.mouse.move(0, 0);
    await target.screenshot({ path: `${folder}${name}.png` });
  };
}
