import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";

import type { AchievementsView } from "../../src/shared/achievements.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * Phase 3's live achievements through the real dashboard and daemon, with the `achievements`
 * preview on and fake agents only.
 *
 * - Finishing a guided tour on its last step is Tour guide; exiting one is not.
 * - The tour window is daemon-wide: while one window runs a tour, a second window hears
 *   `tourActive` through the event stream, and hears it close when the tour ends, with no reload.
 * - Three fake sessions working at once is Three at once.
 *
 * Nothing here is drawn yet (the page and celebrations are later phases), so the outcome is read
 * where the daemon publishes it: `GET /api/achievements` and the `achievements` event.
 */

test.describe.configure({ timeout: 150_000 });

async function enableAchievements(daemon: DaemonHandle): Promise<void> {
  const response = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "achievements", enabled: true }),
  });
  expect(response.ok, `enabling achievements: ${await response.clone().text()}`).toBe(true);
}

async function view(daemon: DaemonHandle): Promise<AchievementsView> {
  const response = await fetch(`${daemon.baseURL}/api/achievements`);
  expect(response.status).toBe(200);
  return (await response.json()) as AchievementsView;
}

const unlockedKeys = async (daemon: DaemonHandle) => (await view(daemon)).unlocks.map((unlock) => unlock.key);

function tourStep(page: Page, title: string): Locator {
  return page.getByRole("dialog", { name: title }).or(page.getByRole("status", { name: title }));
}

async function startSetupTour(page: Page, daemon: DaemonHandle): Promise<Locator> {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  // Guided tours in Setup is on by default: the tour starts from its card in the Guided tours tab.
  await page.getByRole("tab", { name: "Guided tours" }).click();
  await page.getByRole("tabpanel", { name: "Guided tours" }).getByRole("button", { name: "Start Set up this machine tour" }).click();
  const step = tourStep(page, "Settings live behind the gear");
  await expect(step).toBeVisible();
  return step;
}

/**
 * A second dashboard window that records the `tourActive` of every `achievements` frame the
 * daemon pushes to it. It opens its own stream beside the dashboard's, on the same route.
 */
async function watchingWindow(page: Page, daemon: DaemonHandle): Promise<() => Promise<boolean[]>> {
  const watcher = await page.context().newPage();
  await watcher.goto(`${daemon.baseURL}/#/fleet`);
  await watcher.evaluate(() => new Promise<void>((resolve) => {
    const frames: boolean[] = [];
    (window as unknown as { tourFrames: boolean[] }).tourFrames = frames;
    const source = new EventSource("/events");
    source.onmessage = (event) => {
      const message = JSON.parse(event.data) as { type: string; view?: { tourActive?: boolean } };
      if (message.type === "snapshot") resolve();
      if (message.type === "achievements") frames.push(message.view?.tourActive === true);
    };
  }));
  return () => watcher.evaluate(() => (window as unknown as { tourFrames: boolean[] }).tourFrames);
}

test("finishing a navigation-only tour unlocks Tour guide, and a second window sees the tour window open and close live", async ({ page, daemon }) => {
  await enableAchievements(daemon);
  const frames = await watchingWindow(page, daemon);
  expect((await view(daemon)).tourActive).toBe(false);

  let step = await startSetupTour(page, daemon);
  await expect.poll(frames, { message: "the other window hears the tour start" }).toEqual([true]);
  expect((await view(daemon)).tourActive).toBe(true);

  // Walk Set up this machine to its last stop: it only navigates and spotlights.
  await step.getByRole("button", { name: "Open Settings" }).click();
  step = tourStep(page, "Open Setup");
  await step.getByRole("button", { name: "Open Setup" }).click();
  step = tourStep(page, "Install what you will use");
  await step.getByRole("button", { name: "Next" }).click();
  step = tourStep(page, "Re-check once they are installed");
  await step.getByRole("button", { name: "Next" }).click();
  step = tourStep(page, "Trust decides where it may act");
  await step.getByRole("button", { name: "Open Trust" }).click();
  step = tourStep(page, "One table, four grants");
  await step.getByRole("button", { name: "Next" }).click();
  step = tourStep(page, "Add the repositories you work in");
  await expect(step).toContainText("Step 7 of 7");
  expect(await unlockedKeys(daemon)).not.toContain("tour-guide");
  await step.getByRole("button", { name: "Finish tour" }).click();
  await expect(step).toBeHidden();

  await expect.poll(frames, { message: "the other window hears the tour end, with no reload" }).toEqual(
    expect.arrayContaining([true, false]),
  );
  expect((await frames()).at(-1)).toBe(false);
  await expect.poll(() => unlockedKeys(daemon)).toContain("tour-guide");
  const after = await view(daemon);
  expect(after.tourActive).toBe(false);
  expect(after.unlocks.find((unlock) => unlock.key === "tour-guide")?.source).toBe("live");
});

test("exiting a tour does not unlock Tour guide, and still closes the tour window", async ({ page, daemon }) => {
  await enableAchievements(daemon);
  const frames = await watchingWindow(page, daemon);
  const step = await startSetupTour(page, daemon);
  await expect.poll(frames).toEqual([true]);
  await step.getByRole("button", { name: "Exit tour" }).click();
  await expect(step).toBeHidden();
  await expect.poll(frames).toEqual([true, false]);
  const after = await view(daemon);
  expect(after.tourActive).toBe(false);
  expect(after.unlocks.map((unlock) => unlock.key)).not.toContain("tour-guide");
});

test("three fake sessions working at the same moment unlock Three at once", async ({ page, daemon }) => {
  await enableAchievements(daemon);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  // Each fake holds its first turn open until the release file is written, so all three are
  // working together. No model is reached: these are the e2e fake agents.
  const held = "E2E_HOLD_TURN_UNTIL_RELEASED hold this session open";
  try {
    for (const title of ["Alpha at once", "Bravo at once", "Charlie at once"]) {
      const response = await fetch(`${daemon.baseURL}/api/tasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repoRoot: daemon.repo, title, intent: held, workflowId: null }),
      });
      expect(response.ok, `dispatching ${title}: ${await response.clone().text()}`).toBe(true);
    }
    await expect.poll(async () => {
      const sessions = await (await fetch(`${daemon.baseURL}/api/sessions`)).json() as Array<{ state: string }>;
      return sessions.filter((session) => session.state === "working").length;
    }, { timeout: 90_000 }).toBeGreaterThanOrEqual(3);
    await expect.poll(() => unlockedKeys(daemon), { timeout: 15_000 }).toContain("three-at-once");
    expect(await unlockedKeys(daemon)).not.toContain("ten-at-once");
  } finally {
    writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "");
  }
});
