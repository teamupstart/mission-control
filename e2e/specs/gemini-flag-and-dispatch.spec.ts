import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Page } from "@playwright/test";
import type { Session, Task } from "../../src/shared/types.ts";
import { test, expect } from "../fixtures/test.ts";
import { openSetupFamily, setupRow } from "../fixtures/setup-panel.ts";

test.use({
  daemonEnv: {
    MC_E2E_TERMINAL_BOUNDARY: "1",
    MC_E2E_TERMINAL_AGENT: "gemini",
    GEMINI_API_KEY: "e2e-mock-key",
    MISSION_POLL_MS: "100",
    MISSION_DISPATCH_HOOK_READY_MS: "50",
    MISSION_DISPATCH_SETTLE_MS: "0",
  },
});

const geminiFlagToggle = (window: Page) =>
  window.getByRole("button", { name: /^Gemini CLI and SDK:/ });

test("Gemini CLI and SDK defaults off, propagates live across windows, and gates Harnesses, Setup, and task creation", async ({
  dashboard: page,
  context,
  daemon,
}) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const peer = await context.newPage();
  await peer.goto(`${daemon.baseURL}/#/settings/harnesses`);
  let peerNavigations = 0;
  peer.on("framenavigated", (frame) => {
    if (frame === peer.mainFrame()) peerNavigations++;
  });

  // 1. Default off: toggle is off, Harnesses omits Gemini, Setup omits Gemini CLI, task creation returns 400.
  await expect(page.getByText("Gemini CLI and SDK", { exact: true })).toBeVisible();
  await expect(geminiFlagToggle(page)).toHaveAttribute("aria-pressed", "false");
  await expect(peer.locator('[data-anchor="harnesses/gemini"]')).toHaveCount(0);

  const setupOff = (await (await fetch(`${daemon.baseURL}/api/setup/checks`)).json()) as {
    rows: Array<{ rowId: { source: string; id: string } }>;
  };
  expect(
    setupOff.rows.some((row) => row.rowId.source === "dependency" && row.rowId.id === "gemini-cli"),
  ).toBe(false);

  const refusedTask = await fetch(`${daemon.baseURL}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      title: "Flagged off Gemini task",
      intent: "Summarize README.md",
      repoRoot: daemon.repo,
      agent: "gemini",
      backlog: true,
      workflowId: null,
    }),
  });
  expect(refusedTask.status).toBe(400);

  // 2. Toggle on in Window A -> Window B reveals Gemini card live without reload.
  await geminiFlagToggle(page).click();
  await expect(geminiFlagToggle(page)).toHaveAccessibleName("Gemini CLI and SDK: on");

  const geminiCard = peer.locator('[data-anchor="harnesses/gemini"]');
  await expect(geminiCard).toBeVisible();
  await expect(
    geminiCard.getByRole("combobox", { name: "Default model for dispatched Gemini CLI sessions" }),
  ).toBeVisible();
  await expect(
    geminiCard.getByRole("combobox", { name: "Default effort for dispatched Gemini CLI sessions" }),
  ).toHaveCount(0);
  expect(peerNavigations, "Harnesses updated live without navigating").toBe(0);

  // 3. Setup exposes the Gemini CLI row satisfied by fake-gemini.
  await peer.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(peer, "agents");
  const geminiSetupRow = setupRow(peer, "dependency-gemini-cli");
  await expect(geminiSetupRow).toBeVisible();
  await expect(geminiSetupRow.getByText("Gemini CLI", { exact: true })).toBeVisible();
  await expect(geminiSetupRow.getByRole("img", { name: "Ready" })).toBeVisible();

  // 4. Toggle back off -> Gemini disappears from Harnesses and task creation is refused again.
  await geminiFlagToggle(page).click();
  await expect(geminiFlagToggle(page)).toHaveAccessibleName("Gemini CLI and SDK: off");
  await peer.goto(`${daemon.baseURL}/#/settings/harnesses`);
  await expect(peer.locator('[data-anchor="harnesses/gemini"]')).toHaveCount(0);

  const refusedAgain = await fetch(`${daemon.baseURL}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      title: "Flagged off again",
      intent: "Summarize README.md",
      repoRoot: daemon.repo,
      agent: "gemini",
      backlog: true,
      workflowId: null,
    }),
  });
  expect(refusedAgain.status).toBe(400);
});

test("enabling gemini-integration lets an operator dispatch a terminal Gemini session, ingest hooks, and read its transcript", async ({
  dashboard: page,
  daemon,
}) => {
  // Enable the preview flag via Feature flags UI.
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await geminiFlagToggle(page).click();
  await expect(geminiFlagToggle(page)).toHaveAccessibleName("Gemini CLI and SDK: on");
  // Gemini starts on its embedded runtime by default; this test is about the terminal one.
  const terminal = await page.request.put(`${daemon.baseURL}/api/harnesses/config`, {
    data: { sessionRuntime: { gemini: "terminal" } },
  });
  expect(terminal.ok(), await terminal.text()).toBe(true);

  // Dispatch a Gemini terminal task from the Fleet dashboard.
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByLabel("Agent").selectOption("gemini");
  await dialog.getByPlaceholder("What should this agent do?").fill("summarize the health module");
  await dialog.getByLabel("Kind").selectOption("ship");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");

  const created = page.waitForResponse(
    (response) => response.url().endsWith("/api/tasks") && response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const response = await created;
  expect(response.ok()).toBe(true);
  const task = (await response.json()) as Task;
  expect(task.agent).toBe("gemini");
  await expect(dialog).toBeHidden();

  const getTask = async (): Promise<Task | undefined> =>
    ((await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Task[]).find((row) => row.id === task.id);
  await expect.poll(async () => (await getTask())?.status, { timeout: 30_000 }).toBe("running");
  const running = (await getTask())!;
  expect(running.sessionId).toBeTruthy();
  expect(running.worktreePath).toBeTruthy();

  // Initial prompt reached the terminal pane.
  const inputLog = join(daemon.home, "terminal-input.txt");
  await expect
    .poll(() => existsSync(inputLog) && readFileSync(inputLog, "utf8").includes(task.intent))
    .toBe(true);

  // Write a Gemini CLI JSONL transcript under the isolated GEMINI_CLI_HOME and fire the built hook bridge.
  const projectHash = createHash("sha256").update(running.worktreePath!).digest("hex");
  const chatsDir = join(daemon.home, "gemini-home", ".gemini", "tmp", projectHash, "chats");
  mkdirSync(chatsDir, { recursive: true });
  const transcriptPath = join(chatsDir, "session-2026-12-07T00-00-e2e.jsonl");
  writeFileSync(
    transcriptPath,
    [
      JSON.stringify({
        kind: "session_metadata",
        sessionId: "gem-e2e-session-1",
        projectHash,
        startTime: "2026-12-07T12:00:00.000Z",
        lastUpdated: "2026-12-07T12:00:05.000Z",
      }),
      JSON.stringify({
        id: "e2e-u-1",
        timestamp: "2026-12-07T12:00:01.000Z",
        type: "user",
        content: task.intent,
      }),
      JSON.stringify({
        id: "e2e-g-1",
        timestamp: "2026-12-07T12:00:04.000Z",
        type: "gemini",
        model: "gemini-3.1-pro-preview",
        content: "Health module summary: exports healthStatus and HEALTH_CAPABILITIES.",
        tokens: { input: 104_858, output: 85, cached: 12_000, thoughts: 20, total: 104_963 },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  // Verify the dispatch-produced wrapper forwards GEMINI_CLI_SYSTEM_DEFAULTS_PATH and
  // execute the exact hook commands generated into gemini-system-defaults.json.
  const boundary = JSON.parse(
    readFileSync(join(daemon.home, "terminal-boundary.json"), "utf8"),
  ) as { argv: string[] };
  const wrapperPath = boundary.argv.find((arg) => arg.endsWith("launch-and-cleanup.sh"));
  expect(wrapperPath, "terminal dispatch must launch through launch-and-cleanup.sh").toBeTruthy();
  const stateHome = dirname(wrapperPath!);
  const settingsPath = join(stateHome, "gemini-system-defaults.json");
  expect(existsSync(settingsPath), "dispatch must write gemini-system-defaults.json").toBe(true);
  const wrapperScript = readFileSync(wrapperPath!, "utf8");
  expect(wrapperScript).toContain("GEMINI_CLI_SYSTEM_DEFAULTS_PATH");
  expect(wrapperScript).toContain(settingsPath);
  // Mission's server rides this launch alone: a private Gemini home whose settings carry it,
  // and the per-process trust it starts under. The operator's own settings are not touched.
  const launchHome = join(stateHome, "gemini-home");
  expect(wrapperScript).toContain(`GEMINI_CLI_HOME`);
  expect(wrapperScript).toContain(launchHome);
  expect(wrapperScript).toContain("--skip-trust");
  const launchSettings = JSON.parse(readFileSync(join(launchHome, ".gemini", "settings.json"), "utf8")) as {
    mcpServers: Record<string, { command: string; args: string[] }>;
  };
  expect(launchSettings.mcpServers["mission-control"]?.args[0]).toMatch(/mcp/);
  expect(existsSync(join(daemon.home, "gemini-home", ".gemini", "settings.json"))
    ? readFileSync(join(daemon.home, "gemini-home", ".gemini", "settings.json"), "utf8")
    : "").not.toContain(stateHome);

  const dispatchedSettings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
    hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string }> }>>;
  };

  const daemonPort = new URL(daemon.baseURL).port;
  const runDispatchedHook = (event: string, payload: Record<string, unknown>) => {
    const hookCommand = dispatchedSettings.hooks[event]?.[0]?.hooks[0]?.command;
    expect(hookCommand, `missing dispatched hook command for ${event}`).toBeTruthy();
    expect(hookCommand).toContain("dist/satellites/gemini-hook.mjs");
    expect(hookCommand).toContain(process.execPath);
    const res = spawnSync("/bin/sh", ["-c", hookCommand!], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        MISSION_PORT: daemonPort,
        MISSION_HOME: daemon.home,
      },
      timeout: 5_000,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual({});
  };

  runDispatchedHook("BeforeAgent", {
    session_id: "gem-e2e-session-1",
    transcript_path: transcriptPath,
    cwd: running.worktreePath,
    prompt: task.intent,
  });
  runDispatchedHook("AfterAgent", {
    session_id: "gem-e2e-session-1",
    transcript_path: transcriptPath,
    cwd: running.worktreePath,
  });

  // Verify session metadata and transcript render in the live dashboard.
  const getSession = async (): Promise<Session | undefined> =>
    ((await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Session[]).find(
      (s) => s.id === running.sessionId,
    );
  await expect.poll(async () => (await getSession())?.meta?.modelId, { timeout: 10_000 }).toBe(
    "gemini-3.1-pro-preview",
  );

  const row = page
    .getByRole("navigation", { name: "Sessions" })
    .locator("button.rail-row", { hasText: running.title });
  await expect(row).toBeVisible();
  await row.click();
  await expect(
    page.getByText("Health module summary: exports healthStatus and HEALTH_CAPABILITIES."),
  ).toBeVisible();
});
