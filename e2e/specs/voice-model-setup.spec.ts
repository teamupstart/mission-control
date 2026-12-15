import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/voice-model.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectRowStatus, openSetupFamily, setupRow } from "../fixtures/setup-panel.ts";
import { beListener, sendHello, voiceToken, type Listener, type ModelServer } from "../fixtures/voice.ts";

// Voice addressing's speech model and microphone in Setup (Phase 8), end to end: the Voice family's
// speech model row reads missing, Download shows a progress bar with its figures and Cancel and
// then reads verified with the files on disk; a corrupt file reads as the error with Retry; Cancel
// removes what was written; a file edited on disk without changing its size is refused at the next
// start. The microphone row reads "Not checked yet" until a listener reports, and Voice settings
// offers the built-in microphone, the system default and the listener's own devices.
//
// No spec downloads the real model: `startModelServer` stands in for Hugging Face with three small
// files and a manifest pinning them, and the daemon is pointed at both through `daemonEnv`.

const EVIDENCE = process.env.MC_E2E_EVIDENCE ? artifactsDir("voice-model-setup") : null;

async function capture(window: Page, name: string): Promise<void> {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await window.screenshot({ path: `${EVIDENCE}${name}.png`, fullPage: true });
}

async function put(daemon: DaemonHandle, path: string, body: unknown): Promise<void> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(response.ok, `PUT ${path}`).toBe(true);
}

/** Voice, on the FluidAudio backend this phase publishes a model for. */
async function enableVoice(daemon: DaemonHandle): Promise<void> {
  await put(daemon, "/api/feature-flags", { kind: "flag", id: "voice", enabled: true });
  await put(daemon, "/api/voice/config", { backend: "fluidaudio" });
}

async function openVoiceSetup(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(page, "voice");
}

const MODEL_ROW = "dependency-voice-model";
const MICROPHONE_ROW = "dependency-voice-microphone";

function revisionDir(daemon: DaemonHandle, models: ModelServer): string {
  return join(daemon.home, "voice", "models", "fluidaudio", models.manifest.revision);
}

test("the speech model downloads with visible progress, verifies, and is kept in the state home", async ({ dashboard: page, daemon, models }) => {
  await enableVoice(daemon);
  await openVoiceSetup(page, daemon);
  const row = setupRow(page, MODEL_ROW);

  await expectRowStatus(page, MODEL_ROW, "Missing");
  await expect(row).toContainText("Voice speech model");
  await expect(row).toContainText("Lets Mission Control hear spoken names and messages on this machine.");
  await expect(row).toContainText("4.0 MiB from Hugging Face");
  await expect(page.locator("#setup-family-voice")).toHaveAccessibleName("Voice: 0 of 2 ready");
  await capture(page, "model-missing");

  // Download, with the large file held half-way so the bar can be read mid-flight.
  models.serve(models.largeFile, "hold");
  await row.getByRole("button", { name: "Download" }).click();
  const bar = row.getByRole("progressbar", { name: "Downloading the speech model" });
  await expect(bar).toBeVisible();
  await expect(row.getByText("Downloading", { exact: true })).toBeVisible();
  await expect(row).toContainText("2.0 MiB of 4.0 MiB");
  await expect(bar).toHaveAttribute("aria-valuenow", "49");
  await expect(row.getByRole("button", { name: "Cancel" })).toBeVisible();
  await capture(page, "model-downloading");

  models.release();
  await expectRowStatus(page, MODEL_ROW, "Ready");
  // The path is shown from `~` when it is under the home, which a fixture daemon's state home is.
  await expect(row).toContainText(`voice/models/fluidaudio/${models.manifest.revision} · checksum verified`);
  await expect(row.getByRole("progressbar")).toHaveCount(0);
  await expect(page.locator("#setup-family-voice")).toHaveAccessibleName("Voice: 1 of 2 ready");
  for (const file of models.manifest.files) {
    expect(existsSync(join(revisionDir(daemon, models), file.path)), file.path).toBe(true);
  }
  await capture(page, "model-verified");
});

test("switching the backend updates the verified model in Voice Setup", async ({ dashboard: page, daemon, models }) => {
  await enableVoice(daemon);
  await page.addInitScript(() => Object.defineProperty(window, "missionDesktop", { value: {
    ...window.missionDesktop, isDesktop: true, onOpenSettings: () => () => {},
  }, configurable: true }));
  await page.reload();
  expect(await sendHello(daemon, { backend: "fluidaudio" })).toBe(200);
  await openVoiceSetup(page, daemon);
  const row = setupRow(page, MODEL_ROW);
  await row.getByRole("button", { name: "Download" }).click();
  await expectRowStatus(page, MODEL_ROW, "Ready");
  await expect(row).toContainText(`voice/models/fluidaudio/${models.manifest.revision}`);
  await expect(page.getByRole("button", { name: "Voice: listening. Mute", exact: true })).toBeVisible();

  await put(daemon, "/api/voice/config", { backend: "sherpa-onnx" });
  expect(await sendHello(daemon, { backend: "fluidaudio" })).toBe(409);
  await expectRowStatus(page, MODEL_ROW, "Missing");
  await expect(page.getByRole("button", { name: "Voice: not listening. Open Setup", exact: true })).toBeVisible();
  await row.getByRole("button", { name: "Download" }).click();
  await expectRowStatus(page, MODEL_ROW, "Ready");
  await expect(row).toContainText(`voice/models/sherpa-onnx/${models.manifest.revision} · checksum verified`);
  await expect(page.getByRole("button", { name: "Voice: not listening. Open Setup", exact: true })).toBeVisible();
  await capture(page, "sherpa-model-verified");

  await put(daemon, "/api/voice/config", { backend: "fluidaudio" });
  await expect(row).toContainText(`voice/models/fluidaudio/${models.manifest.revision} · checksum verified`);
});

test("a file that fails its checksum reads as the error with Retry, and Retry fetches only that file", async ({ dashboard: page, daemon, models }) => {
  await enableVoice(daemon);
  await openVoiceSetup(page, daemon);
  const row = setupRow(page, MODEL_ROW);
  await expectRowStatus(page, MODEL_ROW, "Missing");

  models.serve(models.smallFile, "corrupt");
  await row.getByRole("button", { name: "Download" }).click();
  await expectRowStatus(page, MODEL_ROW, "Needs setup");
  await expect(row).toContainText(`The download of ${models.smallFile} did not match its checksum and was deleted.`);
  const retry = row.getByRole("button", { name: "Retry" });
  await expect(retry).toBeVisible();
  expect(existsSync(join(revisionDir(daemon, models), models.smallFile))).toBe(false);
  await capture(page, "model-checksum-failed");

  models.serve(models.smallFile, "ok");
  models.requests.length = 0;
  await retry.click();
  await expectRowStatus(page, MODEL_ROW, "Ready");
  await expect(row).toContainText("checksum verified");
  expect(models.requests, "the two files that verified were kept").toEqual([models.smallFile]);
});

test("Cancel stops the download, removes what it wrote, and the row reads missing again", async ({ dashboard: page, daemon, models }) => {
  await enableVoice(daemon);
  await openVoiceSetup(page, daemon);
  const row = setupRow(page, MODEL_ROW);

  models.serve(models.largeFile, "hold");
  await row.getByRole("button", { name: "Download" }).click();
  await expect(row.getByRole("progressbar", { name: "Downloading the speech model" })).toBeVisible();
  await expect(row).toContainText("2.0 MiB of 4.0 MiB");
  await row.getByRole("button", { name: "Cancel" }).click();

  await expectRowStatus(page, MODEL_ROW, "Missing");
  await expect(row.getByRole("button", { name: "Download" })).toBeVisible();
  await expect(row.getByRole("progressbar")).toHaveCount(0);
  expect(existsSync(revisionDir(daemon, models)), "nothing of the cancelled download is left").toBe(false);
});

test("a model file edited on disk without changing its size is refused at the next start", async ({ dashboard: page, daemon, models }) => {
  test.setTimeout(120_000);
  await enableVoice(daemon);
  await openVoiceSetup(page, daemon);
  const row = setupRow(page, MODEL_ROW);
  await row.getByRole("button", { name: "Download" }).click();
  await expectRowStatus(page, MODEL_ROW, "Ready");

  // Same size, one byte different: only hashing the file again can tell.
  await daemon.shutdown();
  const target = join(revisionDir(daemon, models), models.largeFile);
  const bytes = readFileSync(target);
  bytes[1234] = bytes[1234]! ^ 0x01;
  writeFileSync(target, bytes);
  await daemon.restart();

  await openVoiceSetup(page, daemon);
  await expectRowStatus(page, MODEL_ROW, "Needs setup");
  await expect(row).toContainText(`${models.largeFile} does not match its pinned SHA-256 checksum. Download it again.`);
  await capture(page, "model-tampered");

  models.requests.length = 0;
  await row.getByRole("button", { name: "Retry" }).click();
  await expectRowStatus(page, MODEL_ROW, "Ready");
  expect(models.requests, "only the edited file is fetched again").toEqual([models.largeFile]);
});

test("the microphone row reads not checked until a listener reports, and the input device offers the listener's devices", async ({ dashboard: page, daemon }) => {
  let listener: Listener | null = null;
  try {
    await enableVoice(daemon);

    await page.goto(`${daemon.baseURL}/#/settings/voice`);
    const panel = page.getByRole("tabpanel", { name: "Voice" });
    const input = panel.getByRole("combobox", { name: "Input device" });
    await expect(input).toHaveValue("built-in");
    await expect(input.getByRole("option")).toHaveText(["Built-in microphone", "macOS default input"]);
    await expect(panel).toContainText("Other inputs are listed while the listener is running.");

    await openVoiceSetup(page, daemon);
    const microphone = setupRow(page, MICROPHONE_ROW);
    await expectRowStatus(page, MICROPHONE_ROW, "Unknown");
    await expect(microphone).toContainText("Microphone access");
    await expect(microphone).toContainText("Not checked yet.");
    await expect(microphone).toContainText("System Settings > Privacy & Security > Microphone");
    await capture(page, "microphone-not-checked");

    listener = await beListener(daemon, {
      backend: "fluidaudio",
      devices: [
        { id: "BuiltInMicrophoneDevice", name: "MacBook Pro Microphone", builtIn: true },
        { id: "usb-desk-mic", name: "Desk USB microphone", builtIn: false },
      ],
    });
    await microphone.getByRole("button", { name: "Check again" }).click();
    await expectRowStatus(page, MICROPHONE_ROW, "Ready");
    await expect(microphone).toContainText("Allowed, as the voice listener reports");
    await capture(page, "microphone-allowed");

    await page.goto(`${daemon.baseURL}/#/settings/voice`);
    await expect(input.getByRole("option")).toHaveText(
      ["Built-in microphone", "macOS default input", "MacBook Pro Microphone (built in)", "Desk USB microphone"],
      { timeout: 15_000 },
    );
    await expect(panel).not.toContainText("Other inputs are listed while the listener is running.");
    await input.selectOption("usb-desk-mic");
    await expect.poll(async () => {
      const response = await fetch(`${daemon.baseURL}/api/voice/config`);
      return ((await response.json()) as { config: { inputDevice: string } }).config.inputDevice;
    }).toBe("usb-desk-mic");
    await capture(page, "input-device");
    await page.reload();
    await expect(input).toHaveValue("usb-desk-mic");
  } finally {
    listener?.stop();
  }
});

test("desktop Setup asks for microphone access, reflects a shell grant and offers System Settings after denial", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  const report = async (microphone: string) => {
    const response = await fetch(daemon.baseURL + "/voice/shell-report", {
      method: "POST",
      headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
      body: JSON.stringify({ microphone, capabilities: { microphone: { available: microphone === "granted" } } }),
    });
    expect(response.ok).toBe(true);
  };
  let repairs = 0;
  let checks = 0;
  await page.exposeFunction("fixtureCheckMicrophone", async () => {
    checks++;
    await report("granted");
    return "checked";
  });
  await page.exposeFunction("fixtureMicrophone", async () => {
    repairs++;
    if (repairs === 1) await report("granted");
  });
  await page.addInitScript(() => {
    Object.defineProperty(window, "missionDesktop", {value: {
      ...window.missionDesktop, onOpenSettings: () => () => {}, fixVoiceMicrophone: () => Reflect.get(window, "fixtureMicrophone")(),
      checkVoiceMicrophone: () => Reflect.get(window, "fixtureCheckMicrophone")(),
    }, configurable: true});
  });
  await page.reload(); // Install the fixture preload before hash-only Settings navigation.
  await report("not-determined");
  await openVoiceSetup(page, daemon);
  const row = setupRow(page, MICROPHONE_ROW);
  const ask = row.getByRole("button", {name: "Ask macOS"});
  await expect(ask).toHaveAccessibleDescription("Ask macOS to allow Mission Control to use the microphone");
  await ask.click();
  await expectRowStatus(page, MICROPHONE_ROW, "Ready");
  await expect(row).toContainText("Allowed, as the desktop app reports");
  await report("denied");
  await expectRowStatus(page, MICROPHONE_ROW, "Needs setup");
  await expect(row.getByRole("button", {name: "Check again"})).toBeVisible();
  const settings = row.getByRole("button", {name: "Open System Settings"});
  await expect(settings).toHaveAccessibleDescription("Open the macOS Microphone privacy pane");
  await settings.click();
  await expect.poll(() => repairs).toBe(2);
  await expect(settings).toBeEnabled();
  await capture(page, "shell-microphone-denied");
  await page.goto(daemon.baseURL + "/#/settings/voice");
  await expect(page.getByRole("status", { name: "Voice mode" })).toContainText("microphone access is denied");
  await openVoiceSetup(page, daemon);
  await row.getByRole("button", {name: "Check again"}).click();
  await expectRowStatus(page, MICROPHONE_ROW, "Ready");
  await expect(row).toContainText("Allowed, as the desktop app reports");
  expect(checks).toBe(1);
  expect(repairs).toBe(2);
});

test("desktop Setup explains an unavailable microphone controller and hides actions on an unsupported desktop", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await page.addInitScript(() => {
    const supported = sessionStorage.getItem("unsupportedDesktop") !== "1";
    Object.defineProperty(window, "missionDesktop", {value: {
      ...window.missionDesktop, isDesktop: true, onOpenSettings: () => () => {},
      fixVoiceMicrophone: supported ? () => new Promise(resolve =>
        window.addEventListener("voice-controller-unavailable", () => resolve("unavailable"), { once: true })) : undefined,
    }, configurable: true});
  });
  await page.reload();
  await openVoiceSetup(page, daemon);
  const row = setupRow(page, MICROPHONE_ROW);
  const ask = row.getByRole("button", {name: "Ask macOS"});
  await ask.click();
  await expect(ask).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("voice-controller-unavailable")));
  await expect(row.getByRole("alert")).toContainText("Desktop microphone controls are unavailable");
  await capture(page, "controller-unavailable");
  await page.evaluate(() => sessionStorage.setItem("unsupportedDesktop", "1"));
  await page.reload();
  await openSetupFamily(page, "voice");
  await expect(row).toContainText("Microphone controls are unavailable in this desktop app.");
  await expect(ask).toHaveCount(0);
  await expect(row.getByRole("button", {name: "Check again"})).toBeVisible();
});

function watchPracticeWrites(page: Page): string[] {
  const writes: string[] = [];
  page.on("request", request => {
    if (!["GET", "HEAD"].includes(request.method()) && /\/api\/(feature-flags|voice\/config|voice\/model\/download|tours\/voice-practice\/start)$/.test(request.url())) {
      writes.push(request.url());
    }
  });
  return writes;
}

test("practice links both saved preferences to Settings > Voice while off and keeps the selected control through activation", async ({ page, daemon, models }) => {
  await enableVoice(daemon);
  await put(daemon, "/api/voice/config", { listeningMode: "push-to-talk", speech: { playback: false } });
  await put(daemon, "/api/feature-flags", { kind: "flag", id: "voice", enabled: false });
  expect((await page.request.get(daemon.baseURL + "/api/voice/config")).status()).toBe(404);
  const preferences = await page.request.get(daemon.baseURL + "/api/tours/voice-practice/preferences");
  expect(await preferences.json()).toEqual({ listeningMode: "push-to-talk", playback: false });
  const writes = watchPracticeWrites(page);
  await page.goto(daemon.baseURL + "/#/voice/practice");
  await expect(page.getByRole("heading", { name: "Voice addressing is off" })).toBeVisible();
  const mode = page.getByRole("button", { name: "Listening mode · Push-to-talk" });
  const replies = page.getByRole("button", { name: "Speak replies aloud · Off" });
  for (const preference of [mode, replies]) {
    await expect(preference).toBeVisible();
    await expect(preference).toBeInViewport({ ratio: 1 });
  }
  await capture(page, "practice-disabled-links");
  const back = page.getByRole("button", { name: "Return to voice practice" });
  const enable = page.getByRole("button", { name: "Turn on Voice addressing" });
  await mode.click();
  await expect(page).toHaveURL(/#\/settings\/voice$/);
  const listening = page.getByRole("combobox", { name: "Listening mode" });
  await expect(listening).toHaveValue("push-to-talk");
  await expect(listening).toBeDisabled();
  await expect(page.locator('[data-anchor="voice/listening-mode"]')).toHaveClass(/settings-flash/);
  await expect(enable).toBeEnabled();
  await expect(listening).toBeInViewport({ ratio: 1 });
  await expect(back).toBeInViewport({ ratio: 1 });
  await capture(page, "practice-off-listening");
  await back.click();
  await replies.click();
  await expect(page).toHaveURL(/#\/settings\/voice$/);
  const playback = page.getByRole("checkbox", { name: "Speak replies aloud" });
  await expect(playback).toBeDisabled();
  await expect(playback).not.toBeChecked();
  await expect(page.locator('[data-anchor="voice/speech-playback"]')).toHaveClass(/settings-flash/);
  await expect(enable).toBeEnabled();
  await capture(page, "practice-off-replies");
  expect(writes).toEqual([]);
  await enable.click();
  await expect(playback).toBeEnabled();
  await expect(playback).not.toBeChecked();
  await expect(page.getByRole("tab", { name: "Spoken replies", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator('[data-anchor="voice/speech-playback"]')).toBeInViewport();
  await capture(page, "practice-activated-replies");
  await back.click();
  await expect(mode).toBeVisible();
  await expect(replies).toBeVisible();
  expect(writes).toEqual([daemon.baseURL + "/api/feature-flags"]);
  expect(models.requests).toEqual([]);
});

test("a rejected Voice activation leaves Voice off and allows retry from Setup without losing the saved step", async ({ dashboard: page, daemon, models }) => {
  // Use the fixture's live capture backend even on hosts that default to recording-only Sherpa.
  await enableVoice(daemon);
  await put(daemon, "/api/feature-flags", { kind: "flag", id: "voice", enabled: false });
  const progress = { passed: ["address"], skipped: ["cancel"], finished: false };
  await page.evaluate(saved => localStorage.setItem("mission-control.voice-practice.progress", JSON.stringify(saved)), progress);
  await page.goto(daemon.baseURL + "/#/voice/practice");
  const step = page.getByText("Practice voice · step 3 of 9");
  await expect(step).toBeVisible();
  const setup = page.getByRole("button", { name: "Open Voice setup" });
  await expect(setup).toHaveAccessibleDescription(/speech model and microphone/);
  await setup.click();
  const enable = page.getByRole("button", { name: "Turn on Voice addressing" });
  const error = page.getByRole("alert").filter({ hasText: "Voice activation refused" });
  let attempts = 0;
  await page.route("**/api/feature-flags", route => {
    if (route.request().method() !== "PUT") return route.continue();
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 503, json: { error: "Voice activation refused" } });
    return route.continue();
  });
  await enable.click();
  await expect(error).toBeVisible();
  await expect(enable).toBeEnabled();
  await expect(page.getByText("Voice addressing is off", { exact: true })).toBeVisible();
  await expect(setupRow(page, MODEL_ROW)).toHaveCount(0);
  expect((await page.request.get(daemon.baseURL + "/api/voice/config")).status()).toBe(404);
  expect(attempts).toBe(1);
  await capture(page, "practice-activation-refused");
  await enable.click();
  await expectRowStatus(page, MODEL_ROW, "Missing");
  await expect(error).toHaveCount(0);
  expect(attempts).toBe(2);
  await page.getByRole("button", { name: "Return to voice practice" }).click();
  await expect(page.getByRole("heading", { name: "Download the speech model" })).toBeVisible();
  await expect(step).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("mission-control.voice-practice.progress"))).toBe(JSON.stringify(progress));
  expect(models.requests).toEqual([]);
});

test("a failed optional preference read keeps Voice setup available and can be retried", async ({ page, daemon }) => {
  const route = "**/api/tours/voice-practice/preferences";
  await page.route(route, request => request.fulfill({ status: 503 }));
  await page.goto(daemon.baseURL + "/#/voice/practice");
  await expect(page.getByText(/Couldn’t read saved preferences/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Voice setup" })).toBeEnabled();
  await expect(page.getByText(/Listening mode ·/)).toHaveCount(0);
  await page.unroute(route);
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByText("Listening mode · Always-on", { exact: true })).toBeVisible();
  await expect(page.getByText("Speak replies aloud · On", { exact: true })).toBeVisible();
});

test("enabled Voice with a failed config read can retry saved choices while setup stays available", async ({ page, daemon, models }) => {
  await enableVoice(daemon);
  await put(daemon, "/api/voice/config", { listeningMode: "push-to-talk", speech: { playback: false } });
  const writes = watchPracticeWrites(page);
  const preferences = "**/api/tours/voice-practice/preferences";
  await page.route("**/api/voice/config", route => route.fulfill({ status: 503 }));
  await page.route(preferences, route => route.fulfill({ status: 503 }));
  const failed = page.waitForResponse(response => response.url().endsWith("/api/voice/config") && response.status() === 503);
  await page.goto(daemon.baseURL + "/#/voice/practice");
  await failed;
  const setup = page.getByRole("button", { name: "Open Voice setup" });
  await expect(page.getByRole("heading", { name: "Download the speech model" })).toBeVisible();
  await expect(page.getByText(/Couldn’t read saved preferences/)).toBeVisible();
  await expect(setup).toBeEnabled();
  await capture(page, "practice-enabled-retry");
  await page.unroute(preferences);
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByRole("button", { name: "Listening mode · Push-to-talk" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Speak replies aloud · Off" })).toBeVisible();
  await expect(page.getByText(/Couldn’t read saved preferences/)).toHaveCount(0);
  await capture(page, "practice-enabled-recovered");
  await setup.click();
  await expectRowStatus(page, MODEL_ROW, "Missing");
  expect(writes).toEqual([]);
  expect(models.requests).toEqual([]);
});

test("direct practice waits for the snapshot and opens Setup > Voice before enabling Voice addressing", async ({ page, daemon, models }) => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/events", async route => {
    await held;
    await route.continue();
  });
  const writes = watchPracticeWrites(page);
  await page.goto(daemon.baseURL + "/#/voice/practice", { waitUntil: "domcontentloaded" });
  try {
    await expect(page.getByRole("heading", { name: "Checking Voice" })).toBeVisible();
    await expect(page.getByRole("list", { name: "What to say" })).toHaveCount(0);
    await capture(page, "practice-checking");
  } finally {
    release();
  }
  await expect(page.getByRole("heading", { name: "Voice addressing is off" })).toBeVisible();
  await expect(page.getByText("Listening mode · Always-on", { exact: true })).toBeVisible();
  await expect(page.getByText("Speak replies aloud · On", { exact: true })).toBeVisible();
  await capture(page, "practice-disabled-default-links");
  const open = page.getByRole("button", { name: "Open Voice setup" });
  await expect(open).toBeVisible();
  await open.click();
  await page.mouse.move(0, 0);
  await expect(page).toHaveURL(/#\/settings\/setup$/);
  const family = page.getByRole("navigation", { name: "Setup families" }).getByRole("button", { name: /^Voice(:|$)/ });
  await expect(family).toHaveAttribute("aria-current", "true");
  const enable = page.getByRole("button", { name: "Turn on Voice addressing" });
  await expect(enable).toBeEnabled();
  await expect(setupRow(page, MODEL_ROW)).toHaveCount(0);
  await expect(setupRow(page, MICROPHONE_ROW)).toHaveCount(0);
  const back = page.getByRole("button", { name: "Return to voice practice" });
  await expect(back).toBeVisible();
  await capture(page, "practice-disabled-setup");
  await back.click();
  await expect(page.getByRole("heading", { name: "Voice addressing is off" })).toBeVisible();
  await open.click();
  await expect(enable).toBeEnabled();
  expect(writes).toEqual([]);
  await enable.click();
  await expectRowStatus(page, MODEL_ROW, "Missing");
  await expectRowStatus(page, MICROPHONE_ROW, "Unknown");
  await expect(family).toHaveAttribute("aria-current", "true");
  await expect(back).toBeVisible();
  expect(writes).toEqual([daemon.baseURL + "/api/feature-flags"]);
  expect(models.requests).toEqual([]);
});

test("practice waits for an explicit model download and microphone access, then resumes the saved step", async ({ dashboard: page, daemon, models }) => {
  await enableVoice(daemon);
  const progress = JSON.stringify({ passed: ["address"], skipped: ["cancel"], finished: false });
  await page.evaluate(saved => localStorage.setItem("mission-control.voice-practice.progress", saved), progress);
  const starts: string[] = [];
  page.on("request", request => {
    if (request.url().endsWith("/api/tours/voice-practice/start")) starts.push(request.url());
  });
  await page.goto(daemon.baseURL + "/#/voice/practice");
  await expect(page.getByRole("heading", { name: "Download the speech model" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Listening mode · Always-on/ })).toBeVisible();
  await expect(page.getByRole("list", { name: "What to say" })).toHaveCount(0);
  await capture(page, "practice-missing-model");
  await page.getByRole("button", { name: "Open Voice setup" }).click();
  await expect(page.getByRole("navigation", { name: "Setup families" }).getByRole("button", { name: /^Voice:/ })).toHaveAttribute("aria-current", "true");
  await expectRowStatus(page, MODEL_ROW, "Missing");
  await expectRowStatus(page, MICROPHONE_ROW, "Unknown");
  await capture(page, "practice-setup");
  expect(models.requests).toHaveLength(0);
  models.serve(models.largeFile, "hold");
  await setupRow(page, MODEL_ROW).getByRole("button", { name: "Download" }).click();
  await expect(setupRow(page, MODEL_ROW)).toContainText("2.0 MiB of 4.0 MiB");
  await page.getByRole("button", { name: "Return to voice practice" }).click();
  await expect(page.getByRole("heading", { name: "Downloading the speech model" })).toBeVisible();
  models.release();
  await expect(page.getByRole("heading", { name: "Waiting for the voice listener" })).toBeVisible();
  expect(await sendHello(daemon, { backend: "fluidaudio", microphone: "denied" })).toBe(200);
  await expect(page.getByRole("heading", { name: "Microphone access is denied" })).toBeVisible();
  await capture(page, "practice-denied");
  expect(await page.evaluate(() => localStorage.getItem("mission-control.voice-practice.progress"))).toBe(progress);
  expect(starts).toEqual([]);
  expect(await sendHello(daemon, { backend: "fluidaudio" })).toBe(200);
  await expect(page.getByRole("heading", { name: "Focus, then dictate" })).toBeVisible();
  await expect(page.getByRole("listitem", { name: /Say the name first: passed/ })).toBeVisible();
  await expect(page.getByRole("listitem", { name: /Cancel before it sends: skipped/ })).toBeVisible();
  await expect.poll(() => starts.length).toBe(1);
  await capture(page, "practice-resumed");
});

test("practice explains the recording-only backend before suggesting a download", async ({ dashboard: page, daemon, models }) => {
  await enableVoice(daemon);
  await put(daemon, "/api/voice/config", { backend: "sherpa-onnx" });
  await page.goto(daemon.baseURL + "/#/voice/practice");
  await expect(page.getByRole("heading", { name: "Live microphone capture is unavailable" })).toBeVisible();
  await expect(page.getByRole("main")).toContainText("Sherpa processes recordings only");
  await expect(page.getByRole("main")).toContainText("Apple silicon Mac");
  await expect(page.getByRole("button", { name: "Open Voice setup" })).toBeVisible();
  await capture(page, "practice-sherpa");
  expect(models.requests).toHaveLength(0);
});
