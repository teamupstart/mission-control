import { mkdirSync } from "node:fs";

import type { Locator, Page } from "@playwright/test";

import { addTask, bind, charge, followPr, insertRow, mergePr, prKey, prUrl } from "../../test/helpers/cost-fixture.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { api } from "../fixtures/session-control.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * Settings > Cost > Dashboard, over a history small enough to add up by hand.
 *
 * Only the charges, tasks and pull requests are seeded, because each stands for a model call or a
 * GitHub answer. The daemon's own triggers and refresher turn them into the summary, and its own
 * routes read it.
 */

const EVIDENCE = artifactsDir("cost-dashboard");
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => Date.now() - days * DAY;

async function shoot(target: Page | Locator, name: string): Promise<void> {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/cost-dashboard/${name}.png`);
}

const setFlag = (daemon: DaemonHandle, id: string, enabled: boolean) =>
  api(daemon, "/api/feature-flags", { kind: "flag", id, enabled }, "PUT");

/**
 * Three merged pull requests at $8, $12 and $1, and one closed after $3. The plan behind the
 * first cost $6, which only counts with Planning on. They merged more than a week apart, so each
 * has its own bar whatever day this runs.
 */
async function seed(daemon: DaemonHandle): Promise<void> {
  withDaemonDb(daemon, (db) => {
    db.exec("BEGIN IMMEDIATE");
    const run = (role: string, id: string, usd: number, days: number, context: Record<string, string | number>, rest: object = {}): void => {
      charge(db, { role, run: id, usd, ts: ago(days), ...rest });
      insertRow(db, "spend_context", { role, run_id: id, link: "exact", ...context });
    };
    addTask(db, "plan", { kind: "plan", title: "Plan the checkout" });
    addTask(db, "t1", { dependencies: JSON.stringify([{ taskId: "plan", type: "task" }]) });
    for (const id of ["t2", "t3", "t4"]) addTask(db, id);
    bind(db, "plan", "p");
    ["a", "b", "c", "d"].forEach((conversation, index) => {
      bind(db, `t${index + 1}`, conversation, index + 1);
      followPr(db, index + 1);
    });
    charge(db, { conversation: "p", usd: 6, ts: ago(20) });
    charge(db, { conversation: "a", usd: 6, ts: ago(11), effort: "high", effort_source: "recorded" });
    const review = { conversation_key: "a", workflow_id: "ship", workflow_name: "Ship it", workflow_run_id: "wr", judge_key: "skeptic", judge_name: "Skeptic" };
    run("workflow:persona", "j1", 1, 11, { ...review, round: 1, verdict: "fail", link: "matched" }, { model_id: "claude-haiku-5-5" });
    run("workflow:persona", "j2", 0.5, 11, { ...review, round: 2, verdict: "pass" });
    run("foreman:verify", "v1", 0.5, 11, { conversation_key: "a" });
    charge(db, { conversation: "b", usd: 10, ts: ago(19), agent: "codex", model_id: "gpt-5.6-sol" });
    run("inspector:review", "i1", 2, 19, { pr_url: prUrl(2) });
    charge(db, { conversation: "c", usd: 1, ts: ago(3) });
    charge(db, { conversation: "d", usd: 3, ts: ago(5) });
    for (const [number, days] of [[1, 10], [2, 18], [3, 2]] as const) mergePr(db, number, ago(days));
    db.prepare("UPDATE inspector_prs SET state = 'closed', observed_state = 'CLOSED', observed_at = ? WHERE number = 4").run(ago(4));
    db.exec("COMMIT");
  });
  const read = <T>(sql: string) => withDaemonDb(daemon, (db) => db.prepare(sql).get() as T);
  const caughtUp = () => expect.poll(() => read<{ copied: number; left: number }>(
    "SELECT (SELECT COUNT(*) FROM cost_prs) AS copied, (SELECT COUNT(*) FROM cost_dirty) AS left"), { timeout: 20_000 }).toEqual({ copied: 4, left: 0 });
  await caughtUp();
  // GitHub's answer about each one: its title and what it changed.
  withDaemonDb(daemon, (db) => {
    db.exec("BEGIN IMMEDIATE");
    for (const [number, title, code] of [[1, "Add the checkout form", 100], [2, "Move orders to the new store", 2000], [3, "Fix a rounding error", 20], [4, "Try a second cart", 40]] as const) {
      db.prepare("UPDATE cost_prs SET title = ?, sized_at = 1 WHERE pr_key = ?").run(title, prKey(number));
      insertRow(db, "cost_pr_files", { pr_key: prKey(number), files: JSON.stringify([
        { path: "src/a.ts", added: code, removed: 0 }, { path: "generated/big.ts", added: 5000, removed: 0 }, { path: "package-lock.json", added: 900, removed: 0 }]) });
      insertRow(db, "cost_dirty", { kind: "pr", day: "", key: prKey(number) });
    }
    db.exec("COMMIT");
  });
  await caughtUp();
}

/**
 * 37 merged pull requests of one size, enough for every insight to have something to say. Opus
 * wrote 12 at medium effort for $4 each, 12 at high effort for $7 and one for $40, and Haiku 12
 * for $1.50. Skeptic sent the high-effort ones back twice, and Style guide passed everything.
 * They merged 40 days ago, so the page's own 30 days hold none of them.
 */
async function seedInsights(daemon: DaemonHandle): Promise<void> {
  const numbers = Array.from({ length: 37 }, (_, index) => index + 1);
  withDaemonDb(daemon, (db) => {
    db.exec("BEGIN IMMEDIATE");
    for (const number of numbers) {
      const conversation = `c${number}`, high = number > 12 && number <= 25, haiku = number > 25;
      addTask(db, `t${number}`);
      bind(db, `t${number}`, conversation, number);
      followPr(db, number);
      charge(db, { conversation, ts: ago(41), usd: number === 25 ? 40 : high ? 7 : haiku ? 1.5 : 4, effort: high ? "high" : "medium",
        effort_source: high ? "recorded" : "estimated", ...(haiku ? { model_id: "claude-haiku-5-5" } : {}) });
      for (const round of high ? [1, 2, 3] : [1]) {
        for (const [judge, name, usd] of [["skeptic", "Skeptic", 0.3], ["style", "Style guide", 0.1]] as const) {
          const run = `${judge}-${number}-${round}`;
          charge(db, { role: "workflow:persona", run, usd, ts: ago(41), model_id: "claude-sonnet-5-6" });
          insertRow(db, "spend_context", { role: "workflow:persona", run_id: run, link: "exact", conversation_key: conversation, workflow_id: "ship",
            workflow_name: "Ship it", workflow_run_id: `wr${number}`, judge_key: judge, judge_name: name, round, verdict: judge === "skeptic" && high && round < 3 ? "fail" : "pass" });
        }
      }
      mergePr(db, number, ago(40));
    }
    db.exec("COMMIT");
  });
  const caughtUp = () => expect.poll(() => withDaemonDb(daemon, (db) => db.prepare(
    "SELECT (SELECT COUNT(*) FROM cost_prs) AS copied, (SELECT COUNT(*) FROM cost_dirty) AS left").get()), { timeout: 20_000 }).toEqual({ copied: 37, left: 0 });
  await caughtUp();
  withDaemonDb(daemon, (db) => {
    db.exec("BEGIN IMMEDIATE");
    for (const number of numbers) {
      db.prepare("UPDATE cost_prs SET title = ?, sized_at = 1 WHERE pr_key = ?").run(number === 25 ? "Rebuild the search index" : `Change ${number}`, prKey(number));
      insertRow(db, "cost_pr_files", { pr_key: prKey(number), files: JSON.stringify([{ path: "src/a.ts", added: 100, removed: 0 }]) });
      insertRow(db, "cost_dirty", { kind: "pr", day: "", key: prKey(number) });
    }
    db.exec("COMMIT");
  });
  await caughtUp();
}

const section = (page: Page, name: string) => page.getByRole("region", { name, exact: true });
/** The big number, whichever marks it carries. */
const figure = (headline: Locator, usd: string) => headline.locator(".cost-hero-figure").filter({ hasText: usd });
/** The bars that have something to show, oldest first. */
const drawnBars = (headline: Locator) => headline.getByRole("img").filter({ has: headline.page().locator(".cost-fill") });
/** How far the document itself can scroll. Only the page inside it should. */
const spill = (page: Page) => page.evaluate(() => {
  const { scrollWidth, clientWidth, scrollHeight, clientHeight } = document.documentElement;
  return Math.max(scrollWidth - clientWidth, scrollHeight - clientHeight);
});
const table = (page: Page, name: string) => section(page, name).getByRole("table");

async function open(page: Page, daemon: DaemonHandle, query = ""): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/settings/cost${query}`);
  await expect(page.getByRole("tab", { name: "Dashboard", exact: true })).toHaveAttribute("aria-selected", "true");
}

test("the dashboard opens on what a merged pull request costs, and follows every choice into the address", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "cost-dashboard", true);
  // Generated files count until they are listed, so every size starts wrong here on purpose.
  await seed(daemon);

  await page.getByRole("button", { name: /^Spend - / }).click();
  const popover = page.getByRole("dialog", { name: "Spend today" });
  await expect(popover.getByRole("button", { name: "Cost settings" })).toBeVisible();
  await shoot(popover, "popover");
  await popover.getByRole("button", { name: "Open cost dashboard" }).click();

  const headline = section(page, "Cost per merged pull request");
  await expect(figure(headline, "$7.00")).toBeVisible();
  await expect(headline.getByText("on average, over 3 merged pull requests")).toBeVisible();
  await expect(headline.getByRole("definition").first()).toContainText("$8.00");

  // A person can walk the bars, and read the same figures as a table.
  const bars = headline.getByRole("img");
  await bars.last().focus();
  await page.keyboard.press("Home");
  await expect(bars.first()).toBeFocused();
  await drawnBars(headline).last().hover();
  await expect(page.locator(".tooltip").filter({ hasText: "$1.00 per pull request" })).toBeVisible();
  await headline.getByRole("button", { name: "Table" }).click();
  await expect(headline.getByRole("table")).toContainText("$12.00");
  await headline.getByRole("button", { name: "Table" }).click();

  // The size settings: list the generated files, and the sizes follow without asking GitHub again.
  await expect(table(page, "Pull requests").getByRole("row", { name: /Add the checkout form/ })).toContainText("High");
  const sizes = section(page, "Pull request sizes");
  const files = sizes.getByRole("textbox", { name: /Files that do not count/ });
  await files.fill(`${await files.inputValue()}\ngenerated/`);
  await sizes.getByRole("spinbutton", { name: "Low, up to" }).fill("5000");
  await expect(sizes.getByRole("alert")).toBeVisible();
  await expect(sizes.getByRole("button", { name: "Save sizes" })).toBeDisabled();
  await sizes.getByRole("spinbutton", { name: "Low, up to" }).fill("150");
  await sizes.getByRole("button", { name: "Save sizes" }).click();
  await expect(table(page, "Pull requests").getByRole("row", { name: /Add the checkout form/ })).toContainText("Low", { timeout: 20_000 });
  await expect(table(page, "Pull requests").getByRole("row", { name: /Move orders/ })).toContainText("High");

  // Where the money went holds every dollar: 6 + 8 + 12 + 1 + 3.
  await expect(table(page, "Where the money went").getByRole("row", { name: /^Total/ })).toContainText("$30.00");
  await expect(section(page, "Reviews").getByRole("region", { name: "Reviews by judge table" })).toContainText("Skeptic");

  // Two dimensions.
  const breakdown = section(page, "Breakdown");
  await breakdown.getByRole("combobox", { name: "By" }).selectOption("size");
  await breakdown.getByRole("combobox", { name: "and" }).selectOption("model");
  await expect(breakdown.getByRole("columnheader").first()).toHaveText("PR size and Model");
  await expect(breakdown.getByRole("row", { name: /High · .*Sol/i })).toContainText("$10.00");
  await expect(page).toHaveURL(/by=size(,|%2C)model/);

  // Planning is a choice, and it is off until asked for.
  await page.getByRole("checkbox", { name: "Planning" }).check();
  await expect(figure(headline, "$9.00")).toBeVisible();
  await page.getByRole("checkbox", { name: "Planning" }).uncheck();

  // One pull request, opened.
  await page.getByRole("button", { name: "Add the checkout form" }).click();
  await expect(page.getByRole("link", { name: "acme/widgets#1" })).toHaveAttribute("href", /\/pull\/1$/);
  await shoot(section(page, "Pull requests"), "pull-request");

  // A filter, which survives a reload because it is in the address.
  await page.getByRole("button", { name: "PR size", exact: true }).click();
  await page.getByRole("group", { name: "PR size filter" }).getByRole("checkbox", { name: "High" }).check();
  await shoot(page, "filter");
  await expect(headline.getByText("on average, over 1 merged pull request", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "PR size: High" })).toBeFocused();
  await page.reload();
  await expect(figure(headline, "$12.00")).toBeVisible();
  await expect(breakdown.getByRole("combobox", { name: "By" })).toHaveValue("size");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(figure(headline, "$7.00")).toBeVisible();

  // The other tab is the page as it always was.
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  await expect(page.getByLabel("Export Claude Code usage telemetry to Mission Control", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/tab=settings/);
  await shoot(page, "settings-tab");
});

test("the insights point at what stands out, and a card shows the figures behind it", async ({ dashboard: page, daemon }) => {
  await seedInsights(daemon);
  await setFlag(daemon, "cost-dashboard", true);
  await open(page, daemon);
  const headline = section(page, "Cost per merged pull request"), insights = section(page, "Insights");
  await expect(headline.getByText("No pull request merged in this period.")).toBeVisible();
  await expect(insights.getByText(/Patterns in what was spent, and not proof of a cause/)).toBeVisible();
  const cards = insights.getByRole("listitem");
  await expect(cards).toHaveCount(5);
  const effort = cards.filter({ hasText: "more at high effort than at medium" });
  // $4.40 with its reviews, against $8.20.
  await expect(effort).toContainText("Opus 5.6 costs 86% more at high effort than at medium, on low-size pull requests");
  await expect(effort).toContainText("median of 12 PRs");
  await expect(effort).toContainText("$4.40");
  await expect(effort).toContainText("$8.20");
  await expect(effort).toContainText("Some effort levels were worked out afterwards.");
  await expect(effort).toContainText("90 days");
  await expect(cards.filter({ hasText: "Haiku 5.5 costs least on low-size pull requests" })).toContainText("$1.90");
  await expect(cards.filter({ hasText: "Style guide failed none of its 63 reviews" })).toContainText("A low failure rate can also mean the work was good.");
  await expect(cards.filter({ hasText: "Later review rounds add $0.80" })).toContainText("of 37 merged PRs");
  await expect(cards.filter({ hasText: "1 pull request cost more than three times the median for its size" })).toContainText("Rebuild the search index");
  await shoot(insights, "insights");

  // The whole card is the control, not only its words. The page then holds the days it counted.
  // Forced, because the control lies over the figures it is clicked on.
  await effort.getByRole("definition").first().click({ force: true });
  await expect(page).toHaveURL(/period=90d/);
  await expect(page).toHaveURL(/model=claude-opus-5-6/);
  await expect(page).toHaveURL(/size=low/);
  await expect(page.getByRole("button", { name: /^Model: Opus 5\.6/ })).toBeVisible();
  const breakdown = section(page, "Breakdown");
  await expect(breakdown.getByRole("combobox", { name: "By" })).toHaveValue("effort");
  await expect(breakdown.getByRole("row", { name: /high/i })).toBeVisible();
  await expect(headline.getByText("on average, over 37 merged pull requests")).toBeVisible();

  // And the keyboard reaches it by its finding.
  await page.getByRole("button", { name: "Clear filters" }).click();
  const outlier = insights.getByRole("button", { name: /^1 pull request cost more than three times/ });
  await expect(outlier).toBeEnabled();
  await outlier.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/size=low/);
  await expect(table(page, "Pull requests").getByRole("row").nth(1)).toContainText("Rebuild the search index");
  await expect(table(page, "Pull requests").getByRole("row").nth(1)).toContainText("Outlier");
});

test("a judge's card opens all of its reviews, and no card acts on filters it was not found for", async ({ dashboard: page, daemon }) => {
  await seedInsights(daemon);
  await setFlag(daemon, "cost-dashboard", true);
  await open(page, daemon, "?period=90d");
  const insights = section(page, "Insights"), breakdown = section(page, "Breakdown");
  const style = insights.getByRole("button", { name: "Style guide failed none of its 63 reviews" });
  await expect(style).toBeEnabled();

  // The next answer is held back, as a slow daemon would. The last cards stay, but cannot be used.
  let release = (): void => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/\/api\/cost\/insights\?.*size=low/, async (route) => { await held; await route.continue(); });
  await page.goto(`${daemon.baseURL}/#/settings/cost?period=90d&size=low`);
  await expect(style).toBeDisabled();
  await style.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/size=low/);
  expect(page.url()).not.toContain("judge=");
  release();
  await expect(style).toBeEnabled();
  await expect(style).toBeFocused();

  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/judge=style/);
  await expect(breakdown.getByRole("radio", { name: "All spending" })).toBeChecked();
  // The card's own figures: 63 reviews at $0.10.
  const total = breakdown.getByRole("row", { name: /^Total/ });
  await expect(total).toContainText("$6.30");
  await expect(total).toContainText("63");
});

test("too little data has no insight, and says so", async ({ dashboard: page, daemon }) => {
  await seed(daemon);
  await setFlag(daemon, "cost-dashboard", true);
  await open(page, daemon);
  await expect(section(page, "Insights").getByText(/there is not enough data yet/)).toBeVisible();
  await expect(section(page, "Insights").getByRole("listitem")).toHaveCount(0);
});

for (const [skin, width] of [["default", 1440], ["daylight", 1440], ["default", 620]] as const) {
  test(`the insight cards fit a ${width} pixel window in ${skin}`, async ({ dashboard: page, daemon }) => {
    await seedInsights(daemon);
    await setFlag(daemon, "cost-dashboard", true);
    await api(daemon, "/api/ui/config", { skin }, "PUT");
    await page.setViewportSize({ width, height: 900 });
    await open(page, daemon, "?period=90d");
    const insights = section(page, "Insights"), cards = insights.getByRole("listitem");
    await expect(cards).toHaveCount(5);
    for (const card of await cards.all()) expect(await card.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    expect(await spill(page)).toBeLessThanOrEqual(0);
    await page.mouse.move(0, 0);
    await page.setViewportSize({ width, height: 2400 });
    await shoot(insights, `insights-${skin}-${width}`);
    await cards.first().getByRole("button").focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(page.locator(".tooltip")).toBeVisible();
    await shoot(insights, `insights-${skin}-${width}-focus`);
  });
}

test("the popover, the Ship log and the Line show the dashboard's 7-day figure, and today's without it", async ({ dashboard: page, daemon }) => {
  await seed(daemon);
  // $3 today over the one pull request opened today. It also belongs to the one merged this week, which then costs $4.
  withDaemonDb(daemon, (db) => {
    db.exec("BEGIN IMMEDIATE");
    charge(db, { conversation: "c", usd: 3, ts: Date.now() });
    followPr(db, 5, { adopted_at: Date.now(), updated_at: Date.now() });
    db.exec("COMMIT");
  });
  const shipped = page.getByRole("navigation", { name: "The Line" }).getByRole("button", { name: /^Shipped,/ });
  const spend = page.getByRole("button", { name: /^Spend - / }), popover = page.getByRole("dialog", { name: "Spend today" });
  const perPr = popover.locator(".spend-row").filter({ hasText: /Per (shipped|merged) PR/ });
  const kpi = page.locator(".shiplog-kpi").filter({ hasText: /Per (merged )?PR/ });
  const visit = async (hash: string) => { await page.goto("about:blank"); await page.goto(`${daemon.baseURL}/${hash}`); };

  await expect(async () => {
    await visit("#/fleet");
    await expect(shipped).toHaveAccessibleName(/≈\$3\.00 per PR today/, { timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await spend.click();
  await expect(perPr).toHaveText("Per shipped PR≈$3.00· 1 today");
  await visit("#/shipped");
  await expect(kpi).toHaveText("Per PR today≈$3.00over 1 today, fleet-wide");

  // Switched on, all three change while the page is open, to the figure the dashboard opens on.
  await setFlag(daemon, "cost-dashboard", true);
  await expect(kpi).toHaveText("Per merged PR, 7 days≈$4.00over 1 merged, fleet-wide", { timeout: 15_000 });
  await shoot(page, "figure-ship-log");
  await visit("#/fleet");
  await expect(shipped).toHaveAccessibleName(/≈\$4\.00 per merged PR, 7 days/);
  await expect(shipped).not.toHaveAccessibleName(/today/);
  await shoot(page.getByRole("navigation", { name: "The Line" }), "figure-line");
  await spend.click();
  await expect(perPr).toHaveText("Per merged PR, 7 days≈$4.00· 1 merged");
  await shoot(popover, "figure-popover");
  await open(page, daemon, "?period=7d");
  await expect(figure(section(page, "Cost per merged pull request"), "$4.00")).toBeVisible();

  await setFlag(daemon, "cost-dashboard", false);
  await visit("#/fleet");
  await expect(shipped).toHaveAccessibleName(/≈\$3\.00 per PR today/);
});

test("a custom day can be typed, and only a finished one is asked for", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "cost-dashboard", true);
  await seed(daemon);
  await open(page, daemon);
  const asked: string[] = [];
  page.on("request", (request) => { if (request.url().includes("/api/cost/overview")) asked.push(new URL(request.url()).searchParams.get("from") ?? ""); });
  await page.getByRole("combobox", { name: "Period" }).selectOption("custom");
  const from = page.getByLabel("From", { exact: true });
  await from.focus();
  await page.keyboard.type("01152025");
  await expect(from).toHaveValue("2025-01-15");
  await expect(from).toBeFocused();
  await expect(page).toHaveURL(/from=2025-01-15/);
  await expect(figure(section(page, "Cost per merged pull request"), "$7.00")).toBeVisible();
  await expect.poll(() => asked).toContain("2025-01-15");
  expect(asked.filter((day) => day.startsWith("0")), "a half-typed year is not a period").toEqual([]);
  // Another view brings its own days with it.
  await page.goto(`${daemon.baseURL}/#/settings/cost?period=custom&from=2025-02-01&to=2025-03-01`);
  await expect(from).toHaveValue("2025-02-01");
});

test("a part is a filter only where it narrows the breakdown", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "cost-dashboard", true);
  await seed(daemon);
  await open(page, daemon, "?by=part&basis=spent");
  const breakdown = section(page, "Breakdown");
  await expect(breakdown.getByRole("rowheader", { name: "Reviews", exact: true })).toBeVisible();
  await expect(breakdown.getByRole("button", { name: "Reviews", exact: true })).toHaveCount(0);
  await breakdown.getByRole("radio", { name: "Merged pull requests" }).check();
  await breakdown.getByRole("button", { name: "Reviews", exact: true }).click();
  await expect(breakdown.getByRole("rowheader", { name: "Coding", exact: true })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: "Coding" })).not.toBeChecked();
});

test("a slow answer never mixes two views, and never takes back what was typed", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "cost-dashboard", true);
  await seed(daemon);
  // A page past the end, from an old link, is the last one there is.
  await open(page, daemon, "?offset=50");
  await expect(table(page, "Pull requests").getByRole("row", { name: /Add the checkout form/ })).toBeVisible();

  // A link's own page size decides what the pager steps by.
  await open(page, daemon, "?limit=2");
  const pages = page.getByRole("navigation", { name: "Pages of pull requests" });
  await expect(pages).toContainText("1 to 2 of 3");
  await pages.getByRole("button", { name: "Next" }).click();
  await expect(pages).toContainText("3 to 3 of 3");
  await pages.getByRole("button", { name: "Previous" }).click();
  await expect(pages).toContainText("1 to 2 of 3");

  // The total for the last period is not shown beside this period's figures.
  const headline = section(page, "Cost per merged pull request");
  const total = headline.getByText("Spent in the period");
  await expect(total).toBeVisible();
  let answer = (): void => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route("**/api/cost/spending*", async (route) => { await held; await route.continue(); });
  await page.getByRole("combobox", { name: "Period" }).selectOption("7d");
  await expect(figure(headline, "$1.00")).toBeVisible();
  await expect(total).toHaveCount(0);
  answer();
  await expect(total).toBeVisible();

  // Typing goes on while a save is on its way. What was saved arrives, and the newer number stays.
  const sizes = section(page, "Pull request sizes");
  const low = sizes.getByRole("spinbutton", { name: "Low, up to" }), medium = sizes.getByRole("spinbutton", { name: "Medium, up to" });
  let save = (): void => {};
  let sent = Promise.resolve(), lost = false;
  const holdSave = () => { sent = new Promise<void>((resolve) => { save = resolve; }); };
  const settingsRead = () => page.waitForResponse((response) => response.url().endsWith("/api/cost/dashboard") && response.request().method() === "GET");
  holdSave();
  await page.route("**/api/cost/dashboard", async (route) => {
    if (route.request().method() === "PUT") await sent;
    if (!lost || route.request().method() !== "PUT") return route.continue();
    await route.fetch();
    await route.fulfill({ status: 504, json: { error: "no answer" } });
  });
  await low.fill("150");
  await sizes.getByRole("button", { name: "Save sizes" }).click();
  await expect(sizes.getByRole("button", { name: "Saving…" })).toBeDisabled();
  await medium.fill("2500");
  const reread = settingsRead();
  save();
  expect((await (await reread).json()).sizeBands).toEqual({ low: 150, medium: 1200 });
  await expect(sizes.getByRole("button", { name: "Save sizes" })).toBeEnabled();
  await expect(medium).toHaveValue("2500");
  await sizes.getByRole("button", { name: "Save sizes" }).click();
  await expect(sizes.getByRole("button", { name: "Save sizes" })).toBeDisabled();
  await expect(low).toHaveValue("150");
  await expect(medium).toHaveValue("2500");

  // Putting the old number back while the new one is being saved is a change too.
  holdSave();
  await low.fill("200");
  await sizes.getByRole("button", { name: "Save sizes" }).click();
  await expect(sizes.getByRole("button", { name: "Saving…" })).toBeDisabled();
  await low.fill("150");
  const second = settingsRead();
  save();
  expect((await (await second).json()).sizeBands).toEqual({ low: 200, medium: 2500 });
  await expect(sizes.getByRole("button", { name: "Save sizes" })).toBeEnabled();
  await expect(low).toHaveValue("150");

  // It is kept as well when the save worked and only its answer was lost.
  await low.fill("250");
  holdSave();
  lost = true;
  await sizes.getByRole("button", { name: "Save sizes" }).click();
  await expect(sizes.getByRole("button", { name: "Saving…" })).toBeDisabled();
  await low.fill("200");
  const third = settingsRead();
  save();
  expect((await (await third).json()).sizeBands).toEqual({ low: 250, medium: 2500 });
  await expect(sizes.getByRole("alert")).toContainText("Not saved: no answer");
  await expect(low).toHaveValue("200");

  // Values saved elsewhere do reach a field nobody has changed. The next save here reads them.
  await page.unroute("**/api/cost/dashboard");
  await api(daemon, "/api/cost/dashboard", { ignoredPaths: ["generated/"] }, "PUT");
  await sizes.getByRole("button", { name: "Save sizes" }).click();
  await expect(sizes.getByRole("textbox", { name: /Files that do not count/ })).toHaveValue("generated/");
  await expect(low).toHaveValue("200");
  await expect(medium).toHaveValue("2500");
  await expect(sizes.getByRole("button", { name: "Save sizes" })).toBeDisabled();
});

test("a new name and a new day reach the figures while the page is open", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "cost-dashboard", true);
  await seed(daemon);
  await open(page, daemon, "?by=judge");
  const judges = section(page, "Breakdown");
  await expect(judges.getByRole("rowheader", { name: "Skeptic", exact: true })).toBeVisible();
  // Looking at the page again checks the summary at once, without waiting out the minute.
  const lookAgain = () => page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
  withDaemonDb(daemon, (db) => { db.exec("UPDATE cost_names SET name = 'Doubter', named_at = named_at + 1000 WHERE kind = 'judge' AND key = 'skeptic'"); });
  await lookAgain();
  await expect(judges.getByRole("rowheader", { name: "Doubter", exact: true })).toBeVisible();

  // The daemon's own day cannot be moved, so tomorrow's answers are these with a later day and
  // another merge in them. The browser's day stays, as it does in an earlier time zone.
  const headline = section(page, "Cost per merged pull request");
  await expect(headline.getByText("on average, over 3 merged pull requests")).toBeVisible();
  await page.route("**/api/cost/overview*", async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, merged: 4 } });
  });
  await page.route("**/api/cost/status", async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, range: { ...body.range, to: "2999-01-01" } } });
  });
  await lookAgain();
  await expect(headline.getByText("on average, over 4 merged pull requests")).toBeVisible();
});

test("while past charges are read, a check that is still on its way is not given up for the next one", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "cost-dashboard", true);
  await page.clock.install();
  let checks = 0, held: Promise<void> | null = null, fail = (): void => {};
  await page.route("**/api/cost/status", async (route) => {
    checks += 1;
    if (held) {
      await held;
      return route.fulfill({ status: 500, json: { error: "the disk went away" } });
    }
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, history: { done: false, progress: 0.34 } } });
  });
  await open(page, daemon);
  await expect(page.getByRole("progressbar", { name: "Past charges read" })).toBeVisible();

  held = new Promise<void>((resolve) => { fail = resolve; });
  checks = 0;
  // Four times as long as the page waits between checks.
  await page.clock.runFor(20_000);
  fail();
  const failed = page.getByRole("alert").filter({ hasText: "the disk went away" });
  await expect(failed.getByRole("button", { name: "Retry" })).toBeVisible();
  expect(checks).toBe(1);

  // Reading goes on as soon as the daemon answers again.
  held = null;
  await failed.getByRole("button", { name: "Retry" }).click();
  await expect(failed).toHaveCount(0);
  await expect(page.getByRole("progressbar", { name: "Past charges read" })).toBeVisible();
});

test("a link or a search opens the tab that holds the setting, and flashes it", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "cost-dashboard", true);
  await seed(daemon);
  const tab = (name: string) => page.getByRole("tab", { name, exact: true });
  const row = (anchor: string) => page.locator(`[data-anchor="${anchor}"]`);
  // Each address is a first load, so nothing the row needs has been read yet.
  const visit = async (query: string) => {
    await page.goto("about:blank");
    await page.goto(`${daemon.baseURL}/#/settings/cost${query}`);
  };
  const search = async (words: string, option: RegExp) => {
    await page.keyboard.press("Meta+k");
    await page.getByRole("combobox", { name: "Search everything" }).fill(words);
    await page.getByRole("option", { name: option }).click();
  };
  const revealed = async (anchor: string, name: "Dashboard" | "Settings", shot: string) => {
    await expect(row(anchor)).toHaveClass(/settings-flash/);
    await expect(tab(name)).toHaveAttribute("aria-selected", "true");
    if (name === "Dashboard") await expect(table(page, "Pull requests")).toBeVisible();
    await expect(row(anchor)).toBeInViewport({ ratio: 1 });
    expect(await spill(page)).toBeLessThanOrEqual(0);
    await shoot(page, shot);
    // The address has let go of the setting by now, and the tab and the place on the page stay.
    await expect(row(anchor)).not.toHaveClass(/settings-flash/);
    await expect(page).not.toHaveURL(/anchor=/);
    await expect(tab(name)).toHaveAttribute("aria-selected", "true");
    await expect(row(anchor)).toBeInViewport({ ratio: 1 });
  };

  await visit("?anchor=cost/track");
  await revealed("cost/track", "Settings", "link-track");
  await expect(page).toHaveURL(/tab=settings/);
  await visit("?anchor=cost/size-bands");
  await revealed("cost/size-bands", "Dashboard", "link-size-bands");

  await visit("");
  await expect(tab("Dashboard")).toHaveAttribute("aria-selected", "true");
  await search("Lead with", /^Lead with, setting/);
  await revealed("cost/view", "Settings", "search-view");
  await search("Pull request sizes", /^Pull request sizes, setting/);
  await revealed("cost/size-bands", "Dashboard", "search-size-bands");
});

test("the dashboard says when there is nothing to show, and when it is still reading", async ({ dashboard: page, daemon }) => {
  await setFlag(daemon, "cost-dashboard", true);
  await open(page, daemon);
  await expect(page.getByRole("heading", { name: "No charges yet" })).toBeVisible();
  await shoot(page, "empty");
  await page.getByRole("button", { name: "Check cost tracking" }).click();
  await expect(page.getByRole("tab", { name: "Settings", exact: true })).toHaveAttribute("aria-selected", "true");

  // Before the first past charge is found there is nothing to draw either, but the sizes still
  // wait: the figures that are on their way would push them down the page.
  const sizes = section(page, "Pull request sizes");
  let done = false;
  await page.route("**/api/cost/status", async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: done ? body : { ...body, history: { done, progress: 0.1 } } });
  });
  await open(page, daemon);
  const values = page.waitForResponse((response) => response.url().endsWith("/api/cost/dashboard"));
  await page.reload();
  // The form's own values are here, so only the unread history keeps it back.
  await (await values).finished();
  await expect(page.getByText("Reading past charges: 10%.", { exact: false })).toBeVisible();
  await expect(sizes).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "No charges yet" })).toHaveCount(0);
  done = true;
  await expect(page.getByRole("heading", { name: "No charges yet" })).toBeVisible({ timeout: 10_000 });
  await expect(sizes).toBeVisible();
  await page.unroute("**/api/cost/status");

  await seed(daemon);
  await open(page, daemon, "?period=7d&repository=acme%2Fnothing");
  await page.reload();
  await expect(page.getByText("No pull request merged in this period that matches the filters.")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).last().click();
  await expect(figure(section(page, "Cost per merged pull request"), "$1.00")).toBeVisible();

  // A long history takes minutes to read, and this one is read before a page can open, so the
  // daemon's answer is held at a third of the way.
  await page.route("**/api/cost/status", async (route) => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, history: { done: false, progress: 0.34 } } });
  });
  await page.reload();
  await expect(page.getByText("Reading past charges: 34%.", { exact: false })).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "Past charges read" })).toBeVisible();
  await shoot(page, "filling");

  await page.route("**/api/cost/overview*", (route) => route.fulfill({ status: 500, json: { error: "disk is full" } }));
  await page.reload();
  const failed = section(page, "Cost per merged pull request").getByRole("alert");
  await expect(failed).toContainText("disk is full");
  await page.unroute("**/api/cost/overview*");
  await failed.getByRole("button", { name: "Retry" }).click();
  await expect(failed).toHaveCount(0);
});

test("without the preview, Cost is the page it was", async ({ dashboard: page, daemon }) => {
  await seed(daemon);
  await page.goto(`${daemon.baseURL}/#/settings/cost`);
  await expect(page.getByLabel("Export Claude Code usage telemetry to Mission Control", { exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Dashboard", exact: true })).toHaveCount(0);
  await shoot(page, "flag-off");
  await page.getByRole("button", { name: /^Spend - / }).click();
  await expect(page.getByRole("button", { name: "Open cost dashboard" })).toHaveCount(0);
});

for (const [skin, width] of [["default", 1440], ["daylight", 1440], ["default", 620]] as const) {
  test(`the dashboard fits a ${width} pixel window in ${skin}`, async ({ dashboard: page, daemon }) => {
    await setFlag(daemon, "cost-dashboard", true);
    await api(daemon, "/api/ui/config", { skin }, "PUT");
    await seed(daemon);
    await page.setViewportSize({ width, height: 900 });
    await open(page, daemon, "?parts=coding,reviews,foreman,planning&by=judge,model");
    const headline = section(page, "Cost per merged pull request");
    await expect(figure(headline, "$9.00")).toBeVisible();
    await expect(section(page, "Breakdown").getByRole("table")).toBeVisible();
    await expect(section(page, "Pull request sizes").getByRole("button", { name: "Save sizes" })).toBeVisible();
    // Wide tables scroll inside their own box. The page itself never scrolls sideways, nor its frame at all.
    expect(await spill(page)).toBeLessThanOrEqual(0);
    const pane = page.locator(".settings-pane");
    expect(await pane.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await page.mouse.move(0, 0);
    await page.setViewportSize({ width, height: 3200 });
    await shoot(page, `${skin}-${width}`);
    await drawnBars(headline).nth(1).hover();
    await expect(page.locator(".tooltip")).toBeVisible();
    await shoot(headline, `${skin}-${width}-hover`);
  });
}
