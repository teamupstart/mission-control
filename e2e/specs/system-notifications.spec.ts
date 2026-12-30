import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { SystemNotification } from "../../src/shared/system-notifications.ts";
import type { Task } from "../../src/shared/types.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * System alerts in the Attention Inbox (`system-notifications`).
 *
 * What is at stake: a background service that fails has no session to speak for it, so the inbox is
 * the only place the operator can find out, and an alert that nags about a problem they already set
 * aside is one they stop reading. The daemon, its routes, its stream and the dashboard are real. No
 * daemon operation raises an alert yet, so the failing service is a mock source this spec drives
 * through the daemon's command file (`src/server/system-notifications/test-fixture.ts`).
 */
test.use({ legacyInbox: false, daemonEnv: { MISSION_TEST_SYSTEM_NOTIFICATIONS_FIXTURE: "1" } });

const EVIDENCE = artifactsDir("system-notifications");
const TITLE = "Scheduled database backup failed";
const problem = {
  source: "mock-backup",
  key: "scheduled",
  fingerprint: "EACCES",
  title: TITLE,
  summary: "Mission Control could not write to the backup folder, so no copy was kept.",
  details: "EACCES: permission denied, open '/backups/harness-1.db'",
  settingsLink: { category: "storage", anchor: "storage/backups", label: "Open backup settings" },
};

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(page.locator(".tooltip")).toHaveCount(0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/system-notifications/${name}.png`);
}

function send(daemon: DaemonHandle, command: object): void {
  appendFileSync(join(daemon.home, "system-notifications-fixture.jsonl"), `${JSON.stringify(command)}\n`);
}
const source = (daemon: DaemonHandle, retry: { ok: boolean; message?: string }) =>
  send(daemon, { do: "source", id: "mock-backup", label: "Database backup", retry });
const raise = (daemon: DaemonHandle, over: Partial<typeof problem> = {}) => send(daemon, { do: "raise", ...problem, ...over });

async function api<T>(daemon: DaemonHandle, path: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`);
  expect(response.ok, path).toBe(true);
  return await response.json() as T;
}

/** The alerts the daemon's own stream is publishing, read from a fresh connection's snapshot. */
const published = (page: Page) => page.evaluate(() => new Promise<SystemNotification[] | null>((resolve) => {
  const stream = new EventSource("/events");
  stream.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.type !== "snapshot") return;
    stream.close();
    resolve(message.systemNotifications ?? null);
  };
}));

const inboxMark = (page: Page) => page.getByRole("button", { name: /^Inbox, / });
const inboxDialog = (page: Page) => page.getByRole("dialog", { name: "Attention inbox" });
const alertCard = (page: Page, title = TITLE) => inboxDialog(page).getByRole("region", { name: `System alert: ${title}` });
const tab = (page: Page, name: string) => inboxDialog(page).getByRole("tab", { name: new RegExp(`^${name}`) });
const listed = (page: Page) => inboxDialog(page).getByRole("listbox", { name: "Inbox items" }).getByRole("option").filter({ hasText: TITLE });

async function openInbox(page: Page): Promise<Locator> {
  const inbox = inboxDialog(page);
  await expect(async () => {
    if (!(await inbox.isVisible())) await inboxMark(page).click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

async function closeInbox(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(inboxDialog(page)).toBeHidden();
}

/** Record the desktop notifications the dashboard raises, which are OS chrome no page can see. */
async function recordToasts(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const raised: string[] = [];
    (window as unknown as { __raised: string[] }).__raised = raised;
    class FakeNotification {
      static permission = "granted";
      static requestPermission = async (): Promise<string> => "granted";
      onclick: (() => void) | null = null;
      constructor(title: string) {
        raised.push(title);
        (window as unknown as { __last: FakeNotification }).__last = this;
      }
      close(): void {}
    }
    (window as unknown as { Notification: unknown }).Notification = FakeNotification;
  });
}
const toasts = (page: Page) => page.evaluate(() => (window as unknown as { __raised: string[] }).__raised);

test("an alert appears in the inbox and its count only with the preview on, and says what failed", async ({ dashboard: page, daemon }) => {
  source(daemon, { ok: false, message: "The backup folder is still not writable." });
  raise(daemon);
  // Raised with the preview off: kept, but nothing is published or drawn.
  await expect(inboxMark(page)).toHaveAccessibleName(/0 to answer/);
  await setFeatureFlag(daemon.baseURL, "system-notifications", true);
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);

  const inbox = await openInbox(page);
  await expectContentClearsBorder(inbox);
  await expect(inbox.getByRole("group", { name: "System alerts" })).toBeVisible();
  const card = alertCard(page);
  await expect(card.getByText(problem.summary)).toBeVisible();
  await expect(card.getByText("Database backup", { exact: true })).toBeVisible();
  await shoot(page, "01-card");

  const details = card.getByRole("region", { name: "Technical details" });
  await expect(details).toHaveCount(0);
  await card.getByRole("button", { name: "Show technical details" }).click();
  await expect(details).toHaveText(problem.details);
  await shoot(page, "02-card-details");
  await card.getByRole("button", { name: "Hide technical details" }).click();
  await expect(details).toHaveCount(0);

  // Off again takes the row and the count away at once.
  await setFeatureFlag(daemon.baseURL, "system-notifications", false);
  await expect(card).toHaveCount(0);
  await expect(inboxMark(page)).toHaveAccessibleName(/0 to answer/);
  expect(await published(page)).toBeNull();
});

test("Retry says why it failed and clears the alert when it works, and the settings link opens the setting", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "system-notifications", true);
  source(daemon, { ok: false, message: "The backup folder is still not writable." });
  raise(daemon);
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);
  await openInbox(page);
  const card = alertCard(page);

  await card.getByRole("button", { name: "Open backup settings" }).click();
  await expect(inboxDialog(page)).toBeHidden();
  await expect(page).toHaveURL(/#\/settings\/storage/);
  await expect(page.locator('[data-anchor="storage/backups"]').first()).toBeVisible();

  await openInbox(page);
  await card.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(card.getByRole("alert")).toHaveText("The backup folder is still not writable.");
  await shoot(page, "03-retry-failed");

  // The folder is writable now. A repeat of the same problem proves the daemon read the change.
  source(daemon, { ok: true, message: "Backup complete." });
  raise(daemon);
  await expect(card.getByText(/^Failed 2 times/)).toBeVisible();
  await card.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect.poll(() => published(page)).toEqual([]);
});

test("Fix with agent starts one session, opens it, and the card then opens that session", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  // Away from the fleet both times, so arriving on the conversation is the control's own doing.
  const elsewhere = () => page.goto(`${daemon.baseURL}/#/settings/inbox`);
  const expectSessionOpen = async () => {
    await expect(page).toHaveURL(/#\/fleet/);
    await expect(page.getByText(`Troubleshoot: ${TITLE}`).first()).toBeVisible();
    // The conversation holds the daemon-written brief, which names the failing source.
    await expect(page.getByText("Generic Diagnostic Guidance").first()).toBeVisible();
  };
  await setFeatureFlag(daemon.baseURL, "system-notifications", true);
  await elsewhere();
  raise(daemon);
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);
  await openInbox(page);
  await alertCard(page).getByRole("button", { name: "Fix with agent" }).click();
  // The inbox leaves for the session once it has launched.
  await expect(inboxDialog(page)).toBeHidden({ timeout: 60_000 });

  const [linked] = (await published(page))!;
  expect(linked?.remediationSessionId).toBeTruthy();
  await expectSessionOpen();

  // A second request for the same alert returns the same work rather than starting more.
  const again = await fetch(`${daemon.baseURL}/api/system-notifications/${encodeURIComponent(linked!.id)}/fix`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  expect(((await again.json()) as { task: Task }).task.id).toBe(linked!.remediationTaskId);
  expect((await api<Task[]>(daemon, "/api/tasks")).filter((task) => task.kind === "chat")).toHaveLength(1);

  await elsewhere();
  await openInbox(page);
  await expect(alertCard(page).getByRole("button", { name: "Fix with agent" })).toHaveCount(0);
  await shoot(page, "04-open-session");
  await alertCard(page).getByRole("button", { name: "Open session" }).click();
  await expect(inboxDialog(page)).toBeHidden();
  await expectSessionOpen();
});

test("Remind me later moves an alert to Snoozed and out of the count, and Show now brings it back", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "system-notifications", true);
  source(daemon, { ok: true });
  raise(daemon);
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);
  const inbox = await openInbox(page);
  await alertCard(page).getByRole("button", { name: "Remind me later ▾" }).click();
  await alertCard(page).getByRole("group", { name: "Remind me later" }).getByRole("button").first().click();
  await expect(alertCard(page)).toHaveCount(0);
  await expect(inboxMark(page)).toHaveAccessibleName(/0 to answer.*1 snoozed/);

  await tab(page, "Snoozed").click();
  const snoozed = inbox.getByRole("region", { name: `Snoozed: ${TITLE}` });
  await expect(snoozed.getByText(problem.summary)).toBeVisible();
  await shoot(page, "05-snoozed");
  await snoozed.getByRole("button", { name: "Show now", exact: true }).click();
  await expect(snoozed).toHaveCount(0);
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);
});

test("Acknowledge quiets one problem, a different one returns, and a recovery clears the row", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "system-notifications", true);
  raise(daemon);
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);
  await openInbox(page);
  await alertCard(page).getByRole("button", { name: "Acknowledge" }).click();
  await expect(alertCard(page)).toHaveCount(0);
  await expect(inboxMark(page)).toHaveAccessibleName(/0 to answer/);
  await closeInbox(page);

  // The same problem again stays quiet. The other alert, sent after it, proves the repeat was read.
  raise(daemon);
  raise(daemon, { key: "manual", title: "Manual database backup failed" });
  await expect.poll(async () => (await published(page))?.map((alert) => alert.key)).toEqual(["manual"]);
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);

  raise(daemon, { fingerprint: "ENOSPC", summary: "The backup disk is full." });
  await expect(inboxMark(page)).toHaveAccessibleName(/2 to answer/);
  await openInbox(page);
  await listed(page).click();
  await expect(alertCard(page).getByText("The backup disk is full.")).toBeVisible();

  send(daemon, { do: "resolve", source: "mock-backup", key: "scheduled" });
  await expect(alertCard(page)).toHaveCount(0);
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);
});

test("Settings > Inbox hides system alerts, and desktop alerts for them are off until switched on", async ({ dashboard: page, daemon }) => {
  await recordToasts(page);
  await page.goto(`${daemon.baseURL}/#/settings/inbox`);
  await page.reload();
  await page.getByRole("region", { name: "Inbox sections" }).getByRole("button", { name: "Rows to answer", exact: true }).click();
  // With the preview off neither control is offered.
  await expect(page.getByRole("checkbox", { name: "Stuck sessions" })).toBeVisible();
  const category = page.getByRole("checkbox", { name: "System alerts", exact: true });
  await expect(category).toHaveCount(0);
  await page.getByRole("button", { name: /^Alerts & away mode/ }).click();
  await expect(page.getByRole("switch", { name: "Stuck sessions notify", exact: true })).toBeVisible();
  await expect(page.getByRole("switch", { name: "System alerts notify", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await setFeatureFlag(daemon.baseURL, "system-notifications", true);
  await expect(category).toBeChecked();
  raise(daemon);
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);
  await category.scrollIntoViewIfNeeded();
  await shoot(page, "06-settings-inbox");
  await category.uncheck();
  await expect(inboxMark(page)).toHaveAccessibleName(/0 to answer/);
  await category.check();
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);

  await page.getByRole("button", { name: /^Alerts & away mode/ }).click();
  const panel = page.getByRole("dialog", { name: "Alert settings" });
  const toggle = panel.getByRole("switch", { name: "System alerts notify", exact: true });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await shoot(page, "07-alerts-switch");
  const desktop = panel.getByRole("switch", { name: "Desktop notifications", exact: true });
  if (await desktop.getAttribute("aria-checked") !== "true") await desktop.click();
  await expect(desktop).toHaveAttribute("aria-checked", "true");
  // Raised with desktop notifications on, so this one switch is all that keeps it quiet.
  raise(daemon, { key: "weekly", title: "Weekly database backup failed" });
  await expect(inboxMark(page)).toHaveAccessibleName(/2 to answer/);
  expect(await toasts(page), "off by default: a new alert says nothing").toEqual([]);
  send(daemon, { do: "resolve", source: "mock-backup", key: "weekly" });
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Escape");
  raise(daemon, { key: "manual", title: "Manual database backup failed" });
  await expect.poll(() => toasts(page)).toEqual(["Manual database backup failed"]);
  // The notification opens the inbox at that alert.
  await page.evaluate(() => (window as unknown as { __last: Notification }).__last.onclick?.(new Event("click")));
  await expect(alertCard(page, "Manual database backup failed")).toBeVisible();
  await closeInbox(page);

  // Clicked after the alert has cleared, it says so instead of opening the other alert.
  send(daemon, { do: "resolve", source: "mock-backup", key: "manual" });
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);
  await page.evaluate(() => (window as unknown as { __last: Notification }).__last.onclick?.(new Event("click")));
  await expect(inboxDialog(page).getByText("This request is no longer in the inbox.")).toBeVisible();
  await expect(alertCard(page)).toHaveCount(0);
  await shoot(page, "08-notification-cleared");
});

test("turning the preview on again announces nothing already open, and only what is raised after it", async ({ dashboard: page, daemon }) => {
  await recordToasts(page);
  // Deliver each alert's own update late, so the flag change is always drawn before it.
  await page.addInitScript(() => {
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        const late = new WeakSet<Event>();
        this.addEventListener("message", (event) => {
          if (late.has(event) || JSON.parse(event.data).type !== "system_notification_upsert") return;
          event.stopImmediatePropagation();
          setTimeout(() => {
            const again = new MessageEvent("message", { data: event.data });
            late.add(again);
            this.dispatchEvent(again);
          }, 500);
        });
      }
    };
  });
  await page.reload();
  await setFeatureFlag(daemon.baseURL, "system-notifications", true);
  await page.getByRole("button", { name: /^Alerts & away mode/ }).click();
  const panel = page.getByRole("dialog", { name: "Alert settings" });
  for (const name of ["Desktop notifications", "System alerts notify"]) {
    const control = panel.getByRole("switch", { name, exact: true });
    if (await control.getAttribute("aria-checked") !== "true") await control.click();
    await expect(control).toHaveAttribute("aria-checked", "true");
  }
  await page.keyboard.press("Escape");
  raise(daemon);
  raise(daemon, { key: "weekly", title: "Weekly database backup failed" });
  await expect.poll(async () => (await toasts(page)).length).toBe(2);

  await setFeatureFlag(daemon.baseURL, "system-notifications", false);
  await expect(inboxMark(page)).toHaveAccessibleName(/0 to answer/);
  await setFeatureFlag(daemon.baseURL, "system-notifications", true);
  await expect(inboxMark(page)).toHaveAccessibleName(/2 to answer/);

  raise(daemon, { key: "manual", title: "Manual database backup failed" });
  await expect(inboxMark(page)).toHaveAccessibleName(/3 to answer/);
  await expect.poll(async () => (await toasts(page)).slice(2)).toEqual(["Manual database backup failed"]);
});

test("a retry's success is dropped once the alert reports a different problem, and its failure is not", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "system-notifications", true);
  source(daemon, { ok: false });
  raise(daemon);
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);
  await openInbox(page);
  const card = alertCard(page);

  // Hold each answer until the alert has changed under it.
  let answer = { ok: true, message: "Backup complete." };
  let release = () => {};
  await page.route("**/api/system-notifications/*/retry", async (route) => {
    await new Promise<void>((resolve) => { release = resolve; });
    await route.fulfill({ json: answer });
  });
  const retryAcross = async (fingerprint: string, summary: string) => {
    const asked = page.waitForRequest("**/api/system-notifications/*/retry");
    await card.getByRole("button", { name: "Retry", exact: true }).click();
    await asked;
    raise(daemon, { fingerprint, summary });
    await expect(card.getByText(summary)).toBeVisible();
    release();
    await expect(card.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
  };

  await retryAcross("ENOSPC", "The backup disk is full.");
  await expect(card.getByText("Backup complete.")).toHaveCount(0);

  // A retry that failed is often what reported the new problem, so its answer stays.
  answer = { ok: false, message: "The backup disk went away." };
  await retryAcross("ENODEV", "The backup disk is not mounted.");
  await expect(card.getByRole("alert")).toHaveText("The backup disk went away.");
});

test("a launch that ends before the card ever showed it still says the session did not start", async ({ dashboard: page, daemon }) => {
  // Drop the updates that carry the troubleshooting task, as if it ended before one was drawn.
  await page.addInitScript(() => {
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        this.addEventListener("message", (event) => {
          const message = JSON.parse(event.data);
          if (message.type === "system_notification_upsert" && message.notification.remediationTaskId) event.stopImmediatePropagation();
        });
      }
    };
  });
  await page.reload();
  await setFeatureFlag(daemon.baseURL, "system-notifications", true);
  raise(daemon);
  await expect(inboxMark(page)).toHaveAccessibleName(/1 to answer/);
  await openInbox(page);
  const launched = page.waitForResponse("**/api/system-notifications/*/fix");
  await alertCard(page).getByRole("button", { name: "Fix with agent" }).click();
  const { task } = await (await launched).json() as { task: Task };
  const cancelled = await fetch(`${daemon.baseURL}/api/tasks/${task.id}/cancel`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  expect(cancelled.ok).toBe(true);
  await expect(alertCard(page).getByRole("alert")).toHaveText("The troubleshooting session did not start. Try again.");
  await expect(alertCard(page).getByRole("button", { name: "Fix with agent" })).toBeEnabled();
});
