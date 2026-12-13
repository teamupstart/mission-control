import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { HeardEntry } from "../../src/shared/voice-routing.ts";
import { VOICE_HOLD_BLOCK_TEXT } from "../../src/shared/voice.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { setupCards } from "../fixtures/voice-cards.ts";
import { expect, test } from "../fixtures/test.ts";
import { beListener, beVoiceShortcut, listenerDirective, submitDirectHold } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

// The status line says "Listening while held" from the desktop's key-down alone. These holds
// check that what it says is what the daemon authorizes the listener to capture.

async function capture(target: Page | Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-hold-without-capture");
  mkdirSync(dir, { recursive: true });
  await target.screenshot({ path: join(dir, name + ".png") });
}

/** Dedicated Push-to-talk with Direct push-to-talk, a fixture listener and its desktop shortcut. */
async function dedicatedPushToTalk(page: Page, daemon: DaemonHandle) {
  await setupCards(page, daemon);
  // An unaddressed hold shows its words in a notice only with prefix recovery, as in the other hold specs.
  expect((await page.request.put(daemon.baseURL + "/api/feature-flags", { data: {
    kind: "flag", id: "voice-prefix-recovery", enabled: true,
  } })).ok()).toBe(true);
  const config = await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "push-to-talk" } });
  expect(config.ok()).toBe(true);
  // The default the operator never sees in Push-to-talk: the setting is disabled there.
  expect((await config.json()).config.autoMuteDuringCalls).toBe(true);
  const listener = await beListener(daemon, { backend: "fluidaudio", version: "4.3" });
  const { state } = await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json();
  const shortcut = await beVoiceShortcut(daemon, state);
  await page.goto(daemon.baseURL);
  const status = page.locator(".app > .vi-status-line");
  await expect(status).toContainText("Waiting for hotkey");
  return { status, shortcut, listener, stop: () => { shortcut.stop(); listener.stop(); } };
}

test("a dedicated hold during a call is captured, as the status line says, with call auto-mute saved on", async ({ daemon, dashboard: page }) => {
  const { status, shortcut, stop } = await dedicatedPushToTalk(page, daemon);
  try {
    await shortcut.call(true);
    // Call auto-mute is an Always-on preference: the listener stays armed for the hotkey.
    await expect.poll(async () => (await listenerDirective(daemon)).localHold?.grant, { timeout: 5000 }).toEqual(expect.any(String));
    const { localHold } = await listenerDirective(daemon);
    const press = await shortcut.set(true);
    await expect(status).toContainText("Listening while held");
    await expect(status).toContainText("Release to finish");
    await expect.poll(async () => {
      const directive = await listenerDirective(daemon);
      return [directive.capture, directive.revision];
    }).toEqual([true, `${localHold!.grant}:${press}`]);
    await capture(status, "call-hold-listening");
    const release = await shortcut.set(false);
    const words = "Check the build during the call.";
    await submitDirectHold(daemon, localHold!.grant, words, { press, release });
    // No agent answers to a name here, so the hold arrives as an unaddressed message, words intact.
    const notice = page.getByRole("status").filter({ hasText: "Not sent. No recipients are running." });
    await expect(notice).toContainText(words);
    await expect(page.getByRole("status").filter({ hasText: "Voice capture changed" })).toHaveCount(0);
    await shortcut.call(false);
  } finally {
    stop();
  }
});

test("a hold the daemon stops authorizing says Not listening, and key-up leaves a Not sent row in Recently heard", async ({ daemon, dashboard: page }) => {
  const { status, shortcut, stop } = await dedicatedPushToTalk(page, daemon);
  try {
    await expect.poll(async () => (await listenerDirective(daemon)).localHold?.grant).toEqual(expect.any(String));
    await shortcut.set(true);
    await expect(status).toContainText("Listening while held");
    await expect.poll(async () => (await listenerDirective(daemon)).capture).toBe(true);

    // The input changes while the key is down: the grant this hold was captured under is revoked.
    expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { inputDevice: "system-default" } })).ok()).toBe(true);
    await expect(status).toContainText("Not listening");
    await expect(status).toContainText(VOICE_HOLD_BLOCK_TEXT.grant.now);
    await expect(status).not.toContainText("Listening while held");
    expect((await listenerDirective(daemon)).capture).toBe(false);
    await capture(status, "revoked-hold-not-listening");

    await shortcut.set(false);
    await expect(status).toContainText("Waiting for hotkey");
    const detail = VOICE_HOLD_BLOCK_TEXT.grant.notSent;
    // The listener never heard this hold, so the daemon says so once the listener's grace is over.
    await expect(page.getByRole("status").filter({ hasText: detail })).toBeVisible({ timeout: 10_000 });
    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json() as { entries: HeardEntry[] };
    expect(entries.filter(entry => entry.rule === "not-sent").map(entry => [entry.outcome, entry.detail])).toEqual([["failed", detail]]);

    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const history = page.getByRole("region", { name: "Recently heard" });
    const row = history.getByRole("row").filter({ hasText: detail });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("not sent");
    await capture(history, "revoked-hold-recently-heard");
  } finally {
    stop();
  }
});

test("a press the desktop could not hand to the listener says Not listening, and key-up leaves a Not sent row", async ({ daemon, dashboard: page }) => {
  const { status, shortcut, stop } = await dedicatedPushToTalk(page, daemon);
  try {
    await expect.poll(async () => (await listenerDirective(daemon)).localHold?.grant).toEqual(expect.any(String));
    // The listener's pipe was closed: the desktop says the press never reached it. The directive
    // alone opens nothing, because a direct hold opens on the pipe edge.
    await shortcut.set(true, undefined, true);
    await expect(status).toContainText("Not listening");
    await expect(status).toContainText(VOICE_HOLD_BLOCK_TEXT.listener.now);
    await expect(status).not.toContainText("Listening while held");
    await capture(status, "undelivered-press-not-listening");

    await shortcut.set(false);
    await expect(status).toContainText("Waiting for hotkey");
    const detail = VOICE_HOLD_BLOCK_TEXT.listener.notSent;
    await expect(page.getByRole("status").filter({ hasText: detail })).toBeVisible({ timeout: 10_000 });
    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json() as { entries: HeardEntry[] };
    expect(entries.filter(entry => entry.rule === "not-sent").map(entry => [entry.outcome, entry.detail])).toEqual([["failed", detail]]);

    // The next press reaches the listener and is listening again.
    await shortcut.set(true);
    await expect(status).toContainText("Listening while held");
    await shortcut.set(false);
  } finally {
    stop();
  }
});

test("a hold pressed before the listener's first poll says Not listening, then Listening while held once the poll authorizes it", async ({ daemon, dashboard: page }) => {
  const { status, shortcut, listener, stop } = await dedicatedPushToTalk(page, daemon);
  try {
    // Pause the periodic hello and shortcut report (both stay live well past this test), so that
    // only the poll itself can move the status line.
    listener.stop();
    shortcut.stop();
    // The fixture listener has said hello but has not polled: no directive covers this press yet.
    await shortcut.set(true);
    await expect(status).toContainText("Not listening");
    await expect(status).toContainText(VOICE_HOLD_BLOCK_TEXT.listener.now);

    // Its first poll authorizes the press that is already down; the status line follows without another key event.
    expect((await listenerDirective(daemon)).capture).toBe(true);
    await expect(status).toContainText("Listening while held", { timeout: 3000 });
    await expect(status).toContainText("Release to finish");
    await expect(status).not.toContainText("Not listening");
    await capture(status, "first-poll-listening");
    await shortcut.set(false);
  } finally {
    stop();
  }
});
