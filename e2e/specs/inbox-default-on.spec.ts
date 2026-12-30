import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, LEGACY_INBOX_FLAGS, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: the five inbox flags are default-on. An install that never chose gets the
 * title-bar Inbox mark, its `i` key and Settings > Inbox with nothing stored and Enable all off;
 * Settings lists the five under Advanced, on, and Settings > Inbox has the Focused Inbox controls; and an operator's off brings the old title bar back
 * in every window without a reload. An upgraded install that had turned reports out of the inbox
 * keeps them out, because the daemon copies that switch into the Reports category at its first
 * start with the flag on.
 *
 * No stored flag choice at all, so the fixture seeds nothing: neither the suite's inbox offs
 * (`legacyInbox`) nor its Copilot and Achievements offs.
 */
test.use({ shippedFlagDefaults: true });

const EVIDENCE = artifactsDir("inbox-default-on");
type Flags = { config: { enableAll: boolean; overrides: Record<string, boolean> } };

async function capture(target: Locator | Page, name: string, page: Page): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await expect(page.locator(".tooltip")).toHaveCount(0, { timeout: 3000 }).catch(() => undefined);
  await target.screenshot({ path: join(EVIDENCE, `${name}.png`) });
  console.log(`CAPTURED e2e/.artifacts/inbox-default-on/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`);
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

async function post<T>(daemon: DaemonHandle, path: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

/** One SDK session on a task with a question pending, filed the way the MCP `request_input` tool files it. */
async function sessionWithQuestion(daemon: DaemonHandle, question: string): Promise<Session> {
  const task = await post<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: "Pick the parser", intent: "pick the parser", kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
  });
  let session: Session | undefined;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === task.id);
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  await post(daemon, "/mcp/reviews", {
    env: {}, cwd: session!.cwd, asyncCapable: true, kind: "input", title: question, body: question, snoozable: true,
  }, { "x-harness-token": token });
  return session!;
}

const inboxMark = (page: Page) => page.getByRole("button", { name: /^Inbox, / });
const toAnswer = (page: Page) => page.locator("button.pulse-seg", { hasText: "to answer" });

test("an untouched install has the Inbox mark, i and Settings > Inbox, lists the inbox flags under Advanced, and an off restores the title bar live", async ({ dashboard: page, context, daemon }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  expect((await api<Flags>(daemon, "/api/feature-flags")).config).toEqual({ enableAll: false, overrides: {} });
  await sessionWithQuestion(daemon, "Which parser should I keep?");

  // The title bar ends in the mark, which counts the question, and the segment it replaces is gone.
  await expect(page.getByRole("button", { name: /^Inbox, 1 to answer/ })).toBeVisible();
  await expect(toAnswer(page)).toHaveCount(0);
  await capture(page.locator(".topbar-actions"), "01-title-bar-mark", page);
  // `i` opens and closes the Inbox from the fleet.
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await page.keyboard.press("i");
  await expect(inbox).toBeVisible();
  await expect(inbox).toContainText("Which parser should I keep?");
  await capture(page, "01b-inbox-open", page);
  await page.keyboard.press("i");
  await expect(inbox).toHaveCount(0);

  // Settings > Inbox is in the rail and opens on the default-on Inbox settings hub overview.
  await page.goto(`${daemon.baseURL}/#/settings/inbox`);
  const hub = page.getByRole("region", { name: "Inbox sections" });
  await expect(hub).toBeVisible();
  await hub.getByRole("button", { name: "Replies & reports", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Reports", exact: true })).toBeChecked();
  // Focused Inbox is on: Previews & summaries offers Written detail, Concise first.
  await page.getByRole("tablist", { name: "Inbox sections" }).getByRole("tab", { name: "Previews & summaries", exact: true }).click();
  await expect(page.getByRole("radio", { name: "Concise" })).toBeChecked();
  await capture(page.locator(".settings-pane"), "01c-focused-inbox-settings", page);

  // Settings > Feature flags: the five are on by default, under Advanced, with nothing turned off.
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flags = page.getByRole("region", { name: "Feature flags", exact: true });
  const advanced = flags.getByRole("button", { name: /Advanced/ });
  await expect(advanced).toContainText("0 turned off");
  await advanced.click();
  const list = flags.locator("#feature-flags-advanced");
  for (const label of ["Inbox in the title bar", "Inbox file previews", "Did not start in the inbox", "Focused Inbox", "Scout reports in Inbox"]) {
    await expect(list.getByRole("button", { name: `${label}: on` })).toHaveAttribute("aria-pressed", "true");
  }
  for (const id of LEGACY_INBOX_FLAGS) await expect(list.locator(`[data-anchor="feature-flags/${id}"]`)).toHaveCount(1);
  await capture(list, "02-advanced-inbox-flags-on", page);

  // An off from a second window reaches this one with no reload: the segments are back.
  await page.evaluate(() => { window.location.hash = "#/fleet"; });
  await expect(inboxMark(page)).toBeVisible();
  const peer = await context.newPage();
  await peer.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await peer.getByRole("button", { name: /Advanced/, expanded: false }).click();
  await peer.getByRole("button", { name: "Inbox in the title bar: on" }).click();
  await expect(peer.getByRole("button", { name: "Inbox in the title bar: off" })).toBeVisible();
  await expect.poll(async () => (await api<Flags>(daemon, "/api/feature-flags")).config.overrides["inbox-title-bar"]).toBe(false);
  await expect(inboxMark(page)).toHaveCount(0);
  await expect(toAnswer(page).locator(".pulse-n")).toHaveText("1");
  await capture(page.locator(".topbar"), "03-title-bar-after-off", page);
  await peer.close();
});

test("an upgraded install that had turned reports out of the inbox keeps them out", async ({ dashboard: page, daemon }) => {
  // The state a long-time operator left before this release: reports switched out of the inbox in
  // the alert popover, the Inbox categories never seeded, and no flag choice stored.
  await daemon.shutdown();
  withDaemonDb(daemon, db => {
    const row = db.prepare("SELECT value FROM app_config WHERE key = 'ui'").get() as { value: string } | undefined;
    const ui = row ? JSON.parse(row.value) as Record<string, unknown> & { alerts?: Record<string, unknown> } : {};
    const next = { ...ui, alerts: { ...ui.alerts, reportsInInbox: false }, inboxCategoriesSeeded: false };
    db.prepare("INSERT INTO app_config (key, value) VALUES ('ui', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify(next));
    db.prepare("DELETE FROM app_config WHERE key = 'featureFlags'").run();
  });
  await daemon.restart();

  // The first start with the flag on copies the old switch into the Reports category, once.
  await expect.poll(async () => {
    const { config } = await api<{ config: { inboxCategoriesSeeded: boolean; inbox: { categories: { reports: boolean } } } }>(daemon, "/api/ui/config");
    return [config.inboxCategoriesSeeded, config.inbox.categories.reports];
  }).toEqual([true, false]);
  await page.goto(`${daemon.baseURL}/#/settings/inbox`);
  await page.getByRole("region", { name: "Inbox sections" }).getByRole("button", { name: "Replies & reports", exact: true }).click();
  const reports = page.getByRole("checkbox", { name: "Reports", exact: true });
  await expect(reports).not.toBeChecked();
  await page.getByRole("tablist", { name: "Inbox sections" }).getByRole("tab", { name: "Rows to answer", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Session control requests" })).toBeChecked();
  await capture(page.locator(".settings-pane"), "04-upgrade-reports-kept-out", page);
});
