import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { openFeatureFlagsAdvanced, setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expect, test } from "../fixtures/test.ts";
import { enableVoice, voiceToken } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

async function capturePlacementEvidence(target: Page | Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-surface-placement");
  mkdirSync(dir, { recursive: true });
  await target.screenshot({ path: join(dir, `${name}.png`) });
}

test("default daemon keeps voice-surface-placement unavailable and preserves the legacy 3-radio picker", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);

  await openFeatureFlagsAdvanced(page, daemon.baseURL);
  await expect(page.getByText("Independent voice surface placement")).toHaveCount(0);
  await expect(page.getByText("voice-surface-placement")).toHaveCount(0);

  await openVoiceTab(page, "On screen", daemon.baseURL);
  const legacyGroup = page.getByRole("group", { name: "Confirmation card" });
  await expect(legacyGroup).toBeVisible();
  await expect(legacyGroup.getByRole("radio")).toHaveCount(3);
  await expect(page.getByRole("heading", { name: "Voice surfaces placement" })).toHaveCount(0);
});

test.describe("Option B Settings Screen-Zone Map UI (test-gated preview)", () => {
  test.use({ daemonEnv: { MISSION_VOICE_SURFACE_PLACEMENT_TEST: "1" } });

  test("browser mode adapts labels, shows effective Tray fallback on map, persists edits, and resets to Top center", async ({ dashboard: page, daemon }) => {
    await page.setViewportSize({ width: 1280, height: 1080 });
    await enableVoice(daemon);
    await setFeatureFlag(daemon.baseURL, "voice-surface-placement", true);

    await openVoiceTab(page, "On screen", daemon.baseURL);
    const section = page.getByRole("region", { name: "Voice surfaces placement" });
    await expect(section).toBeVisible();
    await expect(page.getByRole("group", { name: "Confirmation card" })).toHaveCount(0);

    const countdown = section.getByLabel("Send countdown & receipts");
    const notices = section.getByLabel("Errors & small notices");
    const picker = section.getByLabel("Recipient picker & larger cards");
    const resetButton = section.getByRole("button", { name: "Reset all to Top center" });
    const map = section.getByRole("img");

    await expect(countdown).toHaveValue("bottom-right");
    await expect(notices).toHaveValue("bottom-right");
    await expect(picker).toHaveValue("bottom-right");
    await expect(resetButton).toBeEnabled();
    await expect(map).toContainText("Live transcript (Floating capsule)");

    await page.getByLabel("Transcript style").selectOption("card");
    await expect(page.getByLabel("Transcript style")).toHaveValue("card");
    await expect(map).not.toContainText("Floating capsule");
    await resetButton.click();
    await expect(countdown).toHaveValue("top-center");
    await expect(notices).toHaveValue("top-center");
    await expect(picker).toHaveValue("top-center");
    await expect(resetButton).toBeDisabled();

    const optgroupLabels = await notices.locator("optgroup").evaluateAll((groups) =>
      groups.map((group) => group.getAttribute("label")),
    );
    expect(optgroupLabels).toEqual([
      "Inside Mission Control (desktop floating options)",
      "Inside Mission Control",
    ]);
    await expect(notices.locator('option[value="top-center"]')).toHaveText("Top center (in window, below top bar)");
    await expect(notices.locator('option[value="tray-popover"]')).toHaveText(
      "Tray popover (renders at Top right in browser)",
    );

    await notices.selectOption("tray-popover");
    await expect(notices).toHaveValue("tray-popover");
    await expect(notices).not.toHaveAttribute("aria-busy", "true");
    await picker.selectOption("bottom-right");
    await expect(picker).toHaveValue("bottom-right");
    await expect(picker).not.toHaveAttribute("aria-busy", "true");
    await expect(resetButton).toBeEnabled();

    const noticesRow = section.locator(".vsm-row-group").nth(1);
    await expect(noticesRow.locator(".vsm-scope")).toHaveText("Top right (browser fallback)");
    await expect(section.locator(".vsm-row-group").nth(0).locator(".vsm-scope")).toHaveText("In window (browser)");
    await expect(section.locator(".vsm-row-group").nth(2).locator(".vsm-scope")).toHaveText("In window");

    const trayZone = map.locator('[data-zone="tray-popover"]');
    await expect(trayZone).toContainText("Tray popover · browser -> Top right");
    await expect(trayZone.locator(".vsm-chip")).toHaveCount(0);

    const topRightZone = map.locator('[data-zone="top-right"]');
    await expect(topRightZone).toContainText("Speaker overlay");
    await expect(topRightZone).toContainText("Errors & notices");
    await expect(topRightZone).toContainText("From Tray popover");
    const topRightOrder = await topRightZone.locator(".vsm-ghost, .vsm-chip").allTextContents();
    expect(topRightOrder[0]).toBe("Speaker overlay");
    expect(topRightOrder[1]).toContain("Errors & notices");

    const bottomRightZone = map.locator('[data-zone="bottom-right"]');
    const bottomRightOrder = await bottomRightZone.locator(".vsm-ghost, .vsm-chip").allTextContents();
    expect(bottomRightOrder).toEqual(["Live transcript (lifts)", "Recipient picker"]);

    await expect(map).toHaveAttribute(
      "aria-label",
      "Preview map (browser): Send countdown at Top center inside window; Errors (saved as Tray popover) at Top right inside window below Speaker overlay; Recipient picker anchored at Bottom right inside window with Live transcript lifted above it.",
    );

    await section.scrollIntoViewIfNeeded();
    await capturePlacementEvidence(section, "browser-tray-fallback");

    await notices.selectOption("top-center");
    await expect(notices).toHaveValue("top-center");
    await expect(notices).not.toHaveAttribute("aria-busy", "true");
    await expect(section).toContainText(
      "Top center stacks active countdowns above compact errors. Bottom right keeps the recipient picker anchored to the corner while Live transcript lifts above it; on macOS, when Mission Control is unfocused and desktop notifications are enabled and granted, a silent native notification alerts you for corner pickers and held cards without stealing focus (and existing Ask-aloud speech still plays when enabled, even if notifications are off).",
    );

    await page.reload();
    await openVoiceTab(page, "On screen");
    await expect(countdown).toHaveValue("top-center");
    await expect(notices).toHaveValue("top-center");
    await expect(picker).toHaveValue("bottom-right");

    await resetButton.click();
    await expect(picker).toHaveValue("top-center");
    await expect(resetButton).toBeDisabled();
    await page.reload();
    await openVoiceTab(page, "On screen");
    await expect(countdown).toHaveValue("top-center");
    await expect(notices).toHaveValue("top-center");
    await expect(picker).toHaveValue("top-center");
    await expect(resetButton).toBeDisabled();
  });

  test("desktop floating capability renders Option B split layout cleanly across dark, light, and narrow viewports", async ({ dashboard: page, daemon }) => {
    await page.setViewportSize({ width: 1280, height: 1080 });
    await enableVoice(daemon);
    await setFeatureFlag(daemon.baseURL, "voice-surface-placement", true);

    await page.addInitScript(() => {
      Object.assign(window, {
        missionDesktop: {
          isDesktop: true,
          onOpenSettings: () => () => {},
        },
      });
    });

    await page.goto(daemon.baseURL + "/#/settings/voice");
    await page.reload();
    const sendDesktopFloatingReport = async () => {
      const report = await fetch(daemon.baseURL + "/voice/shell-report", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-harness-token": voiceToken(daemon),
        },
        body: JSON.stringify({ capabilities: { "floating-windows": { available: true } } }),
      });
      if (!report.ok) throw new Error(`shell-report failed: ${report.status} ${await report.text()}`);
    };
    await sendDesktopFloatingReport();
    // Keep the 15s desktop floating capability alive across reload and screenshot captures.
    const heartbeat = setInterval(() => {
      void sendDesktopFloatingReport().catch(() => {});
    }, 5000);

    try {
      await openVoiceTab(page, "On screen");
      const section = page.getByRole("region", { name: "Voice surfaces placement" });
      await expect(section).toBeVisible();

      const floatingToggle = page.getByRole("checkbox", { name: "Floating button" });
      await floatingToggle.check();
      await expect(floatingToggle).toBeChecked();
      await page.getByLabel("Transcript style").selectOption("card");
      await expect(page.getByLabel("Transcript style")).toHaveValue("card");

      const countdown = section.getByLabel("Send countdown & receipts");
      const notices = section.getByLabel("Errors & small notices");
      const picker = section.getByLabel("Recipient picker & larger cards");
      await countdown.selectOption("top-center");
      await expect(countdown).toHaveValue("top-center");
      await expect(countdown).not.toHaveAttribute("aria-busy", "true");
      await notices.selectOption("top-center");
      await expect(notices).toHaveValue("top-center");
      await expect(notices).not.toHaveAttribute("aria-busy", "true");
      await expect(picker).toHaveValue("bottom-right");

      const map = section.getByRole("img");
      await expect(map).toHaveAttribute(
        "aria-label",
        "Preview map: Send countdown and Errors at Top center floating; Recipient picker anchored at Bottom right inside window with Live transcript lifted above it.",
      );
      await expect(map.locator('[data-zone="top-right"]')).toContainText("Speaker overlay");
      await expect(map.locator('[data-zone="bottom-left"]')).toContainText("Floating mic button");
      await expect(map).toContainText("Status line");
      await expect(section.locator(".vsm-row-group").nth(0).locator(".vsm-scope")).toHaveText("Floats");
      await expect(section.locator(".vsm-row-group").nth(2).locator(".vsm-scope")).toHaveText("In window");

      await capturePlacementEvidence(section, "desktop-split-dark");

      const lightSkin = await page.request.put(daemon.baseURL + "/api/ui/config", {
        data: { skin: "daylight" },
      });
      expect(lightSkin.ok()).toBe(true);
      await page.reload();
      await openVoiceTab(page, "On screen");
      await expect(page.locator("html")).toHaveAttribute("data-skin", "daylight");
      await expect(section.locator(".vsm-row-group").nth(0).locator(".vsm-scope")).toHaveText("Floats");
      await capturePlacementEvidence(section, "desktop-split-daylight");

      await page.setViewportSize({ width: 460, height: 1100 });
      const overflow = await section.evaluate((element) => element.scrollWidth - element.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
      await capturePlacementEvidence(section, "desktop-split-narrow");
    } finally {
      clearInterval(heartbeat);
    }
  });

  test("failed placement save reverts select and map to committed state and recovers via keyboard Retry", async ({ dashboard: page, daemon }) => {
    await page.setViewportSize({ width: 1280, height: 1080 });
    await enableVoice(daemon);
    await setFeatureFlag(daemon.baseURL, "voice-surface-placement", true);

    await openVoiceTab(page, "On screen", daemon.baseURL);
    const section = page.getByRole("region", { name: "Voice surfaces placement" });
    const picker = section.getByLabel("Recipient picker & larger cards");
    const resetButton = section.getByRole("button", { name: "Reset all to Top center" });
    const map = section.getByRole("img");

    await resetButton.click();
    await expect(picker).toHaveValue("top-center");
    await expect(resetButton).toBeDisabled();

    let failNext = true;
    await page.route("**/api/voice/placements", async (route) => {
      if (route.request().method() === "PUT" && failNext) {
        failNext = false;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Simulated save failure" }),
        });
        return;
      }
      await route.continue();
    });

    const failedRequest = page.waitForResponse(
      (response) => response.url().endsWith("/api/voice/placements") && response.request().method() === "PUT",
    );
    await picker.focus();
    await expect(picker).toBeFocused();
    await picker.selectOption("bottom-right");
    expect((await failedRequest).status()).toBe(500);

    const alert = section.getByRole("alert");
    await expect(alert).toBeVisible();
    await expect(alert).toContainText("Couldn't save Bottom right for Recipient picker & larger cards.");
    await expect(picker).toHaveValue("top-center");
    await expect(map.locator('[data-zone="top-center"]')).toContainText("Recipient picker");
    await expect(map.locator('[data-zone="bottom-right"]')).not.toContainText("Recipient picker");

    await capturePlacementEvidence(section, "failed-save-alert");

    await expect(picker).toBeFocused();
    await page.keyboard.press("Tab");
    const retryButton = alert.getByRole("button", { name: "Retry" });
    await expect(retryButton).toBeFocused();
    const retryResponse = page.waitForResponse(
      (response) => response.url().endsWith("/api/voice/placements") && response.request().method() === "PUT",
    );
    await page.keyboard.press("Enter");
    expect((await retryResponse).ok()).toBe(true);

    await expect(alert).toHaveCount(0);
    await expect(picker).toHaveValue("bottom-right");
    await expect(map.locator('[data-zone="bottom-right"]')).toContainText("Recipient picker");

    await page.reload();
    await openVoiceTab(page, "On screen");
    await expect(picker).toHaveValue("bottom-right");
    await expect(map.locator('[data-zone="bottom-right"]')).toContainText("Recipient picker");
  });
});
