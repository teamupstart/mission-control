import { mkdirSync, mkdtempSync } from "node:fs";
import type { Locator, Page, Route } from "@playwright/test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startDevDashboard } from "../fixtures/dev-dashboard.ts";
import { test, expect } from "../fixtures/test.ts";
import { beListener, enableVoice, listenerDirective, reportVoiceHold, sendHello, voiceToken } from "../fixtures/voice.ts";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { voiceHostTimeUs } from "../../src/server/voice/host-clock.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";

test("Push-to-talk indicators show hold and release guidance with or without the status line", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  const listener = await beListener(daemon);
  try {
    await openVoiceTab(page, "On screen", daemon.baseURL);
    await page.getByRole("checkbox", { name: "Floating button" }).check();
    await page.getByRole("checkbox", { name: "Status line" }).uncheck();
    await openVoiceTab(page, "Listening");
    const savedMode = page.waitForResponse(response =>
      response.url() === daemon.baseURL + "/api/voice/config" && response.request().method() === "PUT");
    await page.getByRole("combobox", { name: "Listening mode" }).selectOption("push-to-talk");
    expect((await savedMode).ok()).toBe(true);
    const { state } = await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json();
    // A real listener polls its directive right after its hello; without one no hold can capture.
    await listenerDirective(daemon);
    await page.goto(daemon.baseURL);
    const indicator = page.locator(".app > .vi-floating");
    const report = (held: boolean) => reportVoiceHold(daemon, state, held);
    for (const held of [false, true, false]) {
      await report(held);
      await expect(indicator.getByText(held ? "Listening while held" : "Waiting for hotkey", { exact: true })).toBeVisible();
      if (held) await expect(indicator.getByText("Release to finish")).toBeVisible();
      else {
        await expect(indicator.getByText(/^Hold .* to talk$/)).toBeVisible();
        await expect(indicator.locator("kbd")).toHaveText("⌘⌃⌥V");
      }
      await expect(page.locator("button.vi")).toHaveCount(0);
      if (process.env.MC_E2E_EVIDENCE) {
        const dir = artifactsDir("voice-floating-hold");
        mkdirSync(dir, { recursive: true });
        await indicator.screenshot({ path: join(dir, held ? "held.png" : "waiting.png") });
      }
    }
    await openVoiceTab(page, "On screen", daemon.baseURL);
    await page.getByRole("checkbox", { name: "Status line" }).check();
    await page.getByRole("checkbox", { name: "Top-bar segment" }).check();
    await report(false);
    const status = page.locator(".app > .vi-status-line");
    await expect(status.locator("kbd")).toHaveText("⌘⌃⌥V");
    const topbar = page.locator(".pulse .vi-topbar");
    await topbar.focus();
    await expect(page.locator(".tooltip").filter({ hasText: "Hold ⌘⌃⌥V to talk" })).toBeVisible();
    await expect(topbar).toHaveRole("status");
    if (process.env.MC_E2E_EVIDENCE) {
      const dir = artifactsDir("voice-floating-hold");
      await status.screenshot({ path: join(dir, "status-shortcut.png") });
      await page.locator(".tooltip").filter({ hasText: "Hold ⌘⌃⌥V to talk" }).screenshot({ path: join(dir, "compact-shortcut.png") });
    }
    await report(true);
    await expect(topbar).toHaveAccessibleDescription("Release to finish");
    await report(false);
  } finally {
    listener.stop();
  }
});

test("the composer withdraws and restores its spoken-name hint as microphone permission changes in listening mode", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await openVoiceTab(page, "On screen", daemon.baseURL);
  const selection = page.getByRole("checkbox", { name: "Composer microphone" });
  await selection.check();
  await expect(selection).toBeEnabled();
  await runningAgent(page, daemon, "Will");
  await page.goto(daemon.baseURL);
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").click();
  const composer = page.locator(".transcript-compose");
  const reply = composer.getByRole("textbox");
  const hint = 'Message to send… or say "Will, …"';
  for (const microphone of ["granted", "not-determined", "granted"] as const) {
    expect(await sendHello(daemon, { microphone })).toBe(200);
    const snapshot = await page.request.get(daemon.baseURL + "/api/voice/mute");
    expect((await snapshot.json()).state).toMatchObject({ mode: "listening", listenerMicrophone: microphone });
    const granted = microphone === "granted";
    await expect(reply).toHaveAccessibleDescription(granted ? hint : "");
    await expect(composer.getByText(hint, { exact: true })).toBeVisible({ visible: granted });
    await expect(reply).toBeEditable();
    if (process.env.MC_E2E_EVIDENCE) {
      const dir = artifactsDir("voice-window");
      mkdirSync(dir, { recursive: true });
      await composer.screenshot({ path: join(dir, `composer-${microphone}.png`) });
    }
  }
});

test("five selected indicators follow the daemon and advertise only a registered chord", async ({ dashboard: page, context, daemon }) => {
  // Voice addressing is on by default. This test starts from an operator who switched it off.
  await setFeatureFlag(daemon.baseURL, "voice", false);
  const root = artifactsDir("voice-window");
  let capture: string | undefined;
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(root, { recursive: true });
    capture = mkdtempSync(join(root, "dashboard-"));
  }
  const status = page.locator("button.vi-status-line");
  await expect(status).toHaveCount(0);
  await enableVoice(daemon);
  await expect(status).toHaveAccessibleName("Voice: not listening. Open Setup");
  await status.click();
  await expect(page.locator("#setup-family-voice")).toHaveAttribute("aria-current", "true");
  const listener = await beListener(daemon);
  try {
    await page.goto(daemon.baseURL + "/#/settings/voice");
    await expect(status).toHaveAccessibleName("Voice: listening. Mute");
    await test.step("The status tooltip is visible and inside the viewport on hover and focus", async () => {
      const bubble = page.locator(".tooltip").filter({ hasText: "Say a name, then your message." });
      await page.mouse.move(1, 200);
      await status.blur();
      await expect(bubble).toHaveCount(0);
      await status.hover();
      await expect(bubble).toBeVisible();
      await expect(bubble).toBeInViewport({ ratio: 1 });
      await page.mouse.move(1, 200);
      await expect(bubble).toHaveCount(0);
      await status.focus();
      await expect(bubble).toBeVisible();
      await expect(bubble).toBeInViewport({ ratio: 1 });
      if (capture) {
        const size = page.viewportSize()!;
        await page.screenshot({ path: join(capture, "status-tooltip.png"), clip: {
          x: 0, y: size.height - 100, width: size.width, height: 100,
        } });
      }
      await status.blur();
    });
    const peer = await context.newPage();
    await peer.goto(daemon.baseURL);
    await status.click();
    await expect(peer.locator("button.vi-status-line")).toHaveAccessibleName("Voice: muted. Unmute");
    await status.click();
    await openVoiceTab(page, "On screen");
    const settings = page.getByRole("group", { name: "In the window" });
    await expect(settings.getByRole("checkbox", { name: "Status line" })).toBeChecked();
    for (const name of ["Top-bar segment", "Floating button", "Edge light", "Composer microphone"]) {
      await settings.getByRole("checkbox", { name }).check();
    }
    await expect(page.locator(".pulse .vi-topbar")).toBeVisible();
    await expect(page.locator("button.vi .kb-hint")).toHaveCount(0);
    await expect(status).not.toContainText("⌃");
    const report = (hotkeyError: unknown, callActive = false, pushToTalk = false) => page.request.post(daemon.baseURL + "/voice/shell-report", {
      headers: { "x-harness-token": voiceToken(daemon) }, data: { capabilities: { hotkey: { available: true } }, registeredHotkey: "cmd+ctrl+alt+v", hotkeyError, callActive, pushToTalk, reportedAtHostUs: voiceHostTimeUs() },
    });
    expect((await report(null)).ok()).toBe(true);
    await expect(status.locator("kbd")).toHaveText("⌘⌃⌥V");
    await expect(status).toContainText("Click to mute");
    await expect(status).toContainText("Hold ⌘⌃⌥V to talk during call auto-mute");
    await status.click();
    await expect(status).toContainText("Click to unmute");
    await expect(status).toContainText("Hold ⌘⌃⌥V to talk during call auto-mute");
    if (capture) await status.screenshot({ path: join(capture, "muted-shortcut.png") });
    await status.click();
    expect((await report(null, true)).ok()).toBe(true);
    await expect(status).toHaveAccessibleName("Voice: on a call. Mute");
    await expect(status).toContainText("Hold ⌘⌃⌥V to talk");
    expect((await report(null, true, true)).ok()).toBe(true);
    await expect(status).toHaveAccessibleName("Voice: talk. Mute");
    expect((await report({ reason: "Replacement refused", chordInForce: "cmd+ctrl+alt+v" }, true)).ok()).toBe(true);
    await expect(status).toContainText("Hold ⌘⌃⌥V to talk");
    expect((await report({ reason: "Already in use", chordInForce: null })).ok()).toBe(true);
    await expect(status.locator("kbd")).toHaveCount(0);
    if (capture) {
      await page.mouse.move(1, 200);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await expect(page.locator(".tooltip")).toHaveCount(0);
      await settings.screenshot({ path: join(capture, "previews.png") });
    }
    const task = await page.request.post(daemon.baseURL + "/api/tasks", { data: {
      repoRoot: daemon.repo, intent: "Show the voice composer", title: "Voice fixture", kind: "ship", agent: "claude", runtime: "sdk", workflowId: null, callSign: "Will",
    } });
    expect(task.ok(), await task.text()).toBe(true);
    await page.goto(daemon.baseURL);
    const session = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first();
    await expect(session).toHaveClass(/tone-idle/);
    await session.click();
    const reply = page.getByRole("textbox", { name: /^Reply to this session.*Enter to send, Shift\+Enter for newline/ });
    await expect(reply).toHaveAccessibleDescription('Message to send… or say "Will, …"');
    const peerStatus = peer.locator("button.vi-status-line");
    for (const style of ["status-line", "topbar", "floating", "edge", "composer"]) {
      await test.step(`Click ${style} in window A and observe Muted, then Listening, in window B`, async () => {
        const control = page.locator(`button.vi-${style}`);
        await expect(peerStatus).toHaveAccessibleName("Voice: listening. Mute");
        await control.click();
        await expect(peerStatus).toHaveAccessibleName("Voice: muted. Unmute");
        await expect(control).toHaveAccessibleName("Voice: muted. Unmute");
        if (style === "composer") await test.step("The muted reply box keeps its typing instructions, describes the voice state and accepts a newline", async () => {
          await expect(reply).toHaveAccessibleDescription("Voice is muted");
          await expect(reply).toHaveAttribute("placeholder", /Reply to this session.*Enter to send, Shift\+Enter for newline, drop or paste images/);
          const composer = page.locator(".transcript-compose");
          await expect(composer.getByText("Voice is muted", { exact: true })).toBeVisible();
          if (capture) {
            await page.mouse.move(1, 200);
            await control.blur();
            await expect(page.locator(".tooltip")).toHaveCount(0);
            await composer.screenshot({ path: join(capture, "muted-reply-instructions.png") });
          }
          await reply.fill("Typed while muted");
          await reply.press("Shift+Enter");
          await expect(reply).toHaveValue("Typed while muted\n");
          await reply.fill("");
        });
        if (capture && style === "composer") {
          await page.mouse.move(1, 200);
          await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
          await page.screenshot({ path: join(capture, "live-muted.png") });
          await peer.screenshot({ path: join(capture, "peer-muted.png") });
        }
        await control.click();
        await expect(peerStatus).toHaveAccessibleName("Voice: listening. Mute");
        await expect(status).toHaveAccessibleName("Voice: listening. Mute");
        if (style === "composer") await expect(reply).toHaveAccessibleDescription('Message to send… or say "Will, …"');
      });
    }
    if (capture) {
      await page.setViewportSize({ width: 1800, height: 860 });
      await page.locator("button.vi-floating").hover();
      await page.screenshot({ path: join(capture, "all-five.png") });
    }
    const toggle = (enabled: boolean) => page.request.put(daemon.baseURL + "/api/feature-flags", {
      data: { kind: "flag", id: "voice", enabled },
    });
    await test.step("Disable voice: all five controls disappear while the session rail, Dispatch and ordinary reply composer remain", async () => {
      await expect(page.locator("button.vi")).toHaveCount(5);
      expect((await toggle(false)).ok()).toBe(true);
      await expect(page.locator("button.vi")).toHaveCount(0);
      await expect(peerStatus).toHaveCount(0);
      await expect(session).toBeVisible();
      await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
      await expect(page.getByPlaceholder(/^Reply to this session/)).toBeEnabled();
      if (capture) await page.screenshot({ path: join(capture, "flag-off.png") });
    });
    expect((await toggle(true)).ok()).toBe(true);
    await openVoiceTab(page, "On screen", daemon.baseURL);
    for (const box of await settings.getByRole("checkbox").all()) await box.uncheck();
    await expect(page.locator("button.vi")).toHaveCount(0);
    await page.reload();
    await openVoiceTab(page, "On screen");
    await expect(settings.getByRole("checkbox", { checked: true })).toHaveCount(0);
  } finally { listener.stop(); }
});

test("a 320 px status line keeps its mode and mute action inside the window with a confirmed shortcut", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  const listener = await beListener(daemon);
  const status = page.locator("button.vi-status-line");
  try {
    const report = await page.request.post(daemon.baseURL + "/voice/shell-report", {
      headers: { "x-harness-token": voiceToken(daemon) },
      data: { capabilities: { hotkey: { available: true } }, registeredHotkey: "cmd+ctrl+alt+v" },
    });
    expect(report.ok()).toBe(true);
    await expect(status.locator("kbd")).toBeVisible();
    await page.setViewportSize({ width: 320, height: 640 });
    for (const [word, action] of [["Listening", "Mute"], ["Muted", "Unmute"]]) {
      await expect(status).toHaveAccessibleName(`Voice: ${word.toLowerCase()}. ${action}`);
      await expect(status.locator(".vi-word")).toHaveText(word);
      await expect(status.locator(".vi-word")).toBeInViewport({ ratio: 1 });
      const actionLabel = status.locator(".vi-action");
      await expect(actionLabel).toHaveText(`Click to ${action.toLowerCase()}`, { useInnerText: true });
      await expect(actionLabel).toBeInViewport({ ratio: 1, timeout: 2000 });
      expect(await status.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      expect((await status.boundingBox())?.height).toBe(26);
      await status.focus();
      await expect(page.locator(".tooltip").filter({ hasText: "Hold ⌘⌃⌥V to talk" })).toBeVisible();
      if (word === "Listening") await status.click();
    }
    await page.mouse.move(1, 1);
    await status.blur();
    if (process.env.MC_E2E_EVIDENCE) {
      const root = artifactsDir("voice-window");
      mkdirSync(root, { recursive: true });
      await status.screenshot({ path: join(mkdtempSync(join(root, "narrow-status-")), "muted.png") });
    }
    await page.setViewportSize({ width: 720, height: 640 });
    await expect(status.locator("kbd")).toBeVisible();
    await expect(status).toContainText("Hold ⌘⌃⌥V to talk during call auto-mute");
  } finally { listener.stop(); }
});

test("a changed voice shortcut stays hidden in both windows until the shell confirms the exact chord", async ({ dashboard: page, context, daemon }) => {
  await enableVoice(daemon);
  const listener = await beListener(daemon);
  const status = page.locator("button.vi-status-line");
  const keycap = status.locator("kbd");
  const report = (registeredHotkey?: string) => page.request.post(daemon.baseURL + "/voice/shell-report", {
    headers: { "x-harness-token": voiceToken(daemon) },
    data: { capabilities: { hotkey: { available: true } }, callActive: true, registeredHotkey, reportedAtHostUs: voiceHostTimeUs() },
  });
  try {
    expect((await report()).ok()).toBe(true);
    await expect(status).toHaveAccessibleName("Voice: on a call. Mute");
    await expect(keycap).toHaveCount(0, { timeout: 3000 });
    expect((await report("cmd+ctrl+alt+v")).ok()).toBe(true);
    await expect(status).toContainText("Hold ⌘⌃⌥V to talk");

    const peer = await context.newPage();
    const oldConfig = await (await page.request.get(daemon.baseURL + "/api/voice/config")).json();
    await peer.route("**/api/voice/config", route => route.fulfill({ json: oldConfig }));
    await peer.goto(daemon.baseURL);
    const peerStatus = peer.locator("button.vi-status-line");
    await expect(peerStatus.locator("kbd")).toHaveText("⌘⌃⌥V");
    expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { hotkey: "ctrl+alt+k" } })).ok()).toBe(true);
    await expect(peerStatus.locator("kbd")).toHaveCount(0, { timeout: 3000 });
    await expect(keycap).toHaveCount(0, { timeout: 10_000 });
    await expect(status).toHaveAccessibleName("Voice: on a call. Mute");
    await expect(status).toContainText("Click to mute");
    expect((await report("cmd+ctrl+alt+v")).ok()).toBe(true);
    await expect(keycap).toHaveCount(0);
    let capture: string | undefined;
    if (process.env.MC_E2E_EVIDENCE) {
      const root = artifactsDir("voice-window");
      mkdirSync(root, { recursive: true });
      capture = mkdtempSync(join(root, "chord-"));
    }
    if (capture) await status.screenshot({ path: join(capture, "pending.png") });
    expect((await report("ctrl+alt+k")).ok()).toBe(true);
    await expect(status).toContainText("Hold ⌃⌥K to talk");
    await expect(peerStatus).toContainText("Hold ⌃⌥K to talk");
    if (capture) await peerStatus.screenshot({ path: join(capture, "confirmed.png") });
  } finally {
    listener.stop();
  }
});

// Delay actual events while leaving the snapshot and both HTTP endpoints connected to the daemon.
async function holdVoiceEvents(page: Page, type: "voice_state" | "voice_indicators") {
  type HeldEvents = Window & { releaseVoiceEvent(): string | null };
  await page.addInitScript(eventType => {
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (String(url) !== "/events") return;
        const held: string[] = [];
        this.addEventListener("message", event => {
          if (!event.isTrusted || JSON.parse(event.data).type !== eventType) return;
          event.stopImmediatePropagation();
          held.push(event.data);
        });
        (window as HeldEvents).releaseVoiceEvent = () => {
          const data = held.shift();
          if (!data) return null;
          this.dispatchEvent(new MessageEvent("message", { data }));
          return data;
        };
      }
    };
  }, type);
  return () => page.evaluate(async () => {
    const data = (window as HeldEvents).releaseVoiceEvent();
    if (!data) return null;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const event = JSON.parse(data);
    return event.type === "voice_state" ? event.state.mode : event.indicators;
  });
}

test("a mute acknowledgement offers Unmute while voice-state events are held, and an earlier event cannot undo an acknowledged unmute", async ({ page, daemon }) => {
  await enableVoice(daemon);
  const listener = await beListener(daemon);
  try {
    const release = await holdVoiceEvents(page, "voice_state");
    await page.goto(daemon.baseURL);
    const status = page.locator("button.vi-status-line");
    const requests: boolean[] = [];
    const endpoint = daemon.baseURL + "/api/voice/mute";
    page.on("request", req => {
      if (req.url() === endpoint) requests.push(req.postDataJSON().muted);
    });
    await expect(status).toHaveAccessibleName("Voice: listening. Mute");
    await test.step("HTTP confirms mute before the event; the next click can only unmute", async () => {
      const response = page.waitForResponse(endpoint);
      await status.click();
      expect((await (await response).json()).state.mode).toBe("muted");
      await expect(status).toHaveAccessibleName("Voice: muted. Unmute", { timeout: 2500 });
      await expect(status).toBeEnabled();
      if (process.env.MC_E2E_EVIDENCE) {
        const root = artifactsDir("voice-window");
        mkdirSync(root, { recursive: true });
        await status.screenshot({ path: join(mkdtempSync(join(root, "mute-ack-")), "before-event.png") });
      }
      await status.click();
      await expect(status).toHaveAccessibleName("Voice: listening. Mute");
      await expect(status).toBeEnabled();
      expect(requests).toEqual([true, false]);
    });
    // Deliver the older muted event first, then the matching listening event.
    for (const mode of ["muted", "listening"]) {
      await expect.poll(release).toBe(mode);
      await expect(status).toHaveAccessibleName("Voice: listening. Mute");
    }
  } finally { listener.stop(); }
});

test("a delayed mute response cannot override a newer unmute event", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  const listener = await beListener(daemon);
  const endpoint = daemon.baseURL + "/api/voice/mute";
  const status = page.locator("button.vi-status-line");
  const held = Promise.withResolvers<Route>();
  try {
    await expect(status).toHaveAccessibleName("Voice: listening. Mute");
    await page.route(endpoint, route => held.resolve(route), { times: 1 });
    await status.click();
    const route = await held.promise;
    const older = await route.fetch();
    expect((await older.json()).state.mode).toBe("muted");
    await expect(status).toHaveAccessibleName("Voice: muted. Unmute");
    expect((await page.request.post(endpoint, { data: { muted: false } })).ok()).toBe(true);
    await expect(status).toHaveAccessibleName("Voice: listening. Mute");
    await expect(status).toBeDisabled();
    await route.fulfill({ response: older });
    await expect(status).toBeEnabled();
    await expect(status).toHaveAccessibleName("Voice: listening. Mute");
    if (process.env.MC_E2E_EVIDENCE) {
      const root = artifactsDir("voice-window");
      mkdirSync(root, { recursive: true });
      await status.screenshot({ path: join(mkdtempSync(join(root, "mute-ack-")), "after-older-response.png") });
    }
    await status.click();
    await expect(status).toHaveAccessibleName("Voice: muted. Unmute");
  } finally { listener.stop(); }
});

for (const muted of [true, false]) {
  const action = muted ? "mute" : "unmute";
  test(`a stalled ${action} blocks duplicate clicks, reports uncertainty and follows the daemon`, async ({ dashboard: page, daemon }) => {
    await enableVoice(daemon);
    const listener = await beListener(daemon);
    const endpoint = daemon.baseURL + "/api/voice/mute";
    try {
      expect((await page.request.put(daemon.baseURL + "/api/voice/indicators", { data: { id: "floating", enabled: true } })).ok()).toBe(true);
      if (!muted) expect((await page.request.post(endpoint, { data: { muted: true } })).ok()).toBe(true);
      const mode = muted ? "Voice: listening. Mute" : "Voice: muted. Unmute";
      const nextMode = muted ? "Voice: muted. Unmute" : "Voice: listening. Mute";
      const status = page.locator("button.vi-status-line");
      const floating = page.locator("button.vi-floating");
      await expect(status).toHaveAccessibleName(mode);
      await expect(floating).toBeVisible();
      let requests = 0;
      await page.route(endpoint, route => {
        if (++requests > 1) return route.continue();
        // Leave the first request unanswered through the dashboard's deadline.
      });
      const write = page.waitForRequest(endpoint);
      const key = muted ? "Enter" : "Space";
      await status.focus();
      await page.keyboard.press(key);
      const first = await write;
      expect(first.postDataJSON()).toEqual({ muted });
      const pending = page.getByRole("status").filter({ hasText: muted ? "Muting voice…" : "Unmuting voice…" });
      await expect(pending).toBeVisible({ timeout: 2000 });
      await expect(status).toBeDisabled();
      await expect(floating).toBeDisabled();
      await expect(status).toBeFocused({ timeout: 1500 });
      await page.keyboard.press(key);
      await floating.evaluate(button => (button as HTMLButtonElement).click());
      await expect(status).toHaveAccessibleName(mode);
      const alert = page.getByRole("alert").filter({ hasText: "Voice mute change timed out" });
      await expect(alert).toContainText("unconfirmed", { timeout: 8000 });
      expect(requests).toBe(1);
      await expect(pending).toHaveCount(0);
      await expect(floating).toBeEnabled();
      await expect(status).toHaveAccessibleName(mode);
      await expect(status).toBeFocused();
      if (muted && process.env.MC_E2E_EVIDENCE) {
        const root = artifactsDir("voice-window");
        mkdirSync(root, { recursive: true });
        await page.locator(".vi-window-feedback").screenshot({ path: join(mkdtempSync(join(root, "mute-timeout-")), "alert.png") });
      }
      if (muted) {
        // A transport timeout can precede the daemon committing this same request.
        expect((await page.request.fetch(first)).ok()).toBe(true);
      } else {
        await page.keyboard.press(key);
      }
      await expect(status).toHaveAccessibleName(nextMode);
      await expect(alert).toHaveCount(0);
      expect(requests).toBe(muted ? 1 : 2);
      await expect(status).toBeFocused();
      if (muted && process.env.MC_E2E_EVIDENCE) {
        const root = artifactsDir("voice-window");
        await status.screenshot({ path: join(mkdtempSync(join(root, "keyboard-mute-")), "focused.png") });
      }
      await page.keyboard.press(key);
      await expect(status).toHaveAccessibleName(mode);
      await expect(status).toBeFocused();
    } finally { listener.stop(); }
  });
}

test("a failed mute keeps the indicator listening until a peer retries, then the error stays cleared", async ({ dashboard: page, daemon, context }) => {
  await enableVoice(daemon);
  const listener = await beListener(daemon);
  try {
    const mute = page.locator("button.vi-status-line");
    await expect(mute).toHaveAccessibleName("Voice: listening. Mute");
    await page.route("**/api/voice/mute", route => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({ muted: true });
      return route.fulfill({ status: 503, json: { error: "Listener could not mute." } });
    }, { times: 1 });

    await mute.click();
    const error = page.getByRole("alert").filter({ hasText: "Listener could not mute." });
    await expect(error).toBeVisible();
    await expect(mute).toHaveText(/Listening/);
    const peer = await context.newPage();
    await peer.goto(daemon.baseURL);
    const peerStatus = peer.locator("button.vi-status-line");
    await expect(peerStatus).toHaveAccessibleName("Voice: listening. Mute");
    await peerStatus.click();
    await expect(mute).toHaveAccessibleName("Voice: muted. Unmute");
    await expect(error).toHaveCount(0);
    await expect(peerStatus).toHaveAccessibleName("Voice: muted. Unmute");
    await peerStatus.click();
    await expect(mute).toHaveAccessibleName("Voice: listening. Mute");
    await expect(error).toHaveCount(0);
  } finally {
    listener.stop();
  }
});

for (const outcome of ["refusal", "timeout"] as const) {
  test(`the window shows a mute ${outcome} after a peer removes the initiating indicator`, async ({ dashboard: page, context, daemon }) => {
    await enableVoice(daemon);
    const listener = await beListener(daemon);
    try {
      const peer = await context.newPage();
      await openVoiceTab(peer, "On screen", daemon.baseURL);
      await peer.getByRole("checkbox", { name: "Edge light" }).uncheck();
      await expect(page.locator("button.vi-edge")).toHaveCount(0);
      if (outcome === "refusal") await peer.getByRole("checkbox", { name: "Floating button" }).check();
      // Finish loading the peer's settings before starting the mute request's five-second deadline.
      const peerStatus = peer.getByRole("checkbox", { name: "Status line" });
      await expect(peerStatus).toBeChecked();
      await peerStatus.click({ trial: true });
      const floating = page.locator("button.vi-floating");
      await expect(floating).toHaveCount(outcome === "refusal" ? 1 : 0);
      const status = page.locator("button.vi-status-line");
      await expect(status).toHaveAccessibleName("Voice: listening. Mute");
      const held = Promise.withResolvers<Route>();
      await page.route("**/api/voice/mute", route => held.resolve(route), { times: 1 });
      await status.click();
      const request = await held.promise;
      await peerStatus.uncheck();
      await expect(status).toHaveCount(0);
      await expect(page.getByRole("status").filter({ hasText: "Muting voice…" })).toBeVisible();
      if (outcome === "refusal") {
        await expect(floating).toBeDisabled();
        await request.fulfill({ status: 503, json: { error: "Listener could not mute." } });
      }
      const alert = page.getByRole("alert").filter({ hasText: outcome === "refusal" ? "Listener could not mute." : "The result is unconfirmed." });
      await expect(alert).toBeVisible({ timeout: 8000 });
      await expect(peer.getByRole("button", { name: "Dismiss voice error" })).toHaveCount(0);
      if (process.env.MC_E2E_EVIDENCE) {
        const root = artifactsDir("voice-window");
        mkdirSync(root, { recursive: true });
        await page.setViewportSize({ width: 720, height: 480 });
        await page.screenshot({ path: join(mkdtempSync(join(root, "removed-indicator-")), outcome + ".png") });
      }
      if (outcome === "refusal") {
        await expect(floating).toBeEnabled();
        await floating.click();
        await expect(floating).toHaveAccessibleName("Voice: muted. Unmute");
      } else {
        await expect(page.locator("button.vi")).toHaveCount(0);
        await page.getByRole("button", { name: "Dismiss voice error" }).click();
      }
      await expect(alert).toHaveCount(0);
    } finally {
      listener.stop();
    }
  });
}

test("two windows selecting different indicators preserve both choices in the daemon", async ({ dashboard: page, context, daemon }) => {
  await enableVoice(daemon);
  const peer = await context.newPage();
  const settings = daemon.baseURL + "/#/settings/voice";
  await Promise.all([page.goto(settings), peer.goto(settings)]);
  for (const window of [page, peer]) await openVoiceTab(window, "On screen");
  for (const window of [page, peer]) {
    await expect(window.getByRole("checkbox", { name: "Status line" })).toBeChecked();
    await expect(window.getByRole("checkbox", { name: "Edge light" })).toBeChecked();
    await expect(window.getByRole("checkbox", { name: "Floating button" })).not.toBeChecked();
    await expect(window.getByRole("checkbox", { name: "Top-bar segment" })).not.toBeChecked();
  }
  await Promise.all([
    page.getByRole("checkbox", { name: "Top-bar segment" }).check(),
    peer.getByRole("checkbox", { name: "Floating button" }).check(),
  ]);
  await expect.poll(async () => {
    const { config } = await (await page.request.get(daemon.baseURL + "/api/ui/config")).json();
    return config.voice.indicators.sort();
  }).toEqual(["edge", "floating", "status-line", "topbar"]);
  await page.reload();
  await openVoiceTab(page, "On screen");
  for (const name of ["Edge light", "Floating button", "Status line", "Top-bar segment"]) {
    await expect(page.getByRole("checkbox", { name })).toBeChecked();
  }
  if (process.env.MC_E2E_EVIDENCE) {
    const root = artifactsDir("voice-window");
    mkdirSync(root, { recursive: true });
    await page.getByRole("group", { name: "In the window" }).screenshot({ path: join(mkdtempSync(join(root, "merged-")), "choices.png") });
  }
});

test("startup reconciles a peer's indicator edit after a local save overtakes hydration", async ({ page, context, daemon }) => {
  await enableVoice(daemon);
  const settings = daemon.baseURL + "/#/settings/voice";
  const peer = await context.newPage();
  await peer.goto(settings);
  await openVoiceTab(peer, "On screen");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let reads = 0;
  await page.route("**/api/ui/config", async route => {
    if (++reads === 1) {
      started.resolve();
      await release.promise;
    }
    await route.continue();
  });
  try {
    await page.goto(settings);
    await openVoiceTab(page, "On screen");
    await started.promise;
    const topbar = page.getByRole("checkbox", { name: "Top-bar segment" });
    const floating = peer.getByRole("checkbox", { name: "Floating button" });
    await topbar.check();
    await expect(topbar).toBeEnabled();
    await floating.check();
    await expect(floating).toBeEnabled();
    release.resolve();
    await expect(page.getByRole("checkbox", { name: "Floating button" })).toBeChecked({ timeout: 8000 });
    await expect(page.locator("button.vi-floating")).toBeVisible();
    await expect(topbar).toBeChecked();
    expect(reads).toBeGreaterThanOrEqual(2);
    if (process.env.MC_E2E_EVIDENCE) {
      const root = artifactsDir("voice-window");
      mkdirSync(root, { recursive: true });
      await page.mouse.move(1, 1);
      await topbar.blur();
      await expect(page.locator(".tooltip")).toHaveCount(0);
      await page.getByRole("group", { name: "In the window" }).screenshot({ path: join(mkdtempSync(join(root, "startup-peer-")), "choices.png") });
    }
  } finally {
    release.resolve();
  }
});

test("an older peer event cannot undo an acknowledged indicator selection", async ({ page, context, daemon }) => {
  await enableVoice(daemon);
  const release = await holdVoiceEvents(page, "voice_indicators");
  const settings = daemon.baseURL + "/#/settings/voice";
  const peer = await context.newPage();
  await Promise.all([peer.goto(settings), page.goto(settings)]);
  for (const window of [page, peer]) await openVoiceTab(window, "On screen");
  const topbar = page.getByRole("checkbox", { name: "Top-bar segment" });
  const floating = page.getByRole("checkbox", { name: "Floating button" });
  const peerFloating = peer.getByRole("checkbox", { name: "Floating button" });
  await expect(page.locator("button.vi-status-line")).toBeVisible();
  await peerFloating.check();
  await expect(peerFloating).toBeEnabled();
  await topbar.check();
  await expect(topbar).toBeEnabled();
  await expect(floating).toBeChecked();
  await expect(page.locator("button.vi-topbar")).toBeVisible();

  await expect.poll(release).toEqual(["status-line", "edge", "floating"]);
  expect(await topbar.isChecked()).toBe(true);
  await expect(page.locator("button.vi-topbar")).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE) {
    const root = artifactsDir("voice-window");
    mkdirSync(root, { recursive: true });
    await topbar.blur();
    await page.mouse.move(1, 200);
    await expect(page.locator(".tooltip")).toHaveCount(0);
    await page.screenshot({
      path: join(mkdtempSync(join(root, "ordered-indicators-")), "after-older-event.png"),
    });
  }
  await expect.poll(release).toEqual(["status-line", "edge", "floating", "topbar"]);
  await peerFloating.uncheck();
  await expect.poll(release).toEqual(["status-line", "edge", "topbar"]);
  await expect(floating).not.toBeChecked();
  await expect(page.locator("button.vi-floating")).toHaveCount(0);
  await expect(topbar).toBeChecked();
});

test("a delayed indicator acknowledgement keeps the newer two-window configuration visible", async ({ page, context, daemon }) => {
  await enableVoice(daemon);
  const settings = daemon.baseURL + "/#/settings/voice";
  const peer = await context.newPage();
  await peer.goto(settings);
  await openVoiceTab(peer, "On screen");
  const releaseRead = Promise.withResolvers<void>();
  const releaseSave = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<string[]>();
  await page.route("**/api/ui/config", async route => {
    await releaseRead.promise;
    await route.continue();
  });
  await page.route("**/api/voice/indicators", async route => {
    const response = await route.fetch();
    saved.resolve((await response.json()).indicators);
    await releaseSave.promise;
    await route.fulfill({ response });
  });
  await page.goto(settings);
  await openVoiceTab(page, "On screen");
  const topbar = page.getByRole("checkbox", { name: "Top-bar segment" });
  const floating = page.getByRole("checkbox", { name: "Floating button" });
  await topbar.check();
  expect(await saved.promise).toEqual(["status-line", "edge", "topbar"]);
  await peer.getByRole("checkbox", { name: "Floating button" }).check();
  await expect(peer.getByRole("checkbox", { name: "Floating button" })).toBeEnabled();
  releaseRead.resolve();
  await expect(floating).toBeChecked();
  releaseSave.resolve();
  await expect(topbar).toBeEnabled();
  await expect(topbar).toBeChecked();
  await expect(floating).toBeChecked();
  if (process.env.MC_E2E_EVIDENCE) {
    const root = artifactsDir("voice-window");
    mkdirSync(root, { recursive: true });
    await page.mouse.move(1, 1);
    await topbar.blur();
    await expect(page.locator(".tooltip")).toHaveCount(0);
    await page.getByRole("group", { name: "In the window" }).screenshot({ path: join(mkdtempSync(join(root, "late-save-")), "settings.png") });
  }
});

test("a streamed and acknowledged indicator save unlocks every choice during a stalled refresh", async ({ page, daemon }) => {
  await enableVoice(daemon);
  await Promise.all([
    page.waitForResponse("**/api/ui/config"),
    page.goto(daemon.baseURL + "/#/settings/voice"),
  ]);
  await openVoiceTab(page, "On screen");
  const group = page.getByRole("group", { name: "In the window" });
  const topbar = group.getByRole("checkbox", { name: "Top-bar segment" });
  await expect(topbar).toBeEnabled();
  const acknowledge = Promise.withResolvers<void>();
  const finishRefresh = Promise.withResolvers<void>();
  const refreshStarted = Promise.withResolvers<void>();
  await page.route("**/api/ui/config", async route => {
    const response = await route.fetch();
    refreshStarted.resolve();
    await finishRefresh.promise;
    await route.fulfill({ response });
  });
  await page.route("**/api/voice/indicators", async route => {
    const response = await route.fetch();
    await acknowledge.promise;
    await route.fulfill({ response });
  });
  try {
    await topbar.check();
    await expect(page.locator("button.vi-topbar")).toBeVisible();
    await expect(topbar).toBeDisabled();
    acknowledge.resolve();
    await refreshStarted.promise;
    await expect(group.getByRole("checkbox", { disabled: false })).toHaveCount(5, { timeout: 2000 });
    const floating = group.getByRole("checkbox", { name: "Floating button" });
    await floating.check();
    await expect(page.locator("button.vi-floating")).toBeVisible();
    await expect(topbar).toBeEnabled();
    if (process.env.MC_E2E_EVIDENCE) {
      const root = artifactsDir("voice-window");
      mkdirSync(root, { recursive: true });
      await page.mouse.move(1, 1);
      await floating.blur();
      await expect(page.locator(".tooltip")).toHaveCount(0);
      await group.screenshot({ path: join(mkdtempSync(join(root, "acknowledged-save-")), "settings.png") });
    }
  } finally {
    acknowledge.resolve();
    finishRefresh.resolve();
  }
});

for (const failure of ["unavailable", "stalled"] as const) {
  test(`an acknowledged save recovers without a reload when the reconciliation read is ${failure}`, async ({ page, daemon }) => {
    await enableVoice(daemon);
    const endpoint = daemon.baseURL + "/api/voice/indicators";
    const preference = (id: string, enabled = true) => page.request.put(endpoint, { data: { id, enabled } });
    expect((await preference("floating")).ok()).toBe(true);
    const snapshotReady = Promise.withResolvers<void>();
    const releaseSnapshot = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    const releaseSave = Promise.withResolvers<void>();
    const firstReconciliation = Promise.withResolvers<void>();
    const releaseStalled = Promise.withResolvers<void>();
    let reads = 0;
    await page.route("**/api/ui/config", async route => {
      reads++;
      if (reads === 1) {
        const snapshot = await route.fetch();
        snapshotReady.resolve();
        await releaseSnapshot.promise;
        return route.fulfill({ response: snapshot });
      }
      if (reads === 2) {
        firstReconciliation.resolve();
        if (failure === "unavailable") return route.fulfill({ status: 503 });
        await releaseStalled.promise;
        return route.abort();
      }
      return route.continue();
    });
    await page.route("**/api/voice/indicators", async route => {
      const result = await route.fetch();
      saved.resolve();
      await releaseSave.promise;
      await route.fulfill({ response: result });
    });
    try {
      await page.goto(daemon.baseURL + "/#/settings/voice");
      await snapshotReady.promise;
      await openVoiceTab(page, "On screen");
      const topbar = page.getByRole("checkbox", { name: "Top-bar segment" });
      await topbar.check();
      await saved.promise;
      releaseSnapshot.resolve();
      await expect(page.getByRole("checkbox", { name: "Floating button" })).toBeChecked();
      releaseSave.resolve();
      await firstReconciliation.promise;
      // Observe the retry before the next streamed edit can supersede the read.
      await expect.poll(() => reads, { timeout: 10_000 }).toBeGreaterThanOrEqual(3);
      expect((await preference("composer")).ok()).toBe(true);
      await expect(topbar).toBeEnabled();
      await expect(topbar).toBeChecked();
      await expect(page.locator("button.vi-topbar")).toBeVisible();
      await expect(page.getByRole("checkbox", { name: "Floating button" })).toBeChecked();
      await expect(page.getByRole("checkbox", { name: "Edge light" })).toBeChecked();
      await expect(page.getByRole("checkbox", { name: "Composer microphone" })).toBeChecked();
    } finally {
      releaseSnapshot.resolve();
      releaseSave.resolve();
      releaseStalled.resolve();
    }
  });
}

test("indicator labels and captions match neighboring Voice settings and the history table matches variant E", async ({ dashboard: page, context, daemon }) => {
  await enableVoice(daemon);
  await openVoiceTab(page, "Listening", daemon.baseURL);
  const group = page.getByRole("group", { name: "In the window" });
  const typography = (locator: Locator) => locator.evaluate(element => {
    const style = getComputedStyle(element);
    return { size: style.fontSize, weight: style.fontWeight, family: style.fontFamily };
  });
  const label = page.locator('[data-anchor="voice/auto-mute"] .kb-row-label');
  const description = page.locator('[data-anchor="voice/auto-mute"] .kb-row-desc');
  const sampleCaption = group.locator(".vi-sample").filter({ has: page.locator(".vi-floating") }).first();
  const history = page.getByRole("region", { name: "Recently heard" });
  // The neighbouring row is on Listening, the indicators on On screen, the table on Recently heard.
  const reference = await typography(label);
  const referenceCaption = await typography(description);
  await openVoiceTab(page, "On screen");
  const option = await typography(group.getByText("Status line", { exact: true }));
  const caption = await typography(sampleCaption.getByText("Listening", { exact: true }).last());
  expect(option).toEqual(reference);
  expect(caption).toEqual(referenceCaption);
  const mock = await context.newPage();
  await mock.goto(new URL("../../docs/plans/voice-addressing-for-agents/mockup-recently-heard.html", import.meta.url).href);
  const referenceTable = mock.locator("#e .rh-dialog").first();
  const tableSizes = (panel: Locator) => Promise.all([".rh-dialog-head strong", ".rh-table", ".rh-table th"].map(async selector =>
    (await typography(panel.locator(selector).first())).size));
  await openVoiceTab(page, "Recently heard");
  const actual = await tableSizes(history);
  const approved = await tableSizes(referenceTable);
  expect(actual).toEqual(approved);
  await mock.close();
  if (process.env.MC_E2E_EVIDENCE) {
    console.log("Typography measured in CSS pixels", JSON.stringify({
      indicator: option, neighbor: reference, preview: caption, description: referenceCaption, table: actual, variantE: approved,
    }));
    const root = artifactsDir("voice-window");
    mkdirSync(root, { recursive: true });
    const dir = mkdtempSync(join(root, "settings-type-"));
    await openVoiceTab(page, "On screen");
    await group.scrollIntoViewIfNeeded();
    await group.screenshot({ path: join(dir, "indicators.png") });
    await page.screenshot({ path: join(dir, "in-context.png") });
  }
});

test("the 720 by 480 dashboard keeps the last console row above its bottom status line", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  const task = await page.request.post(daemon.baseURL + "/api/tasks", { data: {
    repoRoot: daemon.repo, intent: "Measure the console", title: "Status line geometry",
    kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
  } });
  expect(task.ok(), await task.text()).toBe(true);
  await page.goto(daemon.baseURL);
  const session = page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Status line geometry/ });
  await session.click();
  await page.setViewportSize({ width: 720, height: 480 });
  const content = page.locator(".console");
  const status = page.locator("button.vi-status-line");
  await expect(content).toBeVisible();
  const actions = content.locator(".actions");
  await expect(actions).toBeInViewport();
  await expect(status).toBeInViewport({ ratio: 1 });
  const line = (await status.boundingBox())!;
  const consoleBounds = (await content.boundingBox())!;
  expect(line.height).toBe(26);
  expect(line.y + line.height).toBe(480);
  expect(consoleBounds.y + consoleBounds.height).toBeLessThanOrEqual(line.y);
  const lastRow = (await actions.boundingBox())!;
  expect(lastRow.y + lastRow.height).toBeLessThanOrEqual(line.y);
  if (process.env.MC_E2E_EVIDENCE) {
    const root = artifactsDir("voice-window");
    mkdirSync(root, { recursive: true });
    await page.mouse.move(1, 1);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await expect(page.locator(".tooltip")).toHaveCount(0);
    await page.screenshot({
      path: join(mkdtempSync(join(root, "last-row-")), "dashboard.png"),
      mask: [page.locator(".detail-sub .kv").filter({ has: page.locator("dt", { hasText: /^path$/i }) }).locator("dd"), page.locator(".transcript-log")],
      maskColor: "#1b2029",
    });
  }
});

test("a failed indicator save shows an alert and restores the previous selection and top bar", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await openVoiceTab(page, "On screen", daemon.baseURL);
  const settings = page.getByRole("group", { name: "In the window" });
  const statusLine = settings.getByRole("checkbox", { name: "Status line" });
  const topbar = settings.getByRole("checkbox", { name: "Top-bar segment" });
  const segment = page.locator("header.topbar").getByRole("button", { name: /^Voice:/ });
  await expect(statusLine).toBeChecked();
  await expect(topbar).not.toBeChecked();

  await page.route("**/api/voice/indicators", route => {
    const request = route.request();
    if (request.method() === "PUT" && request.postDataJSON().id === "topbar") {
      return route.fulfill({ status: 503, json: { error: "Settings could not be saved." } });
    }
    return route.continue();
  });
  await topbar.click();
  const error = settings.getByRole("alert");
  await expect(error).toHaveText("Could not save the indicator selection.");
  await expect(error).toBeVisible();
  await expect(topbar).not.toBeChecked();
  await expect(statusLine).toBeChecked();
  await expect(segment).toHaveCount(0);

  await page.unroute("**/api/voice/indicators");
  await topbar.check();
  await expect(error).toHaveCount(0);
  await expect(segment).toBeVisible();
});

test("a timed-out indicator write that commits after the first refresh reaches both windows", async ({ page, context, daemon }) => {
  await enableVoice(daemon);
  const url = daemon.baseURL + "/#/settings/voice";
  const peer = await context.newPage();
  await Promise.all([page.waitForResponse("**/api/ui/config"), page.goto(url), peer.goto(url)]);
  for (const window of [page, peer]) await openVoiceTab(window, "On screen");
  const floating = page.getByRole("checkbox", { name: "Floating button" });
  const peerFloating = peer.getByRole("checkbox", { name: "Floating button" });
  await expect(peerFloating).toBeVisible();
  const pending = page.waitForRequest("**/api/voice/indicators");
  await page.route("**/api/voice/indicators", () => { /* Forward after the reconciliation read. */ }, { times: 1 });
  await floating.check();
  const write = await pending;
  const firstRefresh = await page.waitForResponse("**/api/ui/config");
  expect((await firstRefresh.json()).config.voice.indicators).not.toContain("floating");
  await expect(floating).toBeEnabled();
  await expect(floating).not.toBeChecked();
  expect((await page.request.fetch(write)).ok()).toBe(true);
  for (const window of [page, peer]) {
    await expect(window.getByRole("checkbox", { name: "Floating button" })).toBeChecked({ timeout: 8000 });
    await expect(window.locator("button.vi-floating")).toBeVisible();
  }
  if (process.env.MC_E2E_EVIDENCE) {
    const root = artifactsDir("voice-window");
    mkdirSync(root, { recursive: true });
    await page.getByRole("group", { name: "In the window" }).screenshot({ path: join(mkdtempSync(join(root, "late-commit-")), "settings.png") });
  }
});

for (const applied of [false, true]) {
  test(`a stalled indicator save unlocks all five choices and reconciles a write the daemon ${applied ? "applied" : "did not receive"}`, async ({ dashboard: page, daemon }) => {
    await enableVoice(daemon);
    await openVoiceTab(page, "On screen", daemon.baseURL);
    const settings = page.getByRole("group", { name: "In the window" });
    const floating = settings.getByRole("checkbox", { name: "Floating button" });
    const alert = settings.getByRole("alert");
    await expect(settings.getByRole("checkbox", { name: "Status line" })).toBeChecked();
    await expect(settings.getByRole("checkbox", { name: "Edge light" })).toBeChecked();
    const writing = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    await page.route("**/api/voice/indicators", async route => {
      if (applied) expect((await route.fetch()).ok()).toBe(true);
      // Withhold the response until the dashboard aborts its request.
      writing.resolve();
    }, { times: 1 });
    try {
      await floating.check();
      await writing.promise;
      await expect(settings.getByRole("checkbox", { disabled: true })).toHaveCount(5);
      await page.route("**/api/ui/config", async route => {
        await releaseRead.promise;
        await route.continue();
      }, { times: 1 });
      await expect(alert).toHaveText(/save timed out.*could not be confirmed/i, { timeout: 10_000 });
      await expect(settings.getByRole("checkbox", { disabled: false })).toHaveCount(5);
      const refreshed = page.waitForResponse(daemon.baseURL + "/api/ui/config");
      releaseRead.resolve();
      const response = await refreshed;
      expect(response.ok()).toBe(true);
      expect((await response.json()).config.voice.indicators.includes("floating")).toBe(applied);
      await expect(floating).toBeChecked({ checked: applied });
      await expect(page.locator("button.vi-floating")).toHaveCount(applied ? 1 : 0);
      if (applied && process.env.MC_E2E_EVIDENCE) {
        const root = artifactsDir("voice-window");
        mkdirSync(root, { recursive: true });
        await page.mouse.move(1, 1);
        await floating.blur();
        await expect(page.locator(".tooltip")).toHaveCount(0);
        await settings.screenshot({ path: join(mkdtempSync(join(root, "save-timeout-")), "settings.png") });
      }
      await floating.setChecked(!applied);
      await expect(alert).toHaveCount(0);
      await expect(page.locator("button.vi-floating")).toHaveCount(applied ? 0 : 1);
    } finally {
      releaseRead.resolve();
    }
  });
}

// The console always sends the keyboard shortcut to the transcript. Mount the actual fallback
// with no transcript owner, using the same dev-dashboard fixture as dispatch-modes.spec.ts.
test("the Action Bar fallback keeps its visible typing prompt and draft alongside its voice hint", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  const dev = await startDevDashboard(daemon);
  const listener = await beListener(daemon);
  try {
    const task = await page.request.post(daemon.baseURL + "/api/tasks", { data: {
      repoRoot: daemon.repo, intent: "Test the fallback composer", title: "Voice fixture",
      kind: "ship", agent: "claude", runtime: "sdk", workflowId: null, callSign: "Will",
    } });
    expect(task.ok(), await task.text()).toBe(true);
    await openVoiceTab(page, "On screen", dev.origin);
    const selection = page.getByRole("checkbox", { name: "Composer microphone" });
    await selection.check();
    await expect(selection).toBeEnabled();
    await page.goto(dev.origin);
    const fixture = fileURLToPath(new URL("../fixtures/voice-action-bar-mount.tsx", import.meta.url));
    await page.evaluate(async path => (await import(/* @vite-ignore */ `/@fs${path}`)).mountFallback(), fixture);
    const form = page.locator(".actions .compose");
    const message = form.getByRole("textbox", { name: "Message to send…", exact: true });
    await expect(message).toHaveAccessibleDescription('Message to send… or say "Will, …"');
    await expect(message).toHaveAttribute("placeholder", "Message to send…");
    await expect(form.getByText('Message to send… or say "Will, …"', { exact: true })).toBeVisible();
    await form.getByRole("button", { name: "Voice: listening. Mute" }).click();
    await expect(message).toHaveAccessibleDescription("Voice is muted");
    await expect(message).toHaveAttribute("placeholder", "Message to send…");
    await expect(form.getByText("Voice is muted", { exact: true })).toBeVisible();
    if (process.env.MC_E2E_EVIDENCE) {
      const root = artifactsDir("voice-window");
      mkdirSync(root, { recursive: true });
      await form.screenshot({ path: join(mkdtempSync(join(root, "action-bar-")), "muted.png") });
    }
    await message.fill("A typed message");
    await message.press("Shift+Enter");
    await expect(message).toHaveValue("A typed message\n");
    await form.getByRole("button", { name: "Voice: muted. Unmute" }).click();
    await expect(message).toHaveAccessibleDescription('Message to send… or say "Will, …"');
    await expect(message).toHaveValue("A typed message\n");
  } finally {
    listener.stop();
    dev.stop();
  }
});

test("failed window mute controls share one alert without moving the header, fleet, or status line", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  const listener = await beListener(daemon);
  try {
    await openVoiceTab(page, "On screen", daemon.baseURL);
    for (const name of ["Edge light", "Floating button", "Top-bar segment"]) {
      await page.getByRole("checkbox", { name }).check();
    }
    await page.goto(daemon.baseURL);
    await page.setViewportSize({ width: 720, height: 480 });
    const header = page.locator("header.topbar");
    const fleet = page.locator(".app .line").first();
    const status = page.locator("button.vi-status-line");
    await expect(status).toHaveAccessibleName("Voice: listening. Mute");
    await expect(fleet).toBeVisible();
    const geometry = () => Promise.all([header.boundingBox(), fleet.boundingBox(), status.boundingBox()]);
    const before = await geometry();
    expect(before[2]!.y + before[2]!.height).toBe(480);
    const alert = page.getByRole("alert");
    for (const kind of ["status-line", "edge", "floating", "topbar"]) {
      const message = `The listener refused the ${kind} mute request.`;
      await page.route("**/api/voice/mute", route => route.fulfill({ status: 503, json: { error: message } }), { times: 1 });
      await page.locator(`button.vi-${kind}`).click();
      await expect(alert).toHaveCount(1);
      await expect(alert).toHaveText(message);
      await expect(alert).toBeInViewport({ ratio: 1 });
      expect(await geometry(), `layout after refusing ${kind}`).toEqual(before);
    }
    if (process.env.MC_E2E_EVIDENCE) {
      const root = artifactsDir("voice-window");
      mkdirSync(root, { recursive: true });
      await page.mouse.move(1, 200);
      await page.locator("button.vi-topbar").blur();
      await expect(page.locator(".tooltip")).toHaveCount(0);
      await page.screenshot({ path: join(mkdtempSync(join(root, "window-feedback-")), "anchored.png") });
    }
    await page.getByRole("button", { name: "Dismiss voice error" }).click();
    await expect(alert).toHaveCount(0);
    await status.click();
    await expect(status).toHaveAccessibleName("Voice: muted. Unmute");
  } finally {
    listener.stop();
  }
});
