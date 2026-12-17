import { build } from "esbuild";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { Session, Task } from "../../src/shared/types.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { test as base, expect } from "../fixtures/test.ts";

const flag = "factory-droid-preview";
const key = "offline-factory-fixture-key";
const test = base.extend<{ verifiedFixture: boolean }>({
  verifiedFixture: [false, { option: true }],
  daemonEnv: async ({ verifiedFixture }, provide) => {
    const id = randomUUID();
    const binary = join(process.cwd(), "dist/server", `e2e-droid-${id}.mjs`);
    const outfile = join(process.cwd(), "dist/server", `e2e-factory-${id}.mjs`);
    writeFileSync(binary, `#!${process.execPath}\n${readFileSync("e2e/fixtures/factory-droid.mjs", "utf8")}`, { mode: 0o700 });
    try {
      if (verifiedFixture) {
        await build({
          entryPoints: ["src/server/index.ts"], outfile, bundle: true, platform: "node", format: "esm", target: "node22",
          mainFields: ["module", "main"], alias: { "@shared": "./src/shared" },
          banner: { js: "import{createRequire as __mcCreateRequire}from'node:module';const require=__mcCreateRequire(import.meta.url);" },
          plugins: [{ name: "fixture-release-boundary", setup(plugin) {
            // Only this fixture bundle can exercise the launch. The shipped code has no bypass.
            plugin.onLoad({ filter: /harness\/factory-release\.ts$/ }, () => ({
              loader: "js", contents: "export function factoryDispatchReleaseVerified() { return true; }",
            }));
          } }],
        });
      }
      await provide({ MISSION_DROID_BIN: binary, ...(verifiedFixture ? { MC_E2E_FEATURE_FLAGS_BUNDLE: outfile } : {}) });
    } finally {
      rmSync(binary, { force: true });
      rmSync(outfile, { force: true });
    }
  },
});

async function captureActivity(page: Page, name: string) {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  const dir = "e2e/.artifacts/factory-live-activity";
  mkdirSync(dir, { recursive: true });
  await page.locator(".console-detail").screenshot({ path: join(dir, `${name}.png`) });
}

async function openDocument(page: Page, repo: string) {
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(repo);
  await page.keyboard.press("Escape");
  await dialog.getByRole("combobox", { name: "Kind", exact: true }).selectOption("document");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  return dialog;
}

function records(home: string): Array<{ method: string; pid?: number; cwd?: string; home?: string; params?: { sessionId: string; modelId?: string; reasoningEffort?: string; mcpServers?: Array<{ name: string; env: Record<string, string> }> }; result?: unknown }> {
  const file = join(home, "factory-fixture.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
}

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

async function post(baseURL: string, path: string, data: unknown) {
  return fetch(baseURL + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
}

test("Setup readiness and a switched-on flag do not release the shipped Droid preview", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.home, "FACTORY_API_KEY"), key, { mode: 0o600 });
  const input = { kind: "document", repoRoot: daemon.repo, title: "Refused Droid", intent: "Say hello", agent: "factory", workflowId: null };
  await setFeatureFlag(daemon.baseURL, "editable-intent", false);
  expect((await post(daemon.baseURL, "/api/tasks", input)).status).toBe(400);
  await setFeatureFlag(daemon.baseURL, flag, true);
  const catalogs = await page.request.get(`${daemon.baseURL}/api/harnesses/models?refresh=1`);
  expect(catalogs.ok()).toBe(true);
  expect((await catalogs.json()).factory.choices).toEqual([]);
  const response = await post(daemon.baseURL, "/api/tasks", input);
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("Factory Droid is unavailable");
  const dialog = await openDocument(page, daemon.repo);
  await expect(dialog.getByRole("option", { name: "Factory Droid" })).toHaveCount(0);
  expect(records(daemon.home)).toEqual([]);
});

test.describe("offline verified release boundary", () => {
  test.use({ verifiedFixture: true });

  test("dispatches a pinned Droid, answers in Attention, and resumes without replay", async ({ dashboard: page, daemon }) => {
    test.setTimeout(90_000);
    const input = { kind: "document", repoRoot: daemon.repo, title: "Droid startup refusal", intent: "Say hello", agent: "factory", workflowId: null };
    writeFileSync(join(daemon.home, "FACTORY_API_KEY"), key, { mode: 0o600 });
    await setFeatureFlag(daemon.baseURL, "editable-intent", false);
    await setFeatureFlag(daemon.baseURL, flag, true);
    expect((await post(daemon.baseURL, "/api/tasks", { ...input, kind: "chat" })).ok).toBe(false);
    expect((await post(daemon.baseURL, "/api/tasks", { ...input, runtime: "terminal" })).ok).toBe(false);
    expect((await post(daemon.baseURL, "/api/tasks", { ...input, extraRepoRoots: [daemon.secondRepo] })).ok).toBe(false);
    writeFileSync(join(daemon.home, "factory-refuse"), "");
    const rejected = await post(daemon.baseURL, "/api/tasks", input);
    expect(rejected.ok, await rejected.clone().text()).toBe(true);
    const failed = await rejected.json() as Task;
    const taskById = async (id: string) => ((await (await fetch(daemon.baseURL + "/api/tasks")).json()) as Task[]).find((task) => task.id === id);
    await expect.poll(async () => (await taskById(failed.id))?.status, { timeout: 20_000 }).toBe("failed");
    const refusal = records(daemon.home).find((entry) => entry.method === "droid.initialize_session")!;
    expect(alive(refusal.pid!)).toBe(false);
    expect(existsSync(refusal.home!)).toBe(false);
    await expect.poll(async () => (await taskById(failed.id))?.worktreePath, { timeout: 30_000 }).toBeNull();
    rmSync(join(daemon.home, "factory-refuse"));

    const dialog = await openDocument(page, daemon.repo);
    await expectContentClearsBorder(dialog);
    await dialog.getByLabel("Agent").selectOption("factory");
    await expect(dialog.getByRole("button", { name: "Add to backlog" })).toHaveCount(0);
    const model = dialog.getByRole("combobox", { name: /^Model/ });
    await expect(model.getByRole("option", { name: "Unavailable fixture model" })).toHaveCount(0);
    await model.selectOption("custom:fixture");
    const effort = dialog.getByRole("combobox", { name: /^Effort for dispatched/ });
    await expect(effort.getByRole("option", { name: "low", exact: true })).toHaveCount(0);
    await effort.selectOption("high");
    await dialog.getByPlaceholder("What should this agent do?").fill("request fixture approval");
    await model.selectOption("");
    await expect(effort).toHaveValue("");
    await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
    await model.selectOption("custom:fixture");
    await effort.selectOption("high");
    await setFeatureFlag(daemon.baseURL, flag, false);
    await expect(dialog.getByRole("option", { name: "Factory Droid (unavailable)" })).toHaveAttribute("disabled", "");
    await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeDisabled();
    expect((await post(daemon.baseURL, "/api/tasks", input)).status).toBe(400);
    await setFeatureFlag(daemon.baseURL, flag, true);
    await expect(model).toHaveValue("custom:fixture");
    await expect(effort).toHaveValue("high");
    const created = page.waitForResponse((response) => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
    await dialog.getByRole("button", { name: "Dispatch now" }).click();
    const response = await created;
    expect(response.ok(), await response.text()).toBe(true);
    const task = await response.json() as Task;
    const sessionForTask = async () => ((await (await fetch(daemon.baseURL + "/api/sessions")).json()) as Session[]).find((session) => session.task?.id === task.id);
    await expect.poll(async () => (await sessionForTask())?.paneDialog?.operatorInboxOnly).toBe(true);
    const session = (await sessionForTask())!;
    const launch = records(daemon.home).filter((entry) => entry.method === "droid.initialize_session").at(-1)!;
    expect(launch.cwd).toBe((await taskById(task.id))?.worktreePath);
    expect(launch.cwd).not.toBe(daemon.repo);
    expect(launch.params).toMatchObject({ sessionId: session.agentSessionId, modelId: "custom:fixture", reasoningEffort: "high" });
    expect(session.runtime).toBe("sdk");
    // Only Mission's own server, bound to this session and held to the declared subset, with no Factory key.
    expect(launch.params?.mcpServers).toHaveLength(1);
    expect(launch.params?.mcpServers?.[0]).toMatchObject({ name: "mission-control", env: {
      MISSION_SESSION_ID: session.id, MISSION_MCP_ALLOWED_CALLS: "report_status,report_blocker,clear_blocker", FACTORY_API_KEY: "",
    } });
    const sessionRow = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title });
    await sessionRow.click();
    const partial = page.getByText("Droid is checking the workspace.", { exact: true });
    await expect(partial).toBeVisible();
    await expect(page.getByText("Droid checked the assigned workspace.", { exact: true })).toHaveCount(0);
    const rail = page.getByRole("region", { name: "Conversation rail" });
    await expect(rail.getByText("Invoked", { exact: true })).toBeVisible();
    const reopened = await page.context().newPage();
    try {
      await reopened.goto(`${daemon.baseURL}/#/fleet`);
      await reopened.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
      await expect(reopened.getByText("Droid is checking the workspace.", { exact: true })).toBeVisible();
      await expect(reopened.getByText("Droid is checking the workspace.", { exact: true })).toHaveCount(1);
    } finally {
      await reopened.close();
    }
    await expect(page.locator(".console-detail .pane-dialog")).toHaveCount(0);
    await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
    const inbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expectContentClearsBorder(inbox);
    await inbox.getByRole("option", { name: /Allow Factory Droid to perform/ }).click();
    await inbox.getByRole("button", { name: /Allow once/ }).click();
    await expect.poll(() => records(daemon.home).filter((entry) => entry.method === "answer").map((entry) => entry.result))
      .toEqual([{ selectedOption: "proceed_once" }]);
    await page.keyboard.press("Escape");
    await expect(rail.getByText("Output received", { exact: true })).toBeVisible();
    await expect(page.getByText("Droid is checking the workspace. The command returned output.", { exact: true })).toBeVisible();
    await expect(rail.getByText("Failed (exit code 7)", { exact: true })).toHaveCount(0);
    await captureActivity(page, "01-live-output");
    writeFileSync(join(daemon.home, "factory-release-result"), "");
    const final = page.getByText("Droid checked the assigned workspace.", { exact: true });
    await expect(final).toBeVisible();
    await expect(final).toHaveCount(1);
    await expect(partial).toHaveCount(0);
    await expect(rail.getByText("Failed (exit code 7)", { exact: true })).toBeVisible();
    await expect(page.locator(".transcript-log").getByText("Failed (exit code 7)", { exact: true })).toBeVisible();
    await expect(page.getByText("fixture raw tool output")).toHaveCount(0);
    await captureActivity(page, "02-confirmed-tool-failure");

    const interrupted = await post(daemon.baseURL, `/api/sessions/${session.id}/send`, { text: "request fixture approval before restart" });
    expect(interrupted.ok, await interrupted.text()).toBe(true);
    await expect.poll(async () => (await sessionForTask())?.paneDialog?.requestId).not.toBeUndefined();
    const interruptedId = (await sessionForTask())!.paneDialog!.requestId;
    await daemon.shutdown();
    expect(alive(launch.pid!)).toBe(false);
    expect(existsSync(launch.home!)).toBe(true);
    await daemon.restart();
    await expect.poll(async () => (await sessionForTask())?.agentSessionId).toBe(session.agentSessionId);
    await expect.poll(async () => (await sessionForTask())?.state).toBe("idle");
    expect(records(daemon.home).filter((entry) => entry.method === "droid.add_user_message")).toHaveLength(2);
    const resumed = records(daemon.home).find((entry) => entry.method === "droid.load_session")!;
    expect(resumed.params?.sessionId).toBe(session.agentSessionId);
    expect(resumed.home).toBe(launch.home);
    expect(resumed.params?.mcpServers).toHaveLength(1);
    expect(resumed.params?.mcpServers?.[0]).toMatchObject({ name: "mission-control", env: {
      MISSION_SESSION_ID: session.id, MISSION_MCP_ALLOWED_CALLS: "report_status,report_blocker,clear_blocker", FACTORY_API_KEY: "",
    } });

    const sent = await post(daemon.baseURL, `/api/sessions/${session.id}/send`, { text: "request fixture approval again" });
    expect(sent.ok, await sent.text()).toBe(true);
    await expect.poll(async () => (await sessionForTask())?.paneDialog?.requestId).not.toBeUndefined();
    const stale = await post(daemon.baseURL, `/api/sessions/${session.id}/select-option`, {
      requestId: interruptedId, number: 1, label: "Allow once",
    });
    expect(stale.status).toBe(409);
    expect(records(daemon.home).filter((entry) => entry.method === "answer")).toHaveLength(1);
    const stopped = await post(daemon.baseURL, `/api/sessions/${session.id}/kill`, {});
    expect(stopped.ok, await stopped.text()).toBe(true);
    await expect.poll(sessionForTask, { timeout: 20_000 }).toBeUndefined();
    expect(alive(resumed.pid!)).toBe(false);
    expect(existsSync(resumed.home!)).toBe(true);
  });
});
