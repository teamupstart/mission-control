import { mkdirSync } from "node:fs";

import type { Locator, Page } from "@playwright/test";

import { artifactsDir } from "./artifacts.ts";
import type { DaemonHandle } from "./daemon.ts";
import { withDaemonDb } from "./daemon-db.ts";
import { expect } from "./test.ts";

// Shared steps for the Copilot console specs (Phase 3 of `docs/plans/copilot/`). Copilot runs on
// the fake Claude Agent SDK from `fake-agents.ts`, so no model tokens are spent.

export const COPILOT_PROFILE_ID = "builtin:copilot";

export async function daemonApi<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

interface LiveCopilot {
  runId: string;
  taskId: string;
  sessionId: string;
}

/** Turn the `copilot` flag on and wait for the supervisor's run to be running with a session. */
export async function startCopilot(daemon: DaemonHandle): Promise<LiveCopilot> {
  await daemonApi(daemon, "/api/feature-flags", { kind: "flag", id: "copilot", enabled: true }, "PUT");
  let live: LiveCopilot | null = null;
  await expect.poll(async () => {
    const run = withDaemonDb(daemon, (db) => db.prepare(
      "SELECT id, task_id FROM resident_runs WHERE profile_id = ? AND ended_at IS NULL AND launch_state != 'failed'",
    ).get(COPILOT_PROFILE_ID)) as { id: string; task_id: string } | undefined;
    if (!run) return null;
    const tasks = await daemonApi<Array<{ id: string; status: string; sessionId: string | null }>>(daemon, "/api/tasks");
    const task = tasks.find((candidate) => candidate.id === run.task_id);
    if (task?.status !== "running" || !task.sessionId) return null;
    live = { runId: run.id, taskId: run.task_id, sessionId: task.sessionId };
    return "running";
  }, { timeout: 60_000 }).toBe("running");
  return live!;
}

/** Wait until Copilot's opening turn has finished, so the session is idle before a spec speaks. */
export async function waitForCopilotIdle(daemon: DaemonHandle, sessionId: string): Promise<void> {
  await expect.poll(async () => {
    const sessions = await daemonApi<Array<{ id: string; state: string; workCycle?: { active: boolean } }>>(daemon, "/api/sessions");
    const session = sessions.find((candidate) => candidate.id === sessionId);
    return session ? session.state === "idle" && !session.workCycle?.active : false;
  }, { timeout: 30_000 }).toBe(true);
}

/** Put the UI config the spec needs in place before the page loads it. */
export async function setUiConfig(page: Page, daemon: DaemonHandle, patch: Record<string, unknown>): Promise<void> {
  await daemonApi(daemon, "/api/ui/config", patch, "PUT");
  await page.evaluate((config) => {
    const raw = JSON.parse(window.localStorage.getItem("mission-control.ui") ?? "{}") as Record<string, unknown>;
    window.localStorage.setItem("mission-control.ui", JSON.stringify({ ...raw, ...config }));
  }, patch);
}

export const copilotRegion = (page: Page): Locator => page.getByRole("region", { name: "Copilot", exact: true });

/** Screenshots for the pull request, written only when `MC_E2E_EVIDENCE` is set. */
export function evidence(topic: string): (target: Locator | Page, name: string) => Promise<void> {
  const dir = artifactsDir(topic);
  return async (target, name) => {
    if (!process.env.MC_E2E_EVIDENCE) return;
    mkdirSync(dir, { recursive: true });
    const page = "page" in target ? target.page() : target;
    await page.mouse.move(0, 0);
    await target.screenshot({ path: `${dir}${name}.png`, animations: "disabled" });
    // oxlint-disable-next-line no-console
    console.log(`CAPTURED e2e/.artifacts/${topic}/${name}.png`);
  };
}
