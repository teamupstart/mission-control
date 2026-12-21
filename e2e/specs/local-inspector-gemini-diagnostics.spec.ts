import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

test.use({ daemonEnv: { OPENAI_API_KEY: "fixture", ANTHROPIC_API_KEY: "fixture" } });

async function api<T>(
  daemon: DaemonHandle,
  path: string,
  data?: unknown,
  method = data === undefined ? "GET" : "POST",
): Promise<T> {
  const response = await fetch(daemon.baseURL + path, {
    method,
    ...(data === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(data) }),
  });
  expect(response.ok, `${path} ${response.status}: ${await response.clone().text()}`).toBe(true);
  return response.json();
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function screenshot(locator: Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const directory = artifactsDir("local-inspector-gemini-diagnostics");
  mkdirSync(directory, { recursive: true });
  await locator.screenshot({ path: join(directory, `${name}.png`) });
}

const inspectorGraph = {
  nodes: [
    { id: "session", kind: "session", position: { x: 0, y: 0 } },
    { id: "inspect", kind: "check", slot: "inspector", position: { x: 200, y: 0 } },
    { id: "pull-request", kind: "session_action", sessionActionId: "builtin:pull-request", position: { x: 400, y: 0 } },
    { id: "end", kind: "end", outcome: "Complete", position: { x: 600, y: 0 } },
  ],
  edges: [
    { id: "submit", source: "session", sourcePort: "submitted", target: "inspect", targetPort: "activate" },
    { id: "pass", source: "inspect", sourcePort: "pass", target: "pull-request", targetPort: "activate" },
    { id: "repair", source: "inspect", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    { id: "publish", source: "pull-request", sourcePort: "complete", target: "end", targetPort: "terminal" },
  ],
};

async function dispatchIdleSession(page: Page, daemon: DaemonHandle, prompt: string) {
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(prompt);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await expectContentClearsBorder(dialog);
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  let session: { id: string; cwd: string; state: string } | undefined;
  await expect.poll(async () => {
    const sessions = await api<Array<NonNullable<typeof session>>>(daemon, "/api/sessions");
    session = sessions.find((s) => s.state === "idle");
    return Boolean(session);
  }, { timeout: 30_000 }).toBe(true);
  return session!;
}

test.beforeEach(async ({ daemon }) => {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "pull-request-writing", enabled: false }, "PUT");
});

test("Local Inspector on Gemini shows actionable capability diagnostics in WorkflowRuns while gated and when flag-off", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "gemini-integration", enabled: true }, "PUT");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "local-inspector-opt-in", enabled: true }, "PUT");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "local-inspector-recovery", enabled: true }, "PUT");
  await api(daemon, "/api/inspector/config", {
    enabled: true,
    localReview: true,
    runner: "gemini",
    model: "gemini-2.5-pro",
  }, "PUT");
  await api(daemon, "/api/workflows/config", {
    liveEnabled: true,
    checksEnabled: true,
    repoAllowlist: [daemon.repo],
    defaultWorkflowId: null,
    checkCommands: [],
  }, "PUT");

  const session = await dispatchIdleSession(dashboard, daemon, "Verify Gemini Local Inspector diagnostics.");
  writeFileSync(join(session.cwd, "submitted.txt"), "gemini capability fixture\n");
  git(daemon.repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

  const { workflow } = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "Gemini Local Inspector diagnostics",
    draft: inspectorGraph,
  });
  const { version } = await api<{ version: { id: string } }>(
    daemon,
    `/api/workflows/${workflow.id}/publish`,
    { expectedDraftRevision: 1 },
  );
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: version.id,
    sessionId: session.id,
    deliveryMode: "preview",
    maxRepairRounds: 3,
  });

  // 1. Gemini integration ON, Local Inspector Gemini activation gate still OFF (Phase 2).
  const { run } = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${binding.id}/submit`,
    { requestId: "gemini-gated-run" },
  );
  await expect.poll(
    async () => (await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${run.id}`)).run.status,
    { timeout: 30_000 },
  ).toBe("blocked");

  await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
  const gatedCard = dashboard.getByRole("article").filter({ hasText: "Command · Local Inspector" });
  await expect(gatedCard).toBeVisible();
  await expect(gatedCard).toContainText(/Gemini/);
  await expect(gatedCard).toContainText(/Settings > Models/);
  await expect(gatedCard).not.toContainText("Check the missing evidence and submit a fresh snapshot");
  await screenshot(gatedCard, "gated-inspector");

  // 2. Gemini integration OFF while Inspector still stores runner: "gemini".
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "gemini-integration", enabled: false }, "PUT");
  writeFileSync(join(session.cwd, "submitted.txt"), "gemini flag-off fixture\n");
  await api(daemon, `/api/workflow-runs/${run.id}/resubmit`, { requestId: "gemini-flag-off-resubmit" });
  await expect.poll(async () => {
    const detail = await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${run.id}`);
    const latest = detail.attempts.filter((a) => a.nodeId === "inspect").at(-1);
    return latest && latest.state === "error" && (latest.error ?? "").includes("Settings > Feature flags");
  }, { timeout: 30_000 }).toBe(true);

  await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
  const flagOffCard = dashboard.getByRole("article").filter({ hasText: "Command · Local Inspector" }).last();
  await expect(flagOffCard).toBeVisible();
  await expect(flagOffCard).toContainText("Gemini integration preview is switched off");
  await expect(flagOffCard).toContainText("Settings > Feature flags");
  await expect(flagOffCard).toContainText("Settings > Models");
  await expect(flagOffCard).not.toContainText("Check the missing evidence and submit a fresh snapshot");
  await screenshot(flagOffCard, "flag-off-inspector");
});

test("repository-reading Persona configured on Gemini shows staged-accurate refusal copy in WorkflowRuns", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "gemini-integration", enabled: true }, "PUT");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "persona-repository-access", enabled: true }, "PUT");
  await api(daemon, "/api/llm/config", { runner: "gemini" }, "PUT");
  await api(daemon, "/api/workflows/config", {
    liveEnabled: true,
    checksEnabled: true,
    repoAllowlist: [daemon.repo],
    defaultWorkflowId: null,
    checkCommands: [],
  }, "PUT");

  const session = await dispatchIdleSession(dashboard, daemon, "Verify repository-reading Persona Gemini refusal.");
  writeFileSync(join(session.cwd, "submitted.txt"), "persona gemini refusal fixture\n");

  const persona = await api<{ id: string }>(daemon, "/api/personas", {
    name: "Gemini repo reviewer",
    guidanceMarkdown: "Read submitted.txt and verify it.",
    repositoryAccess: "read",
  });
  const personaGraph = {
    nodes: [
      { id: "session", kind: "session", position: { x: 0, y: 0 } },
      { id: "review", kind: "persona", personaId: persona.id, position: { x: 240, y: 0 } },
      { id: "end", kind: "end", outcome: "Complete", position: { x: 480, y: 0 } },
    ],
    edges: [
      { id: "submit", source: "session", sourcePort: "submitted", target: "review", targetPort: "activate" },
      { id: "pass", source: "review", sourcePort: "pass", target: "end", targetPort: "terminal" },
      { id: "fail", source: "review", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
    ],
  };
  const { workflow } = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "Gemini Persona refusal fixture",
    draft: personaGraph,
  });
  const { version } = await api<{ version: { id: string } }>(
    daemon,
    `/api/workflows/${workflow.id}/publish`,
    { expectedDraftRevision: 1 },
  );
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: version.id,
    sessionId: session.id,
    deliveryMode: "preview",
    maxRepairRounds: 2,
  });
  const { run } = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${binding.id}/submit`,
    { requestId: "persona-gemini-refusal" },
  );
  await expect.poll(
    async () => (await api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${run.id}`)).run.status,
    { timeout: 30_000 },
  ).toBe("blocked");

  await dashboard.goto(`${daemon.baseURL}/#/runs/${run.id}`);
  const personaCard = dashboard.getByRole("article").filter({ hasText: "Gemini repo reviewer" });
  await expect(personaCard).toBeVisible();
  await expect(personaCard).toContainText(
    "This Persona reads the repository, which currently requires Claude Code or Codex. Choose Claude Code or Codex for this Persona in Settings > Models or on the Persona.",
  );
  await expect(personaCard).not.toContainText("Gemini is supported for Local Inspector reviews only");
  await screenshot(personaCard, "persona-refusal");
});
