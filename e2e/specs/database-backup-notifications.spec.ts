import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { SystemNotification } from "../../src/shared/system-notifications.ts";
import { writeUnbackupableDatabase } from "../../test/helpers/upgrade-database.ts";
import { tempDir } from "../../test/temp-root.mjs";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * Real database backup failures raising System alerts in the Attention Inbox.
 *
 * Unlike `system-notifications.spec.ts` (which uses a mock command-file source to test the
 * generic mechanism), this spec forces real failures in the built daemon:
 * 1. A real scheduled backup failing on an invalid backup folder, collapsing repeats on Retry,
 *    supporting Open backup settings, Fix with agent (repo-less troubleshooting chat with the
 *    server-authored Database backup brief), Acknowledge, and auto-clearing on a successful Retry.
 * 2. A real pre-migration upgrade backup (`dist/server/prepare-database.mjs --prepare`) failing
 *    from insufficient disk space on a sparse 2 TiB database, persisting the generic early-boot
 *    handoff file, and surfacing automatically in the Inbox when the daemon starts back up.
 */
test.use({
  legacyInbox: false,
  daemonEnv: { MISSION_TEST_DATABASE_BACKUP_WAKE_MS: "200" },
});

const EVIDENCE = artifactsDir("database-backup-notifications");
const SCHEDULED_TITLE = "Scheduled database backup failed";
const PRE_MIGRATION_TITLE = "Pre-migration database backup failed";

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(page.locator(".tooltip")).toHaveCount(0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/database-backup-notifications/${name}.png`);
}

function backupRoot(daemon: DaemonHandle): string {
  return join(daemon.home, "backups", "database");
}

const inboxMark = (page: Page) => page.getByRole("button", { name: /^Inbox, / });
const inboxDialog = (page: Page) => page.getByRole("dialog", { name: "Attention inbox" });
const alertCard = (page: Page, title: string) =>
  inboxDialog(page).getByRole("region", { name: `System alert: ${title}` });

async function openInbox(page: Page): Promise<Locator> {
  const inbox = inboxDialog(page);
  await expect(async () => {
    if (!(await inbox.isVisible())) await inboxMark(page).click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

const publishedAlerts = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<SystemNotification[] | null>((resolve) => {
        const stream = new EventSource("/events");
        stream.onmessage = (event) => {
          const message = JSON.parse(event.data);
          if (message.type !== "snapshot") return;
          stream.close();
          resolve(message.systemNotifications ?? null);
        };
      }),
  );

test("a failing scheduled backup notifies in the inbox, collapses repeats, offers Fix with agent, and clears on retry", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(120_000);
  const elsewhere = realpathSync(tempDir("e2e-db-backup-symlink-"));
  try {
    await setFeatureFlag(daemon.baseURL, "system-notifications", true);

    // Replace the backup root with a symlink before restarting so the real backup loop fails on wake.
    await daemon.shutdown();
    rmSync(backupRoot(daemon), { recursive: true, force: true });
    mkdirSync(join(daemon.home, "backups"), { recursive: true, mode: 0o700 });
    symlinkSync(elsewhere, backupRoot(daemon));
    await daemon.restart({ MISSION_TEST_DATABASE_BACKUP_WAKE_MS: "200" });

    await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/, { timeout: 30_000 });
    const inbox = await openInbox(page);
    await expectContentClearsBorder(inbox);
    await expect(inbox.getByRole("group", { name: "System alerts" })).toBeVisible();

    const card = alertCard(page, SCHEDULED_TITLE);
    await expect(card).toBeVisible();
    await expect(card.getByText("Database backup", { exact: true })).toBeVisible();
    await expect(card.getByText(/not a valid writable directory/i)).toBeVisible();

    // Expand technical details to confirm exact error and backup path are shown.
    await card.getByRole("button", { name: "Show technical details" }).click();
    const details = card.getByRole("region", { name: "Technical details" });
    await expect(details).toContainText("Database backup root must be a real directory");
    await expect(details).toContainText(backupRoot(daemon));

    // Clicking Retry while still broken fails, shows inline error, and collapses into 1 card (Failed 2 times).
    await card.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(card.getByRole("alert")).toContainText(/not a valid writable directory/i);
    await expect(card.getByText(/^Failed 2 times/)).toBeVisible();
    await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);
    await shoot(page, "01-scheduled-backup-failed");

    // Open backup settings deep-link lands on Settings > Storage > Backups.
    await card.getByRole("button", { name: "Open backup settings" }).click();
    await expect(inboxDialog(page)).toBeHidden();
    await expect(page).toHaveURL(/#\/settings\/storage/);
    await expect(page.locator('[data-anchor="storage/backups"]').first()).toBeVisible();

    // Fix with agent spawns one repo-less troubleshooting chat with the Database backup brief.
    await openInbox(page);
    await alertCard(page, SCHEDULED_TITLE).getByRole("button", { name: "Fix with agent" }).click();
    await expect(inboxDialog(page)).toBeHidden({ timeout: 60_000 });
    await expect(page).toHaveURL(/#\/fleet/);
    await expect(page.getByText(`Troubleshoot: ${SCHEDULED_TITLE}`).first()).toBeVisible();
    await expect(page.getByText("Backup Paths and Context").first()).toBeVisible();
    await expect(page.getByText(/Never delete harness\.db/).first()).toBeVisible();
    await shoot(page, "02-scheduled-fix-session");

    // Restore a real backup directory and click Retry: takes a real scheduled backup and auto-clears the alert.
    rmSync(backupRoot(daemon), { force: true });
    mkdirSync(backupRoot(daemon), { mode: 0o700 });
    await openInbox(page);
    await expect(alertCard(page, SCHEDULED_TITLE).getByRole("button", { name: "Open session" })).toBeVisible();
    await alertCard(page, SCHEDULED_TITLE).getByRole("button", { name: "Retry", exact: true }).click();
    await expect(alertCard(page, SCHEDULED_TITLE)).toHaveCount(0, { timeout: 30_000 });
    await expect(inboxMark(page)).toHaveAccessibleName(/0 to answer/);
    expect(readdirSync(backupRoot(daemon)).some((name) => name.startsWith("scheduled-"))).toBe(true);
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("a pre-migration backup failure from insufficient disk space surfaces in the inbox after rollback and supports Acknowledge", async ({
  dashboard: page,
  daemon,
}) => {
  const upgradeState = realpathSync(tempDir("e2e-premig-space-"));
  try {
    await setFeatureFlag(daemon.baseURL, "system-notifications", true);

    // Run the real built upgrade preparation step against a sparse 2 TiB old-schema database.
    writeUnbackupableDatabase(upgradeState);
    const prepareRun = spawnSync(
      process.execPath,
      [join(process.cwd(), "dist/server/prepare-database.mjs"), "--prepare"],
      {
        encoding: "utf8",
        env: { ...process.env, MISSION_HOME: upgradeState },
      },
    );
    expect(prepareRun.status).toBe(0);
    const refusedLine = prepareRun.stdout
      .split("\n")
      .reverse()
      .find((line) => line.includes("missionDatabasePreparation"));
    expect(refusedLine).toBeTruthy();
    const answer = JSON.parse(refusedLine!) as { result: string; message?: string };
    expect(answer.result).toBe("refused");
    expect(answer.message).toMatch(/There is not enough free disk space/);

    // Hand the real boot-notifications file into the rolled-back daemon's state home and restart.
    const producedBootFile = join(upgradeState, "diagnostics", "boot-notifications.json");
    expect(existsSync(producedBootFile)).toBe(true);

    await daemon.shutdown();
    const daemonBootDir = join(daemon.home, "diagnostics");
    mkdirSync(daemonBootDir, { recursive: true, mode: 0o700 });
    const daemonBootFile = join(daemonBootDir, "boot-notifications.json");
    // Move the real boot handoff file into the restarted daemon's state directory.
    const { copyFileSync } = await import("node:fs");
    copyFileSync(producedBootFile, daemonBootFile);
    await daemon.restart({ MISSION_TEST_DATABASE_BACKUP_WAKE_MS: "300000" });

    // The rolled-back daemon ingests the boot handoff automatically and shows the disk-space alert.
    await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/, { timeout: 30_000 });
    const inbox = await openInbox(page);
    await expectContentClearsBorder(inbox);

    const card = alertCard(page, PRE_MIGRATION_TITLE);
    await expect(card).toBeVisible();
    await expect(card.getByText("Database backup", { exact: true })).toBeVisible();
    await expect(card.getByText(/There is not enough free disk space/)).toBeVisible();
    await expect(card.getByText(/to back up its database before upgrading/)).toBeVisible();
    await expect(card.getByRole("button", { name: "Fix with agent" })).toBeVisible();
    await expect(card.getByRole("button", { name: "Open backup settings" })).toBeVisible();
    await expect(card.getByRole("button", { name: "Acknowledge" })).toBeVisible();

    await card.getByRole("button", { name: "Show technical details" }).click();
    await expect(card.getByRole("region", { name: "Technical details" })).toContainText(
      "Insufficient backup workspace",
    );
    await shoot(page, "03-premigration-space-failed");

    // Acknowledge clears the alert from the inbox, and an identical repeat stays quiet.
    await card.getByRole("button", { name: "Acknowledge" }).click();
    await expect(card).toHaveCount(0);
    await expect(inboxMark(page)).toHaveAccessibleName(/0 to answer/);

    await daemon.shutdown();
    copyFileSync(producedBootFile, daemonBootFile);
    await daemon.restart({ MISSION_TEST_DATABASE_BACKUP_WAKE_MS: "300000" });
    await expect.poll(() => publishedAlerts(page)).toEqual([]);
    await expect(inboxMark(page)).toHaveAccessibleName(/0 to answer/);
  } finally {
    rmSync(upgradeState, { recursive: true, force: true });
  }
});
