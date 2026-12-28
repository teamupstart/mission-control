import { VOICE_CALL_POLL_RETRY, type VoiceCapability, type VoiceConfig } from "../../src/shared/voice.ts";
import { voiceHostTimeUs } from "../../src/server/voice/host-clock.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { test, expect } from "../fixtures/test.ts";
import { enableVoice, listenerDirective, sendHello, voiceToken } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";

async function reportCall(daemon: DaemonHandle, callActive: boolean, detection: VoiceCapability = { available: true, reason: null },
  callApps?: string[]) {
  const response = await fetch(daemon.baseURL + "/voice/shell-report", {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
    body: JSON.stringify({ callActive, ...(callApps && { callApps }), reportedAtHostUs: voiceHostTimeUs(), capabilities: { "call-detection": detection } }),
  });
  expect(response.ok, await response.text()).toBe(true);
}

async function savedConfig(daemon: DaemonHandle): Promise<VoiceConfig> {
  const response = await fetch(daemon.baseURL + "/api/voice/config");
  expect(response.ok).toBe(true);
  return (await response.json()).config;
}

test("call auto-mute saves in either listening mode and takes effect in Always-on after restart", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  await setFeatureFlag(daemon.baseURL, "voice-spoken-replies", true);
  const response = await page.request.put(daemon.baseURL + "/api/voice/config", { data: { separatorWord: "relay" } });
  expect(response.ok()).toBe(true);
  const original = await savedConfig(daemon);
  expect(original.autoMuteDuringCalls).toBe(true);
  expect([original.spokenReplies.muteDuringCalls, original.spokenReplies.holdDuringCalls]).toEqual([true, true]);
  expect(await sendHello(daemon)).toBe(200);
  await reportCall(daemon, false);
  await openVoiceTab(page, "Listening", daemon.baseURL);
  const mode = page.getByRole("status", { name: "Voice mode" });
  const listeningMode = page.getByRole("combobox", { name: "Listening mode" });
  const autoMute = page.getByRole("checkbox", { name: "Auto-mute on calls" });
  const switchLabel = page.locator("label.sc-switch").filter({ has: autoMute });
  const capture = async () => (await listenerDirective(daemon)).capture;
  await expect(autoMute).toBeChecked();
  await expect(mode).toContainText("Listening");
  expect(await capture()).toBe(true);

  await reportCall(daemon, true);
  await expect(mode).toContainText("Muted for a call");
  expect(await capture()).toBe(false);
  await switchLabel.click();
  await expect(mode).toContainText("Listening");
  expect(await capture()).toBe(true);
  await expect.poll(() => savedConfig(daemon)).toEqual({ ...original, autoMuteDuringCalls: false });

  await openVoiceTab(page, "Recently heard");
  await expect(page.getByRole("region", { name: "Held replies" })).toContainText("Call detected");
  await openVoiceTab(page, "Listening");
  await reportCall(daemon, true);
  await switchLabel.click();
  await expect(mode).toContainText("Muted for a call");
  expect(await capture()).toBe(false);
  await reportCall(daemon, false);
  await expect(mode).toContainText("Listening");
  expect(await capture()).toBe(true);

  await listeningMode.selectOption("push-to-talk");
  await expect(autoMute).toBeEnabled();
  await expect(page.locator('[data-anchor="voice/auto-mute"]')).toContainText("Applies to Always-on listening.");
  const dedicated = { ...original, listeningMode: "push-to-talk" };
  for (const checked of [false, true, false]) {
    await switchLabel.click();
    await expect.poll(() => savedConfig(daemon)).toEqual({ ...dedicated, autoMuteDuringCalls: checked });
  }
  await page.reload();
  await expect(listeningMode).toHaveValue("push-to-talk");
  await expect(autoMute).toBeEnabled();
  await expect(autoMute).not.toBeChecked();

  await daemon.shutdown();
  await daemon.restart();
  expect(await sendHello(daemon)).toBe(200);
  await page.reload();
  await expect(listeningMode).toHaveValue("push-to-talk");
  await expect(autoMute).toBeEnabled();
  await expect(autoMute).not.toBeChecked();
  await reportCall(daemon, true);
  await listeningMode.selectOption("always-on");
  await expect(mode).toContainText("Listening");
  expect(await capture()).toBe(true);
  await expect.poll(() => savedConfig(daemon)).toEqual({ ...original, autoMuteDuringCalls: false });
  await autoMute.press("Space");
  await expect(mode).toContainText("Muted for a call");
  expect(await capture()).toBe(false);
});

test("unavailable call detection leaves a saved on preference turnable off", async ({ dashboard: page, daemon }) => {
  await enableVoice(daemon);
  expect(await sendHello(daemon)).toBe(200);
  const unsupported = { available: false, reason: "Call detection requires macOS 14.2 or later." };
  await reportCall(daemon, false, unsupported);
  await openVoiceTab(page, "Listening", daemon.baseURL);
  const mode = page.getByRole("status", { name: "Voice mode" });
  const listeningMode = page.getByRole("combobox", { name: "Listening mode" });
  const autoMute = page.getByRole("checkbox", { name: "Auto-mute on calls" });
  const switchLabel = page.locator("label.sc-switch").filter({ has: autoMute });
  const row = page.locator('[data-anchor="voice/auto-mute"]');
  await expect(row).toContainText(unsupported.reason);
  await expect(mode).toContainText("Listening");
  expect((await listenerDirective(daemon)).capture).toBe(true);
  await listeningMode.selectOption("push-to-talk");
  await expect(row).toContainText(unsupported.reason);
  await expect(autoMute).toBeChecked();
  await expect(autoMute).toBeEnabled();
  await switchLabel.click();
  await expect(autoMute).toBeDisabled();
  await expect.poll(async () => (await savedConfig(daemon)).autoMuteDuringCalls).toBe(false);
  await listeningMode.selectOption("always-on");
  await expect(autoMute).toBeDisabled();

  // A poll failure retains the last known active state while the shell retries.
  await reportCall(daemon, true);
  await expect(autoMute).toBeEnabled();
  await switchLabel.click();
  await expect(mode).toContainText("Muted for a call");
  const retrying = { available: false, reason: VOICE_CALL_POLL_RETRY + "CoreAudio busy." };
  await reportCall(daemon, true, retrying);
  await expect(row).toContainText(retrying.reason);
  await expect(mode).toContainText("Muted for a call");
  expect((await listenerDirective(daemon)).capture).toBe(false);
  await switchLabel.click();
  await expect(autoMute).toBeEnabled();
  await expect(mode).toContainText("Listening");
  expect((await listenerDirective(daemon)).capture).toBe(true);
});
