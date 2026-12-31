import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { test, expect } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";

// Guidance matching's preview flag: its row appears in Settings > Feature flags, and switching it
// in one window reaches a second one without a reload. The setup tools' daemon route follows the
// same choice live, with no restart: off, it answers one plain sentence before it looks at the
// session or the checkout; on, it goes on to resolve the calling session.
test.use({ shippedFlagDefaults: true });

const PLAIN = "No guidance catalog is configured for this repository. Run the generic setup steps only.";

async function readTool(daemon: DaemonHandle): Promise<{ status: number; body: Record<string, unknown> }> {
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const response = await fetch(`${daemon.baseURL}/mcp/guidance-setup/read`, {
    method: "POST", headers: { "content-type": "application/json", "x-harness-token": token },
    body: JSON.stringify({ env: {}, sessionId: null, cwd: null, repoSlot: "repo-01", page: 1 }),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test("the Guidance matching row appears, reaches a second window live, and the setup tool follows it", async ({ dashboard: page, context, daemon }) => {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const peer = await context.newPage();
  await peer.goto(page.url());
  let peerNavigations = 0;
  peer.on("framenavigated", (frame) => { if (frame === peer.mainFrame()) peerNavigations++; });
  const toggle = (window: Page) => window.getByRole("button", { name: /^Guidance matching:/ });

  await expect(page.getByText("Guidance matching", { exact: true })).toBeVisible();
  await expect(page.getByText("Review in setup which shared guidance a repository matches, and apply the saved choices at launch with a three-day local cache. Saved choices are not applied while off.")).toBeVisible();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  await expect(toggle(peer)).toHaveAttribute("aria-pressed", "false");

  // Off: one plain sentence, and nothing else, before any session is looked at.
  expect(await readTool(daemon)).toEqual({ status: 200, body: { configured: false, message: PLAIN } });

  await toggle(page).click();
  await expect(toggle(page)).toHaveAccessibleName("Guidance matching: on");
  await expect(toggle(peer)).toHaveAttribute("aria-pressed", "true");
  // Still off: Task shaping is a separate switch, so the tool keeps its plain answer.
  expect((await readTool(daemon)).body).toEqual({ configured: false, message: PLAIN });

  const shaping = page.getByRole("button", { name: /^Task shaping:/ });
  await shaping.click();
  await expect(shaping).toHaveAccessibleName("Task shaping: on");
  // Both on: the route now goes on to the session, which this unregistered caller does not have.
  await expect.poll(async () => (await readTool(daemon)).status).toBe(403);
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(artifactsDir("guidance-matching-flag"), { recursive: true });
    await peer.getByRole("textbox", { name: "Filter feature flags" }).fill("guidance");
    await peer.mouse.move(0, 0);
    await peer.screenshot({ path: `${artifactsDir("guidance-matching-flag")}peer-on.png` });
  }

  await toggle(peer).click();
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await readTool(daemon)).status).toBe(200);
  expect(peerNavigations, "the second window changed without navigating").toBe(0);

  await page.getByRole("textbox", { name: "Filter feature flags" }).fill("guidance");
  await expect(toggle(page)).toBeVisible();
});
