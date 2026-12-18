import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { ANNOUNCED_TOURS } from "../../src/shared/protocol.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect, test } from "../fixtures/test.ts";
import { beListener, enableVoice, say, transcriptSample } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

const EVIDENCE = process.env.MC_E2E_EVIDENCE ? artifactsDir("voice-on-screen-defaults") : null;

async function capture(page: Page, name: string): Promise<void> {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(1, 1);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
}

test.describe("fresh install on-screen defaults", () => {
  test.use({ shippedFlagDefaults: true });

  test("fresh install defaults reflect in Voice Settings > On screen and live voice displays", async ({ dashboard: page, daemon }) => {
    const configRequested = Promise.withResolvers<void>();
    const releaseConfig = Promise.withResolvers<void>();
    // Hold the first GET only. `times: 1` would be spent by whatever request reaches the route first, and the voice
    // card countdown reads the daemon clock with `HEAD /api/voice/config`: when that landed first, the GET went through
    // unheld, `configRequested` never resolved, and the test sat until its 120 s timeout.
    let held = false;
    await page.route("**/api/voice/config", async (route) => {
      if (held || route.request().method() !== "GET") return route.continue();
      held = true;
      configRequested.resolve();
      await releaseConfig.promise;
      await route.continue();
    });

    const style = page.getByLabel("Transcript style");
    const limit = page.getByLabel("Maximum transcript words");
    const corner = page.getByLabel("Corner card placement");
    const confirmation = page.getByRole("group", { name: "Confirmation card" });
    const indicators = page.getByRole("group", { name: "In the window" });

    try {
      await openVoiceTab(page, "On screen", daemon.baseURL);
      await configRequested.promise;

      // Before GET /api/voice/config resolves, the disabled loading controls already show the new defaults.
      await expect(style).toBeDisabled();
      await expect(style).toHaveValue("capsule");
      await expect(limit).toBeDisabled();
      await expect(limit).toHaveValue("50");
      await expect(corner).toHaveCount(0);

      releaseConfig.resolve();
      await expect(style).toBeEnabled();
      await expect(limit).toBeEnabled();
    } finally {
      releaseConfig.resolve();
    }

    await expect(style).toHaveValue("capsule");
    await expect(corner).toHaveCount(0);
    await expect(limit).toHaveValue("50");
    await expect(confirmation.getByRole("radio", { name: /Corner toast/ })).toBeChecked();
    await expect(confirmation.getByRole("radio", { name: /Floating pill/ })).not.toBeChecked();
    await expect(confirmation.getByRole("radio", { name: /Tray popover/ })).not.toBeChecked();
    await expect(indicators.getByRole("checkbox", { name: "Status line" })).toBeChecked();
    await expect(indicators.getByRole("checkbox", { name: "Edge light" })).toBeChecked();
    await expect(indicators.getByRole("checkbox", { name: "Top-bar segment" })).not.toBeChecked();
    await expect(indicators.getByRole("checkbox", { name: "Floating button" })).not.toBeChecked();
    await expect(indicators.getByRole("checkbox", { name: "Composer microphone" })).not.toBeChecked();

    await expect(page.locator("button.vi-status-line")).toBeVisible();
    await expect(page.locator("button.vi-edge")).toBeVisible();
    await expect(page.locator("button.vi-topbar")).toHaveCount(0);
    await expect(page.locator("button.vi-floating")).toHaveCount(0);
    await capture(page, "fresh-settings-on-screen");
    if (EVIDENCE) {
      await indicators.scrollIntoViewIfNeeded();
      await page.mouse.move(1, 1);
      await indicators.screenshot({ path: `${EVIDENCE}fresh-settings-indicators.png`, animations: "disabled" });
    }

    // Verify live voice displays reflect Floating capsule, 50-word tail, Corner toast, status line, and edge light.
    expect((await page.request.post(daemon.baseURL + "/api/residents/profiles", {
      data: {
        settings: {
          loop: { enabled: true },
          identity: { name: "Steve", description: "Builds and releases" },
          persona: { personaId: "builtin:code-risk-reviewer" },
        },
      },
    })).ok()).toBe(true);
    expect((await page.request.put(daemon.baseURL + "/api/voice/config", {
      data: { cancelWindow: { enabled: true, seconds: 30 } },
    })).ok()).toBe(true);

    const listener = await beListener(daemon);
    try {
      await expect(page.locator("button.vi-status-line")).toHaveAccessibleName("Voice: listening. Mute");
      await expect(page.locator("button.vi-edge")).toHaveAccessibleName("Voice: listening. Mute");

      await page.goto(daemon.baseURL + "/#/fleet");
      const words = Array.from({ length: 60 }, (_, i) => `word${i + 1}`);
      expect(await transcriptSample(daemon, { phase: "words", onset: 1, text: words.join(" ") })).toBe(true);

      const overlay = page.getByRole("complementary", { name: "Live voice transcript" });
      await expect(overlay).toBeVisible();
      await expect(overlay).toHaveClass(/vt-capsule/);
      await expect(overlay.locator("span")).toHaveText(words.slice(-50).join(" "));
      const viewport = page.viewportSize()!;
      await expect.poll(async () => {
        const box = await overlay.boundingBox();
        return box && Math.round(box.x + box.width / 2);
      }).toBe(Math.round(viewport.width / 2));

      expect((await say(daemon, "Steve, check the build")).ok).toBe(true);
      const toast = page.locator(".voice-card-stack").getByRole("status").filter({ hasText: "To Steve" });
      await expect(toast).toBeVisible();
      await expect(toast).toContainText("check the build");
      await capture(page, "fresh-live-displays");
      await toast.getByRole("button", { name: "Cancel", exact: true }).click();
    } finally {
      listener.stop();
    }
  });
});

test("pre-160 existing settings migrate once while preserving unrelated preferences, stay idempotent, and keep later user edits", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);

  // Seed a pre-160 database with different on-screen settings and unrelated preferences.
  await daemon.shutdown();
  withDaemonDb(daemon, db => {
    db.exec("PRAGMA user_version = 159;");
    db.prepare("INSERT INTO app_config (key, value) VALUES ('voice', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify({
        listeningMode: "push-to-talk",
        transcriptStyle: "card",
        transcriptCorner: "bottom-left",
        transcriptWords: 15,
        endOfSpeechMs: 5000,
        separatorWord: "mango",
      }));
    db.prepare("INSERT INTO app_config (key, value) VALUES ('ui', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify({
        layout: "console",
        richText: false,
        namePromptSeen: true,
        guidedTour: false,
        showToursOnStartup: false,
        announcedTours: [...ANNOUNCED_TOURS],
        voice: { confirmation: "popover", indicators: ["topbar"] },
      }));
  });
  await daemon.restart();
  await page.reload();

  // Verify the one-time migration updated all five on-screen settings and preserved unrelated preferences.
  await openVoiceTab(page, "On screen", daemon.baseURL);
  const style = page.getByLabel("Transcript style");
  const limit = page.getByLabel("Maximum transcript words");
  const confirmation = page.getByRole("group", { name: "Confirmation card" });
  const indicators = page.getByRole("group", { name: "In the window" });

  await expect(style).toHaveValue("capsule");
  await expect(limit).toHaveValue("50");
  await expect(confirmation.getByRole("radio", { name: /Corner toast/ })).toBeChecked();
  await expect(indicators.getByRole("checkbox", { name: "Status line" })).toBeChecked();
  await expect(indicators.getByRole("checkbox", { name: "Edge light" })).toBeChecked();
  await expect(indicators.getByRole("checkbox", { name: "Top-bar segment" })).toBeChecked();
  await expect(page.locator("button.vi-status-line")).toBeVisible();
  await expect(page.locator("button.vi-edge")).toBeVisible();
  await expect(page.locator("button.vi-topbar")).toBeVisible();
  await capture(page, "migrated-existing-settings");

  await openVoiceTab(page, "Listening");
  await expect(page.getByRole("combobox", { name: "Listening mode" })).toHaveValue("push-to-talk");
  await expect(page.getByRole("combobox", { name: "End-of-speech delay" })).toHaveValue("5000");

  const uiAfterUpgrade = await (await page.request.get(daemon.baseURL + "/api/ui/config")).json();
  expect(uiAfterUpgrade.config.layout).toBe("console");
  expect(uiAfterUpgrade.config.richText).toBe(false);
  expect(uiAfterUpgrade.config.voice.confirmation).toBe("toast");
  expect(uiAfterUpgrade.config.voice.indicators).toEqual(["topbar", "status-line", "edge"]);

  // Subsequent user changes away from the migrated defaults must stick across restarts.
  await openVoiceTab(page, "On screen");
  await style.selectOption("card");
  await expect(page.getByLabel("Corner card placement")).toHaveValue("bottom-left");
  await limit.fill("25");
  await limit.press("Enter");
  await confirmation.getByRole("radio", { name: /Floating pill/ }).check();
  await expect(confirmation.getByRole("radio", { name: /Floating pill/ })).toBeEnabled();
  await indicators.getByRole("checkbox", { name: "Edge light" }).uncheck();
  await expect(indicators.getByRole("checkbox", { name: "Edge light" })).toBeEnabled();
  await indicators.getByRole("checkbox", { name: "Status line" }).uncheck();
  await expect(indicators.getByRole("checkbox", { name: "Status line" })).toBeEnabled();

  await expect.poll(async () => {
    const voiceRes = await (await page.request.get(daemon.baseURL + "/api/voice/config")).json();
    const uiRes = await (await page.request.get(daemon.baseURL + "/api/ui/config")).json();
    return {
      style: voiceRes.config.transcriptStyle,
      words: voiceRes.config.transcriptWords,
      confirmation: uiRes.config.voice.confirmation,
      indicators: uiRes.config.voice.indicators,
    };
  }).toEqual({
    style: "card",
    words: 25,
    confirmation: "pill",
    indicators: ["topbar"],
  });

  // Restart daemon again and verify user edits were NOT reset.
  await daemon.shutdown();
  await daemon.restart();
  await page.reload();
  await openVoiceTab(page, "On screen");

  await expect(style).toHaveValue("card");
  await expect(page.getByLabel("Corner card placement")).toHaveValue("bottom-left");
  await expect(limit).toHaveValue("25");
  await expect(confirmation.getByRole("radio", { name: /Floating pill/ })).toBeChecked();
  await expect(indicators.getByRole("checkbox", { name: "Status line" })).not.toBeChecked();
  await expect(indicators.getByRole("checkbox", { name: "Edge light" })).not.toBeChecked();
  await expect(indicators.getByRole("checkbox", { name: "Top-bar segment" })).toBeChecked();
  await expect(page.locator("button.vi-status-line")).toHaveCount(0);
  await expect(page.locator("button.vi-edge")).toHaveCount(0);
  await expect(page.locator("button.vi-topbar")).toBeVisible();
  await capture(page, "post-migration-user-overrides");
});
