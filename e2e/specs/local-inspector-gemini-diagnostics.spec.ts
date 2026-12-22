import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { InspectorStatus } from "../../src/shared/types.ts";
import type { WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

const offline = {
  OPENAI_API_KEY: "fixture", ANTHROPIC_API_KEY: "fixture",
  GEMINI_API_KEY: "", GOOGLE_API_KEY: "", GOOGLE_GENAI_USE_VERTEXAI: "", AGY_ADC_AUTH: "",
};
test.use({ daemonEnv: offline });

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

async function configure(daemon: DaemonHandle, transport: "headless" | "sdk", model: string) {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "gemini-integration", enabled: true }, "PUT");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "local-inspector-opt-in", enabled: true }, "PUT");
  await api(daemon, "/api/llm/config", { geminiTransport: transport }, "PUT");
  await api(daemon, "/api/inspector/config", {
    enabled: true,
    localReview: true,
    runner: "gemini",
    model,
  }, "PUT");
}

async function submitReview(dashboard: Page, daemon: DaemonHandle) {
  test.setTimeout(120_000);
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

  const { run } = await api<{ run: { id: string } }>(
    daemon,
    `/api/workflow-bindings/${binding.id}/submit`,
    { requestId: "gemini-initial-run" },
  );
  const detail = () => api<WorkflowRunDetail>(daemon, `/api/workflow-runs/${run.id}`);
  const url = `${daemon.baseURL}/#/runs/${run.id}`;
  const card = dashboard.getByRole("article").filter({ hasText: "Command · Local Inspector" }).last();
  return { run, session, detail, url, card };
}

async function submitBlockedReview(dashboard: Page, daemon: DaemonHandle) {
  const review = await submitReview(dashboard, daemon);
  const { detail, url, card } = review;
  await expect.poll(async () => (await detail()).run.status, { timeout: 30_000 }).toBe("blocked");
  await dashboard.goto(url);
  await expect(card).toBeVisible();
  const error = (await detail()).attempts.find(attempt => attempt.nodeId === "inspect")?.error;
  expect(error).toBeTruthy();
  const diagnostic = card.getByText(error!, { exact: true });
  await expect(diagnostic).toBeVisible();
  expect(await diagnostic.evaluate(el => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(card).not.toContainText("Check the missing evidence and submit a fresh snapshot");
  return review;
}

const modelsNotice = (page: Page) => page.locator('[data-anchor="models/inspector"]').getByRole("status").filter({ hasText: "Local review" });
const status = async (daemon: DaemonHandle) =>
  (await api<InspectorStatus>(daemon, "/api/inspector/status")).localReviewCapability;

test("missing SDK credentials and disabled Gemini show actionable blockers in WorkflowRuns", async ({ dashboard, daemon }) => {
  await configure(daemon, "sdk", "gemini-2.5-pro");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "local-inspector-recovery", enabled: true }, "PUT");
  const { run, session, card } = await submitBlockedReview(dashboard, daemon);
  const capability = await status(daemon);
  await expect(card).toContainText(`${capability?.message} ${capability?.detail}`);
  await expect(card).toContainText("GEMINI_API_KEY");
  await screenshot(card, "missing-sdk");

  // Gemini integration OFF while Inspector still stores runner: "gemini".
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

test("repository-reading Persona configured on Gemini shows Local Inspector-only refusal copy in WorkflowRuns", async ({ dashboard, daemon }) => {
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
    "Repository-reading Personas currently require Claude Code or Codex (Gemini is supported for Local Inspector reviews only). Choose Claude Code or Codex for this Persona in Settings > Models or on the Persona.",
  );
  await screenshot(personaCard, "persona-refusal");
});

test.describe("missing prerequisites", () => {
  test.use({ daemonEnv: { ...offline, MISSION_AGY_BIN: "/missing-fixture/agy" } });

  test("Inspector stays selectable, switches transport live and links from Local review to Models", async ({ dashboard: page, daemon }) => {
    await configure(daemon, "headless", "gemini-2.5-pro");
    await api(daemon, "/api/inspector/config", { runner: "claude", model: "" }, "PUT");
    await page.goto(daemon.baseURL + "/#/settings/models");
    const provider = page.getByRole("combobox", { name: "Inspector Review provider" });
    await provider.selectOption("gemini");
    const notice = modelsNotice(page);
    await expect(notice).toContainText("requires the Antigravity CLI");
    await page.getByRole("combobox", { name: "Gemini transport" }).selectOption("sdk");
    await expect(notice).toContainText("GEMINI_API_KEY");
    await expect(provider).toHaveValue("gemini");
    await page.goto(daemon.baseURL + "/#/settings/inspector");
    await expect(page.getByText(/Codex and Gemini review the supplied diff/)).toBeVisible();
    const local = page.locator(".sc-card").filter({ hasText: "Local review blocked" });
    await expect(local).toContainText("read-only repository MCP tools");
    await expect(local).toContainText("GEMINI_API_KEY");
    await screenshot(local, "inspector-settings");
    const openModels = local.getByRole("button", { name: "Open it in Models →" });
    await expect(openModels).toHaveAccessibleDescription("Open Settings > Models and flash GitHub Inspector's row");
    await openModels.click();
    await expect(notice).toBeInViewport();
    await expect(notice).toContainText("GEMINI_API_KEY");
    await provider.selectOption("codex");
    await expect(notice).toHaveCount(0);
  });
});

test.describe("uncached Antigravity inventory", () => {
  test.use({ daemonEnv: { ...offline, FAKE_AGY_SIGNED_OUT: "1" } });

  test("distinguishes API model fallback from an unverified shipped model", async ({ dashboard: page, daemon }) => {
    await configure(daemon, "headless", "gemini-2.5-pro");
    await page.goto(daemon.baseURL + "/#/settings/models");
    const notice = modelsNotice(page);
    await expect(notice).toContainText(/not a shipped Antigravity CLI model.*will fall back/);
    await api(daemon, "/api/inspector/config", { model: "gemini-4-neon" }, "PUT");
    await expect(notice).toContainText(/not yet cached.*may fall back/);
    await expect(notice).toContainText("check your Antigravity sign-in");
  });
});

test("cached Antigravity inventory keeps model fallback visible after a passing review verifies sign-in", async ({ dashboard: page, daemon }) => {
  await configure(daemon, "headless", "gemini-4-neon");
  await api(daemon, "/api/harnesses/models?refresh=1");
  const models = daemon.baseURL + "/#/settings/models";
  await page.goto(models);
  const notice = modelsNotice(page);
  await expect(notice).toContainText("verify sign-in on the first Local Inspector review");
  await expect(notice).not.toContainText("fall back");

  await api(daemon, "/api/inspector/config", { model: "gemini-2.5-pro" }, "PUT");
  const fallback = /does not offer.*gemini-2\.5-pro.*fall back to the account's default model/;
  await expect(notice).toContainText(fallback);
  await expect(notice).toContainText("check your Antigravity sign-in");
  expect(await status(daemon)).toMatchObject({ status: "warning", authState: "unverified", blocksExecution: false });
  await screenshot(page.locator('[data-anchor="models/inspector"]'), "models-fallback");

  await page.goto(daemon.baseURL + "/#/fleet");
  writeFileSync(join(daemon.home, "repository-review-ready"), "ok");
  const { detail } = await submitReview(page, daemon);
  await page.goto(models);
  await expect.poll(async () => (await detail()).attempts.find(a => a.nodeId === "inspect")?.output,
    { timeout: 30_000 }).toMatchObject({ localInspector: { status: "passed" } });
  expect(await status(daemon)).toMatchObject({ transport: "headless", status: "warning", authState: "verified", blocksExecution: false });
  expect((await api<{ model: string }>(daemon, "/api/inspector/config")).model).toBe("gemini-2.5-pro");
  await expect(notice.filter({ hasNotText: /sign-in/i })).toContainText(fallback);
  await screenshot(page.locator('[data-anchor="models/inspector"]'), "models-fallback-verified");
});

test("Antigravity quota hold includes the reset and recovery guidance", async ({ dashboard, daemon }) => {
  await configure(daemon, "headless", "gemini-4-neon");
  writeFileSync(join(daemon.home, "repository-agy-state"), "quota");
  const { card } = await submitBlockedReview(dashboard, daemon);
  await expect(card).toContainText(/Antigravity quota is exhausted.*Quota resets around.*agy usage.*Settings > Models/);
  await screenshot(card, "quota");
});

for (const transport of ["headless", "sdk"] as const) {
  test.describe(transport, () => {
    const sdk = transport === "sdk";
    if (sdk) test.use({ daemonEnv: { ...offline, GEMINI_API_KEY: "fixture-key", MC_E2E_GEMINI_REVIEW_SDK: "1" } });

    test("rejected login warns in Settings, allows resubmission and clears after a passing review", async ({ dashboard: page, daemon }) => {
      await configure(daemon, transport, sdk ? "gemini-2.5-pro" : "gemini-4-neon");
      if (!sdk) await api(daemon, "/api/harnesses/models?refresh=1");
      const models = daemon.baseURL + "/#/settings/models";
      const notice = modelsNotice(page);
      await page.goto(models);
      await expect(notice).toContainText("first Local Inspector review");
      expect(await status(daemon)).toMatchObject({ transport, status: "ready", authState: "unverified", blocksExecution: false });
      await page.goto(daemon.baseURL + "/#/fleet");
      const state = join(daemon.home, "repository-agy-state");
      if (!sdk) writeFileSync(state, "login");
      const { run, session, detail, url, card } = await submitBlockedReview(page, daemon);
      await expect(card).toContainText(sdk ? "Gemini SDK authentication failed. Verify GEMINI_API_KEY" : "agy acp --login");
      await expect(card).toContainText("Settings > Models");
      await screenshot(card, transport + "-auth");
      await page.goto(models);
      await expect(notice).toContainText("Local review sign-in failed");
      await expect(notice).toContainText(sdk ? "Retrying a review" : "re-verifies Antigravity automatically");
      expect(await status(daemon)).toMatchObject({ transport, status: "unavailable", authState: "missing", blocksExecution: false });
      await screenshot(page.locator('[data-anchor="models/inspector"]'), transport + "-retry");
      writeFileSync(state, "ok");
      writeFileSync(join(daemon.home, "repository-login-repaired"), "ok");
      writeFileSync(join(daemon.home, "repository-review-ready"), "ok");
      writeFileSync(join(session.cwd, "submitted.txt"), "Gemini review after sign-in\n");
      await api(daemon, `/api/workflow-runs/${run.id}/resubmit`, { requestId: "after-login" });
      await expect.poll(async () => (await detail()).attempts.filter(a => a.nodeId === "inspect").at(-1)?.output,
        { timeout: 30_000 }).toMatchObject({ localInspector: { status: "passed" } });
      await expect(notice).toHaveCount(0);
      expect(await status(daemon)).toMatchObject({ transport, status: "ready", authState: "verified", blocksExecution: false });
      await page.goto(url);
      await expect(card).toContainText("Reviewed the submitted worktree with read-only repository access.");
      await screenshot(card, transport + "-passed");
    });
  });
}
