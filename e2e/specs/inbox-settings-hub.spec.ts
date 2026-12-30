import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * Settings > Inbox as an overview and pages (`inbox-settings-hub`): the live preview switch, saved
 * values on the cards, keyboard movement, links and search that open the owning page, failures that
 * outlive the page they came from, and the narrow layout.
 */

test.use({ legacyInbox: false });

const EVIDENCE = artifactsDir("inbox-settings-hub");

async function shoot(page: Page, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  // A page opens with focus on its tab, whose tooltip would sit over the picture.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(page.locator(".tooltip")).toHaveCount(0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/inbox-settings-hub/${name}.png`);
}

const overview = (page: Page): Locator => page.getByRole("region", { name: "Inbox sections" });
const card = (page: Page, name: string): Locator => overview(page).getByRole("button", { name, exact: true });
const tab = (page: Page, name: string): Locator =>
  page.getByRole("tablist", { name: "Inbox sections" }).getByRole("tab", { name, exact: true });
const savedInbox = async (baseURL: string): Promise<Record<string, any>> =>
  ((await (await fetch(`${baseURL}/api/ui/config`)).json()) as { config: { inbox: Record<string, any> } }).config.inbox;

async function openHub(page: Page, baseURL: string, hash = "#/settings/inbox"): Promise<void> {
  await setFeatureFlag(baseURL, "workflow-inbox-cards", true);
  await setFeatureFlag(baseURL, "inbox-settings-hub", true);
  await page.goto(`${baseURL}/${hash}`);
}

test("the flag switches Settings > Inbox live between the overview and one page, keeping saved values", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`${daemon.baseURL}/#/settings/inbox`);
  // On by default: opens on the overview cards.
  await expect(overview(page)).toBeVisible();
  await expect(page.getByRole("heading", { name: "What appears right now" })).toHaveCount(0);
  // Workflow runs is its own preview: its card comes and goes with that flag, live.
  await expect(overview(page).getByRole("button")).toHaveCount(3);
  await setFeatureFlag(daemon.baseURL, "workflow-inbox-cards", true);
  await expect(overview(page).getByRole("button")).toHaveCount(4);

  await setFeatureFlag(daemon.baseURL, "inbox-settings-hub", false);
  await expect(page.getByRole("heading", { name: "What appears right now" })).toBeVisible();
  await expect(overview(page)).toHaveCount(0);
  const stuck = page.getByRole("checkbox", { name: "Stuck sessions" });
  await stuck.uncheck();
  await expect.poll(async () => (await savedInbox(daemon.baseURL)).categories.stuck).toBe(false);

  await setFeatureFlag(daemon.baseURL, "inbox-settings-hub", true);
  await expect(overview(page)).toBeVisible();
  await expect(page.getByRole("heading", { name: "What appears right now" })).toHaveCount(0);
  await card(page, "Rows to answer").click();
  await expect(stuck).not.toBeChecked();
  await expect(page).toHaveURL(/#\/settings\/inbox$/);

  await setFeatureFlag(daemon.baseURL, "inbox-settings-hub", false);
  await expect(page.getByRole("heading", { name: "What appears right now" })).toBeVisible();
  await expect(stuck).not.toBeChecked();
});

test("each card shows the saved values, and a change on its page updates the card", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openHub(page, daemon.baseURL);
  await expect(card(page, "Previews & summaries")).toHaveAccessibleDescription(/Concise AI summaries not used Open /);
  // Turn Reply briefs off to exercise the Automatic Inbox summaries on/off pill readout.
  await setFeatureFlag(daemon.baseURL, "reply-briefs", false);
  await expect(card(page, "Rows to answer")).toHaveAccessibleDescription(/7 of 7 shown Questions always shown Open /);
  await expect(card(page, "Previews & summaries")).toHaveAccessibleDescription(/Concise AI summaries on Open /);
  await expect(card(page, "Workflow runs")).toHaveAccessibleDescription(/Listed Stalled after 30 min Desktop alerts off Open /);
  await shoot(page, "01-overview");

  await card(page, "Rows to answer").click();
  await page.getByRole("checkbox", { name: "Pipelines" }).uncheck();
  await expect.poll(async () => (await savedInbox(daemon.baseURL)).categories.pipelines).toBe(false);
  await shoot(page, "02-rows-to-answer");
  await tab(page, "Replies & reports").click();
  await expect(page.getByRole("checkbox", { name: "Pipelines" })).toHaveCount(0);
  await page.getByRole("checkbox", { name: "Reports", exact: true }).uncheck();
  await expect.poll(async () => (await savedInbox(daemon.baseURL)).categories.reports).toBe(false);
  await shoot(page, "03-replies-and-reports");
  await tab(page, "Previews & summaries").click();
  await page.getByRole("radio", { name: "Detailed" }).check();
  await page.getByRole("checkbox", { name: "Automatic Inbox summaries" }).uncheck();
  await shoot(page, "04-previews-and-summaries");
  await tab(page, "Workflow runs").click();
  const minutes = page.getByRole("spinbutton", { name: "Workflow stall threshold in minutes" });
  await minutes.fill("45");
  await minutes.press("Tab");
  await page.getByRole("combobox", { name: "Workflow desktop alerts" }).selectOption({ label: "Hard blocks" });
  await expect.poll(async () => {
    const inbox = await savedInbox(daemon.baseURL);
    return [inbox.writtenDetail, inbox.automaticSummaries, inbox.workflowRuns.stallMinutes, inbox.workflowRuns.alerts];
  }).toEqual(["detailed", false, 45, "hard"]);
  await shoot(page, "05-workflow-runs");

  await page.getByRole("button", { name: "All Inbox" }).click();
  const expectSaved = async () => {
    await expect(card(page, "Rows to answer")).toHaveAccessibleDescription(/6 of 7 shown/);
    await expect(card(page, "Replies & reports")).toHaveAccessibleDescription(/Reports hidden/);
    await expect(card(page, "Previews & summaries")).toHaveAccessibleDescription(/Detailed AI summaries off Open /);
    await expect(card(page, "Workflow runs")).toHaveAccessibleDescription(/Listed Stalled after 45 min Alerts for hard blocks Open /);
  };
  await expectSaved();
  await page.reload();
  await expectSaved();
  await shoot(page, "06-overview-changed");
});

test("the keyboard opens a page, moves between pages and returns to the card it left", async ({ dashboard: page, daemon }) => {
  await openHub(page, daemon.baseURL);
  await card(page, "Replies & reports").focus();
  await page.keyboard.press("Enter");
  await expect(tab(page, "Replies & reports")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, "Previews & summaries")).toBeFocused();
  await expect(tab(page, "Previews & summaries")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel", { name: "Previews & summaries" })).toBeVisible();
  await page.keyboard.press("End");
  await expect(tab(page, "Workflow runs")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, "Rows to answer")).toBeFocused();
  await page.getByRole("button", { name: "All Inbox" }).focus();
  await page.keyboard.press("Enter");
  await expect(card(page, "Rows to answer")).toBeFocused();
});

test("a link to one control and a search result each open the page that holds it", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openHub(page, daemon.baseURL, "#/settings/inbox?anchor=inbox/automatic-summaries");
  await expect(tab(page, "Previews & summaries")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("checkbox", { name: "Automatic Inbox summaries" })).toBeInViewport();
  await expect(page).toHaveURL(/#\/settings\/inbox$/);

  // From another page of the hub, and then from the overview.
  for (const from of ["page", "overview"] as const) {
    if (from === "overview") await page.getByRole("button", { name: "All Inbox" }).click();
    await page.keyboard.press("Meta+k");
    await page.getByRole("combobox", { name: "Search everything" }).fill("workflow stall threshold");
    await page.getByRole("option", { name: /stall threshold/i }).first().click();
    await expect(tab(page, "Workflow runs")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator('.settings-flash[data-anchor="inbox/workflow-stall"]')).toBeInViewport();
  }
});

test("blocked Voice features are explained without being turned on, and Return to Inbox stays on every page", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await setFeatureFlag(daemon.baseURL, "voice", false);
  await openHub(page, daemon.baseURL, "#/");
  await page.getByRole("button", { name: /inbox/i }).first().click();
  await page.getByRole("button", { name: "Inbox settings" }).click();
  const back = page.getByRole("button", { name: "← Return to Inbox" });
  await expect(back).toBeVisible();
  await expect(card(page, "Replies & reports")).toHaveAccessibleDescription(/Reply filing paused/);
  await card(page, "Replies & reports").click();
  await expect(page.getByText("Reply filing is inactive because Voice addressing is off.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Review in Feature flags" })).toBeVisible();
  await expect(back).toBeVisible();
  await shoot(page, "07-voice-off");
  await back.click();
  await expect(page.getByRole("button", { name: "Inbox settings" })).toBeVisible();
});

test("with Voice on, reply filing is edited on its page and the card shows it", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  for (const flag of ["voice", "voice-spoken-replies", "voice-inbox-replies"]) await setFeatureFlag(daemon.baseURL, flag, true);
  await openHub(page, daemon.baseURL);
  await expect(card(page, "Replies & reports")).toHaveAccessibleDescription(/Both listed Files replies not fully spoken Kept 7 days/);
  await card(page, "Replies & reports").click();
  const filing = page.getByLabel("When to file");
  await filing.selectOption("always");
  await expect.poll(async () => {
    const { config } = await (await fetch(`${daemon.baseURL}/api/voice/config`)).json() as { config: { spokenReplies: { replyFiling: string } } };
    return config.spokenReplies.replyFiling;
  }).toBe("always");
  await shoot(page, "11-voice-on");
  await page.getByRole("button", { name: "All Inbox" }).click();
  await expect(card(page, "Replies & reports")).toHaveAccessibleDescription(/Files every reply/);
});

test("a save that fails after its page is left is still named, and a bad stall value is refused", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await openHub(page, daemon.baseURL);
  await card(page, "Rows to answer").click();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/ui/config", async (route) => {
    if (route.request().method() === "GET") return route.fallback();
    await held;
    await route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"disk full"}' });
  });
  await page.getByRole("checkbox", { name: "Stuck sessions" }).uncheck();
  await tab(page, "Previews & summaries").click();
  release();
  const failure = page.getByRole("alert").filter({ hasText: "Rows to answer: Could not save Stuck sessions visibility." });
  await expect(failure).toBeVisible();
  await shoot(page, "08-failed-save");
  await page.getByRole("button", { name: "All Inbox" }).click();
  await expect(failure).toBeVisible();
  await expect(card(page, "Rows to answer")).toHaveAccessibleDescription(/7 of 7 shown/);
  await card(page, "Rows to answer").click();
  await expect(failure).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: /^Could not save Stuck sessions visibility/ })).toBeVisible();
  await page.unroute("**/api/ui/config");

  await tab(page, "Workflow runs").click();
  const minutes = page.getByRole("spinbutton", { name: "Workflow stall threshold in minutes" });
  await minutes.fill("4");
  await minutes.press("Tab");
  await expect(page.getByRole("alert").filter({ hasText: "Enter a whole number from 5 to 240." })).toBeVisible();
  expect((await savedInbox(daemon.baseURL)).workflowRuns.stallMinutes).toBe(30);
});

test("a reply unmute or retention value refused on its page is still named after leaving it", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  for (const flag of ["voice", "voice-spoken-replies", "voice-inbox-replies"]) await setFeatureFlag(daemon.baseURL, flag, true);
  // The daemon reads its muted speakers when it starts.
  withDaemonDb(daemon, (db) => db.prepare("INSERT INTO reply_mutes (source_key, author_name, muted_at) VALUES (?, ?, ?)")
    .run("fixture-finch", "Finch", Date.now()));
  await daemon.crash();
  await daemon.restart();
  await openHub(page, daemon.baseURL);
  await card(page, "Replies & reports").click();

  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/voice/replies/mutes/**", async (route) => {
    await held;
    await route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"Could not unmute Finch."}' });
  });
  await page.getByRole("button", { name: "Unmute Finch's replies" }).click();
  await tab(page, "Previews & summaries").click();
  release();
  const elsewhere = page.getByRole("alert").filter({ hasText: "Replies & reports: Could not unmute Finch." });
  await expect(elsewhere).toBeVisible();
  await shoot(page, "12-failed-unmute");
  await tab(page, "Replies & reports").click();
  await expect(elsewhere).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: /^Could not unmute Finch\.$/ })).toHaveCount(1);

  // Clicking away commits the field, so the refusal arrives as its page closes.
  await page.getByLabel("Keep replies for (days)").fill("99");
  await tab(page, "Previews & summaries").click();
  await expect(page.getByRole("alert").filter({ hasText: "Replies & reports: Keep replies for a whole number of days" })).toBeVisible();
});

test("a link to a control that is not offered stays on the overview", async ({ dashboard: page, daemon }) => {
  await setFeatureFlag(daemon.baseURL, "inbox-title-bar", false);
  await openHub(page, daemon.baseURL);
  // Both pages exist, but with the title bar off neither draws the control the link names.
  for (const anchor of ["inbox/replies", "inbox/workflow-stall"]) {
    await page.goto(`${daemon.baseURL}/#/settings/inbox?anchor=${anchor}`);
    await expect(page).toHaveURL(/#\/settings\/inbox$/);
    await expect(overview(page).getByRole("button")).toHaveCount(3);
  }
  // A control that is offered still opens its page, and the page still explains the missing filters.
  await page.goto(`${daemon.baseURL}/#/settings/inbox?anchor=inbox/workflow-alerts`);
  await expect(tab(page, "Workflow runs")).toHaveAttribute("aria-selected", "true");
  await tab(page, "Replies & reports").click();
  await expect(page.getByRole("checkbox", { name: "Agent reports are listed in the inbox" })).toBeVisible();
  await expect(page.getByText("silences notifications and hides that author's reports from the Inbox.")).toBeVisible();
});

test("the overview and pages fit a narrow window", async ({ dashboard: page, daemon }) => {
  await page.setViewportSize({ width: 720, height: 900 });
  await openHub(page, daemon.baseURL);
  const fits = () => page.locator(".settings-pane").evaluate((el) => el.scrollWidth <= el.clientWidth);
  await expect(card(page, "Workflow runs")).toBeVisible();
  expect(await fits()).toBe(true);
  await shoot(page, "09-narrow-overview");
  await card(page, "Rows to answer").click();
  for (const name of ["Rows to answer", "Replies & reports", "Previews & summaries", "Workflow runs"]) {
    await tab(page, name).click();
    await expect(page.getByRole("tabpanel", { name })).toBeVisible();
    expect(await fits(), `${name} fits`).toBe(true);
  }
  await shoot(page, "10-narrow-page");
});
