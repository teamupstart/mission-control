import { mkdirSync } from "node:fs";

import type { Locator, Page, Request } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { seedRepo } from "../fixtures/daemon.ts";

const EVIDENCE = artifactsDir("trust-add-refresh");

/**
 * Settings > Trust's "Add repositories" list picks up a repository cloned while the page is open.
 *
 * No server event fires for a clone on disk, and the daemon answers a plain read from a scan
 * cached for 30 seconds, so a list read once on mount stayed stale until Settings was left and
 * reopened. Trust now rescans when the window regains focus. The second test holds the
 * rescan that was already walking when the clone landed: its answer predates the clone, so only
 * the rescan queued behind it - sent after the clone - can bring the new repository in.
 *
 * Nothing here dispatches, so no agent binary runs and no model tokens are spent.
 */

async function shoot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/trust-add-refresh/${name}.png`);
}

function isRescan(url: URL | string): boolean {
  const parsed = typeof url === "string" ? new URL(url) : url;
  return parsed.pathname === "/api/repos" && parsed.searchParams.get("rescan") === "1";
}

async function availableCount(addPane: Locator): Promise<number> {
  const text = await addPane.getByText(/^\d+ available$/).textContent();
  return Number.parseInt(text ?? "", 10);
}

/** What the window does when the operator comes back to it from a terminal. */
async function returnToWindow(page: Page): Promise<void> {
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}

/** What a tab switch does: the document reports the new state, then announces it. */
async function setVisibility(page: Page, state: "hidden" | "visible"): Promise<void> {
  await page.evaluate((next) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => next });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => next === "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, state);
}

test("the tab becoming visible rescans, and the tab becoming hidden does not", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1440, height: 900 });
  let sent = 0;
  let answered = 0;
  dashboard.on("request", (req) => {
    if (isRescan(req.url())) sent += 1;
  });
  dashboard.on("requestfinished", (req) => {
    if (isRescan(req.url())) answered += 1;
  });
  await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);

  const addPane = dashboard.getByRole("group", { name: "Add repositories" });
  const list = addPane.getByRole("list", { name: "Repositories to add" });
  await expect(list.getByRole("checkbox", { name: `Select ${daemon.repo}` })).toBeVisible();
  await expect.poll(() => sent - answered).toBe(0);
  const before = await availableCount(addPane);
  const opened = sent;

  const cloned = seedRepo(daemon.workspace, "cloned-while-hidden");
  // Leaving the tab is not coming back to it: no walk, and the list stays as it was.
  await setVisibility(dashboard, "hidden");
  await dashboard.waitForTimeout(500);
  expect(sent).toBe(opened);
  await expect(list.getByRole("checkbox", { name: `Select ${cloned}` })).toHaveCount(0);

  // Coming back to the tab rescans once, and the clone appears.
  await setVisibility(dashboard, "visible");
  await expect(list.getByRole("checkbox", { name: `Select ${cloned}` })).toBeVisible();
  await expect(addPane.getByText(`${before + 1} available`)).toBeVisible();
  expect(sent).toBe(opened + 1);
});

test("a repository cloned while Trust is open appears when the window regains focus", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1440, height: 900 });
  // Every rescan the page sends, and how many have answered.
  let sent = 0;
  let answered = 0;
  dashboard.on("request", (req) => {
    if (isRescan(req.url())) sent += 1;
  });
  dashboard.on("requestfinished", (req) => {
    if (isRescan(req.url())) answered += 1;
  });
  await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);

  const addPane = dashboard.getByRole("group", { name: "Add repositories" });
  const list = addPane.getByRole("list", { name: "Repositories to add" });
  await expect(list.getByRole("checkbox", { name: `Select ${daemon.repo}` })).toBeVisible();
  // Every rescan sent on open has answered, so the rise below can only be the focus rescan's.
  await expect.poll(() => sent - answered).toBe(0);
  const before = await availableCount(addPane);

  const cloned = seedRepo(daemon.workspace, "cloned-while-open");
  await expect(list.getByRole("checkbox", { name: `Select ${cloned}` })).toHaveCount(0);

  await returnToWindow(dashboard);

  await expect(list.getByRole("checkbox", { name: `Select ${cloned}` })).toBeVisible();
  await expect(addPane.getByText(`${before + 1} available`)).toBeVisible();
  await shoot(dashboard, "after-focus");
});

test("a focus during a rescan already walking is not lost", async ({ dashboard, daemon }) => {
  await dashboard.setViewportSize({ width: 1440, height: 900 });
  const rescans: Request[] = [];
  dashboard.on("request", (req) => {
    if (isRescan(req.url())) rescans.push(req);
  });

  let fetched!: () => void;
  const answerTaken = new Promise<void>((resolve) => { fetched = resolve; });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let intercepted = 0;
  await dashboard.route(isRescan, async (route) => {
    intercepted += 1;
    if (intercepted > 1) {
      await route.continue();
      return;
    }
    // The daemon walks and answers now, before the clone exists; the page hears it later.
    const response = await route.fetch();
    fetched();
    await held;
    await route.fulfill({ response });
  });

  try {
    await dashboard.goto(`${daemon.baseURL}/#/settings/trust`);
    // Opening Trust asks for a rescan; the daemon has answered it, and the page has not heard.
    await expect.poll(() => intercepted).toBe(1);
    await answerTaken;
    const addPane = dashboard.getByRole("group", { name: "Add repositories" });
    const list = addPane.getByRole("list", { name: "Repositories to add" });
    await expect(list.getByRole("checkbox", { name: `Select ${daemon.repo}` })).toBeVisible();

    const cloned = seedRepo(daemon.workspace, "cloned-mid-walk");
    await returnToWindow(dashboard);
    // The focus queues its rescan behind the one in flight instead of sending a second.
    expect(rescans).toHaveLength(1);

    release();
    await expect(list.getByRole("checkbox", { name: `Select ${cloned}` })).toBeVisible();
    // Exactly one more: the queued rescan, and nothing stacked behind it.
    await expect.poll(() => rescans.length).toBe(2);
    await dashboard.waitForTimeout(500);
    expect(rescans).toHaveLength(2);
    await shoot(dashboard, "after-queued-rescan");
  } finally {
    release();
    await dashboard.unrouteAll({ behavior: "wait" });
  }
});
