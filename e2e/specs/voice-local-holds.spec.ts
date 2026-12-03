import { captureCard } from "../fixtures/voice-cards.ts";
import { expect, test } from "../fixtures/test.ts";
import { beListener, beVoiceShortcut, enableVoice, listenerDirective } from "../fixtures/voice.ts";

test("Push-to-talk arms the desktop listener by default and honors an explicit opt-out", async ({ daemon, dashboard: page }) => {
  await enableVoice(daemon);
  const config = await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "push-to-talk" } });
  expect(config.ok()).toBe(true);
  const listener = await beListener(daemon, { backend: "fluidaudio", version: "4.3" });
  const state = await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json();
  const shortcut = await beVoiceShortcut(daemon, state.state);
  try {
    const session = state.state.pushToTalkSession;
    expect(session).toEqual(expect.any(String));
    await page.goto(daemon.baseURL + "/#/settings/feature-flags");
    await page.getByRole("textbox", { name: "Filter feature flags" }).fill("Direct push-to-talk");
    const toggle = page.getByRole("button", { name: /^Direct push-to-talk:/ });

    await expect(toggle).toHaveAccessibleName("Direct push-to-talk: on");
    await expect.poll(async () => (await listenerDirective(daemon)).localHold?.session).toBe(session);
    await captureCard(page, "direct-push-to-talk");
    await toggle.click();
    await expect(toggle).toHaveAccessibleName("Direct push-to-talk: off");
    await expect.poll(async () => (await listenerDirective(daemon)).localHold).toBeUndefined();
    await toggle.click();
    await expect.poll(async () => (await listenerDirective(daemon)).localHold?.session).toBe(session);
  } finally {
    shortcut.stop();
    listener.stop();
  }
});
