import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "./test.ts";
import type { DaemonHandle } from "./daemon.ts";
import type { ManagedPlanRevision } from "../../src/shared/managed-plans.ts";
import type { Session, Task } from "../../src/shared/types.ts";

const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();

export async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

export async function finalBundle(daemon: DaemonHandle) {
  const config = await fetch(`${daemon.baseURL}/api/skills/config`, { method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ planStorage: "local", enabled: true, skills: { "html-plans": true } }) });
  expect(config.ok).toBe(true);
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: "Plan a documentation update", intent: "Plan a documentation update",
    kind: "plan", agent: "claude", runtime: "sdk", workflowId: null,
  });
  let session!: Session;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id)!;
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");

  const post = (route: string, body: object) => fetch(`${daemon.baseURL}${route}`, { method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({ env: {}, sessionId: session.id, cwd: session.cwd, ...body }) });
  const save = async (expectedRevision: number, heading: string, planId?: string) => {
    const response = await post("/mcp/plans/save", { repoSlot: "repo-01", slug: "documentation", planId, requestId: randomUUID(), expectedRevision, files: [
      { name: "plan.md", content: `# ${heading}` }, { name: "plan.html", content: `<h1>${heading}</h1>` },
    ] });
    expect(response.status, await response.clone().text()).toBe(200);
    return await response.json() as ManagedPlanRevision;
  };
  const ask = async (planId: string, revision: number) => {
    const response = await post("/mcp/v2/reviews", { kind: "plan-decisions", title: `Approve documentation plan revision ${revision}`,
      body: "Review the complete bundle.", managedPlan: { repoSlot: "repo-01", planId, revision } });
    expect(response.status, await response.clone().text()).toBe(200);
    return await response.json() as { id: string; wait?: string };
  };

  return { post, save, ask };
}
