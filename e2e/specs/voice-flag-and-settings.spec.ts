import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { voiceHostTimeUs } from "../../src/server/voice/host-clock.ts";
import type { Page, Route } from "@playwright/test";
import { test, expect } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { openSetupFamily, setupRow } from "../fixtures/setup-panel.ts";
import { beListener, enableVoice, say, sendHello, voiceToken, type Listener } from "../fixtures/voice.ts";
import { formTurns, offered, releaseTurn } from "../fixtures/voice-form.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { openSpokenRepliesSection, openVoiceTab } from "../fixtures/voice-settings.ts";
import { openFeatureFlagsAdvanced, setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";

// Voice addressing's first phase, end to end against the shipped registry: the flag row toggles,
// the Voice category appears with it in every open window, a cancel window change persists across
// a reload, the mode line's Open Setup reaches the Setup family's Voice rows, and the mode line
// reads unavailable until a stand-in listener says hello, then listening, with every change of
// state reaching a second window without a reload. No microphone,
// model or agent is involved: `beListener` posts hellos under the daemon's token.

const EVIDENCE = process.env.MC_E2E_EVIDENCE ? artifactsDir("voice-flag-and-settings") : null;

async function capture(window: Page, name: string): Promise<void> {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await window.screenshot({ path: `${EVIDENCE}${name}.png`, fullPage: true });
}

async function voiceConfig(daemon: DaemonHandle): Promise<{ listeningMode: string; endOfSpeechMs: number; cancelWindow: { enabled: boolean; seconds: number }; whenUnsure: string; planFormsByVoice: boolean }> {
  const response = await fetch(`${daemon.baseURL}/api/voice/config`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { config: Awaited<ReturnType<typeof voiceConfig>> }).config;
}

const rail = (window: Page) => window.getByRole("tablist", { name: "Settings categories" });
const voiceTab = (window: Page) => rail(window).getByRole("tab", { name: "Voice" });
const modeLine = (window: Page) => window.getByRole("status", { name: "Voice mode" });
const flagToggle = (window: Page) => window.getByRole("button", { name: /^Voice addressing:/ });

test("Listening mode is searchable and Push-to-talk preserves settings across restart", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.keyboard.press("Meta+k");
  await page.getByRole("combobox", { name: "Search everything" }).fill("push-to-talk");
  await page.getByRole("option", { name: /Listening mode, setting/ }).click();
  await expect(page.locator('[data-anchor="voice/listening-mode"]')).toHaveClass(/settings-flash/);
  const mode = page.getByRole("combobox", { name: "Listening mode" });
  const delay = page.getByRole("combobox", { name: "End-of-speech delay" });
  const calls = page.getByRole("checkbox", { name: "Auto-mute on calls" });
  const cancel = page.getByRole("combobox", { name: "Cancel window" });
  await expect(mode).toHaveValue("always-on");
  await expect(mode).toHaveAccessibleDescription("Choose when Voice opens the microphone");
  await delay.selectOption("5000");
  await expect(calls).toBeChecked();
  await calls.press("Space");
  await expect(calls).not.toBeChecked();
  await mode.selectOption("push-to-talk");
  await expect(delay).toBeDisabled();
  await expect(calls).toBeEnabled();
  await openVoiceTab(page, "Names & routing");
  await expect(page.getByRole("radio", { name: "Ask aloud" })).toBeDisabled();
  await openVoiceTab(page, "Listening");
  await expect(cancel).toBeEnabled();
  await expect(page.getByText("Push-to-talk hotkey", { exact: true })).toBeVisible();
  await expect.poll(async () => (await voiceConfig(daemon)).listeningMode).toBe("push-to-talk");
  await daemon.shutdown();
  await daemon.restart();
  await page.reload();
  await expect(mode).toHaveValue("push-to-talk");
  await expect(delay).toBeDisabled();
  expect(await sendHello(daemon)).toBe(200);
  const { state } = await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json();
  const report = async (down: boolean) => {
    const at = voiceHostTimeUs();
    const result = await page.request.post(daemon.baseURL + "/voice/shell-report", {
      headers: { "x-harness-token": voiceToken(daemon) },
      data: { pushToTalkSession: state.pushToTalkSession, registeredHotkey: state.configuredHotkey,
        capabilities: { hotkey: { available: true } }, reportedAtHostUs: at, pushToTalk: down,
        ...(down ? { pushToTalkPressedAtHostUs: at } : { pushToTalkReleasedAtHostUs: at }) },
    });
    expect(result.ok()).toBe(true);
  };
  await report(false);
  await expect(modeLine(page)).toContainText("Waiting for hotkey");
  await report(true);
  await expect(modeLine(page)).toContainText("Push to talk");
  await report(false);
  await expect(modeLine(page)).toContainText("Waiting for hotkey");
  if (EVIDENCE) {
    mkdirSync(EVIDENCE, { recursive: true });
    await mode.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(EVIDENCE, "push-to-talk.png") });
  }
  await mode.selectOption("always-on");
  await expect(delay).toBeEnabled();
  await expect(delay).toHaveValue("5000");
  await expect(calls).toBeEnabled();
  await expect(modeLine(page)).toContainText("Listening");
  await expect(calls).not.toBeChecked();
  await expect(cancel).toHaveValue("4");
});

test("end-of-speech delay saves shorter and longer choices independently and survives a daemon restart", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await page.goto(daemon.baseURL + "/#/settings/voice");
  const delay = page.getByRole("combobox", { name: "End-of-speech delay" });
  const cancel = page.getByRole("combobox", { name: "Cancel window" });
  await expect(delay).toHaveValue("2000");
  await expect(delay).toBeEnabled();
  await expect(delay).toHaveAccessibleDescription("Speech that resumes within this delay stays in the same utterance.");
  if (EVIDENCE) {
    mkdirSync(EVIDENCE, { recursive: true });
    await delay.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(EVIDENCE, "end-of-speech.png") });
  }
  for (const ms of [500, 5000]) {
    await delay.selectOption(String(ms));
    await expect.poll(async () => (await voiceConfig(daemon)).endOfSpeechMs).toBe(ms);
    await expect(cancel).toHaveValue("4");
  }
  await daemon.shutdown();
  await daemon.restart();
  await page.reload();
  await expect(delay).toHaveValue("5000");
  await expect(cancel).toHaveValue("4");
});

test("reopening Voice settings preserves pending Clear and indicator saves, their errors, and retry", async ({ page, daemon }) => {
  await enableVoice(daemon);
  // Seed history before a browser connects so this capture doesn't depend on
  // a dictation focus reply while the dashboard's Voice handlers start up.
  expect(await (await say(daemon, "Retained test utterance")).json()).toEqual({ accepted: true });
  await page.goto(daemon.baseURL + "/#/settings/voice");
  const history = page.getByRole("region", { name: "Recently heard" });
  const clear = history.getByRole("button", { name: "Clear" });
  const indicators = page.getByRole("group", { name: "In the window" });
  const floating = indicators.getByRole("checkbox", { name: "Floating button" });
  const heldClear = Promise.withResolvers<Route>();
  const heldSave = Promise.withResolvers<Route>();
  let deletes = 0;
  let saves = 0;
  await page.route("**/api/voice/heard", route => {
    if (route.request().method() === "DELETE" && ++deletes === 1) return heldClear.resolve(route);
    return route.continue();
  });
  await page.route("**/api/voice/indicators", route => {
    if (route.request().method() === "PUT" && ++saves === 1) return heldSave.resolve(route);
    return route.continue();
  });
  // Clear is on Recently heard and the indicators on On screen. Leaving a tab, like leaving the
  // page, must not lose a save that is still pending.
  await openVoiceTab(page, "Recently heard");
  await clear.click();
  await openVoiceTab(page, "On screen");
  await floating.check();
  const [deletion, save] = await Promise.all([heldClear.promise, heldSave.promise]);
  async function reopen() {
    await page.getByRole("button", { name: "← Fleet" }).click();
    await expect(rail(page)).toHaveCount(0);
    await page.getByRole("button", { name: /^Settings\b/ }).click();
    await voiceTab(page).click();
  }
  await reopen();
  await openVoiceTab(page, "Recently heard");
  await expect.soft(clear).toBeDisabled({ timeout: 1000 });
  await clear.evaluate(button => (button as HTMLButtonElement).click());
  await openVoiceTab(page, "On screen");
  await expect.soft(indicators.getByRole("checkbox", { disabled: true })).toHaveCount(5, { timeout: 1000 });
  await expect(floating).toBeChecked({ timeout: 1000 });
  await floating.evaluate(box => (box as HTMLInputElement).click());
  expect([deletes, saves]).toEqual([1, 1]);
  await deletion.fulfill({ status: 503, json: { error: "History could not be cleared." } });
  await save.fulfill({ status: 503, json: { error: "save_failed" } });
  async function expectRefusals() {
    await openVoiceTab(page, "Recently heard");
    await expect(history.getByRole("alert")).toHaveText("History could not be cleared.");
    await expect(history.getByRole("cell", { name: "Retained test utterance" })).toBeVisible();
    await openVoiceTab(page, "On screen");
    await expect(indicators.getByRole("alert")).toHaveText("Could not save the indicator selection.");
    await expect(floating).not.toBeChecked();
  }
  await expectRefusals();
  await reopen();
  await expectRefusals();
  if (EVIDENCE) {
    mkdirSync(EVIDENCE, { recursive: true });
    const captureDir = mkdtempSync(join(EVIDENCE, "reopened-"));
    await page.mouse.move(0, 0);
    await voiceTab(page).blur();
    await expect(page.locator(".tooltip")).toHaveCount(0);
    await indicators.screenshot({ path: join(captureDir, "indicator-refusal.png") });
    await openVoiceTab(page, "Recently heard");
    await page.mouse.move(0, 0);
    await expect(page.locator(".tooltip")).toHaveCount(0);
    await history.screenshot({ path: join(captureDir, "clear-refusal.png") });
  }
  await openVoiceTab(page, "Recently heard");
  await clear.click();
  await expect(history.getByRole("alert")).toHaveCount(0);
  await expect(history).toContainText("Nothing heard yet.");
  await openVoiceTab(page, "On screen");
  await floating.check();
  await expect(indicators.getByRole("alert")).toHaveCount(0);
  await expect(floating).toBeEnabled();
  await expect(floating).toBeChecked();
  expect([deletes, saves]).toEqual([2, 2]);
});

test("only Settings > Voice polls for voice config, and a pending save survives leaving Settings", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  const endpoint = daemon.baseURL + "/api/voice/config";
  let reads = 0;
  page.on("request", request => {
    if (request.url() === endpoint && request.method() === "GET") reads++;
  });
  await page.clock.install();
  await page.reload();
  const settings = page.getByRole("button", { name: /^Settings\b/ });
  await expect(settings).toBeVisible();
  await page.clock.fastForward(6000);
  expect(reads, "the fleet does not read voice config").toBe(0);
  await settings.click();
  await expect(voiceTab(page)).toBeVisible();
  await page.clock.fastForward(6000);
  expect(reads, "the Display category does not read voice config").toBe(0);

  await voiceTab(page).click();
  const length = page.getByRole("combobox", { name: "Cancel window" });
  await expect(length).toHaveValue("4");
  expect((await page.request.put(endpoint, { data: { cancelWindow: { seconds: 6 } } })).ok()).toBe(true);
  await page.clock.fastForward(6000);
  await expect(length, "the open Voice panel picks up an external change").toHaveValue("6");

  const held = Promise.withResolvers<void>();
  await page.route(endpoint, async route => {
    if (route.request().method() === "PUT") {
      await held.promise;
      return route.fulfill({ status: 503, json: { error: "save_failed" } });
    }
    return route.continue();
  });
  const saving = page.waitForRequest(req => req.url() === endpoint && req.method() === "PUT");
  await length.selectOption("8");
  await saving;
  await page.getByRole("button", { name: "← Fleet" }).click();
  await expect(rail(page)).toHaveCount(0);
  const closedAt = reads;
  const refused = page.waitForResponse(response => response.url() === endpoint && response.status() === 503);
  held.resolve();
  await refused;
  await page.clock.fastForward(12_000);
  expect(reads, "the poll stops when the Voice panel closes").toBe(closedAt);
  await settings.click();
  await voiceTab(page).click();
  await expect(page.getByText("That change didn't stick: save_failed")).toBeVisible();
  await expect(length).toHaveValue("6");
  await expect.poll(() => reads).toBeGreaterThan(closedAt);
});

test("the voice flag brings Settings > Voice and the Setup family, and the mode line follows the voice state", async ({ dashboard: page, context, daemon }) => {
  test.setTimeout(120_000);
  let listener: Listener | null = null;
  try {
    // Start with Voice enabled. voice-default-on.spec.ts covers an untouched installation.
    await setFeatureFlag(daemon.baseURL, "voice", true);
    await openFeatureFlagsAdvanced(page, daemon.baseURL);
    await expect(page.locator('[data-anchor="feature-flags/voice"]')).toContainText("Voice addressing");
    await expect(flagToggle(page)).toHaveAttribute("aria-pressed", "true");
    await expect(voiceTab(page)).toBeVisible();
    expect((await fetch(`${daemon.baseURL}/api/voice/config`)).status, "the voice API is open while the flag is on").toBe(200);

    // The operator switches it off, an explicit choice that hides voice everywhere.
    await flagToggle(page).click();
    await expect(flagToggle(page)).toHaveAccessibleName("Voice addressing: off");
    await expect(flagToggle(page)).toHaveAttribute("aria-pressed", "false");
    await expect(rail(page).getByRole("tab", { name: "Feature flags" })).toBeVisible();
    await expect(voiceTab(page)).toHaveCount(0);
    expect((await fetch(`${daemon.baseURL}/api/voice/config`)).status, "the voice API is closed while the flag is off").toBe(404);

    const peer = await context.newPage();
    await peer.goto(`${daemon.baseURL}/#/settings/voice`);
    await expect(peer.getByRole("tab", { name: "Display", selected: true })).toBeVisible();
    await expect(voiceTab(peer)).toHaveCount(0);
    await expect(peer.getByRole("slider", { name: "Speech speed" })).toHaveCount(0);
    let peerNavigations = 0;
    peer.on("framenavigated", (frame) => { if (frame === peer.mainFrame()) peerNavigations++; });

    await flagToggle(page).click();
    await expect(flagToggle(page)).toHaveAccessibleName("Voice addressing: on");
    await expect(voiceTab(page)).toBeVisible();
    await expect(peer.getByRole("tab", { name: "Voice", selected: true })).toBeVisible();
    expect(peerNavigations, "the second window changed without navigating").toBe(0);

    await expect(modeLine(peer)).toContainText("Not listening");
    await expect(modeLine(peer)).toContainText("no listener is running.");
    await expect(modeLine(peer).getByRole("button", { name: "Open Setup" })).toBeVisible();
    await capture(peer, "settings-unavailable");

    const panel = peer.getByRole("tabpanel", { name: "Voice" });
    await expect(panel.getByRole("checkbox", { name: "Auto-mute on calls" })).toBeChecked();
    await expect(panel.getByRole("combobox", { name: "Cancel window" })).toHaveValue("4");
    await openVoiceTab(peer, "Names & routing");
    await expect(panel.getByRole("radio", { name: "Show" })).toBeChecked();
    await openSpokenRepliesSection(peer, "Answers");
    await expect(panel.getByRole("checkbox", { name: "Plan forms by voice" })).toBeChecked();
    await openSpokenRepliesSection(peer, "Playback");
    await expect(panel.getByRole("slider", { name: "Speech speed" })).toHaveValue("25");

    await openVoiceTab(peer, "Listening");
    await panel.getByRole("combobox", { name: "Cancel window" }).selectOption("8");
    await expect.poll(async () => (await voiceConfig(daemon)).cancelWindow.seconds).toBe(8);
    await openVoiceTab(peer, "Names & routing");
    await expect(panel.getByRole("radio", { name: "Ask aloud" })).toBeDisabled();
    await expect.poll(async () => (await voiceConfig(daemon)).whenUnsure).toBe("show");
    await peer.reload();
    const reloaded = peer.getByRole("tabpanel", { name: "Voice" });
    await expect(reloaded.getByRole("combobox", { name: "Cancel window" })).toHaveValue("8");
    await openVoiceTab(peer, "Names & routing");
    await expect(reloaded.getByRole("radio", { name: "Show on screen" })).toBeChecked();
    await openVoiceTab(peer, "Listening");
    await reloaded.getByRole("combobox", { name: "Cancel window" }).selectOption("off");
    await expect(reloaded.getByRole("combobox", { name: "Cancel window" })).toHaveValue("off");
    await expect.poll(async () => (await voiceConfig(daemon)).cancelWindow).toEqual({ enabled: false, seconds: 8 });

    await modeLine(peer).getByRole("button", { name: "Open Setup" }).click();
    await expect(peer.getByRole("tab", { name: "Setup", selected: true })).toBeVisible();
    await expect(peer.locator("#setup-family-voice")).toHaveAttribute("aria-current", "true");
    // The microphone and the speech model are not ready on a machine with neither
    // (`voice-model-setup.spec.ts` drives them).
    await expect(peer.locator("#setup-family-voice")).toHaveAccessibleName("Voice: 0 of 2 ready");
    await capture(peer, "setup-voice-family");

    await page.goto(`${daemon.baseURL}/#/settings/voice`);
    await peer.goto(`${daemon.baseURL}/#/settings/voice`);
    peerNavigations = 0;
    await expect(modeLine(page)).toContainText("Not listening");
    await expect(modeLine(page)).toContainText("no listener is running.");

    listener = await beListener(daemon);
    await expect(modeLine(page)).toContainText("Listening");
    await expect(modeLine(peer)).toContainText("Listening");
    await expect(modeLine(page).getByRole("button", { name: "Open Setup" })).toHaveCount(0);
    await capture(page, "settings-listening");

    // Muted from anywhere - here the route the tray and the indicators will use - reaches both.
    const mute = await fetch(`${daemon.baseURL}/api/voice/mute`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ muted: true }),
    });
    expect(mute.status).toBe(200);
    await expect(modeLine(peer)).toContainText("Muted");
    await expect(modeLine(page)).toContainText("Muted");
    await fetch(`${daemon.baseURL}/api/voice/mute`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ muted: false }),
    });
    await expect(modeLine(peer)).toContainText("Listening");
    expect(peerNavigations, "every change reached the second window without a reload").toBe(0);

    // Off again, with the peer reading the Voice family. Its next Setup read is held, so the rows
    // it holds are the ones read while voice was on: the live flag alone must take the family,
    // its row and its repair button off the page, with no reload.
    await peer.goto(`${daemon.baseURL}/#/settings/setup`);
    await openSetupFamily(peer, "voice");
    await expect(setupRow(peer, "dependency-voice-model")).toBeVisible();
    await peer.route("**/api/setup/checks*", () => { /* held: never answered */ });
    peerNavigations = 0;
    await openFeatureFlagsAdvanced(page, daemon.baseURL);
    await flagToggle(page).click();
    await expect(flagToggle(page)).toHaveAccessibleName("Voice addressing: off");
    await expect(peer.locator("#setup-family-voice")).toHaveCount(0);
    await expect(setupRow(peer, "dependency-voice-model")).toHaveCount(0);
    await expect(peer.locator("#setup-family-agents")).toHaveAttribute("aria-current", "true");
    await expect(voiceTab(peer)).toHaveCount(0);
    expect(peerNavigations, "the family left the second window without a reload").toBe(0);
    await capture(peer, "setup-voice-off");
    await expect.poll(async () => (await fetch(`${daemon.baseURL}/api/voice/config`)).status).toBe(404);
  } finally {
    listener?.stop();
  }
});

// A refused settings write. The refusal is scripted in the browser, so the daemon is untouched by
// it and the stored state shows what reached it.
test("a refused Voice settings write rolls the control back and says why", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  const voiceOn = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "voice", enabled: true }),
  });
  expect(voiceOn.ok).toBe(true);

  // Settings > Voice: the daemon refuses every config write.
  await page.goto(`${daemon.baseURL}/#/settings/voice`);
  const panel = page.getByRole("tabpanel", { name: "Voice" });
  const length = panel.getByRole("combobox", { name: "Cancel window" });
  const planForms = panel.getByRole("checkbox", { name: "Plan forms by voice" });
  await expect(length).toHaveValue("4");
  let refusedWrites = 0;
  await page.route("**/api/voice/config", async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    refusedWrites++;
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "save_failed" }) });
  });
  await length.selectOption("8");
  await expect(panel.getByText("That change didn't stick: save_failed")).toBeVisible();
  await expect(length, "the length returns to the value the daemon holds").toHaveValue("4");
  await openSpokenRepliesSection(page, "Answers");
  // A click, not `uncheck()`: the switch is meant to spring back, which `uncheck()` reports as an error.
  await planForms.click();
  await expect(planForms, "the switch returns to the value the daemon holds").toBeChecked();
  expect(refusedWrites).toBe(2);
  expect(await voiceConfig(daemon)).toMatchObject({ cancelWindow: { enabled: true, seconds: 4 } });
  await capture(page, "settings-write-refused");

  await page.unroute("**/api/voice/config");
  await openVoiceTab(page, "Listening");
  await length.selectOption("6");
  await expect.poll(async () => (await voiceConfig(daemon)).cancelWindow.seconds).toBe(6);
  await expect(panel.getByText(/That change didn't stick/)).toHaveCount(0);
  await expect(length).toHaveValue("6");
});

// Two edits while the first is still being saved: the first is held and then refused, the second
// is kept. The panel must end on what the daemon holds - the first edit gone, the second shown -
// rather than letting the first answer roll the panel back over the second.
test("Voice settings edits are saved in order, and a refused first edit leaves a kept second one on screen", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  const voiceOn = await fetch(`${daemon.baseURL}/api/feature-flags`, {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "voice", enabled: true }),
  });
  expect(voiceOn.ok).toBe(true);
  await page.goto(`${daemon.baseURL}/#/settings/voice`);
  const panel = page.getByRole("tabpanel", { name: "Voice" });
  const length = panel.getByRole("combobox", { name: "Cancel window" });
  const planForms = panel.getByRole("checkbox", { name: "Plan forms by voice" });
  await expect(length).toHaveValue("4");
  await openSpokenRepliesSection(page, "Answers");
  await expect(planForms).toBeChecked();
  await openVoiceTab(page, "Listening");

  // The first write is held until released, then refused. Every later one reaches the daemon.
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const writes: Array<{ body: unknown; at: number }> = [];
  let firstAnsweredAt = Number.POSITIVE_INFINITY;
  await page.route("**/api/voice/config", async (route) => {
    const request = route.request();
    if (request.method() !== "PUT") return route.continue();
    writes.push({ body: request.postDataJSON(), at: Date.now() });
    if (writes.length === 1) {
      await held;
      firstAnsweredAt = Date.now();
      await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "save_failed" }) });
      return;
    }
    await route.continue();
  });

  await length.selectOption("8");
  await expect.poll(() => writes.length).toBe(1);
  await expect(length, "the first edit shows while it is being saved").toHaveValue("8");
  await openSpokenRepliesSection(page, "Answers");
  await planForms.click();
  await expect(planForms, "the second edit shows at once too").not.toBeChecked();
  await openVoiceTab(page, "Listening");
  await expect(length).toHaveValue("8");

  release();
  await expect(panel.getByText("That change didn't stick: save_failed")).toBeVisible();
  await expect(length, "the refused first edit leaves the panel").toHaveValue("4");
  await openSpokenRepliesSection(page, "Answers");
  await expect(planForms, "the kept second edit stays on screen").not.toBeChecked();
  await openVoiceTab(page, "Listening");
  await expect.poll(async () => (await voiceConfig(daemon)).planFormsByVoice).toBe(false);
  expect((await voiceConfig(daemon)).cancelWindow.seconds, "the daemon never took the refused edit").toBe(4);
  // In order, one at a time: the second request left only after the first was answered.
  expect(writes[1]!.at).toBeGreaterThanOrEqual(firstAnsweredAt);
  await capture(page, "settings-edits-in-order");

  // Another window disables cancellation before this window's numeric selection reaches the daemon.
  await page.route("**/api/voice/config", async route => {
    if (route.request().method() === "PUT") {
      const off = await page.request.put(route.request().url(), { data: { cancelWindow: { enabled: false } } });
      expect(off.ok()).toBe(true);
    }
    await route.fallback();
  });
  await length.selectOption("6");
  await expect.poll(async () => (await voiceConfig(daemon)).cancelWindow).toEqual({ enabled: true, seconds: 6 });
  expect(writes.map(write => write.body)).toEqual([
    { cancelWindow: { enabled: true, seconds: 8 } }, { planFormsByVoice: false },
    { cancelWindow: { enabled: true, seconds: 6 } },
  ]);
  await expect(panel.getByText(/That change didn't stick/)).toHaveCount(0);
  await openSpokenRepliesSection(page, "Answers");
  await expect(planForms).not.toBeChecked();
});

test("Voice form fill needs explicit opt-in and stops an in-flight turn on a live peer", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { muted: false } })).ok()).toBe(true);
  await page.goto(daemon.baseURL + "/#/settings/feature-flags");
  const master = page.getByRole("checkbox", { name: /Enable all feature flags/ });
  await master.click();
  // Fixture daemons start with Copilot and Achievements switched off, and `enableVoice` switched
  // prefix recovery and card fill off, so Enable all asks first.
  await page.getByRole("dialog", { name: "Enable all feature flags" }).getByRole("button", { name: "Keep them off" }).click();
  await expect(master).toBeEnabled();
  await expect(master).toBeChecked();
  const filter = page.getByRole("textbox", { name: "Filter feature flags" });
  await filter.fill("Voice form fill");
  const row = page.locator('[data-anchor="feature-flags/voice-form-fill"]');
  await expect(row).toContainText("Opt-in: Enable all leaves this off");
  await expect(row).toContainText("model providers can receive");
  await expect(row).toContainText("standalone send commands locally");
  await expect(row).toContainText("If you pause before finishing a send command, a provider may receive the partial speech.");
  const toggle = row.getByRole("button", { name: /^Voice form fill:/ });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(toggle).toBeInViewport();
  // Chromium can keep both pages focused. Release the Settings editor before
  // the new dashboard reports the most recent focus transition.
  const focusedWithoutEditor = (dashboard: Page) => dashboard.waitForResponse(response => {
    if (!response.ok() || !response.url().endsWith("/api/voice/open-cards")) return false;
    const report = response.request().postDataJSON();
    return report.focused && !report.dictationTarget;
  });
  const released = focusedWithoutEditor(page);
  await toggle.focus();
  await expect(toggle).toBeFocused();
  await released;
  const listener = await beListener(daemon);
  const peer = await page.context().newPage();
  try {
    const focus = focusedWithoutEditor(peer);
    await peer.goto(daemon.baseURL + "/#/fleet");
    await peer.bringToFront();
    await focus;
    await expect.poll(() => peer.evaluate(() => document.hasFocus())).toBe(true);
    await expect(filter).not.toBeFocused();
    let navigations = 0;
    peer.on("framenavigated", frame => { if (frame === peer.mainFrame()) navigations++; });
    const dialog = peer.getByRole("dialog", { name: "Dispatch an agent" });
    expect((await say(daemon, "Dispatch before opt in")).ok).toBe(true);
    await expect(filter).toHaveValue("Voice form fill");
    expect(formTurns(daemon)).toHaveLength(0);
    await expect(dialog).toHaveCount(0);
    await capture(page, "voice-form-before-opt-in");
    const ready = offered(peer);
    await toggle.click();
    await peer.bringToFront();
    await ready;
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await say(daemon, "Dispatch slow task");
    await expectContentClearsBorder(dialog);
    const status = dialog.getByRole("status", { name: "Voice form fill" });
    await expect(status).toContainText("Filling draft");
    await expect.poll(() => formTurns(daemon).length).toBe(1);
    await capture(peer, "voice-form-peer-filling");
    const disabled = peer.waitForResponse(r => r.ok() && r.url().endsWith("/api/voice/open-cards") && !r.request().postDataJSON().formTargets);
    // Keep the receiving dashboard focused. A foreground Settings click can
    // retire the binding through window blur before the flag event arrives.
    expect(await peer.evaluate(() => document.hasFocus())).toBe(true);
    await toggle.evaluate(button => button.click());
    await disabled;
    expect(await peer.evaluate(() => document.hasFocus())).toBe(true);
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(status).toBeHidden();
    releaseTurn(daemon);
    const field = dialog.getByPlaceholder("What should this agent do?");
    await field.focus();
    await say(daemon, "Dispatch ordinary typing");
    await expect(field).toHaveValue("Dispatch ordinary typing");
    await field.fill("Edited manually after disabling voice fill");
    await expect(field).toHaveValue("Edited manually after disabling voice fill");
    await capture(peer, "voice-form-peer-disabled");
    expect(formTurns(daemon)).toHaveLength(1);
    expect(navigations).toBe(0);
  } finally {
    listener.stop();
    await peer.close();
  }
});
