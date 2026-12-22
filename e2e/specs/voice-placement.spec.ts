import type { Page } from "@playwright/test";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { beSpeaker, say, sayAccepted, startSpokenCancel, voiceToken } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

test.beforeEach(async ({ daemon, dashboard: page }) => {
  await setupCards(page, daemon);
  expect((await page.request.post(daemon.baseURL + "/api/residents/profiles", { data: { settings: { loop: { enabled: true },
    identity: { name: "Steve", description: "Builds" }, persona: { personaId: "builtin:code-risk-reviewer" },
  } } })).ok()).toBe(true);
});

async function desktopWith(page: Page, daemon: DaemonHandle, capability: "floating-windows" | "tray" | "both") {
  await page.addInitScript(capability => {
    Object.assign(window, { missionDesktop: {
      isDesktop: true, onOpenSettings: () => () => {},
      ...(capability !== "floating-windows" && { onRecentlyHeard: (open: () => void) => {
        window.addEventListener("fixture:recently-heard", open);
        return () => window.removeEventListener("fixture:recently-heard", open);
      } }),
    } });
  }, capability);
  await page.goto(daemon.baseURL + "/#/settings/voice");
  await page.reload();
  await openVoiceTab(page, "On screen");
  const report = async () => {
    expect((await page.request.post(daemon.baseURL + "/voice/shell-report", {
      headers: { "x-harness-token": voiceToken(daemon) }, data: { capabilities: capability === "both"
        ? { tray: { available: true }, "floating-windows": { available: true } } : { [capability]: { available: true } } },
    })).ok()).toBe(true);
  };
  await report();
  return report;
}

function keepDesktopVoiceReporting(report: () => Promise<void>) {
  let inFlight: Promise<void> | undefined;
  const heartbeat = setInterval(() => {
    if (inFlight) return;
    inFlight = report().then(() => { inFlight = undefined; });
    // Keep any rejection for disposal so a failed report cannot silently turn into a lapse.
    void inFlight.catch(() => clearInterval(heartbeat));
  }, 5000);
  return {
    async [Symbol.asyncDispose]() {
      clearInterval(heartbeat);
      await inFlight;
    },
  };
}

test.describe("floating Ask aloud", () => {
  test.use({ daemonEnv: fixtureSupervisorEnv });

  test("the pill can stop the spoken question and open its Recently heard history", async ({ daemon, dashboard: page }) => {
    await desktopWith(page, daemon, "both");
    await runningAgent(page, daemon, "Will");
    const speaker = await beSpeaker(daemon, { holdPlayback: true, ignoreStop: true });
    try {
      await openVoiceTab(page, "Names & routing");
      await page.getByRole("radio", { name: "Ask aloud" }).check();
      await openVoiceTab(page, "On screen");
      const opening = page.waitForEvent("popup");
      await page.getByRole("radio", { name: /Floating pill/ }).check();
      const pill = await opening;
      const words = "Steven ask Will about the deployment";
      await speaker.say(words);
      const card = pill.getByRole("status");
      await expect(card).toContainText("Asking aloud");
      await expect(card.getByRole("button", { name: /Will/ })).toBeEnabled();
      await expect(page.locator(".voice-card")).toHaveCount(0);
      await expect.poll(() => speaker.playing).toBe(true);
      await captureCard(card, "floating-ask-aloud");
      await card.getByRole("button", { name: "Stop", exact: true }).click();
      await expect(card).toContainText("Who is this for?");
      await expect(card).toContainText("Pick a row now, or speak once playback ends.");
      expect((await speaker.poll()).capture).toBe(false);
      await speaker.end("stopped");
      await expect(card).toContainText("Say the name again");
      expect((await speaker.poll()).capture).toBe(true);

      const historyOpening = page.waitForEvent("popup");
      await card.getByRole("button", { name: "Recently heard" }).click();
      const history = await historyOpening;
      await expect(history.getByRole("region", { name: "Recently heard" })).toContainText(words);
    } finally { await speaker.exit(); }
  });
});

test("a floating voice answer keeps its question and submit action when moved from pill to popover", async ({ daemon, dashboard: page }) => {
  await desktopWith(page, daemon, "floating-windows");
  const will = await runningAgent(page, daemon, "Will");
  const title = "Which test suite should run?";
  const filed = await page.request.post(daemon.baseURL + "/mcp/reviews", {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", env: {}, cwd: will.cwd, title, body: title },
  });
  expect(filed.ok(), await filed.text()).toBe(true);
  const { id } = await filed.json();
  const opening = page.waitForEvent("popup");
  await page.getByRole("radio", { name: /Floating pill/ }).check();
  const pill = await opening;
  await say(daemon, "Will, answer: integration tests");
  const pillCard = pill.getByRole("status").filter({ hasText: "Voice answer for Will" });
  await expect(pillCard).toContainText(title);
  await expect(pillCard.getByRole("button", { name: "Submit now" })).toBeEnabled();
  await expect(pill.getByRole("region", { name: "Voice countdown" })).toContainText("cancel or submit now");
  await expect(page.locator(".voice-card")).toHaveCount(0);
  const moving = page.waitForEvent("popup");
  await page.getByRole("radio", { name: /Tray popover/ }).check();
  const popover = await moving;
  const popoverCard = popover.getByRole("status").filter({ hasText: title });
  await expect(popoverCard).toContainText("integration tests");
  await expect(popoverCard.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await captureCard(popoverCard, "popover-voice-answer");
  await popoverCard.getByRole("button", { name: "Submit now" }).click();
  await expect.poll(async () => (await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json()).response).toBe("integration tests");
});

test("moving a selected confirmation keeps its pending Cancel and the other message separate", async ({ daemon, dashboard: page }) => {
  await desktopWith(page, daemon, "floating-windows");
  const opening = page.waitForEvent("popup");
  await page.getByRole("radio", { name: /Floating pill/ }).check();
  const pill = await opening;
  for (const id of ["older", "newer"]) {
    await say(daemon, "Steve, inspect the " + id + " build", { id });
    await expect(pill.getByRole("status").filter({ hasText: id })).toBeVisible();
  }
  // Both countdowns are on screen; acting on the older pill selects it for the move.
  const older = pill.getByRole("status").filter({ hasText: "inspect the older build" });
  await expect(pill.getByRole("status").first()).toContainText("inspect the older build");
  await expect(pill.getByRole("combobox", { name: "Voice message" })).toHaveCount(0);
  const response = Promise.withResolvers<void>();
  await page.route("**/cards/older/cancel", async route => {
    await response.promise;
    await route.fulfill({ status: 503, json: { ok: false, error: "Try this cancellation again." } });
  }, { times: 1 });
  const move = page.waitForEvent("popup");
  let popover: Page;
  try {
    await older.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(older.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();
    await expect(pill.getByRole("status").filter({ hasText: "inspect the newer build" }).getByRole("button", { name: "Cancel", exact: true })).toBeEnabled();
    await page.getByRole("radio", { name: /Tray popover/ }).check();
    popover = await move;
    await expect(popover.getByRole("combobox", { name: "Voice message" })).toHaveValue("older", { timeout: 3000 });
    await expect(popover.getByRole("status")).toContainText("inspect the older build");
    // A slow move can reach the normal two-second retry prompt before the new window paints.
    await expect.poll(async () => await popover.getByRole("button", { name: "Cancel", exact: true }).isDisabled()
      || await popover.getByText(/Still waiting for the daemon/).isVisible()).toBe(true);
  } finally { response.resolve(); }
  await expect(popover.getByRole("status")).toContainText("Try this cancellation again.");
  const cancelled = page.waitForResponse(r => r.url().endsWith("/cards/older/cancel"));
  await popover.getByRole("button", { name: "Cancel", exact: true }).click();
  expect((await cancelled).ok()).toBe(true);
  await expect(popover.getByRole("status")).toContainText("inspect the newer build");
});

test("reloading the floating pill restores the pending confirmation and its Cancel action", async ({ daemon, dashboard: page }) => {
  await desktopWith(page, daemon, "floating-windows");
  const opening = page.waitForEvent("popup");
  await page.getByRole("radio", { name: /Floating pill/ }).check();
  const pill = await opening;
  await say(daemon, "Steve, check the build");
  const card = pill.getByRole("status");
  await expect(card).toContainText("check the build");

  await pill.reload();
  await expect(card).toContainText("check the build");
  await expect(page.locator(".voice-card")).toHaveCount(0);
  await captureCard(card, "reloaded-confirmation");
  await card.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(card).toContainText("Cancelled");
});

test("a closed selected popover reopens for a tray request and for the next confirmation", async ({ daemon, dashboard: page }) => {
  const report = await desktopWith(page, daemon, "both");
  // Electron renews its report every five seconds. Without that heartbeat the daemon can
  // withdraw floating-window support while Chromium is loading the last reopened popover.
  await using _shell = keepDesktopVoiceReporting(report);
  const opening = page.waitForEvent("popup");
  await page.getByRole("radio", { name: /Tray popover/ }).check();
  const first = await opening;
  await say(daemon, "Steve, check the first build");
  await expect(first.getByRole("status")).toContainText("check the first build");
  await first.close();
  await expect(page.locator(".voice-card-stack")).toContainText("check the first build");
  const trayRequest = () => page.evaluate(() => window.dispatchEvent(new Event("fixture:recently-heard")));
  for (let attempt = 0; attempt < 2; attempt++) {
    const reopened = page.waitForEvent("popup", { timeout: 7000 });
    await trayRequest();
    const history = await reopened;
    await expect(history.getByRole("region", { name: "Recently heard" })).toContainText("check the first build");
    await history.close();
    await expect(page.locator(".voice-card-stack")).toContainText("check the first build");
  }
  const next = page.waitForEvent("popup", { timeout: 7000 });
  await say(daemon, "Steve, check the next build");
  const confirmation = await next;
  await expect(confirmation.getByRole("status")).toContainText("check the next build");
  await expect(confirmation.getByRole("region", { name: "Recently heard" })).toHaveCount(0);
  await expect(page.locator(".voice-card")).toHaveCount(0);
});

test("changing the saved placement moves the live card through the pill, popover and toast", async ({ daemon, dashboard: page }) => {
  await desktopWith(page, daemon, "floating-windows");
  const choices = page.getByRole("group", { name: "Confirmation card" });
  const open = page.waitForEvent("popup");
  await choices.getByRole("radio", { name: /Floating pill/ }).check();
  const pill = await open;
  await say(daemon, "Steve, check the build");
  await expect(pill.getByRole("status")).toContainText("check the build");
  await expect(page.locator(".voice-card")).toHaveCount(0);
  await expect(pill.getByRole("button", { name: "Cancel" })).toHaveAccessibleDescription("Cancel pending voice delivery");

  const move = page.waitForEvent("popup");
  await choices.getByRole("radio", { name: /Tray popover/ }).check();
  const popover = await move;
  await expect(popover).toHaveURL(daemon.baseURL + "/#/voice/popover");
  await expect(popover.getByRole("status")).toContainText("check the build");
  await expect(popover.getByRole("button", { name: "Cancel" })).toBeVisible();
  await expect.poll(() => pill.isClosed()).toBe(true);
  await expect(page.locator(".voice-card")).toHaveCount(0);

  await choices.getByRole("radio", { name: /Corner toast/ }).check();
  await expect(page.getByRole("status").filter({ hasText: "To Steve" })).toBeVisible();
  await expect.poll(() => popover.isClosed()).toBe(true);
});

test("a refused floating window keeps the dashboard toast and Cancel usable", async ({ daemon, dashboard: page }) => {
  await desktopWith(page, daemon, "floating-windows");
  await page.evaluate(() => {
    window.open = url => {
      document.documentElement.dataset.refusedPopup = String(url);
      return null;
    };
  });
  await page.getByRole("radio", { name: /Floating pill/ }).check();
  await expect(page.locator("html")).toHaveAttribute("data-refused-popup", "/#/voice/pill");
  await say(daemon, "Steve, check the build");
  const toast = page.locator(".voice-card-stack").getByRole("status");
  await expect(toast).toContainText("check the build");
  await toast.getByRole("button", { name: "Cancel" }).click();
  await expect(toast).toContainText("Cancelled");
});

test("tray history opens without floating-window support while the pending card stays in the toast", async ({ daemon, dashboard: page }) => {
  await desktopWith(page, daemon, "tray");
  await page.getByRole("radio", { name: /Tray popover/ }).check();
  const words = "check the release notes";
  await sayAccepted(daemon, "Steve, " + words);
  const toast = page.locator(".voice-card-stack").getByRole("status");
  await expect(toast).toContainText(words);

  const opening = page.waitForEvent("popup");
  await page.evaluate(() => window.dispatchEvent(new Event("fixture:recently-heard")));
  const popover = await opening;
  await expect(popover).toHaveURL(daemon.baseURL + "/#/voice/popover");
  const history = popover.getByRole("region", { name: "Recently heard" });
  await expect(history.getByRole("listitem")).toContainText("Steve, " + words);
  await expect(popover.locator(".voice-card")).toHaveCount(0);
  await expect(toast.getByRole("button", { name: "Cancel" })).toBeVisible();
  await captureCard(popover.locator(".voice-standalone"), "tray-only-history");
  await captureCard(toast, "tray-only-confirmation-toast");
  // Escape closes this history-only window on keydown, sometimes before Playwright can send keyup.
  expect(popover.isClosed()).toBe(false);
  await popover.keyboard.press("Escape").catch(error => {
    if (!popover.isClosed() || !String(error).includes("Target page, context or browser has been closed")) throw error;
  });
  await expect.poll(() => popover.isClosed()).toBe(true);
  await toast.getByRole("button", { name: "Cancel" }).click();
  await expect(toast).toContainText("Cancelled");
});

for (const placement of ["Toast", "Floating pill", "Tray popover"]) {
  test(placement + " updates a pending card when an in-window cancel finishes decoding after expiry", async ({ daemon, dashboard: page }) => {
    const windowSeconds = 3;
    await setupCards(page, daemon, windowSeconds);
    let surface = page;
    await using _shell = placement === "Toast" ? null : keepDesktopVoiceReporting(await desktopWith(page, daemon, "both"));
    if (placement !== "Toast") {
      const opening = page.waitForEvent("popup");
      await page.getByRole("radio", { name: new RegExp(placement) }).check();
      surface = await opening;
      // The popup event precedes main.tsx's ready signal. Boot the window before starting the three-second countdown.
      await expect(surface.locator("html")).toHaveClass(/\bvoice-window\b/);
    }
    const id = crypto.randomUUID();
    expect(await (await say(daemon, "Steve, cancel this build check", { id })).json()).toEqual({ accepted: true });
    // The daemon arms the countdown before acknowledging the addressed utterance.
    const acceptedAt = performance.now();
    const card = surface.getByRole("status").filter({ hasText: "cancel this build check" });
    await expect(card.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    const finish = await startSpokenCancel(daemon);
    await expect.poll(() => performance.now() - acceptedAt).toBeGreaterThan(windowSeconds * 1000);
    const heard = await page.request.get(daemon.baseURL + "/api/voice/heard");
    expect((await heard.json()).entries).toContainEqual(expect.objectContaining({ id, outcome: "pending" }));
    await expect(card).toContainText("Awaiting delivery confirmation");
    expect(await (await finish()).json()).toEqual({ accepted: true });
    const result = surface.getByRole("status").filter({ hasText: "Cancelled" });
    await expect(result).toBeVisible();
    await captureCard(result, "spoken-cancel-" + placement.toLowerCase().replace(" ", "-"));
  });
}
