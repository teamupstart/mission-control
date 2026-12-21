import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { openDisplaySection } from "../fixtures/display-items.ts";
import { recordsIn } from "../fixtures/records.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

/**
 * Auto mode defaults on for dispatched sessions while its mode indicator stays hidden by
 * default on both board cards and the conversation window, with Display settings opt-in and
 * a one-time migration for existing users.
 *
 * No model tokens are spent: agent binaries are redirected by `e2e/fixtures/fake-agents.ts`.
 */

const EVIDENCE = artifactsDir("auto-mode-and-mode-indicator");

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/auto-mode-and-mode-indicator/${name}.png`);
}

interface LiveSession {
  id: string;
  agent: string;
  name: string;
  state: string;
  permissionMode: string | null;
  task?: { id: string } | null;
}

async function dispatchIdleSession(
  page: Page,
  daemon: DaemonHandle,
  title: string,
  agent: "claude" | "codex" | "gemini" = "claude",
  intent = `work on ${title}`,
): Promise<LiveSession> {
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  if (agent !== "claude") {
    await dialog.getByLabel("Agent").selectOption(agent);
  }
  await dialog.getByPlaceholder("What should this agent do?").fill(intent);
  await dialog.getByRole("button", { name: /Backlog details/ }).click();
  await dialog.getByPlaceholder("summarized from the task if left blank").fill(title);
  await dialog
    .locator("select")
    .filter({ hasText: "finish without a Workflow" })
    .selectOption("__none");
  const created = page.waitForResponse((r) => r.url().endsWith("/api/tasks") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const response = await created;
  expect(response.ok(), await response.text()).toBe(true);
  const task = (await response.json()) as { id: string };
  await expect(dialog).toBeHidden();

  let found: LiveSession | undefined;
  await expect
    .poll(
      async () => {
        const res = await fetch(`${daemon.baseURL}/api/sessions`);
        const rows = (await res.json()) as LiveSession[];
        found = rows.find((s) => s.task?.id === task.id && s.state !== "exited");
        return found?.state ?? "";
      },
      { timeout: 60_000, message: `dispatched ${agent} session should settle idle` },
    )
    .toBe("idle");
  return found!;
}

test("auto mode defaults on while board cards and conversation header hide the mode indicator until opted in", async ({
  dashboard,
  daemon,
}) => {
  await dashboard.setViewportSize({ width: 1400, height: 960 });

  // Verify autoModeOnDispatch defaults on.
  const harnesses = (await (await fetch(`${daemon.baseURL}/api/harnesses/config`)).json()) as {
    autoModeOnDispatch: boolean;
  };
  expect(harnesses.autoModeOnDispatch).toBe(true);

  const session = await dispatchIdleSession(dashboard, daemon, "Quiet auto session");
  expect(session.permissionMode).toBe("auto");

  // Switch to Board layout without touching hiddenDisplayItems (shipped defaults govern).
  const putBoard = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ layout: "board" }),
  });
  expect(putBoard.ok).toBe(true);
  await dashboard.reload();

  // 1. Board card hides the mode indicator by default.
  const tile = dashboard.locator("main.board .tile").first();
  await expect(tile).toBeVisible();
  await expect(tile.locator(".mode")).toHaveCount(0);
  await shoot(dashboard, "01-board-default-hidden");

  // 2. Conversation window also hides the mode indicator by default.
  await tile.locator(".tile-name").click();
  const detail = dashboard.getByRole("complementary", { name: "Session detail workspace" });
  await expect(detail).toBeVisible();
  await expect(detail.locator("header.detail-head .mode")).toHaveCount(0);
  await shoot(dashboard, "02-conversation-default-hidden");

  // 3. Re-enable board card Permission mode in Settings > Display > Board cards.
  await dashboard.goto(`${daemon.baseURL}/#/settings/display`);
  await openDisplaySection(dashboard, "Board cards");
  const boardPanel = dashboard.locator('[data-anchor="display/board-card"]');
  const boardModeBox = boardPanel.getByRole("checkbox", { name: "Permission mode", exact: true });
  await expect(boardModeBox).not.toBeChecked();
  await expect(boardPanel.locator(".board-card-preview-stage .tile .mode")).toHaveCount(0);

  await boardModeBox.check();
  await expect(boardModeBox).toBeChecked();
  await expect(boardPanel.locator(".board-card-preview-stage .tile .mode")).toHaveCount(1);
  await shoot(dashboard, "03-settings-board-card-enabled");

  // Board card now displays "auto", while conversation window still hides it independently.
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await expect(detail).toBeVisible();
  await expect(detail.locator("header.detail-head .mode")).toHaveCount(0);

  await dashboard.getByRole("button", { name: "Back to the board" }).click();
  await expect(dashboard.locator("main.board .tile .mode")).toHaveCount(1);
  await expect(dashboard.locator("main.board .tile .mode")).toContainText("auto");
  await shoot(dashboard, "04-board-mode-enabled");

  // 4. Re-enable conversation header Session permission mode in Settings > Display > Conversation.
  await dashboard.goto(`${daemon.baseURL}/#/settings/display`);
  await openDisplaySection(dashboard, "Conversation");
  const convPanel = dashboard.locator('[data-anchor="display/conversation-header"]');
  const convModeBox = convPanel.getByRole("checkbox", { name: "Session permission mode", exact: true });
  await expect(convModeBox).not.toBeChecked();
  await expect(convPanel.locator(".conversation-header-preview .mode")).toHaveCount(0);

  await convModeBox.check();
  await expect(convModeBox).toBeChecked();
  await expect(convPanel.locator(".conversation-header-preview .mode")).toHaveCount(1);
  await shoot(dashboard, "05-settings-conversation-header-enabled");

  // Conversation window now displays the live "auto" mode picker, and it persists across reload.
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await dashboard.locator("main.board .tile .tile-name").first().click();
  await expect(detail).toBeVisible();
  const modeButton = detail.locator("header.detail-head").getByRole("button", {
    name: "auto",
    exact: true,
  });
  await expect(modeButton).toBeVisible();
  await modeButton.click();
  await expect(dashboard.getByRole("menu", { name: "Permission mode" })).toBeVisible();
  await dashboard.keyboard.press("Escape");
  await expect(dashboard.getByRole("menu", { name: "Permission mode" })).toBeHidden();
  await shoot(dashboard, "06-conversation-mode-enabled");

  // Reloading keeps both choices enabled on both surfaces and in Display settings.
  await dashboard.reload();
  await expect(dashboard.locator("main.board .tile .mode")).toContainText("auto");
  await dashboard.locator("main.board .tile .tile-name").first().click();
  await expect(detail.locator("header.detail-head .mode")).toContainText("auto");
  await dashboard.goto(`${daemon.baseURL}/#/settings/display`);
  await openDisplaySection(dashboard, "Board cards");
  await expect(dashboard.getByRole("checkbox", { name: "Permission mode", exact: true })).toBeChecked();
  await openDisplaySection(dashboard, "Conversation");
  await expect(dashboard.getByRole("checkbox", { name: "Session permission mode", exact: true })).toBeChecked();

  // 5. Disable board card Permission mode while keeping conversation Session permission mode on:
  // proves the conversation header gate (`detailMode`) is independent of the board card gate (`mode`).
  await openDisplaySection(dashboard, "Board cards");
  await dashboard.getByRole("checkbox", { name: "Permission mode", exact: true }).uncheck();
  await expect(dashboard.locator('[data-anchor="display/board-card"] .board-card-preview-stage .tile .mode')).toHaveCount(0);

  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  // Returning to Fleet lands in the drilled-in conversation view: its mode indicator stays visible.
  await expect(detail).toBeVisible();
  await expect(detail.locator("header.detail-head .mode")).toContainText("auto");
  await dashboard.getByRole("button", { name: "Back to the board" }).click();
  await expect(dashboard.locator("main.board .tile .mode")).toHaveCount(0);

  // Both preferences survive reload: board card stays hidden while conversation header stays visible.
  await dashboard.reload();
  await expect(dashboard.locator("main.board .tile .mode")).toHaveCount(0);
  await dashboard.locator("main.board .tile .tile-name").first().click();
  await expect(detail.locator("header.detail-head .mode")).toContainText("auto");

  await dashboard.goto(`${daemon.baseURL}/#/settings/display`);
  await openDisplaySection(dashboard, "Board cards");
  await expect(dashboard.getByRole("checkbox", { name: "Permission mode", exact: true })).not.toBeChecked();
  await openDisplaySection(dashboard, "Conversation");
  await expect(dashboard.getByRole("checkbox", { name: "Session permission mode", exact: true })).toBeChecked();
});

test("existing users upgrading from seed 3 have both mode indicators hidden once, and re-enabling sticks", async ({
  page,
  daemon,
}) => {
  // Seed a pre-upgrade persisted UI config where both board card and conversation mode
  // indicators were shown, alongside a custom user choice ("cost" hidden).
  withDaemonDb(daemon, (db) => {
    db.prepare(
      `INSERT INTO app_config (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    ).run(
      "ui",
      JSON.stringify({
        layout: "board",
        hiddenDisplayItems: ["worktree", "workflowDetails", "cost"],
        hiddenDisplayItemsSeed: 3,
        showToursOnStartup: false,
        namePromptSeen: true,
        announcedTours: ["residents", "voice-practice"],
      }),
    );
  });

  // Raw `page` fixture so nothing overwrites the seeded pre-upgrade row before migration runs.
  await page.goto(`${daemon.baseURL}/#/settings/display`);
  await openDisplaySection(page, "Board cards");
  const boardPanel = page.locator('[data-anchor="display/board-card"]');
  await expect(boardPanel.getByRole("checkbox", { name: "Permission mode", exact: true })).not.toBeChecked();
  await expect(boardPanel.getByRole("checkbox", { name: "Cost", exact: true })).not.toBeChecked();

  await openDisplaySection(page, "Conversation");
  const convPanel = page.locator('[data-anchor="display/conversation-header"]');
  await expect(convPanel.getByRole("checkbox", { name: "Session permission mode", exact: true })).not.toBeChecked();

  // Explicitly re-enable both indicators; the one-time migration must not re-hide them on reload.
  await convPanel.getByRole("checkbox", { name: "Session permission mode", exact: true }).check();
  await openDisplaySection(page, "Board cards");
  await page.locator('[data-anchor="display/board-card"]')
    .getByRole("checkbox", { name: "Permission mode", exact: true })
    .check();

  await page.reload();
  await openDisplaySection(page, "Board cards");
  await expect(page.getByRole("checkbox", { name: "Permission mode", exact: true })).toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Cost", exact: true })).not.toBeChecked();
  await openDisplaySection(page, "Conversation");
  await expect(page.getByRole("checkbox", { name: "Session permission mode", exact: true })).toBeChecked();

  const persisted = (await (await fetch(`${daemon.baseURL}/api/ui/config`)).json()) as {
    config: { hiddenDisplayItems: string[]; hiddenDisplayItemsSeed: number };
  };
  expect(persisted.config.hiddenDisplayItems).not.toContain("mode");
  expect(persisted.config.hiddenDisplayItems).not.toContain("detailMode");
  expect(persisted.config.hiddenDisplayItems).toContain("cost");
  expect(persisted.config.hiddenDisplayItemsSeed).toBeGreaterThanOrEqual(4);
});

test("default dispatch applies approveForMe to Codex and auto to Gemini while hiding mode indicators by default", async ({
  dashboard,
  daemon,
}) => {
  const harnesses = (await (await fetch(`${daemon.baseURL}/api/harnesses/config`)).json()) as {
    autoModeOnDispatch: boolean;
  };
  expect(harnesses.autoModeOnDispatch).toBe(true);

  const codexSession = await dispatchIdleSession(dashboard, daemon, "Quiet Codex auto", "codex");
  expect(codexSession.agent).toBe("codex");
  expect(codexSession.permissionMode).toBe("approveForMe");

  const geminiSession = await dispatchIdleSession(
    dashboard,
    daemon,
    "Quiet Gemini auto",
    "gemini",
    "AGY_AUTO verify default auto mode on Gemini",
  );
  expect(geminiSession.agent).toBe("gemini");
  expect(geminiSession.permissionMode).toBe("auto");

  const geminiSetModes = recordsIn<{ params: { modeId?: string } }>(
    join(daemon.recordDir, "agy-acp"),
    (file) => file.startsWith("session_set_mode-"),
  ).map((record) => record.params.modeId);
  expect(geminiSetModes).toEqual(["auto"]);

  // Switch to Board layout without touching hiddenDisplayItems: both cards keep mode hidden by default.
  const putBoard = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ layout: "board" }),
  });
  expect(putBoard.ok).toBe(true);
  await dashboard.reload();
  await expect(dashboard.locator("main.board .tile")).toHaveCount(2);
  await expect(dashboard.locator("main.board .tile .mode")).toHaveCount(0);
});
