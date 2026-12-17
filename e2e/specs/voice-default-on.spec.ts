import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Page } from "@playwright/test";
import { WHATS_NEW_CARDS } from "../../src/server/whats-new-registry.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { bundleWhatsNewReleaseDaemon } from "../fixtures/feature-flags-build.ts";
import { openFeatureFlagsAdvanced } from "../fixtures/feature-flags-advanced.ts";
import { expectRowStatus, openSetupFamily, setupRow } from "../fixtures/setup-panel.ts";
import { expect, test } from "../fixtures/test.ts";
import { openSpokenRepliesSection, openVoiceTab } from "../fixtures/voice-settings.ts";

// The nine voice flags are default-on. An install that never chose gets Settings > Voice, the
// Setup family and the spoken-reply settings, and nothing listens, downloads or speaks: this
// daemon has no listener, which is also what a Linux, browser-only or headless install sees.
// Voice form fill stays an opt-in preview. Nothing in this spec stores a flag choice until the
// operator switches voice off.

const EVIDENCE = process.env.MC_E2E_EVIDENCE ? artifactsDir("voice-default-on") : null;
async function capture(page: Page, name: string): Promise<void> {
  if (!EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
}

const DEFAULT_ON = [
  "Voice addressing", "Voice first-preview hold", "Voice prefix recovery", "Voice card fill without a name",
  "Voice custom words", "Spoken inbox announcements", "Voice replies in the inbox", "Speaker overlay", "Spoken answer length",
];

const bundle = resolve("dist/server", `e2e-whats-new-voice-${process.pid}-${Date.now()}.mjs`);
test.beforeAll(() => bundleWhatsNewReleaseDaemon(bundle, "2.6.0"));
test.afterAll(() => rmSync(bundle, { force: true }));
test.use({ shippedFlagDefaults: true, daemonEnv: { MC_E2E_FEATURE_FLAGS_BUNDLE: bundle } });

test("an untouched install has voice on and inert: Settings, Setup and spoken replies show, nothing listens or downloads, and an explicit off hides it", async ({ dashboard: page, context, daemon }) => {
  test.setTimeout(120_000);
  expect(await (await fetch(`${daemon.baseURL}/api/feature-flags`)).json()).toEqual({ config: { enableAll: false, overrides: {} } });

  await openFeatureFlagsAdvanced(page, daemon.baseURL);
  for (const label of DEFAULT_ON) {
    await expect(page.getByRole("button", { name: `${label}: on`, exact: true }), `${label} is on with no stored choice`).toBeVisible();
  }
  await expect(page.locator("#feature-flags-advanced").getByRole("button", { name: /^Voice form fill:/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Voice form fill: off", exact: true }), "form fill still waits for its own consent").toBeVisible();
  await capture(page, "feature-flags-advanced");

  // Settings > Voice: available, and reading Not listening because no listener runs.
  await openVoiceTab(page, "Listening", daemon.baseURL);
  const modeLine = page.getByRole("status", { name: "Voice mode" });
  await expect(modeLine).toContainText("Not listening");
  await expect(modeLine).toContainText("no listener is running.");
  await expect(modeLine.getByRole("button", { name: "Open Setup" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Listening mode" })).toHaveValue("always-on");
  await capture(page, "settings-voice");

  // Spoken replies: the overlay, answer length and Replies settings are offered, with their defaults.
  await openVoiceTab(page, "Spoken replies");
  const replies = page.getByRole("region", { name: "Spoken replies" });
  await expect(replies.getByRole("checkbox", { name: "Speak replies aloud" })).toBeChecked();
  await openSpokenRepliesSection(page, "Names & captions");
  await expect(replies.getByRole("checkbox", { name: "Speaker overlay" })).toBeChecked();
  await expect(replies.getByRole("checkbox", { name: "Live captions" })).not.toBeChecked();
  await openSpokenRepliesSection(page, "Answers");
  await expect(replies.getByLabel("Spoken answer length")).toBeVisible();
  await openSpokenRepliesSection(page, "Inbox replies");
  await expect(replies.getByRole("tabpanel", { name: "Inbox replies" })).toBeVisible();
  await capture(page, "settings-voice-spoken-replies");

  // Setup: the voice family is optional, and the speech model waits for Download.
  await modeLine.getByRole("button", { name: "Open Setup" }).click();
  await openSetupFamily(page, "voice");
  await expectRowStatus(page, "dependency-voice-model", "Missing");
  await expect(setupRow(page, "dependency-voice-model").getByRole("button", { name: "Download" })).toBeVisible();
  await expect(page.locator("#setup-family-voice")).toHaveAccessibleName("Voice: 0 of 2 ready");
  await capture(page, "setup-voice");

  // Nothing downloaded or started by itself.
  expect(existsSync(join(daemon.home, "voice", "models")), "no speech model was fetched").toBe(false);
  expect((await fetch(`${daemon.baseURL}/api/voice/model`)).status, "no verified model to hand a listener").toBe(409);
  const mute = await (await fetch(`${daemon.baseURL}/api/voice/mute`)).json() as { state: { mode: string; unavailableReasons?: string[] } };
  expect(mute.state.mode).toBe("unavailable");

  // An explicit off hides voice in every window and survives a reload.
  const peer = await context.newPage();
  await peer.goto(`${daemon.baseURL}/#/settings/voice`);
  await expect(peer.getByRole("tab", { name: "Voice", selected: true })).toBeVisible();
  await openFeatureFlagsAdvanced(page, daemon.baseURL);
  await page.getByRole("button", { name: "Voice addressing: on", exact: true }).click();
  await expect(page.getByRole("button", { name: "Voice addressing: off", exact: true })).toBeVisible();
  await expect(peer.getByRole("tablist", { name: "Settings categories" }).getByRole("tab", { name: "Voice" })).toHaveCount(0);
  await expect.poll(async () => (await fetch(`${daemon.baseURL}/api/voice/config`)).status).toBe(404);
  await page.reload();
  await openFeatureFlagsAdvanced(page);
  await expect(page.getByRole("button", { name: "Voice addressing: off", exact: true })).toBeVisible();
  await expect(page.locator("button.feature-flag-advanced")).toContainText("1 turned off");
});

test("an upgraded operator sees the voice card, its shortcut opens Setup, and switching voice off hides it", async ({ context, daemon, dashboard }) => {
  const otherCards = WHATS_NEW_CARDS.filter(c => c.id !== "voice-on-by-default").map(c => c.id);
  await daemon.shutdown();
  withDaemonDb(daemon, db => db.prepare(
    `UPDATE app_config SET value = json_set(value, '$.whatsNewSeen', json(?)) WHERE key = 'ui'`,
  ).run(JSON.stringify(otherCards)));
  await daemon.restart();

  await dashboard.goto(daemon.baseURL + "/#/fleet");
  const card = dashboard.getByRole("article", { name: "Talk to your agents by name" });
  await expect(card).toBeVisible();
  await expect(card).toContainText("If you already downloaded the speech model and allowed microphone access, listening may resume after this update.");
  await expect(card).toContainText("Mute the microphone");
  if (EVIDENCE) {
    mkdirSync(EVIDENCE, { recursive: true });
    await card.screenshot({ path: `${EVIDENCE}whats-new-card.png`, animations: "disabled" });
  }

  const settings = await context.newPage();
  await openFeatureFlagsAdvanced(settings, daemon.baseURL);
  const flag = settings.getByRole("button", { name: /^Voice addressing:/ });
  await flag.click();
  await expect(card).toHaveCount(0);
  await flag.click();
  await expect(card).toBeVisible();

  await card.getByRole("button", { name: "Set up voice" }).click();
  await expect(dashboard.getByRole("tab", { name: "Setup", selected: true })).toBeVisible();
  await dashboard.goto(daemon.baseURL + "/#/fleet");
  await expect(card).toHaveCount(0);
});
