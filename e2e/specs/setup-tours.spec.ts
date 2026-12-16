import { mkdirSync } from "node:fs";
import { test, expect } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { openSetupFamily } from "../fixtures/setup-panel.ts";
import { openFeatureFlagsAdvanced, setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectSpotlight } from "../fixtures/tour-spotlight.ts";
import { tourCatalog } from "../../src/web/tour/catalog.ts";
import { availableTourEntries } from "../../src/web/tour/entries.ts";

/** The Guided tours in Setup switch, which is on by default and so listed under Advanced. */
async function toursSwitch(flags: import("@playwright/test").Page) {
  const advanced = flags.getByRole("button", { name: /Advanced/ });
  if (await advanced.getAttribute("aria-expanded") !== "true") await advanced.click();
  const toggle = flags.getByRole("button", { name: /^Guided tours in Setup:/ });
  await expect(toggle).toBeVisible();
  return toggle;
}

test("a live Guided tours change preserves the selected family and an in-flight repair", async ({
  page, daemon, context,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "missionDesktop", { value: {
      isDesktop: true,
      onOpenSettings: () => () => {},
      installIntegrations: () => new Promise(resolve => {
        window.addEventListener("finish-repair", () => resolve({ ok: true, message: "Repair completed." }), { once: true });
      }),
    } });
  });
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  const flags = await context.newPage();
  await flags.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const toggle = await toursSwitch(flags);
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  const tours = page.getByRole("tab", { name: "Guided tours" });
  await expect(tours).toBeVisible();
  await openSetupFamily(page, "extensions");
  const panel = page.getByLabel("Mission-owned integrations");
  const repair = panel.getByRole("button");
  await expect(repair).toBeVisible();
  await repair.click();
  await expect(repair).toHaveText("Repairing...");
  await toggle.click();
  await expect(tours).toHaveCount(0);
  await expect(repair).toHaveText("Repairing...");
  await expect(repair).toBeDisabled();
  await toggle.click();
  await expect(tours).toBeVisible();
  await tours.click();
  await toggle.click();
  await expect(tours).toHaveCount(0);
  await expect(repair).toBeVisible();
  await expect(repair).toHaveText("Repairing...");
  await page.evaluate(() => window.dispatchEvent(new Event("finish-repair")));
  await expect(panel.getByRole("status")).toHaveText("Repair completed.");
  await expect(repair).toBeEnabled();
  await flags.close();
});

test("an untouched install has a live, keyboard-accessible tour gallery in Setup that launches tours", async ({
  dashboard: page, daemon, context,
}) => {
  // Guided tours in Setup is on by default, so the sidebar footer is gone. Voice is on by default
  // too; the gallery first shows the tours of an install with voice switched off, then turns it on.
  await setFeatureFlag(daemon.baseURL, "voice", false);
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  const footer = page.getByRole("group", { name: "Help & tours" });
  const checks = page.getByRole("tab", { name: "Machine checks" });
  const tours = page.getByRole("tab", { name: "Guided tours" });
  const gallery = page.getByRole("tabpanel", { name: "Guided tours" });
  await expect(tours).toBeVisible();
  await expect(footer).toHaveCount(0);

  const flags = await context.newPage();
  await flags.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const toggle = await toursSwitch(flags);
  await expect(checks).toHaveAttribute("aria-selected", "true");
  await expect(checks).toHaveAccessibleDescription("Check installed tools and resolve setup issues");
  await expect(tours).toHaveAccessibleDescription("Browse and start guided tours");
  await expect(page.getByRole("button", { name: "Re-check" })).toBeVisible();
  await openSetupFamily(page, "github");
  await checks.press("ArrowRight");
  await expect(tours).toBeFocused();
  await expect(gallery).toBeVisible();
  await expect(page.getByRole("button", { name: "Re-check" })).toHaveCount(0);
  const entries = tourCatalog(availableTourEntries({ voice: false }));
  await expect(gallery.getByRole("article")).toHaveCount(entries.length);
  for (const entry of entries) {
    const card = gallery.getByRole("article", { name: entry.title });
    await expect(card.getByRole("button", { name: entry.settings.ariaLabel })).toBeVisible();
    await expect(card).toContainText(`${entry.stopCount} stops`);
    await expect(card.locator("svg").first()).toBeVisible();
  }
  await tours.press("ArrowLeft");
  await expect(checks).toBeFocused();
  await expect(page.getByRole("button", { name: /^GitHub:/ })).toHaveAttribute("aria-current", "true");
  await tours.click();
  const browse = gallery.getByRole("button", { name: "Browse tours" });
  await browse.click();
  const picker = page.getByRole("dialog", { name: "Explore Mission Control" });
  await expectContentClearsBorder(picker);
  await picker.getByRole("button", { name: "Dismiss" }).click();
  await expect(browse).toBeFocused();

  await openFeatureFlagsAdvanced(flags);
  const voice = flags.getByRole("button", { name: /^Voice addressing:/ });
  await expect(voice).toHaveAccessibleName("Voice addressing: off");
  await voice.click();
  const practice = gallery.getByRole("article", { name: "Practice voice" });
  const startPractice = practice.getByRole("button", { name: "Start Practice voice" });
  await expect(practice).toContainText("9 steps");
  await page.setViewportSize({ width: 1280, height: 720 });
  await gallery.getByText("Choose a tour to explore Mission Control step by step.").click();
  await page.mouse.move(0, 0);
  await expect(startPractice).toBeInViewport({ ratio: 1 });
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("setup-tours");
    mkdirSync(dir, { recursive: true });
    await expect(page.locator(".tooltip")).toHaveCount(0);
    await page.screenshot({ path: `${dir}gallery.png`, animations: "disabled" });
  }
  await page.setViewportSize({ width: 660, height: 820 });
  await expect(startPractice).toBeVisible();
  expect(await gallery.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.setViewportSize({ width: 1280, height: 880 });
  await test.step("Start Practice voice opens setup before the first speaking step", async () => {
    await startPractice.click();
    await expect(page).toHaveURL(/#\/voice\/practice$/);
    await expect(page.getByRole("heading", { level: 1, name: "Get ready for voice", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Exit practice" }).click();
    await expect(page).toHaveURL(/#\/fleet$/);
  });
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  await tours.click();
  await expect(startPractice).toBeVisible();
  await voice.click();
  await expect(practice).toHaveCount(0);

  for (const [label, tab] of [["Machine setup checks", checks], ["Guided tours", tours]] as const) {
    await page.getByRole("button", { name: "Search everything" }).click();
    await page.getByRole("combobox", { name: "Search everything" }).fill(label);
    await page.getByRole("option", { name: new RegExp(`${label}, setting`) }).click();
    await expect(tab).toHaveAttribute("aria-selected", "true");
  }

  const start = gallery.getByRole("button", { name: "Start See the work tour" });
  await start.click();
  await expect(page.locator(".driver-popover")).toContainText("Fleet and the Line");
  await page.getByRole("button", { name: "Exit tour" }).click();
  await expect(start).toBeFocused();
  await gallery.getByRole("button", { name: "Start Set up this machine tour" }).click();
  await page.getByRole("button", { name: "Open Settings" }).click();
  await page.getByRole("button", { name: "Open Setup" }).click();
  await expect(checks).toHaveAttribute("aria-selected", "true");
  await expectSpotlight(page.locator(".setup-split"));
  await page.getByRole("button", { name: "Exit tour" }).click();
  await expect(page).toHaveURL(/#\/settings\/trust$/);
  await page.getByRole("tab", { name: /^Setup/ }).click();
  await tours.click();
  await toggle.click();
  await expect(tours).toHaveCount(0);
  await expect(footer.getByRole("button", { name: "Browse tours" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Re-check" })).toBeVisible();
  await flags.close();
});
