import { mkdirSync, rmSync } from "node:fs";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { resolve } from "node:path";
import type { Locator } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { bundleWhatsNewReleaseDaemon } from "../fixtures/feature-flags-build.ts";
import { expect, test } from "../fixtures/test.ts";

// What an existing installation sees on upgrading to the release that turns Copilot, Achievements
// and Guided tours in Setup on by default: the shipped What's new cards (the daemon bundle reports
// version 2.6.0, the cards' release, so they count as released), and, for an install with
// history, one achievements backfill summary on its first dashboard. Shipped defaults, no flag
// stored, as an upgraded install that never chose has.

const bundle = resolve("dist/server", `e2e-default-on-upgrade-${process.pid}-${Date.now()}.mjs`);
test.beforeAll(() => bundleWhatsNewReleaseDaemon(bundle, "2.6.0"));
test.afterAll(() => rmSync(bundle, { force: true }));
test.use({ daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle }, shippedFlagDefaults: true });

async function capture(target: Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("default-on-upgrade");
  mkdirSync(dir, { recursive: true });
  await target.page().mouse.move(0, 0);
  await target.screenshot({ path: `${dir}${name}.png`, animations: "disabled" });
}

/** Insert one row, filling every NOT NULL column without a default that `values` leaves out. */
function insertRow(db: DatabaseSync, table: string, values: Record<string, SQLInputValue>): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown }>;
  const row: Record<string, SQLInputValue> = {};
  for (const column of columns) {
    if (column.name in values) row[column.name] = values[column.name]!;
    else if (column.notnull && column.dflt_value === null) row[column.name] = /INT|REAL|NUM/i.test(column.type) ? 0 : "";
  }
  const names = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...names.map((name) => row[name]!));
}

/** An installation from before this release: its What's new history forgotten, and no achievement state. */
async function upgradeFromBeforeThisRelease(daemon: DaemonHandle, history: (db: DatabaseSync) => void = () => undefined): Promise<void> {
  await daemon.shutdown();
  withDaemonDb(daemon, (db) => {
    db.exec("UPDATE app_config SET value = json_remove(value, '$.whatsNewSeen') WHERE key = 'ui'");
    for (const table of ["achievement_unlocks", "achievement_batches", "achievement_progress", "achievement_meta", "achievement_pr_observations"]) {
      db.exec(`DELETE FROM ${table}`);
    }
    history(db);
  });
  await daemon.restart();
}

test("an upgrade shows the Copilot, Achievements and Guided tours cards, and each follows its flag", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  await upgradeFromBeforeThisRelease(daemon);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  const stack = page.getByRole("region", { name: "What's new" });
  const copilot = stack.getByRole("article", { name: "Ask Copilot how to do anything" });
  const achievements = stack.getByRole("article", { name: "Track your achievements" });
  const tours = stack.getByRole("article", { name: "Guided tours moved to Setup" });
  await expect(copilot).toBeVisible();
  await expect(achievements).toBeVisible();
  await expect(tours).toBeVisible();
  await expect(copilot).toContainText("press Shift+C");
  await expect(achievements).toContainText("never sent through telemetry");
  await expect(tours).toContainText("Settings > Setup");
  await expect(achievements.getByRole("button", { name: "Open Achievements settings" })).toBeVisible();
  await expect(tours.getByRole("button", { name: "Open Setup" })).toBeVisible();
  // The stack scrolls inside itself, so each card is captured on its own.
  for (const [card, name] of [[copilot, "copilot"], [achievements, "achievements"], [tours, "guided-tours"]] as const) {
    await card.scrollIntoViewIfNeeded();
    await capture(card, `whats-new-card-${name}`);
  }

  // A card waits on its flag: switched off, the Copilot card goes; back on, it returns.
  const set = async (enabled: boolean) => {
    const response = await page.request.put(`${daemon.baseURL}/api/feature-flags`, { data: { kind: "flag", id: "copilot", enabled } });
    expect(response.ok()).toBe(true);
  };
  await set(false);
  await expect(copilot).toHaveCount(0);
  await expect(tours).toBeVisible();
  await set(true);
  await expect(copilot).toBeVisible();
});

test("an upgraded install with history gets one backfill summary, and Settings > Achievements reads the revised copy", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  // Three ship tasks that merged before the upgrade: history the tracker counts on its first start.
  await upgradeFromBeforeThisRelease(daemon, (db) => {
    const at = Date.now() - 10 * 86_400_000;
    for (let i = 1; i <= 3; i++) {
      const id = `e2e-upgrade-shipped-${i}`;
      insertRow(db, "tasks", {
        id, title: `Shipped ${i}`, intent: "Something that merged.", kind: "ship", agent: "claude",
        repo_root: daemon.repo, status: "done", created_at: at, updated_at: at,
      });
      insertRow(db, "work_episode_prs", {
        episode_id: `e2e-upgrade-episode-${i}`, repo_root: daemon.repo, session_id: `e2e-upgrade-session-${i}`, task_id: id,
        pr_url: `https://github.com/example/repo/pull/${i}`, pr_state: "merged", merged_at: at, updated_at: at,
      });
    }
  });
  await page.goto(`${daemon.baseURL}/#/fleet`);
  const summary = page.getByRole("dialog", { name: "Achievements are on" });
  await expect(summary).toBeVisible({ timeout: 30_000 });
  await expect(summary).toContainText(/You've already earned \d+ achievements and reached level 1, Solo\./);
  await capture(summary, "backfill-summary-on-upgrade");
  await summary.getByRole("button", { name: "Later" }).click();
  await expect(summary).toHaveCount(0);

  await page.goto(`${daemon.baseURL}/#/settings/achievements`);
  const panel = page.getByRole("region", { name: "Achievements" });
  await expect(panel).toContainText("Achievement data is kept on this machine and is never sent through telemetry.");
  await expect(panel).not.toContainText("Agents are never told about achievements");
  await expect(panel.getByRole("checkbox", { name: "Show achievements" })).toBeChecked();
  await capture(panel, "achievements-settings-copy");
});
