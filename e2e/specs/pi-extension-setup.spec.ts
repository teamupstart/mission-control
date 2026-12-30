import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readlinkSync, chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { test, expect } from "../fixtures/test.ts";
import { openSetupFamily } from "../fixtures/setup-panel.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { testTempRoot } from "../../test/temp-root.mjs";

test.use({ viewport: { width: 1440, height: 1100 }, daemonEnv: { MISSION_POLL_MS: "300", MISSION_PI_EXTENSION: resolve("dist/pi-integration/extension.js") } });
test.describe.configure({ timeout: 120_000 });

// Opt-in source-mapped browser coverage for the focused review proof. Ordinary runs
// neither collect coverage nor write these artifacts. Build the web bundle with --sourcemap.
const coverageDir = process.env.MC_E2E_COVERAGE_DIR;
test.beforeEach(async ({ page }) => {
  if (coverageDir) await page.coverage.startJSCoverage({ resetOnNavigation: false });
});
test.afterEach(async ({ page }, info) => {
  if (!coverageDir) return;
  const coverage = await page.coverage.stopJSCoverage();
  mkdirSync(coverageDir, { recursive: true });
  writeFileSync(join(coverageDir, `${info.testId.replaceAll(/[^a-z0-9-]/gi, "_")}.json`), JSON.stringify(coverage));
});

test("Setup installs and repairs Pi from its bundled generation without a repository command", async ({ daemon, page }) => {
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(page, "extensions");
  const install = page.getByRole("button", { name: "Install Pi integration" });
  const repair = page.getByRole("button", { name: "Repair Pi integration" });
  await expect(install).toBeVisible();
  const evidence = artifactsDir("pi-extension-setup"); mkdirSync(evidence, { recursive: true });
  await page.mouse.move(0, 0);
  await page.locator(".setup-panel").screenshot({ path: join(evidence, "first-install.png") });
  await Promise.all([page.waitForResponse(r => r.url().endsWith("/api/setup/install") && r.ok()), install.click()]); await expect(install).toHaveCount(0);
  const link = join(daemon.home, "pi-extensions", "mission-control.js");
  const target = readlinkSync(link);
  expect(target.startsWith(join(daemon.home, "integrations", "pi"))).toBe(true);
  expect(JSON.parse(readFileSync(join(daemon.home, "pi-extension.json"), "utf8")).enabled).toBe(true);
  // A deleted legacy build is still owned. Re-check reports it; the explicit repair publishes.
  rmSync(link); symlinkSync(join(daemon.home, "deleted/dist/pi-extension/index.js"), link);
  await page.getByRole("button", { name: "Re-check" }).click();
  const warning = page.getByRole("article").filter({ has: page.locator("strong", { hasText: /^Pi extension$/ }) });
  await expect(warning).toContainText("Pi reports nothing");
  await expect(repair).toBeVisible();
  await expect(warning).not.toContainText("npm");
  await page.mouse.move(0, 0);
  await page.locator(".setup-panel").screenshot({ path: join(evidence, "repair-available.png") });
  await Promise.all([page.waitForResponse(r => r.url().endsWith("/api/setup/install") && r.ok()), repair.click()]); await expect(repair).toHaveCount(0); await expect(warning).toHaveCount(0);
  expect(readlinkSync(link)).toBe(target);
  // Damaged owned artifacts can be repaired too, without editing an app bundle.
  writeFileSync(target, "damaged integration");
  await page.getByRole("button", { name: "Re-check" }).click();
  await expect(warning).toContainText("manifest or artifact hashes");
  await Promise.all([page.waitForResponse(r => r.url().endsWith("/api/setup/install") && r.ok()), repair.click()]); await expect(warning).toHaveCount(0); await expect(repair).toHaveCount(0);
  const again = await fetch(`${daemon.baseURL}/api/setup/install`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "pi-integration" }) });
  expect(again.ok, await again.text()).toBe(true);
  await page.mouse.move(0, 0);
  await page.locator(".setup-panel").screenshot({ path: join(evidence, "healthy.png") });
  console.log("Setup installed an app-owned generation, repaired a dangling legacy link and damaged artifacts, and repeated installation idempotently without npm or a terminal.");
});

test("Setup reports a module-scope load failure and enabled missing link", async ({ daemon, page }) => {
  const dir = join(daemon.home, "pi-extensions"); mkdirSync(dir, { recursive: true });
  const broken = join(daemon.home, "throws.js"); writeFileSync(broken, 'throw Error("load failure");');
  const link = join(dir, "mission-control.js"); symlinkSync(broken, link);
  writeFileSync(join(daemon.home, "pi-extension.json"), '{"enabled":true}');
  await page.goto(`${daemon.baseURL}/#/settings/setup`); await openSetupFamily(page, "extensions");
  const warning = page.getByRole("article").filter({ has: page.locator("strong", { hasText: /^Pi extension$/ }) });
  await expect(warning).toContainText("Every Pi session on this machine may refuse to start");
  await expect(page.getByRole("button", { name: "Install Pi integration" })).toHaveCount(0);
  const evidence = artifactsDir("pi-extension-setup"); mkdirSync(evidence, { recursive: true });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0);
  await page.locator(".setup-panel").screenshot({ path: join(evidence, "load-failure.png") });
  rmSync(link); await page.getByRole("button", { name: "Re-check" }).click();
  await expect(warning).toContainText("integration is enabled");
  await expect(warning).toContainText("Pi reports nothing");
});

test("Setup reports a cyclic Pi extension link with manual guidance and no repair control", async ({ daemon, page }) => {
  const dir = join(daemon.home, "pi-extensions"); mkdirSync(dir, { recursive: true });
  const link = join(dir, "mission-control.js"); symlinkSync(link, link);
  writeFileSync(join(daemon.home, "pi-extension.json"), '{"enabled":true}');
  await page.goto(`${daemon.baseURL}/#/settings/setup`); await openSetupFamily(page, "extensions");
  const warning = page.getByRole("article").filter({ has: page.locator("strong", { hasText: /^Pi extension$/ }) });
  await expect(warning).toContainText("cannot be resolved");
  await expect(warning).toContainText("Settings > Setup");
  await expect(warning).toContainText("required");
  await expect(warning.getByRole("link", { name: "Pi integration help" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Install Pi integration" })).toHaveCount(0);
  const evidence = artifactsDir("pi-extension-setup"); mkdirSync(evidence, { recursive: true });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0);
  await page.locator(".setup-panel").screenshot({ path: join(evidence, "cyclic-link.png") });
});

test("Setup reports inaccessible extension entries and baked MCP bundles without repair", async ({ daemon, page }) => {
  test.skip(process.getuid?.() === 0, "root bypasses filesystem permission denial");
  const dir = join(daemon.home, "pi-extensions"); mkdirSync(dir, { recursive: true });
  const link = join(dir, "mission-control.js"); symlinkSync(resolve("dist/pi-integration/extension.js"), link);
  writeFileSync(join(daemon.home, "pi-extension.json"), '{"enabled":true}');
  const evidence = artifactsDir("pi-extension-setup"); mkdirSync(evidence, { recursive: true });
  const warning = page.getByRole("article").filter({ has: page.locator("strong", { hasText: /^Pi extension$/ }) });
  chmodSync(dir, 0);
  try {
    await page.goto(`${daemon.baseURL}/#/settings/setup`); await openSetupFamily(page, "extensions");
    await expect(warning).toContainText("extension entry");
    await expect(warning).toContainText("cannot be inspected");
    await expect(warning).toContainText("permissions");
    await expect(warning.getByRole("link", { name: "Pi integration help" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Install Pi integration" })).toHaveCount(0);
    await page.mouse.move(0, 0); await expect(page.locator(".tooltip")).toHaveCount(0);
    await page.locator(".setup-panel").screenshot({ path: join(evidence, "inaccessible-entry.png") });
  } finally { chmodSync(dir, 0o700); }
  const restricted = join(daemon.home, "restricted-mcp"); mkdirSync(restricted);
  const baked = join(restricted, "server.mjs"); writeFileSync(baked, "export {};");
  const bundle = join(daemon.home, "inaccessible-bridge.js");
  writeFileSync(bundle, `export default () => {}; export const missionControlBuild = ${JSON.stringify({ version: "fixture", mcpServerPath: baked })};`);
  rmSync(link); symlinkSync(bundle, link); chmodSync(restricted, 0);
  try {
    await page.getByRole("button", { name: "Re-check" }).click();
    await expect(warning).toContainText("bundled MCP bundle");
    await expect(warning).toContainText("cannot be inspected");
    await expect(warning).toContainText("Lifecycle reports may still work");
    await expect(warning.getByRole("link", { name: "Pi integration help" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Install Pi integration" })).toHaveCount(0);
    await page.mouse.move(0, 0); await expect(page.locator(".tooltip")).toHaveCount(0);
    await page.locator(".setup-panel").screenshot({ path: join(evidence, "inaccessible-baked-mcp.png") });
  } finally { chmodSync(restricted, 0o700); }
  rmSync(link); symlinkSync(resolve("dist/pi-integration/extension.js"), link);
  await page.getByRole("button", { name: "Re-check" }).click();
  await expect(warning).toHaveCount(0);
});

test("a dispatched Pi plan asks through the inbox and receives the submitted answer", async ({ daemon, dashboard }) => {
  const put = async (path: string, body: unknown) => {
    const response = await fetch(`${daemon.baseURL}${path}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(response.ok, await response.text()).toBe(true);
  };
  await put("/api/skills/config", { enabled: true, skills: { "html-plans": true, "phased-plan": true } });
  test.skip(spawnSync("tmux", ["-V"], { stdio: "ignore" }).status !== 0, "tmux is required for the real Pi terminal proof");
  const binary = join(daemon.home, "fake-bin", "fake-pi");
  // A catalog probe may already have selected Node to read this path. Keep the wrapper
  // in JavaScript too: swapping in a shell script lets that probe parse shell code as JS.
  writeFileSync(`${binary}.next`, `#!/usr/bin/env node
process.argv.splice(2, 0, ${JSON.stringify(daemon.home)}, ${JSON.stringify(resolve("node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"))});
await import(${JSON.stringify(pathToFileURL(resolve("e2e/fixtures/fake-pi-plan.mjs")).href)});
`, { mode: 0o755 });
  renameSync(`${binary}.next`, binary);
  // The plan proof's provider asks only once this daemon lists its Pi process.
  writeFileSync(join(daemon.home, "pi-plan-daemon.json"), JSON.stringify({ baseURL: daemon.baseURL }));
  const agentDir = join(daemon.home, "pi-agent"); mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), "PI-NATIVE-APPEND-SURVIVES-DISPATCH");
  // The fixture agent directory cannot discover Setup's MISSION_HOME extension link.
  await put("/api/harnesses/config", { sessionRuntime: { pi: "terminal" }, terminalBackend: { pi: "tmux" } });
  const installed = await fetch(`${daemon.baseURL}/api/setup/install`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "pi-integration" }) });
  expect(installed.ok, await installed.text()).toBe(true);
  const catalog = await (await fetch(`${daemon.baseURL}/api/harnesses/models?refresh=1`)).json();
  expect(catalog.pi, JSON.stringify(catalog.pi)).toMatchObject({ problem: null });
  expect(catalog.pi.choices).toEqual(expect.arrayContaining([expect.objectContaining({ id: "openai/gpt-5.6-sol" })]));
  await dashboard.reload();
  await waitForDashboardReady(dashboard);
  await dashboard.getByRole("button", { name: "Dispatch" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await dashboard.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("Plan the Pi integration proof");
  await dialog.getByLabel("Agent").selectOption("pi");
  await dialog.getByRole("combobox", { name: "Kind", exact: true }).selectOption("plan");
  // This proof exercises the extension guard independently of Workflow Live trust.
  await dialog.getByRole("combobox", { name: "After work", exact: true }).selectOption("__none");
  await dialog.getByRole("combobox", { name: /^Model/ }).selectOption("openai/gpt-5.6-sol");
  await expectContentClearsBorder(dialog);
  await dialog.getByRole("button", { name: /^Dispatch/ }).click();
  await expect(dialog).toBeHidden();
  const tasksNow = async () => await (await fetch(`${daemon.baseURL}/api/tasks`)).json() as Array<{ agent: string; kind: string; status: string; sessionId: string | null; homeName: string | null; homeBackend: string | null; error: string | null }>;
  try { await expect.poll(async () => {
    const tasks = await tasksNow();
    return tasks.find(task => task.agent === "pi" && task.kind === "plan" && task.sessionId)?.status;
  }, { timeout: 60_000 }).toBe("running");
  await expect.poll(() => {
    try { return JSON.parse(readFileSync(join(daemon.home, "pi-plan-payload.json"), "utf8")).tools.map((tool: { function: { name: string } }) => tool.function.name); }
    catch { return []; }
  }).toEqual(expect.arrayContaining(["request_plan_decisions", "create_task", "request_input"]));
  const task = (await tasksNow()).find(task => task.agent === "pi" && task.kind === "plan")!;
  const row = dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").filter({ hasText: task.homeName! });
  await row.click();
  const evidence = artifactsDir("pi-extension-setup"); mkdirSync(evidence, { recursive: true });
  await dashboard.mouse.move(0, 0);
  await dashboard.screenshot({ path: join(evidence, "pi-plan-dispatched.png") });
  const form = dashboard.getByRole("dialog", { name: "Attention inbox" });
  const toAnswer = dashboard.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await form.isVisible())) await toAnswer.click({ timeout: 3000 });
    await expect(form).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 30_000 });
  await expect(form).toContainText("Which color should the Pi plan use?");
  await form.getByRole("radio", { name: /Green/ }).check();
  await expectContentClearsBorder(form);
  await dashboard.mouse.move(0, 0);
  await form.screenshot({ path: join(evidence, "pi-inbox-question.png") });
  await form.getByRole("button", { name: "Submit" }).click();
  await expect(form.getByText("Which color should the Pi plan use?")).toHaveCount(0);
  // The question is filed: the tool call returned its receipt at once, and the submitted answer
  // reaches Pi later as a message in its conversation, which the next model request carries.
  type PlanMessage = { role: string; content: unknown };
  await expect.poll(() => {
    const payload = JSON.parse(readFileSync(join(daemon.home, "pi-plan-payload.json"), "utf8")) as { messages: PlanMessage[] };
    expect(payload.messages.find((message) => message.role === "system")?.content)
      .toContain("PI-NATIVE-APPEND-SURVIVES-DISPATCH");
    expect(JSON.stringify(payload.messages.findLast((message) => message.role === "tool")?.content ?? ""))
      .toContain("Filed, not answered");
    return JSON.stringify(payload.messages.findLast((message) => message.role === "user")?.content ?? "");
  }, { timeout: 30_000 }).toMatch(/Mission Control answer to question [\s\S]*Green/);
  console.log("Dispatched Pi loaded the verified extension from outside its agent directory, filed the question, and received Green as a message after the inbox submission. Zero external model calls.");
  } catch (error) {
    console.log(await tasksNow()); console.log(daemon.readLog());
    const task = (await tasksNow()).find(task => task.agent === "pi" && task.kind === "plan");
    if (task?.homeName && task.homeBackend === "tmux") console.log(spawnSync("tmux", ["capture-pane", "-p", "-t", task.homeName, "-S", "-100"]).stdout?.toString());
    throw error;
  } finally {
    const task = (await tasksNow()).find(task => task.agent === "pi" && task.kind === "plan");
    if (task?.homeName && task.homeBackend === "tmux") spawnSync("tmux", ["kill-session", "-t", task.homeName], { stdio: "ignore" });
  }
});


test.describe("first-install preflight failure", () => {
  const candidateDir = join(testTempRoot(), `mission-pi-preflight-${process.pid}`);
  const candidate = join(candidateDir, "extension.js");
  test.use({ daemonEnv: { MISSION_PI_EXTENSION: candidate } });
  test.beforeAll(() => {
    mkdirSync(artifactsDir("pi-extension-setup"), { recursive: true });
    cpSync(resolve("dist/pi-integration"), candidateDir, { recursive: true });
    writeFileSync(candidate, 'throw Error("candidate fixture cannot load");');
  });
  test.afterAll(() => rmSync(candidateDir, { recursive: true, force: true }));
  test("Setup explains refusal and retries after the app bundle is repaired", async ({ daemon, page }) => {
    await page.goto(`${daemon.baseURL}/#/settings/setup`); await openSetupFamily(page, "extensions");
    const install = page.getByRole("button", { name: "Install Pi integration" });
    await install.click();
    const status = page.getByRole("status").filter({ hasText: "Pi integration" });
    await expect(status).toContainText("not published");
    await expect(status).toContainText("manifest hashes");
    expect(existsSync(join(daemon.home, "pi-extension.json"))).toBe(false);
    expect(existsSync(join(daemon.home, "pi-extensions", "mission-control.js"))).toBe(false);
    await expect(install).toBeEnabled(); await install.blur(); await page.mouse.move(0, 0);
    await page.locator(".setup-panel").screenshot({ path: join(artifactsDir("pi-extension-setup"), "candidate-refused.png") });
    cpSync(resolve("dist/pi-integration"), candidateDir, { recursive: true });
    await Promise.all([page.waitForResponse(r => r.url().endsWith("/api/setup/install") && r.ok()), install.click()]); await expect(install).toHaveCount(0); await expect(status).toHaveCount(0);
  });
});
