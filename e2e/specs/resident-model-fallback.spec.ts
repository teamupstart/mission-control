import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { openDisplaySection } from "../fixtures/display-items.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { argvValue, recordsIn } from "../fixtures/records.ts";
import { APP_CONFIG_ENTRIES } from "../../src/shared/app-config-entries.ts";
import { RESIDENT_CARD_NAMES_FLAG_ID, RESIDENT_MODEL_FALLBACK_FLAG_ID } from "../../src/shared/feature-flag-registry.ts";
import { FEATURE_FLAGS_DEFAULTS, type FeatureFlagId, type FeatureFlagsConfig } from "../../src/shared/feature-flags.ts";
import type { ResidentProfile } from "../../src/shared/residents.ts";
import type { Task } from "../../src/shared/types.ts";

// Resident model fallback (`resident-model-fallback`, docs/residents.md#model-fallback).
// A Claude resident whose turn ends at its usage limit moves to its Codex fallback: a new run on
// the same revision, the fallback chip on its surfaces, and the message the exhausted turn never
// answered sent again to the new conversation. Both agents are the e2e fakes; no tokens are spent.

const EVIDENCE = artifactsDir("resident-model-fallback");
const NAME = "Fallback Groomer";
const SIDEKICK_ID = "builtin:sidekick";
const CHIP = "On fallback: GPT-5.6 Terra, Claude Code usage limit";
const USAGE_LIMIT_TURN = "E2E_CLAUDE_USAGE_LIMIT";
const SIDEKICK_PREVIEW_SETTINGS = {
  mcp: { nativeSources: "all" },
  execution: { fallback: { agent: "codex", model: "gpt-6.1-terra", effort: "xhigh" } },
};

type Run = { id: string; task_id: string; execution_slot: string; fallback_reason: string | null; ended_at: number | null };

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

const residentProfiles = (daemon: DaemonHandle) => api<ResidentProfile[]>(daemon, "/api/residents/profiles");
const setFlag = (daemon: DaemonHandle, id: FeatureFlagId, enabled: boolean) =>
  api<{ config: FeatureFlagsConfig }>(daemon, "/api/feature-flags", { kind: "flag", id, enabled }, "PUT");

function runs(daemon: DaemonHandle): Run[] {
  return withDaemonDb(daemon, (db) => db.prepare(
    "SELECT id, task_id, execution_slot, fallback_reason, ended_at FROM resident_runs WHERE launch_state = 'launched' ORDER BY created_at",
  ).all() as Run[]);
}

function seedCodexContextWindow(daemon: DaemonHandle, model: string): void {
  mkdirSync(join(daemon.home, ".codex"), { recursive: true });
  writeFileSync(join(daemon.home, ".codex/models_cache.json"), JSON.stringify({ models: [
    { slug: model, context_window: 272_000, effective_context_window_percent: 95 },
  ] }));
}

async function capture(target: Locator | Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED ${join(EVIDENCE, `${name}.png`)}`);
}

async function openResident(page: Page, name = NAME): Promise<void> {
  await page.getByRole("button", { name: "Residents - 1 live", exact: true }).click();
  const dock = page.getByRole("dialog", { name: "Residents", exact: true });
  const open = dock.getByRole("button", { name: `Open ${name}`, exact: true });
  await expect(open).toBeEnabled({ timeout: 30_000 });
  await open.click();
}

// Model a native Claude workspace sandbox compatible with the Codex fallback.
test.use({ daemonEnv: { MC_E2E_RESIDENT_WORKSPACE: "1" } });

test("startup keeps native sources for Terra Sidekick when the fallback preview was already enabled", async ({ daemon }) => {
  const before = (await residentProfiles(daemon)).find(({ id }) => id === SIDEKICK_ID)!;
  expect(before.settings.mcp.nativeSources).toBe("all");

  // Persist the preview with the daemon down so its live flag listener cannot reconcile it.
  await daemon.shutdown();
  withDaemonDb(daemon, (db) => {
    const config: FeatureFlagsConfig = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [RESIDENT_MODEL_FALLBACK_FLAG_ID]: true } };
    db.prepare("INSERT OR REPLACE INTO app_config (key, value) VALUES (?, ?)")
      .run(APP_CONFIG_ENTRIES.featureFlags.key, JSON.stringify(config));
  });
  await daemon.restart();

  // This first read is from the new Registry and precedes any live flag changes.
  const firstPublished = await residentProfiles(daemon);
  expect(firstPublished.find(({ id }) => id === SIDEKICK_ID)).toMatchObject({
    revision: before.revision,
    settings: SIDEKICK_PREVIEW_SETTINGS,
  });
});

test("a failed startup reconciliation retries on a flag change and publishes native defaults without restarting", async ({ daemon, dashboard: page }) => {
  const before = (await residentProfiles(daemon)).find(({ id }) => id === SIDEKICK_ID)!;
  // Discard the dashboard's snapshot before seeding the older release's revision.
  await page.goto("about:blank");
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.exec(`
    UPDATE resident_profile_revisions SET settings_json = json_set(settings_json, '$.mcp.nativeSources', 'pinned')
      WHERE profile_id IN ('builtin:sidekick', 'builtin:agent-shepherd', 'builtin:copilot');
    CREATE TRIGGER refuse_native_upgrade BEFORE INSERT ON resident_profile_revisions
      WHEN NEW.profile_id = 'builtin:sidekick'
      BEGIN SELECT RAISE(ABORT, 'fixture rejected the native upgrade'); END;
  `));
  await daemon.restart();
  await expect.poll(() => daemon.readLog()).toContain("fixture rejected the native upgrade");
  expect((await residentProfiles(daemon)).find(({ id }) => id === SIDEKICK_ID)).toMatchObject({
    revision: before.revision, settings: { mcp: { nativeSources: "pinned" } },
  });
  await page.goto(`${daemon.baseURL}/#/residents/${encodeURIComponent(SIDEKICK_ID)}`);
  const profile = page.getByRole("region", { name: "Resident profile Sidekick" });
  const sources = profile.getByRole("region", { name: "MCP servers" });
  await expect(sources.getByRole("radio", { name: "Pinned at launch" })).toBeChecked();
  withDaemonDb(daemon, db => db.exec("DROP TRIGGER refuse_native_upgrade"));
  await setFlag(daemon, RESIDENT_CARD_NAMES_FLAG_ID, true);
  const recovered = await residentProfiles(daemon);
  expect(recovered.find(({ id }) => id === SIDEKICK_ID)).toMatchObject({
    revision: before.revision + 1, settings: SIDEKICK_PREVIEW_SETTINGS,
  });
  const modes = withDaemonDb(daemon, db => db.prepare(`
    SELECT json_extract(r.settings_json, '$.mcp.nativeSources') AS mode
    FROM resident_profiles p JOIN resident_profile_revisions r ON r.profile_id = p.id AND r.revision = p.revision
    WHERE p.id IN ('builtin:sidekick', 'builtin:agent-shepherd', 'builtin:copilot')
  `).all());
  expect(modes.map(row => row.mode)).toEqual(["all", "all", "all"]);
  await expect(sources.getByRole("radio", { name: "All native sources (not pinned)" })).toBeChecked();
  await sources.scrollIntoViewIfNeeded();
  await capture(page, "native-recovery");
});

test("the fallback preview keeps Agent Shepherd native without revising built-ins", async ({ daemon, dashboard: page }) => {
  const before = await residentProfiles(daemon);
  await page.goto(`${daemon.baseURL}/#/residents/builtin%3Aagent-shepherd`);
  const profile = page.getByRole("region", { name: "Resident profile Agent Shepherd" });
  const sources = profile.getByRole("region", { name: "MCP servers" });
  const allNative = sources.getByRole("radio", { name: "All native sources (not pinned)" });
  await expect(allNative).toBeChecked();
  for (const enabled of [true, false]) {
    await setFlag(daemon, RESIDENT_MODEL_FALLBACK_FLAG_ID, enabled);
    await expect(profile.getByText("Advanced: model fallback", { exact: true })).toHaveCount(enabled ? 1 : 0);
    await expect(allNative).toBeChecked();
    expect(await residentProfiles(daemon)).toEqual(before);
    if (enabled) await capture(sources, "shepherd-native-sources-preview-on");
  }
});

test("a Claude resident with a weekly limit reported only in the assistant error continues on Codex and answers the message", async ({ daemon, dashboard: page }) => {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "resident-model-fallback", enabled: true }, "PUT");
  // A resident Codex launch reads its model's context window from the native catalog.
  seedCodexContextWindow(daemon, "gpt-5.6-terra");
  // The editor's collapsed Advanced row (layout B) names the fallback.
  await page.goto(`${daemon.baseURL}/#/residents`);
  await page.getByRole("complementary", { name: "Resident profiles" }).getByRole("button", { name: "New" }).click();
  const editor = page.getByRole("region", { name: "New resident profile" });
  await editor.getByLabel("Name").fill(NAME);
  await editor.getByRole("combobox", { name: "Persona" }).selectOption({ label: "Code Risk Reviewer · built-in" });
  await editor.getByLabel("Default repository").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await editor.getByRole("radio", { name: "Pinned at launch" }).check();
  const execution = editor.getByRole("region", { name: "Harness, model and effort", exact: true });
  const advanced = execution.locator("summary").filter({ hasText: "Advanced: model fallback" });
  await expect(advanced).toContainText("· Off");
  // The fallback is default-on, so its row no longer carries a "preview" chip.
  await expect(advanced).not.toContainText("preview");
  await expect(execution.getByRole("checkbox", { name: "Use a fallback" })).toBeHidden();
  await advanced.click();
  await execution.getByRole("checkbox", { name: "Use a fallback" }).check();
  await expect(execution.getByRole("combobox", { name: "Fallback harness" })).toHaveValue("codex");
  await execution.getByRole("combobox", { name: "Fallback model" }).selectOption("gpt-5.6-terra");
  await execution.getByRole("combobox", { name: "Fallback effort" }).selectOption("medium");
  await expect(execution.getByRole("checkbox", { name: "Claude Code is missing or signed out at launch" })).toBeChecked();
  await expect(execution.getByRole("checkbox", { name: /^Claude Code reports its usage limit during a run/ })).toBeChecked();
  await expect(advanced).toContainText("· Codex · GPT-5.6 Terra");
  await execution.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  await capture(page, "editor-advanced-fallback");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("region", { name: `Resident profile ${NAME}` })).toContainText("Revision 1");
  const profile = (await api<ResidentProfile[]>(daemon, "/api/residents/profiles")).find((candidate) => candidate.name === NAME)!;
  expect(profile.settings.execution.fallback).toEqual({
    agent: "codex", model: "gpt-5.6-terra", effort: "medium",
    triggers: ["harness-unavailable", "provider-exhausted"], returnPolicy: "next-wake",
  });
  await api(daemon, `/api/residents/profiles/${profile.id}/launch`, { repoRoot: daemon.repo, requestId: "fallback-e2e" });
  await expect.poll(() => runs(daemon).map((run) => run.execution_slot), { timeout: 30_000 }).toEqual(["primary"]);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await openResident(page);
  const detail = page.locator(".console-detail");
  const band = page.getByRole("group", { name: `Resident ${NAME}` });
  await expect(band).toBeVisible();
  await expect(band.getByRole("status").filter({ hasText: /^On fallback/ })).toHaveCount(0);

  const reply = detail.getByPlaceholder(/^Reply to this session/);
  await expect(reply).toBeEnabled({ timeout: 30_000 });
  await reply.fill(USAGE_LIMIT_TURN);
  await reply.press("Enter");

  // The exhausted turn ends the primary run and launches the same revision on Codex.
  await expect.poll(() => runs(daemon).map((run) => [run.execution_slot, run.fallback_reason, run.ended_at !== null]), { timeout: 60_000 })
    .toEqual([["primary", null, true], ["fallback", "Claude Code usage limit", false]]);

  // The dock card wears the chip, and the new conversation answers the message the exhausted
  // turn never did.
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Residents - 1 live", exact: true }).click();
  const dock = page.getByRole("dialog", { name: "Residents", exact: true });
  await expect(dock.getByText(CHIP, { exact: true })).toBeVisible({ timeout: 30_000 });
  await capture(page, "dock-fallback-chip");
  await expect(dock.getByRole("button", { name: `Open ${NAME}`, exact: true })).toBeEnabled({ timeout: 30_000 });
  await dock.getByRole("button", { name: `Open ${NAME}`, exact: true }).click();

  await expect(band.getByText(CHIP, { exact: true })).toBeVisible();
  await expect(detail.locator(".turn").getByText(`Mock reply to: ${USAGE_LIMIT_TURN}`)).toBeVisible({ timeout: 60_000 });
  const sessions = await api<Array<{ agent: string; task: { id: string } | null }>>(daemon, "/api/sessions");
  const fallbackRun = runs(daemon).find((run) => run.execution_slot === "fallback")!;
  expect(sessions.find((session) => session.task?.id === fallbackRun.task_id)?.agent).toBe("codex");
  await capture(page, "console-fallback-answered");

  // The replaced task is complete, so the board keeps one card for the resident.
  const primaryRun = runs(daemon).find((run) => run.execution_slot === "primary")!;
  await expect.poll(() => withDaemonDb(daemon, (db) => (db.prepare("SELECT status FROM tasks WHERE id = ?").get(primaryRun.task_id) as { status: string }).status), { timeout: 30_000 })
    .toBe("done");
});

test.describe("all native MCP sources", () => {
  test.use({ daemonEnv: { MC_E2E_RESIDENT_WORKSPACE: "1", MC_E2E_CODEX_OAUTH_MCP: "1" } });

  test("an exhausted Claude resident continues on Codex and posts an informational Inbox report", async ({ daemon, dashboard: page }) => {
    const name = "Native Sources Resident";
    await setFlag(daemon, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
    seedCodexContextWindow(daemon, "gpt-5.6-terra");
    const configPath = join(daemon.home, ".codex/config.toml");
    writeFileSync(configPath, '[mcp_servers.glean]\nurl = "https://glean.example.test/mcp"\n');
    const { id } = await api<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
      identity: { name },
      persona: { personaId: "builtin:code-risk-reviewer" },
      execution: { agent: "claude", fallback: { agent: "codex", model: "gpt-5.6-terra" } },
      mcp: { nativeSources: "all" },
    } });
    await api(daemon, `/api/residents/profiles/${id}/launch`, { repoRoot: daemon.repo, requestId: "native-fallback-e2e" });
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await openResident(page, name);
    const detail = page.locator(".console-detail");
    const reply = detail.getByPlaceholder(/^Reply to this session/);
    await reply.fill(USAGE_LIMIT_TURN);
    await reply.press("Enter");

    await expect.poll(() => runs(daemon).map(run => [run.execution_slot, run.ended_at !== null]), { timeout: 30_000 })
      .toEqual([["primary", true], ["fallback", false]]);
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await openResident(page, name);
    await expect(detail.locator(".turn").getByText(`Mock reply to: ${USAGE_LIMIT_TURN}`)).toBeVisible();
    const claude = recordsIn<{ argv: string[] }>(join(daemon.recordDir, "claude"))
      .find(record => argvValue(record.argv, "--mcp-config")?.includes("mission-control"));
    expect(claude).toBeDefined();
    expect(claude?.argv).not.toContain("--strict-mcp-config");
    expect(recordsIn(join(daemon.recordDir, "codex"))).toContainEqual({
      file: configPath, names: ["glean", "mission-control"],
    });

    // The request already received its answer before the operator opens the notice.
    await page.locator("button.pulse-seg", { hasText: "to read" }).click();
    const inbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expectContentClearsBorder(inbox);
    const notice = inbox.getByRole("article", { name: `Report: ${name} switched to Codex` });
    await expect(notice).toContainText("Connectors, tools, logins and access may differ from Claude Code.");
    await expect(notice.getByRole("button", { name: "Mark read" })).toBeVisible();
    await expect(notice.getByRole("button", { name: /approve|reply/i })).toHaveCount(0);
    await capture(inbox, "native-mcp-inbox-notice");
    await notice.getByRole("button", { name: "Mark read" }).click();
    await expect(notice).toHaveCount(0);
  });
});

test("the shipped Sidekick answers on GPT-6.1 Terra after Claude runs out of usage", async ({ daemon, dashboard: page }) => {
  seedCodexContextWindow(daemon, "gpt-6.1-terra");
  await page.setViewportSize({ width: 1500, height: 1000 });
  await page.goto(`${daemon.baseURL}/#/residents/builtin%3Asidekick`);
  const profile = page.getByRole("region", { name: "Resident profile Sidekick" });
  const sources = profile.getByRole("region", { name: "MCP servers" });
  const allNative = sources.getByRole("radio", { name: "All native sources (not pinned)" });
  await expect(allNative).toBeChecked();
  await capture(sources, "sidekick-native-sources-preview-off");

  await api(daemon, "/api/feature-flags", { kind: "flag", id: "resident-model-fallback", enabled: true }, "PUT");
  await expect(allNative).toBeChecked();
  await capture(sources, "sidekick-native-sources-preview-on");
  const execution = profile.getByRole("region", { name: "Harness, model and effort", exact: true });
  const advanced = execution.locator("summary").filter({ hasText: "Advanced: model fallback" });
  await expect(advanced).toContainText("· Codex · GPT-6.1 Terra");
  await advanced.click();
  const model = execution.getByRole("combobox", { name: "Fallback model" });
  await expect(model).toHaveValue("gpt-6.1-terra");
  await expect(model).toBeDisabled();
  await expect(execution.getByRole("combobox", { name: "Fallback effort" })).toHaveValue("xhigh");
  await expect(execution.getByRole("checkbox", { name: /^Claude Code reports its usage limit during a run/ })).toBeChecked();
  await page.mouse.move(0, 0);
  await capture(execution, "sidekick-fallback-default");

  await api(daemon, "/api/residents/profiles/builtin%3Asidekick/launch", { repoRoot: null, requestId: "sidekick-fallback-e2e" });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await openResident(page, "Sidekick");
  const reply = page.locator(".console-detail").getByPlaceholder(/^Reply to this session/);
  await expect(reply).toBeEnabled({ timeout: 30_000 });
  await reply.fill(USAGE_LIMIT_TURN);
  await reply.press("Enter");
  await expect.poll(() => runs(daemon).map((run) => [run.execution_slot, run.ended_at !== null]), { timeout: 60_000 })
    .toEqual([["primary", true], ["fallback", false]]);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await openResident(page, "Sidekick");
  const band = page.getByRole("group", { name: "Resident Sidekick" });
  await expect(band.getByText("On fallback: GPT-6.1 Terra, Claude Code usage limit", { exact: true })).toBeVisible();
  await expect(band.getByLabel("Mode: Wakes only when I talk to it")).toHaveText("on call");
  await expect(page.locator(".console-detail .turn").getByText(`Mock reply to: ${USAGE_LIMIT_TURN}`)).toBeVisible({ timeout: 60_000 });
  const fallbackRun = runs(daemon).find((run) => run.execution_slot === "fallback")!;
  const tasks = await api<Task[]>(daemon, "/api/tasks");
  expect(tasks.find(({ id }) => id === fallbackRun.task_id))
    .toMatchObject({ agent: "codex", model: "gpt-6.1-terra", effort: "xhigh" });
  await page.mouse.move(0, 0);
  await capture(band, "sidekick-fallback-run");
  await capture(page, "sidekick-fallback-answered");

  await page.goto(`${daemon.baseURL}/#/residents/builtin%3Asidekick`);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "resident-model-fallback", enabled: false }, "PUT");
  await expect(allNative).toBeChecked();
});

async function exhaustSidekick(daemon: DaemonHandle, page: Page) {
  await setFlag(daemon, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  await api(daemon, "/api/residents/profiles/builtin%3Asidekick/launch", { repoRoot: null, requestId: "blocked-sidekick" });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await openResident(page, "Sidekick");
  const reply = page.locator(".console-detail").getByPlaceholder(/^Reply to this session/);
  await expect(reply).toBeEnabled({ timeout: 30_000 });
  await reply.fill(USAGE_LIMIT_TURN);
  await reply.press("Enter");
  return { reply, band: page.getByRole("group", { name: "Resident Sidekick" }) };
}

test("Sidekick shows the replacement startup failure on the surviving primary", async ({ daemon, dashboard: page }) => {
  // Without Terra in the native catalog, Codex refuses startup before its first turn.
  seedCodexContextWindow(daemon, "another-model");
  const { band } = await exhaustSidekick(daemon, page);
  await expect(band).toContainText("The replacement could not start. Check the failed launch and daemon log before retrying.");
  expect(withDaemonDb(daemon, db => db.prepare(
    "SELECT execution_slot, launch_state, json_extract(returned_message, '$.message') AS held FROM resident_runs ORDER BY created_at",
  ).all())).toEqual([
    { execution_slot: "primary", launch_state: "launched", held: USAGE_LIMIT_TURN },
    { execution_slot: "fallback", launch_state: "failed", held: null },
  ]);
  await capture(band, "sidekick-startup-failed");
});

test.describe("delayed takeover verification", () => {
  test.use({ daemonEnv: { MC_E2E_RESIDENT_WORKSPACE: "delay-takeover" } });

  test("Sidekick stays clear of a stale refusal after answering during takeover", async ({ daemon, dashboard: page }) => {
    seedCodexContextWindow(daemon, "gpt-6.1-terra");
    const { reply, band } = await exhaustSidekick(daemon, page);
    await expect.poll(() => existsSync(join(daemon.recordDir, "takeover-check"))).toBe(true);
    await reply.fill("new request");
    await reply.press("Enter");
    await expect(page.locator(".console-detail .turn").getByText("Mock reply to: new request")).toBeVisible();
    await expect.poll(() => daemon.readLog()).toContain("cancelled handoff");
    await expect.poll(() => runs(daemon).map(run => [run.execution_slot, run.ended_at !== null]))
      .toEqual([["primary", false], ["fallback", true]]);
    await expect(band).toBeVisible();
    await expect(band).not.toContainText("Fallback blocked");
    await page.mouse.move(0, 0);
    await capture(page, "sidekick-answered-during-takeover");
  });
});

test.describe("unverified native Claude policy", () => {
  test.use({ daemonEnv: { MC_E2E_RESIDENT_WORKSPACE: "user-rules" } });

  test("Sidekick keeps the blocked warning during a capacity retry until Claude answers", async ({ daemon, dashboard: page }) => {
    const { reply, band } = await exhaustSidekick(daemon, page);
    await expect(band).toContainText("Fallback blocked");
    await reply.fill("E2E_CLAUDE_AT_CAPACITY");
    await reply.press("Enter");
    const detail = page.locator(".console-detail");
    const retrying = detail.getByText(/^Model at capacity - retrying/);
    await expect(retrying).toBeVisible();
    // Read the settled warning from a fresh snapshot while the continuation is pending.
    await page.reload();
    await openResident(page, "Sidekick");
    await expect(retrying).toBeVisible();
    await expect(band).toContainText("Fallback blocked", { timeout: 5_000 });
    await capture(detail, "sidekick-blocked-during-capacity");

    await expect(detail.locator(".turn").getByText(/^Mock reply to: Your previous turn stopped because the model provider reported it was at capacity/))
      .toBeVisible({ timeout: 40_000 });
    await expect(band).toBeVisible();
    await expect(band).not.toContainText("Fallback blocked");
  });

  test("Sidekick explains a blocked fallback and keeps the unanswered request on Claude", async ({ daemon, dashboard: page }) => {
    const { band } = await exhaustSidekick(daemon, page);
    await expect(band).toContainText("Fallback blocked", { timeout: 30_000 });
    await expect(band).toContainText("no command sandbox");
    await expect(band).toContainText("custom permission rules");
    await expect(band).not.toContainText("private command");
    expect(daemon.readLog()).toContain("no command sandbox");
    expect(daemon.readLog()).not.toContain("private command");
    expect(runs(daemon)).toMatchObject([{ execution_slot: "primary", ended_at: null }]);
    expect(withDaemonDb(daemon, db => db.prepare(
      "SELECT json_extract(returned_message, '$.message') AS held FROM resident_runs WHERE ended_at IS NULL",
    ).get())).toMatchObject({ held: USAGE_LIMIT_TURN });
    await page.reload();
    await page.getByRole("button", { name: "Residents - 1 live", exact: true }).click();
    const dock = page.getByRole("dialog", { name: "Residents", exact: true });
    await expect(dock.getByText("Fallback blocked", { exact: true })).toBeVisible();
    await dock.getByRole("button", { name: "Open Sidekick", exact: true }).click();
    await expect(band).toContainText("Fallback blocked");
    await capture(band, "sidekick-fallback-blocked");

    await page.goto(`${daemon.baseURL}/#/settings/display`);
    await openDisplaySection(page, "Theme & layout");
    await page.getByRole("radiogroup", { name: "Dashboard layout" }).getByRole("radio", { name: "Board", exact: true }).check();
    await page.goto(`${daemon.baseURL}/#/fleet`);
    const tile = page.locator("main.board .tile").filter({
      has: page.getByRole("button", { name: "Open Sidekick", exact: true }),
    });
    await expect(tile.getByRole("status").filter({ hasText: /^Fallback blocked$/ })).toBeVisible();
    await capture(page, "sidekick-fallback-blocked-board");

    await page.goto(`${daemon.baseURL}/#/settings/display`);
    await openDisplaySection(page, "Placement");
    await page.getByRole("radiogroup", { name: "Where residents live" }).getByRole("radio", { name: "Drawer" }).check();
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await page.getByRole("button", { name: "Open the Residents drawer - 1 live", exact: true }).click();
    await page.mouse.move(0, 0);
    const drawer = page.getByRole("complementary", { name: "Residents", exact: true });
    const card = drawer.getByRole("listitem").filter({ has: page.getByRole("button", { name: /^Sidekick, / }) });
    await expect(card.getByRole("status").filter({ hasText: /^Fallback blocked$/ })).toBeVisible();
    await capture(drawer, "sidekick-fallback-blocked-drawer");
  });
});

test("Agent Shepherd hands off a repo-less weekly limit to Terra and answers exactly once", async ({ daemon, dashboard: page }) => {
  seedCodexContextWindow(daemon, "gpt-6.1-terra");
  await setFlag(daemon, RESIDENT_MODEL_FALLBACK_FLAG_ID, true);
  await api(daemon, "/api/residents/profiles/builtin%3Aagent-shepherd/launch", { repoRoot: null, requestId: "shepherd-fallback" });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await openResident(page, "Agent Shepherd");
  const reply = page.locator(".console-detail").getByPlaceholder(/^Reply to this session/);
  await expect(reply).toBeEnabled({ timeout: 30_000 });
  await reply.fill(USAGE_LIMIT_TURN);
  await reply.press("Enter");
  await expect.poll(() => runs(daemon).map(run => [run.execution_slot, run.ended_at !== null]), { timeout: 60_000 })
    .toEqual([["primary", true], ["fallback", false]]);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await openResident(page, "Agent Shepherd");
  const band = page.getByRole("group", { name: "Resident Agent Shepherd" });
  await expect(band).toContainText("On fallback: GPT-6.1 Terra, Claude Code usage limit");
  await expect(page.locator(".console-detail .turn").getByText(`Mock reply to: ${USAGE_LIMIT_TURN}`, { exact: true }))
    .toHaveCount(1, { timeout: 60_000 });
  await page.mouse.move(0, 0);
  await capture(page, "shepherd-fallback-answered");
});
