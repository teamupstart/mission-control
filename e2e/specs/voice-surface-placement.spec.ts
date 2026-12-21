import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { SpokenName } from "../../src/shared/voice-names.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";
import { runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { beListener, beSpeaker, enableVoice, say, transcriptSample, voiceToken } from "../fixtures/voice.ts";
import { setFlag as setSpeakerFlag, test as speakerTest } from "../fixtures/voice-replies.ts";
import { downloadSpeakerVoices, openVoiceTab } from "../fixtures/voice-settings.ts";

async function capturePlacementEvidence(target: Page | Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-surface-placement");
  mkdirSync(dir, { recursive: true });
  await target.screenshot({ path: join(dir, `${name}.png`) });
}

async function enablePlacementPreviewViaUi(page: Page, baseURL: string): Promise<void> {
  await page.goto(baseURL + "/#/settings/feature-flags");
  const toggle = page.getByRole("button", { name: /^Independent voice surface placement:/ });
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute("aria-pressed")) !== "true") {
    await Promise.all([
      page.waitForResponse((res) => res.request().method() === "PUT" && new URL(res.url()).pathname === "/api/feature-flags" && res.ok()),
      toggle.click(),
    ]);
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
  }
}

async function setPlacementsApi(
  page: Page,
  daemon: DaemonHandle,
  placements: Partial<Record<"countdown" | "notices" | "picker", string>>,
): Promise<void> {
  const response = await page.request.put(daemon.baseURL + "/api/voice/placements", {
    data: { placements },
  });
  expect(response.ok(), await response.text()).toBe(true);
}

async function setIndicatorsApi(
  page: Page,
  daemon: DaemonHandle,
  indicators: readonly string[],
): Promise<void> {
  for (const id of ["status-line", "topbar", "floating", "edge", "composer"] as const) {
    const response = await page.request.put(daemon.baseURL + "/api/voice/indicators", {
      data: { id, enabled: indicators.includes(id) },
    });
    expect(response.ok(), await response.text()).toBe(true);
  }
}

async function createStoppedResident(page: Page, daemon: DaemonHandle, name: string): Promise<string> {
  const created = await page.request.post(daemon.baseURL + "/api/residents/profiles", {
    data: {
      settings: {
        loop: { enabled: true },
        workspace: { defaultRepoRoot: daemon.repo },
        identity: { name, description: `${name} resident` },
        persona: { personaId: "builtin:code-risk-reviewer" },
      },
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const body = (await created.json()) as { id?: string; profile?: { id: string } };
  const profileId = body.profile?.id ?? body.id!;
  await expect.poll(async () => {
    const roster: SpokenName[] = (await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json()).state.roster;
    return roster.find((row) => row.name === name)?.state;
  }).toBe("not-running");
  return profileId;
}

async function emitNotRunningCard(
  page: Page,
  daemon: DaemonHandle,
  residentName: string,
  message = "run diagnostics",
  speak: (text: string) => Promise<unknown> = (text) => say(daemon, text),
): Promise<void> {
  await speak(`${residentName}, ${message}`);
  const pending = page.locator(".voice-card.vc-pending").filter({ hasText: message }).first();
  await expect(pending).toBeVisible();
  await pending.getByRole("button", { name: "Send now" }).click();
  await expect(page.locator(".voice-card.vc-not-running").filter({ hasText: `${residentName} isn't running` }).first()).toBeVisible();
}

function boxesOverlap2D(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
  tolerance = 1,
): boolean {
  return (
    a.x < b.x + b.width - tolerance
    && b.x < a.x + a.width - tolerance
    && a.y < b.y + b.height - tolerance
    && b.y < a.y + a.height - tolerance
  );
}

async function prepareSpeakerVoices(page: Page, daemon: DaemonHandle) {
  await setSpeakerFlag(daemon, "voice-spoken-replies", true);
  await setSpeakerFlag(daemon, "voice-speaker-overlay", true);
  await setSpeakerFlag(daemon, "voice-inbox-replies", false);
  await page.goto(daemon.baseURL + "/#/settings/voice");
  await downloadSpeakerVoices(page);
  await page.goto(daemon.baseURL + "/#/fleet");
}

async function triggerSpeakerReport(
  page: Page,
  daemon: DaemonHandle,
  session: { id: string; cwd: string | null },
) {
  const report = await page.request.post(daemon.baseURL + "/mcp/reports", {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: {
      sessionId: session.id,
      cwd: session.cwd,
      env: {},
      title: "Build report ready",
      body: "All checks passed on the branch.",
    },
  });
  expect(report.ok(), await report.text()).toBe(true);
  const overlay = page.locator("aside.speaker-overlay");
  await expect(overlay).toBeVisible({ timeout: 15_000 });
  return overlay;
}

test("default daemon keeps voice-surface-placement off with legacy 3-radio picker until enabled in Settings > Feature flags", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);

  // Default off: legacy 3-radio picker
  await openVoiceTab(page, "On screen", daemon.baseURL);
  const legacyGroup = page.getByRole("group", { name: "Confirmation card" });
  await expect(legacyGroup).toBeVisible();
  await expect(legacyGroup.getByRole("radio")).toHaveCount(3);
  await expect(page.getByRole("heading", { name: "Voice surfaces placement" })).toHaveCount(0);

  // Flag-off mute failure stays on legacy inline .vi-window-feedback (not partitioned voice-card-stack)
  // and retires automatically once the voice mode achieves the requested muted state.
  await page.goto(daemon.baseURL + "/#/fleet");
  const listener = await beListener(daemon);
  try {
    let failNextMute = true;
    await page.route("**/api/voice/mute", async (route) => {
      if (route.request().method() === "POST" && failNextMute) {
        failNextMute = false;
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: "Legacy inline mute failure" }),
        });
        return;
      }
      await route.continue();
    });
    const statusMuteBtn = page.locator("button.vi-status-line");
    await expect(statusMuteBtn).toBeVisible();
    await statusMuteBtn.click();
    const inlineAlert = page.locator(".vi-window-feedback [role='alert']");
    await expect(inlineAlert).toContainText("Legacy inline mute failure");
    await expect(page.locator(".voice-card-stack[data-zone]")).toHaveCount(0);

    // Succeeding a mute change retires the inline failure alert automatically
    const muteRes = await page.request.post(daemon.baseURL + "/api/voice/mute", { data: { muted: true } });
    expect(muteRes.ok(), await muteRes.text()).toBe(true);
    await expect(inlineAlert).toHaveCount(0);
    await page.unroute("**/api/voice/mute");

    // Flag-off legacy countdown away notification must not tear down and re-post on unrelated App re-renders
    const uiCfg = (await (await page.request.get(daemon.baseURL + "/api/ui/config")).json()).config;
    expect((await page.request.put(daemon.baseURL + "/api/ui/config", { data: {
      alerts: { ...uiCfg.alerts, notifications: true, sound: false },
    } })).ok()).toBe(true);
    const windowRes = await page.request.put(daemon.baseURL + "/api/voice/config", { data: { muted: false, cancelWindow: { enabled: true, seconds: 30 } } });
    expect(windowRes.ok(), await windowRes.text()).toBe(true);
    await runningAgent(page, daemon, "Steve");
    await page.evaluate(() => {
      const log = { created: 0, closed: 0, open: 0 };
      (window as unknown as { __awayCountdownLog: typeof log }).__awayCountdownLog = log;
      Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false });
      class FakeBrowserNotification {
        static permission = "granted";
        onclick: (() => void) | null = null;
        private readonly isVoice: boolean;
        constructor(_title: string, options?: NotificationOptions) {
          this.isVoice = (options?.tag ?? "").startsWith("voice-");
          if (this.isVoice) {
            log.created++;
            log.open++;
          }
        }
        close() {
          if (this.isVoice) {
            log.closed++;
            log.open = Math.max(0, log.open - 1);
          }
        }
      }
      Object.defineProperty(window, "Notification", { configurable: true, value: FakeBrowserNotification });
    });
    await say(daemon, "Steve, check the countdown notice");
    const pendingCard = page.locator(".voice-card-stack .voice-card.vc-pending");
    await expect(pendingCard).toBeVisible();
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __awayCountdownLog: { created: number; closed: number; open: number } }).__awayCountdownLog.open),
    ).toBe(1);
    const beforeRerender = await page.evaluate(
      () => ({ ...(window as unknown as { __awayCountdownLog: { created: number; closed: number; open: number } }).__awayCountdownLog }),
    );
    // Trigger unrelated SSE updates (re-rendering App and Card) while the countdown stays live
    const transcript = page.locator('aside[aria-label="Live voice transcript"]');
    await transcriptSample(daemon, { phase: "words", onset: 1, text: "unrelated speech while away" });
    await expect(transcript).toContainText("unrelated speech while away");
    await transcriptSample(daemon, { phase: "words", onset: 2, text: "more unrelated speech while away" });
    await expect(transcript).toContainText("more unrelated speech while away");
    const afterRerender = await page.evaluate(
      () => ({ ...(window as unknown as { __awayCountdownLog: { created: number; closed: number; open: number } }).__awayCountdownLog }),
    );
    expect(afterRerender.created).toBe(beforeRerender.created);
    expect(afterRerender.closed).toBe(beforeRerender.closed);
    expect(afterRerender.open).toBe(1);
    await pendingCard.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect.poll(() =>
      page.evaluate(() => (window as unknown as { __awayCountdownLog: { open: number } }).__awayCountdownLog.open),
    ).toBe(0);
  } finally {
    listener.stop();
  }

  // Released opt-in preview is visible in Settings > Feature flags (starts Off) and enables normally
  await page.goto(daemon.baseURL + "/#/settings/feature-flags");
  const toggle = page.getByRole("button", { name: /^Independent voice surface placement:/ });
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");

  await openVoiceTab(page, "On screen", daemon.baseURL);
  await expect(page.getByRole("region", { name: "Voice surfaces placement" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Confirmation card" })).toHaveCount(0);
});

test.describe("Option B Settings Screen-Zone Map UI (released preview)", () => {
  test("browser mode adapts labels, shows effective Tray fallback on map, persists edits, and resets to Top center", async ({ dashboard: page, daemon }) => {
    await page.setViewportSize({ width: 1280, height: 1080 });
    await enableVoice(daemon);
    await enablePlacementPreviewViaUi(page, daemon.baseURL);

    await openVoiceTab(page, "On screen", daemon.baseURL);
    const section = page.getByRole("region", { name: "Voice surfaces placement" });
    await expect(section).toBeVisible();
    await expect(page.getByRole("group", { name: "Confirmation card" })).toHaveCount(0);

    const countdownRow = section.getByRole("group", { name: "Send countdown & receipts" });
    const noticesRow = section.getByRole("group", { name: "Errors & small notices" });
    const pickerRow = section.getByRole("group", { name: "Recipient picker & larger cards" });
    const countdown = section.getByRole("combobox", { name: "Send countdown & receipts" });
    const notices = section.getByRole("combobox", { name: "Errors & small notices" });
    const picker = section.getByRole("combobox", { name: "Recipient picker & larger cards" });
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
    await Promise.all([
      page.waitForResponse((res) => res.url().endsWith("/api/voice/placements") && res.request().method() === "PUT" && res.ok()),
      resetButton.click(),
    ]);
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

    await expect(countdownRow).toContainText("In window (browser)");
    await expect(noticesRow).toContainText("Top right (browser fallback)");
    await expect(pickerRow).toContainText("In window");

    await expect(map).toContainText("Tray popover · browser -> Top right");
    await expect(map).toContainText("Speaker overlay");
    await expect(map).toContainText("Errors & notices");
    await expect(map).toContainText("From Tray popover");
    await expect(map).toContainText("Live transcript (lifts)");
    await expect(map).toContainText("Recipient picker");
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

    await Promise.all([
      page.waitForResponse((res) => res.url().endsWith("/api/voice/placements") && res.request().method() === "PUT" && res.ok()),
      resetButton.click(),
    ]);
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
    await enablePlacementPreviewViaUi(page, daemon.baseURL);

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

      const countdownRow = section.getByRole("group", { name: "Send countdown & receipts" });
      const pickerRow = section.getByRole("group", { name: "Recipient picker & larger cards" });
      const countdown = section.getByRole("combobox", { name: "Send countdown & receipts" });
      const notices = section.getByRole("combobox", { name: "Errors & small notices" });
      const picker = section.getByRole("combobox", { name: "Recipient picker & larger cards" });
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
      await expect(map).toContainText("Speaker overlay");
      await expect(map).toContainText("Floating mic button");
      await expect(map).toContainText("Status line");
      await expect(countdownRow).toContainText("Floats");
      await expect(pickerRow).toContainText("In window");

      await capturePlacementEvidence(section, "desktop-split-dark");

      const lightSkin = await page.request.put(daemon.baseURL + "/api/ui/config", {
        data: { skin: "daylight" },
      });
      expect(lightSkin.ok()).toBe(true);
      await page.reload();
      await openVoiceTab(page, "On screen");
      await expect(page.locator("html")).toHaveAttribute("data-skin", "daylight");
      await expect(countdownRow).toContainText("Floats");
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
    await enablePlacementPreviewViaUi(page, daemon.baseURL);

    await openVoiceTab(page, "On screen", daemon.baseURL);
    const section = page.getByRole("region", { name: "Voice surfaces placement" });
    const picker = section.getByRole("combobox", { name: "Recipient picker & larger cards" });
    const resetButton = section.getByRole("button", { name: "Reset all to Top center" });
    const map = section.getByRole("img");

    await Promise.all([
      page.waitForResponse((res) => res.url().endsWith("/api/voice/placements") && res.request().method() === "PUT" && res.ok()),
      resetButton.click(),
    ]);
    await expect(picker).toHaveValue("top-center");
    await expect(resetButton).toBeDisabled();
    // The reset shows Top center while its save is still in flight. Until it lands, the next
    // change is ignored and its response is the one `failedRequest` below would see.
    await expect(resetButton).not.toHaveAttribute("aria-busy");

    let remainingFailures = 2;
    await page.route("**/api/voice/placements", async (route) => {
      if (route.request().method() === "PUT" && remainingFailures > 0) {
        remainingFailures -= 1;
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
    await expect(map).toHaveAttribute(
      "aria-label",
      "Preview map (browser): Send countdown, Errors and Recipient picker at Top center inside window.",
    );

    await capturePlacementEvidence(section, "failed-save-alert");

    await expect(picker).toBeFocused();
    await page.keyboard.press("Tab");
    const retryButton = alert.getByRole("button", { name: "Retry" });
    await expect(retryButton).toBeFocused();

    const failedRetry = page.waitForResponse(
      (response) => response.url().endsWith("/api/voice/placements") && response.request().method() === "PUT",
    );
    await page.keyboard.press("Enter");
    expect((await failedRetry).status()).toBe(500);
    await expect(alert).toBeVisible();
    await expect(retryButton).toBeFocused();

    const succeededRetry = page.waitForResponse(
      (response) => response.url().endsWith("/api/voice/placements") && response.request().method() === "PUT",
    );
    await page.keyboard.press("Enter");
    expect((await succeededRetry).ok()).toBe(true);

    await expect(alert).toHaveCount(0);
    await expect(picker).toHaveValue("bottom-right");
    await expect(map).toHaveAttribute(
      "aria-label",
      "Preview map (browser): Send countdown and Errors at Top center inside window; Recipient picker at Bottom right inside window.",
    );

    remainingFailures = 1;
    const failedReset = page.waitForResponse(
      (response) => response.url().endsWith("/api/voice/placements") && response.request().method() === "PUT",
    );
    await expect(resetButton).toBeEnabled();
    await resetButton.click();
    expect((await failedReset).status()).toBe(500);

    await expect(alert).toBeVisible();
    await expect(alert).toContainText("Couldn't reset voice surfaces to Top center.");
    const mapHandle = await map.elementHandle();
    expect(mapHandle).not.toBeNull();
    const alertBeforeMap = await alert.evaluate(
      (alertEl, mapEl) => Boolean(mapEl && (alertEl.compareDocumentPosition(mapEl) & Node.DOCUMENT_POSITION_FOLLOWING)),
      mapHandle,
    );
    expect(alertBeforeMap).toBe(true);
    await expect(picker).toHaveValue("bottom-right");
    await expect(resetButton).toBeEnabled();
    await expect(map).toHaveAttribute(
      "aria-label",
      "Preview map (browser): Send countdown and Errors at Top center inside window; Recipient picker at Bottom right inside window.",
    );

    await alert.getByRole("button", { name: "Dismiss" }).click();
    await expect(alert).toHaveCount(0);
    await expect(picker).toHaveValue("bottom-right");

    await page.reload();
    await openVoiceTab(page, "On screen");
    await expect(picker).toHaveValue("bottom-right");
    await expect(map).toHaveAttribute(
      "aria-label",
      "Preview map (browser): Send countdown and Errors at Top center inside window; Recipient picker at Bottom right inside window.",
    );
  });
});

test.describe("Phase 3 runtime positioning, collisions, and host-move preservation", () => {
  test("Scenario A: split placement, compact vs expanded Top-center errors, Live transcript lift, dismiss/drag, and standalone mute-failure activation", async ({ dashboard: page, daemon }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await setupCards(page, daemon, 30);
    await enablePlacementPreviewViaUi(page, daemon.baseURL);

    expect((await page.request.put(daemon.baseURL + "/api/voice/config", {
      data: { transcriptStyle: "card", transcriptCorner: "bottom-right" },
    })).ok()).toBe(true);

    await runningAgent(page, daemon, "Steve");
    await runningAgent(page, daemon, "Sam");
    await createStoppedResident(page, daemon, "Homer");

    // Configure via Settings > Voice > On screen
    await openVoiceTab(page, "On screen", daemon.baseURL);
    const section = page.getByRole("region", { name: "Voice surfaces placement" });
    await section.getByRole("combobox", { name: "Send countdown & receipts" }).selectOption("top-center");
    await section.getByRole("combobox", { name: "Errors & small notices" }).selectOption("top-center");
    await section.getByRole("combobox", { name: "Recipient picker & larger cards" }).selectOption("bottom-right");

    await page.goto(daemon.baseURL + "/#/fleet");
    const listener = await beListener(daemon);
    try {
      // 1. Short compact notice (nothing-to-resend, emitted before any undelivered message) in Top center
      await say(daemon, "Send that to Steve");
      // 2. Expanded not-running card with Relaunch in Top center
      await emitNotRunningCard(page, daemon, "Homer", "run release checks");
      // 3. Settled sent receipt in Top center
      await say(daemon, "Sam, run lint");
      const samPending = page.locator('.voice-card-stack[data-zone="top-center"] .voice-card.vc-pending').filter({ hasText: "run lint" });
      await expect(samPending).toBeVisible();
      await samPending.getByRole("button", { name: "Send now" }).click();
      // 4. Active pending countdown in Top center
      await say(daemon, "Steve, check the build");
      // 5. Recipient picker in Bottom right
      await say(daemon, "Steve, check the build, and Sam, review the PR");
      await transcriptSample(daemon, { phase: "words", onset: 1, text: "Steve check the build and keep monitoring" });

      const topCenter = page.locator('.voice-card-stack[data-zone="top-center"]');
      const bottomRight = page.locator('.voice-card-stack[data-zone="bottom-right"]');
      const transcript = page.locator('aside[aria-label="Live voice transcript"]');
      await expect(topCenter.locator(".voice-card.vc-pending")).toBeVisible();
      await expect(topCenter.locator(".voice-card.vc-sent")).toBeVisible();
      await expect(topCenter.locator(".voice-card.vc-notice-pill[data-pill]")).toBeVisible();
      await expect(topCenter.locator(".voice-card.vc-not-running:not([data-pill])")).toBeVisible();
      await expect(bottomRight.locator(".voice-card.vc-unsure")).toBeVisible();
      await expect(transcript).toBeVisible();

      const topbarBox = (await page.locator("header.topbar").boundingBox())!;
      const topCenterBox = (await topCenter.boundingBox())!;
      const bottomRightBox = (await bottomRight.boundingBox())!;
      const transcriptBox = (await transcript.boundingBox())!;

      expect(topCenterBox.y).toBeGreaterThanOrEqual(topbarBox.y + topbarBox.height - 1);
      expect(bottomRightBox.x + bottomRightBox.width).toBeGreaterThan(640);
      expect(bottomRightBox.y).toBeGreaterThan(400);
      expect(transcriptBox.y + transcriptBox.height).toBeLessThanOrEqual(bottomRightBox.y + 1);
      expect(boxesOverlap2D(transcriptBox, bottomRightBox)).toBe(false);

      await capturePlacementEvidence(page, "scenario-a-split-placement");

      // Narrow/short 720x560 clamps widths cleanly inside viewport
      await page.setViewportSize({ width: 720, height: 560 });
      await expect.poll(async () => {
        const tc = (await topCenter.boundingBox())!;
        const br = (await bottomRight.boundingBox())!;
        return tc.x >= 0 && tc.x + tc.width <= 720 && br.x >= 0 && br.x + br.width <= 720;
      }).toBe(true);

      // Drag selection on a status notice preserves it; click dismisses it
      await page.setViewportSize({ width: 1280, height: 800 });
      const compactNotice = topCenter.locator(".voice-card.vc-notice-pill").first();
      const noticeBox = (await compactNotice.boundingBox())!;
      await page.mouse.move(noticeBox.x + 12, noticeBox.y + noticeBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(noticeBox.x + 60, noticeBox.y + noticeBox.height / 2);
      await page.mouse.up();
      await expect(compactNotice).toBeVisible();
      await compactNotice.click();
      await expect(topCenter.locator(".voice-card.vc-notice-pill")).toHaveCount(0);

      // Keyboard Tab reaches Relaunch and Dismiss on expanded stopped-resident card
      const relaunchCard = topCenter.locator(".voice-card.vc-not-running").first();
      const relaunchBtn = relaunchCard.getByRole("button", { name: /^Relaunch / });
      const dismissBtn = relaunchCard.locator("button.vc-dismiss");
      await topCenter.locator(".voice-card.vc-pending button").last().focus();
      let reachedRelaunch = false;
      for (let step = 0; step < 6; step++) {
        await page.keyboard.press("Tab");
        if (await relaunchBtn.evaluate((el) => document.activeElement === el)) {
          reachedRelaunch = true;
          break;
        }
      }
      expect(reachedRelaunch, "Tab must reach Relaunch button on expanded card").toBe(true);
      let reachedDismiss = false;
      for (let step = 0; step < 6; step++) {
        await page.keyboard.press("Tab");
        if (await dismissBtn.evaluate((el) => document.activeElement === el)) {
          reachedDismiss = true;
          break;
        }
      }
      expect(reachedDismiss, "Tab must reach Dismiss button on expanded card").toBe(true);
      await page.keyboard.press("Enter");
      await expect(relaunchCard).toHaveCount(0);

      // Clear remaining cards so voiceCards.length === 0 for standalone mute-failure test
      await topCenter.locator(".voice-card.vc-pending").getByRole("button", { name: "Cancel", exact: true }).click();
      for (let step = 0; step < 12 && (await page.locator(".voice-card").count()) > 0; step++) {
        const beforeCount = await page.locator(".voice-card").count();
        const card = page.locator(".voice-card").first();
        const cardId = await card.getAttribute("data-card-id");
        const cancelBtn = card.getByRole("button", { name: "Cancel", exact: true });
        try {
          if (await cancelBtn.count()) await cancelBtn.click({ timeout: 2_000 });
          else await card.click({ timeout: 2_000 });
        } catch (error) {
          // Only ignore when that exact card already auto-expired and detached mid-click.
          const stillMounted = cardId
            ? (await page.locator(`.voice-card[data-card-id="${cardId}"]`).count()) > 0
            : (await page.locator(".voice-card").count()) >= beforeCount;
          if (stillMounted) throw error;
        }
      }
      await expect(page.locator(".voice-card")).toHaveCount(0);

      // Standalone mute-failure activation at notices = top-left (zero voiceCards)
      await setPlacementsApi(page, daemon, { notices: "top-left" });
      await page.route("**/api/voice/mute", async (route) => {
        if (route.request().method() === "POST") {
          await route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({ error: "Simulated mute toggle error" }),
          });
          return;
        }
        await route.continue();
      });

      const statusMuteBtn = page.locator("button.vi-status-line");
      await expect(statusMuteBtn).toBeVisible();
      await statusMuteBtn.click();

      const topLeftStack = page.locator('.voice-card-stack[data-zone="top-left"]');
      await expect(topLeftStack).toBeVisible();
      const muteAlert = topLeftStack.getByRole("alert");
      await expect(muteAlert).toContainText("Simulated mute toggle error");
      const dismissMute = topLeftStack.getByRole("button", { name: "Dismiss voice error" });
      await dismissMute.focus();
      await expect(dismissMute).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(topLeftStack).toHaveCount(0);

      // Standalone mute-failure activation at notices = top-center renders compact pill and closes on click
      await setPlacementsApi(page, daemon, { notices: "top-center" });
      await statusMuteBtn.click();
      const topCenterMute = page.locator('.voice-card-stack[data-zone="top-center"] .voice-card.vc-mute-failure[data-pill]');
      await expect(topCenterMute).toBeVisible();
      await expect(topCenterMute.getByRole("alert")).toContainText("Simulated mute toggle error");
      await topCenterMute.getByRole("alert").click();
      await expect(page.locator('.voice-card-stack[data-zone="top-center"]')).toHaveCount(0);
    } finally {
      listener.stop();
    }
  });

  speakerTest.describe("Scenario B & C5/C6 with Speaker overlay", () => {
    speakerTest("Scenario B: browser Tray-popover fallback renders at top-right below Speaker overlay with zero overlap", async ({ dashboard: page, daemon }) => {
      speakerTest.setTimeout(150_000);
      await page.setViewportSize({ width: 1280, height: 800 });
      await setupCards(page, daemon, 30);
      await enablePlacementPreviewViaUi(page, daemon.baseURL);

      const steve = await runningAgent(page, daemon, "Steve");
      await createStoppedResident(page, daemon, "Homer");

      await openVoiceTab(page, "On screen", daemon.baseURL);
      await page.getByRole("region", { name: "Voice surfaces placement" })
        .getByRole("combobox", { name: "Errors & small notices" })
        .selectOption("tray-popover");

      await prepareSpeakerVoices(page, daemon);
      const speaker = await beSpeaker(daemon, { holdPlayback: true });
      try {
        await emitNotRunningCard(page, daemon, "Homer", "check staging", (text) => speaker.say(text));
        const topRight = page.locator('.voice-card-stack[data-zone="top-right"]');
        await expect(topRight).toBeVisible();
        await topRight.hover();
        const overlay = await triggerSpeakerReport(page, daemon, steve);

        await expect.poll(async () => {
          const overlayBox = (await overlay.boundingBox())!;
          const stackBox = (await topRight.boundingBox())!;
          return stackBox.y - (overlayBox.y + overlayBox.height);
        }).toBeGreaterThanOrEqual(7);

        const overlayBox = (await overlay.boundingBox())!;
        const stackBox = (await topRight.boundingBox())!;
        expect(boxesOverlap2D(overlayBox, stackBox)).toBe(false);
        await capturePlacementEvidence(page, "scenario-b-tray-fallback-speaker-overlay");
      } finally {
        await speaker.end().catch(() => {});
        await speaker.exit();
      }
    });

    speakerTest("Scenario C5 & C6: fixed-overlay clearance, top-only mic clearance, 370x600 bottom-right mic-compact hover/focus, and single-column compact lane", async ({ dashboard: page, daemon }) => {
      speakerTest.setTimeout(180_000);
      await setupCards(page, daemon, 30);
      await enablePlacementPreviewViaUi(page, daemon.baseURL);
      await setIndicatorsApi(page, daemon, ["status-line", "floating"]);

      const steve = await runningAgent(page, daemon, "Steve");
      await runningAgent(page, daemon, "Sam");
      await createStoppedResident(page, daemon, "Homer");

      await prepareSpeakerVoices(page, daemon);
      const speaker = await beSpeaker(daemon, { holdPlayback: true });
      try {
        // C5 part 1: narrow 480x580 competing stacks clearing .speaker-overlay and .vi-floating
        await page.setViewportSize({ width: 480, height: 580 });
        await setPlacementsApi(page, daemon, { countdown: "top-center", notices: "tray-popover", picker: "bottom-left" });
        await speaker.say("Steve, inspect logs, and Sam, inspect metrics");
        await emitNotRunningCard(page, daemon, "Homer", "verify rollout", (text) => speaker.say(text));

        const topRight = page.locator('.voice-card-stack[data-zone="top-right"]');
        const bottomLeft = page.locator('.voice-card-stack[data-zone="bottom-left"]');
        const floatingMic = page.locator(".app > button.vi-floating");
        await expect(topRight).toBeVisible();
        await expect(bottomLeft).toBeVisible();
        await expect(floatingMic).toBeVisible();
        await topRight.locator("button.vc-dismiss").focus();

        const overlay = await triggerSpeakerReport(page, daemon, steve);

        await expect.poll(async () => {
          const ov = await overlay.boundingBox();
          const tr = await topRight.boundingBox();
          const bl = await bottomLeft.boundingBox();
          const mic = await floatingMic.boundingBox();
          if (!ov || !tr || !bl || !mic) return false;
          return tr.y >= ov.y + ov.height + 7
            && bl.y + bl.height <= mic.y - 7
            && tr.y + tr.height <= bl.y - 7;
        }).toBe(true);

        // C6 with active Speaker overlay: existing C5 cards consolidate into compactLane clearing both overlay and floating mic
        // (430px accounts for the compact 39px topbar moving .speaker-overlay upward).
        await page.setViewportSize({ width: 480, height: 430 });
        const compactLane = page.locator('.voice-card-stack[data-compact-lane="true"]');
        await expect(compactLane).toBeVisible();
        await expect.poll(async () => {
          const ov = await overlay.boundingBox();
          const lane = await compactLane.boundingBox();
          const mic = await floatingMic.boundingBox();
          if (!ov || !lane || !mic) return false;
          return lane.height >= 72
            && !boxesOverlap2D(lane, ov)
            && lane.y + lane.height <= mic.y - 7;
        }).toBe(true);

        // End speaker playback cleanly and verify Speaker overlay closes before emitting fresh C6 cards at 480x340
        await speaker.end();
        await expect(overlay).toHaveCount(0);
        await page.setViewportSize({ width: 480, height: 340 });
        await speaker.say("Steve, run build check");
        await emitNotRunningCard(page, daemon, "Homer", "verify rollout lane", (text) => speaker.say(text));
        await compactLane.locator(".voice-card.vc-not-running button.vc-dismiss").first().focus();

        await expect.poll(async () => {
          const lane = (await compactLane.boundingBox())!;
          const mic = (await floatingMic.boundingBox())!;
          return lane.height >= 72 && lane.y + lane.height <= mic.y - 7;
        }).toBe(true);

        // Priority order inside lane: countdown -> picker -> notices
        const states = await compactLane.locator(".voice-card").evaluateAll((els) =>
          els.map((el) => el.getAttribute("data-card-state")),
        );
        expect(states).toContain("pending");
        expect(states).toContain("unsure");
        expect(states).toContain("not-running");
        expect(states.indexOf("pending")).toBeLessThan(states.indexOf("unsure"));
        expect(states.indexOf("unsure")).toBeLessThan(states.indexOf("not-running"));

        // Hover and keyboard-focus .vi-floating: expands below lane with zero 2D overlap
        await floatingMic.hover();
        let laneBox = (await compactLane.boundingBox())!;
        let micBox = (await floatingMic.boundingBox())!;
        expect(boxesOverlap2D(laneBox, micBox)).toBe(false);
        await floatingMic.focus();
        await expect(floatingMic).toBeFocused();
        laneBox = (await compactLane.boundingBox())!;
        micBox = (await floatingMic.boundingBox())!;
        expect(boxesOverlap2D(laneBox, micBox)).toBe(false);

        await capturePlacementEvidence(page, "scenario-c6-compact-lane-480x280");

        // Resize back to 1280x800 restores 3 independent stacks without losing active cards
        await page.setViewportSize({ width: 1280, height: 800 });
        await expect(compactLane).toHaveCount(0);
        await expect(page.locator('.voice-card-stack[data-zone="top-center"]')).toBeVisible();
        await expect(page.locator('.voice-card-stack[data-zone="top-right"]')).toBeVisible();
        await expect(page.locator('.voice-card-stack[data-zone="bottom-left"]')).toBeVisible();

        // C5 part 2: top-only column (countdown = top-left, N_bottom = 0) clears .vi-floating
        await page.locator('.voice-card-stack[data-zone="bottom-left"]').getByRole("button", { name: "Cancel", exact: true }).click();
        while (await page.locator('.voice-card-stack[data-zone="top-right"] .voice-card').count() > 0) {
          await page.locator('.voice-card-stack[data-zone="top-right"] .voice-card').first().click();
        }
        await expect(page.locator('.voice-card-stack[data-zone="top-right"]')).toHaveCount(0);
        await expect(page.locator('.voice-card-stack[data-zone="bottom-left"]')).toHaveCount(0);
        await setPlacementsApi(page, daemon, { countdown: "top-left", notices: "bottom-right", picker: "bottom-right" });
        await speaker.say("Steve, verify a second long task message for top-only overflow check");
        await page.setViewportSize({ width: 480, height: 340 });
        const topLeft = page.locator('.voice-card-stack[data-zone="top-left"]');
        await expect(topLeft).toBeVisible();
        await expect.poll(async () => {
          const tl = await topLeft.boundingBox();
          const mic = await floatingMic.boundingBox();
          if (!tl || !mic) return false;
          return tl.y + tl.height <= mic.y - 7;
        }).toBe(true);

        // C5 part 3: 370x600 with status-line disabled + lone ~300px bottom-right stack -> data-voice-mic-compact="true"
        await page.setViewportSize({ width: 370, height: 600 });
        const topLeftCancels = topLeft.getByRole("button", { name: "Cancel", exact: true });
        for (let count = await topLeftCancels.count(); count > 0; count = await topLeftCancels.count()) {
          await topLeftCancels.first().click({ timeout: 10_000 });
          await expect(topLeftCancels).toHaveCount(count - 1);
        }
        await expect(topLeft).toHaveCount(0);
        await setIndicatorsApi(page, daemon, ["floating"]);
        await setPlacementsApi(page, daemon, { countdown: "bottom-right", notices: "bottom-right" });
        await speaker.say("Steve, run lint");
        const bottomRight = page.locator('.voice-card-stack[data-zone="bottom-right"]');
        await expect(bottomRight).toBeVisible();
        await expect(page.locator(".app")).toHaveAttribute("data-voice-mic-compact", "true");

        // Hover and focus .vi-floating: stays inside [12, 48] with zero 2D overlap against bottom-right stack
        await floatingMic.hover();
        let brBox = (await bottomRight.boundingBox())!;
        let compactMicBox = (await floatingMic.boundingBox())!;
        expect(compactMicBox.x + compactMicBox.width).toBeLessThanOrEqual(49);
        expect(boxesOverlap2D(brBox, compactMicBox)).toBe(false);

        await floatingMic.focus();
        await expect(floatingMic).toBeFocused();
        brBox = (await bottomRight.boundingBox())!;
        compactMicBox = (await floatingMic.boundingBox())!;
        expect(compactMicBox.x + compactMicBox.width).toBeLessThanOrEqual(49);
        expect(boxesOverlap2D(brBox, compactMicBox)).toBe(false);

        await capturePlacementEvidence(page, "scenario-c5-mic-compact-370x600");
      } finally {
        await speaker.end().catch(() => {});
        await speaker.exit().catch(() => {});
      }
    });
  });

  test("Scenario C1-C4: height-budgeted same-edge, bottom-edge min-top, opposing-edge, and mixed 3-stack reflow", async ({ dashboard: page, daemon }) => {
    test.setTimeout(150_000);
    await setupCards(page, daemon, 30);
    await enablePlacementPreviewViaUi(page, daemon.baseURL);
    await setIndicatorsApi(page, daemon, ["status-line", "floating"]);
    expect((await page.request.put(daemon.baseURL + "/api/voice/config", {
      data: { transcriptStyle: "card", transcriptCorner: "bottom-right" },
    })).ok()).toBe(true);

    await runningAgent(page, daemon, "Steve");
    await runningAgent(page, daemon, "Sam");
    await createStoppedResident(page, daemon, "Homer");

    await page.goto(daemon.baseURL + "/#/fleet");
    const listener = await beListener(daemon);
    try {
      // C1: Overflowing same-edge top stacks (top-center + tray-popover -> top-right) at narrow 480x500
      await page.setViewportSize({ width: 480, height: 500 });
      await setPlacementsApi(page, daemon, { countdown: "top-center", notices: "tray-popover", picker: "bottom-right" });
      await say(daemon, "Steve, run integration suite with verbose output");
      await emitNotRunningCard(page, daemon, "Homer", "deploy canary");
      const tc = page.locator('.voice-card-stack[data-zone="top-center"]');
      const tr = page.locator('.voice-card-stack[data-zone="top-right"]');
      await expect(tc).toBeVisible();
      await expect(tr).toBeVisible();
      await tr.hover();
      await expect.poll(async () => {
        const b1 = (await tc.boundingBox())!;
        const b2 = (await tr.boundingBox())!;
        return b1.height >= 40 && b2.height >= 72 && b2.y >= b1.y + b1.height + 7;
      }).toBe(true);
      await expect(tc.getByRole("button", { name: "Cancel", exact: true })).toBeEnabled();
      await expect(tr.getByRole("button", { name: "Relaunch Homer" })).toBeEnabled();

      // C4: Add opposing bottom-right picker -> mixed 2-top + 1-bottom at 480x500
      await say(daemon, "Steve, inspect logs, and Sam, inspect metrics");
      const br = page.locator('.voice-card-stack[data-zone="bottom-right"]');
      await expect(br).toBeVisible();
      await expect.poll(async () => {
        const b1 = (await tc.boundingBox())!;
        const b2 = (await tr.boundingBox())!;
        const b3 = (await br.boundingBox())!;
        return b2.y >= b1.y + b1.height + 7 && b3.y >= b2.y + b2.height + 7;
      }).toBe(true);
      await capturePlacementEvidence(page, "scenario-c4-three-stack-480x420");

      // C3: Clear notices -> opposing-edge (top-center + bottom-right) at 480x420
      await tr.locator(".voice-card").first().click();
      await expect(tr).toHaveCount(0);
      await expect.poll(async () => {
        const b1 = (await tc.boundingBox())!;
        const b3 = (await br.boundingBox())!;
        return b1.y + b1.height <= b3.y - 7;
      }).toBe(true);

      // C2: Bottom-edge competing stacks with unequal base offsets at 480x800 + Live transcript lift
      await tc.getByRole("button", { name: "Cancel", exact: true }).click();
      await page.setViewportSize({ width: 480, height: 800 });
      await setPlacementsApi(page, daemon, { picker: "bottom-left", notices: "bottom-right" });
      await emitNotRunningCard(page, daemon, "Homer", "check metrics");
      await transcriptSample(daemon, { phase: "words", onset: 1, text: "Steve check bottom stacks" });

      const bl = page.locator('.voice-card-stack[data-zone="bottom-left"]');
      const transcript = page.locator('aside[aria-label="Live voice transcript"]');
      await expect(bl).toBeVisible();
      await expect(br).toBeVisible();
      await expect(transcript).toBeVisible();
      await expect.poll(async () => {
        const bLeft = (await bl.boundingBox())!;
        const bRight = (await br.boundingBox())!;
        const tBox = (await transcript.boundingBox())!;
        const overlapStacks = boxesOverlap2D(bLeft, bRight);
        const minTop = Math.min(bLeft.y, bRight.y);
        return !overlapStacks && tBox.y + tBox.height <= minTop + 1;
      }).toBe(true);
    } finally {
      listener.stop();
    }
  });

  test("Scenario C7 & C8: side-column compact lane at 720x290 and extreme narrow/short 240x160, 160x160, and 130x104 two-pass stability", async ({ dashboard: page, daemon }) => {
    test.setTimeout(150_000);
    await setupCards(page, daemon, 30);
    await enablePlacementPreviewViaUi(page, daemon.baseURL);
    await setIndicatorsApi(page, daemon, ["status-line", "floating"]);

    await runningAgent(page, daemon, "Steve");
    await runningAgent(page, daemon, "Sam");
    await createStoppedResident(page, daemon, "Homer");

    await page.goto(daemon.baseURL + "/#/fleet");
    await setPlacementsApi(page, daemon, { countdown: "top-left", notices: "bottom-left", picker: "bottom-right" });
    await say(daemon, "Send that to Steve"); // 300px compact notice ("Nothing to resend.") in bottom-left
    await say(daemon, "Steve, check logs, and Sam, check metrics");
    await say(daemon, "Steve, run full integration suite");

    const floatingMic = page.locator(".app > button.vi-floating");
    const compactLane = page.locator('.voice-card-stack[data-compact-lane="true"]');
    const pickerStack = page.locator('.voice-card-stack[data-zone="bottom-right"]');

    // C7: 720x290 left column collapses into left-anchored lane beside independent bottom-right picker & .vi-floating
    await page.setViewportSize({ width: 720, height: 290 });
    await expect(compactLane).toBeVisible();
    await expect(pickerStack).toBeVisible();
    await compactLane.locator('.voice-card[data-origin-zone="bottom-left"] button.vc-dismiss').focus();
    await expect.poll(async () => {
      const lane = (await compactLane.boundingBox())!;
      const picker = (await pickerStack.boundingBox())!;
      const mic = (await floatingMic.boundingBox())!;
      const laneMaxH = await compactLane.evaluate((el) => Number.parseFloat(getComputedStyle(el).maxHeight));
      return lane.x + lane.width + 7 <= picker.x
        && lane.y + lane.height <= mic.y - 7
        && laneMaxH >= 72
        && lane.height >= 44
        && !boxesOverlap2D(lane, picker);
    }).toBe(true);
    await capturePlacementEvidence(page, "scenario-c7-side-column-720x250");

    // Resize back to 1280x800 restores all 3 independent stacks
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(compactLane).toHaveCount(0);
    await expect(page.locator('.voice-card-stack[data-zone="top-left"]')).toBeVisible();
    await expect(page.locator('.voice-card-stack[data-zone="bottom-left"]')).toBeVisible();
    await expect(pickerStack).toBeVisible();

    // C8: Keep two persistent stacks in the left column (top-left countdown + bottom-left picker)
    // and disable status-line for the 240x160 / 160x160 / 130x104 boundaries
    await setPlacementsApi(page, daemon, { countdown: "top-left", notices: "bottom-right", picker: "bottom-left" });
    await setIndicatorsApi(page, daemon, ["floating"]);
    await page.locator('.voice-card-stack[data-zone="bottom-right"] .voice-card').first().click().catch(() => {});

    // 240x160 (Case 2b)
    await page.setViewportSize({ width: 240, height: 160 });
    await expect(compactLane).toBeVisible();
    await expect(page.locator(".app")).toHaveAttribute("data-voice-mic-compact", "true");
    await expect.poll(async () => {
      const lane = (await compactLane.boundingBox())!;
      return lane.x >= 55 && lane.x + lane.width <= 229 && lane.height >= 44 && lane.y + lane.height <= 153;
    }).toBe(true);

    // 160x160 (Case 2b) + hover/focus .vi-floating + second layout pass at unchanged 160x160
    await page.setViewportSize({ width: 160, height: 160 });
    await expect(page.locator(".app")).toHaveAttribute("data-voice-mic-compact", "true");
    await expect(compactLane.locator('[data-origin-zone="top-left"]')).toHaveCount(1);
    await expect(compactLane.locator('[data-origin-zone="bottom-left"]')).toHaveCount(1);
    await floatingMic.hover();
    let micBox = (await floatingMic.boundingBox())!;
    let laneBox = (await compactLane.boundingBox())!;
    expect(micBox.x + micBox.width).toBeLessThanOrEqual(49);
    expect(laneBox.x).toBeGreaterThanOrEqual(55);
    expect(laneBox.x + laneBox.width).toBeLessThanOrEqual(149);
    expect(boxesOverlap2D(laneBox, micBox)).toBe(false);

    await floatingMic.focus();
    await expect(floatingMic).toBeFocused();
    micBox = (await floatingMic.boundingBox())!;
    laneBox = (await compactLane.boundingBox())!;
    expect(micBox.x + micBox.width).toBeLessThanOrEqual(49);
    expect(boxesOverlap2D(laneBox, micBox)).toBe(false);

    // Trigger second layout pass at unchanged 160x160 (adding a card)
    const countBeforeSecondPass = await compactLane.locator(".voice-card").count();
    await say(daemon, "Steve, second pass check");
    await expect.poll(() => compactLane.locator(".voice-card").count()).toBeGreaterThan(countBeforeSecondPass);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await expect(page.locator(".app")).toHaveAttribute("data-voice-mic-compact", "true");
    await expect(compactLane.locator('[data-origin-zone="bottom-left"]')).toHaveCount(1);
    laneBox = (await compactLane.boundingBox())!;
    expect(laneBox.x).toBeGreaterThanOrEqual(55);
    expect(laneBox.x + laneBox.width).toBeLessThanOrEqual(149);
    expect(laneBox.height).toBeGreaterThanOrEqual(44);
    await capturePlacementEvidence(page, "scenario-c8-160x160");

    // 130x104 with status-line disabled (Case 2c) + hover/focus + second layout pass
    await page.setViewportSize({ width: 130, height: 104 });
    await expect(page.locator(".app")).toHaveAttribute("data-voice-compact-mic-bottom", "true");
    await expect.poll(async () => {
      const lane = (await compactLane.boundingBox())!;
      const mic = (await floatingMic.boundingBox())!;
      return lane.height >= 44 && mic.y - (lane.y + lane.height) >= 7 && lane.x + lane.width <= 119;
    }).toBe(true);
    await expect(compactLane.locator('[data-origin-zone="top-left"]').first()).toBeVisible();
    await expect(compactLane.locator('[data-origin-zone="bottom-left"]')).toHaveCount(1);

    await floatingMic.hover();
    await floatingMic.focus();
    micBox = (await floatingMic.boundingBox())!;
    laneBox = (await compactLane.boundingBox())!;
    expect(boxesOverlap2D(laneBox, micBox)).toBe(false);

    // Second layout pass at exact same 130x104 viewport must not oscillate
    const countBeforeThirdPass = await compactLane.locator(".voice-card").count();
    await say(daemon, "Steve, third pass stability check");
    await expect.poll(() => compactLane.locator(".voice-card").count()).toBeGreaterThan(countBeforeThirdPass);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await expect(page.locator(".app")).toHaveAttribute("data-voice-compact-mic-bottom", "true");
    await expect.poll(async () => {
      const lane = (await compactLane.boundingBox())!;
      const mic = (await floatingMic.boundingBox())!;
      return lane.height >= 44 && mic.y - (lane.y + lane.height) >= 7;
    }).toBe(true);

    // Resize back to 1280x800 clears both attributes and restores both independent zone hosts
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.locator(".app")).not.toHaveAttribute("data-voice-compact-mic-bottom", "true");
    await expect(page.locator(".app")).not.toHaveAttribute("data-voice-mic-compact", "true");
    await expect(page.locator('.voice-card-stack[data-zone="top-left"]')).toBeVisible();
    await expect(page.locator('.voice-card-stack[data-zone="bottom-left"]')).toBeVisible();
  });

  test("Scenario D1-D3: host-move Relaunch requestId idempotency, isolated roster-driven auto-dismissal, and delayed success", async ({ dashboard: page, daemon }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await setupCards(page, daemon, 30);
    await enablePlacementPreviewViaUi(page, daemon.baseURL);

    const homerId = await createStoppedResident(page, daemon, "Homer");
    const orionId = await createStoppedResident(page, daemon, "Orion");
    const vegaId = await createStoppedResident(page, daemon, "Vega");

    await page.goto(daemon.baseURL + "/#/fleet");

    // ---- D1: Lost-reply Relaunch retry across live host move + single daemon launch ----
    await setPlacementsApi(page, daemon, { notices: "bottom-right" });
    await emitNotRunningCard(page, daemon, "Homer", "run d1 checks");

    const homerLaunchIds: string[] = [];
    const firstLaunchAccepted = Promise.withResolvers<void>();
    const abortFirstReply = Promise.withResolvers<void>();
    let firstAttempt = true;

    await page.route(`**/api/residents/profiles/${encodeURIComponent(homerId)}/launch`, async (route) => {
      const postData = route.request().postDataJSON() as { requestId?: string };
      if (postData.requestId) homerLaunchIds.push(postData.requestId);
      if (firstAttempt) {
        firstAttempt = false;
        firstLaunchAccepted.resolve();
        await abortFirstReply.promise;
        await route.fulfill({ status: 503, json: { error: "Temporary launch failure" } });
        return;
      }
      await route.continue();
    });

    const brHomer = page.locator('.voice-card-stack[data-zone="bottom-right"] .voice-card.vc-not-running').filter({ hasText: "Homer isn't running" });
    await expect(brHomer).toBeVisible();
    await brHomer.getByRole("button", { name: "Relaunch Homer" }).click();
    await firstLaunchAccepted.promise;

    // Move notices to top-center mid-flight while Relaunch is busy
    await setPlacementsApi(page, daemon, { notices: "top-center" });
    const tcHomer = page.locator('.voice-card-stack[data-zone="top-center"] .voice-card.vc-not-running').filter({ hasText: "Homer isn't running" });
    await expect(tcHomer).toBeVisible();
    await expect(tcHomer.getByRole("button", { name: "Relaunch Homer" })).toBeDisabled();

    // Abort the held reply: moved card stays mounted with error feedback and re-enabled Relaunch button
    abortFirstReply.resolve();
    await expect(tcHomer).toContainText("Temporary launch failure", { timeout: 10_000 });
    await expect(tcHomer.getByRole("button", { name: "Relaunch Homer" })).toBeEnabled({ timeout: 10_000 });

    // Retry Relaunch on destination host: sends exact same requestId, then verify daemon reservation replay deduplicates to 1 session
    await tcHomer.getByRole("button", { name: "Relaunch Homer" }).click();
    await expect(tcHomer).toHaveCount(0, { timeout: 15_000 });
    expect(homerLaunchIds.length).toBe(2);
    expect(homerLaunchIds[1]).toBe(homerLaunchIds[0]);

    // Replay the committed requestId against the daemon to verify idempotent reservation replay creates no duplicate session
    const replayRes = await page.request.post(`${daemon.baseURL}/api/residents/profiles/${encodeURIComponent(homerId)}/launch`, {
      data: { repoRoot: daemon.repo, requestId: homerLaunchIds[0] },
    });
    expect(replayRes.ok(), await replayRes.text()).toBe(true);

    await expect.poll(async () => {
      const sessionsAfterD1 = (await (await page.request.get(daemon.baseURL + "/api/sessions")).json()) as Array<{ task?: { kind?: string } }>;
      return sessionsAfterD1.filter((s) => s.task?.kind === "resident").length;
    }).toBe(1);

    // ---- D2: Isolated roster-driven auto-dismissal on moved card WITHOUT clicking Relaunch ----
    await setPlacementsApi(page, daemon, { notices: "bottom-right" });
    await emitNotRunningCard(page, daemon, "Orion", "run d2 checks");
    await setPlacementsApi(page, daemon, { notices: "top-center" });

    const tcOrion = page.locator('.voice-card-stack[data-zone="top-center"] .voice-card.vc-not-running').filter({ hasText: "Orion isn't running" });
    await expect(tcOrion).toBeVisible();
    await expect(tcOrion.getByRole("button", { name: "Relaunch Orion" })).toBeEnabled();

    // Launch Orion externally via direct daemon API (never clicking the card's Relaunch button)
    const externalLaunch = await page.request.post(`${daemon.baseURL}/api/residents/profiles/${encodeURIComponent(orionId)}/launch`, {
      data: { repoRoot: daemon.repo, requestId: crypto.randomUUID() },
    });
    expect(externalLaunch.ok(), await externalLaunch.text()).toBe(true);
    await expect(tcOrion).toHaveCount(0, { timeout: 30_000 });

    // ---- D3: Delayed-success Relaunch across a live host move (isolated from roster dismissal) ----
    await setPlacementsApi(page, daemon, { notices: "bottom-right" });
    await emitNotRunningCard(page, daemon, "Vega", "run d3 checks");

    const vegaHeld = Promise.withResolvers<void>();
    const releaseVega = Promise.withResolvers<void>();
    await page.route(`**/api/residents/profiles/${encodeURIComponent(vegaId)}/launch`, async (route) => {
      vegaHeld.resolve();
      await releaseVega.promise;
      // Fulfill synthetic launched response without starting Vega in the daemon so dismissal is proven from the HTTP callback alone.
      await route.fulfill({
        status: 200,
        json: { state: "launched", runId: "delayed-run", taskId: "delayed-task", sessionId: "delayed-session" },
      });
    });

    const brVega = page.locator('.voice-card-stack[data-zone="bottom-right"] .voice-card.vc-not-running').filter({ hasText: "Vega isn't running" });
    await brVega.getByRole("button", { name: "Relaunch Vega" }).click();
    await vegaHeld.promise;

    await setPlacementsApi(page, daemon, { notices: "top-center" });
    const tcVega = page.locator('.voice-card-stack[data-zone="top-center"] .voice-card.vc-not-running').filter({ hasText: "Vega isn't running" });
    await expect(tcVega).toBeVisible();
    await expect(tcVega.getByRole("button", { name: "Relaunch Vega" })).toBeDisabled();

    releaseVega.resolve();
    await expect(tcVega).toHaveCount(0, { timeout: 15_000 });
  });
});
