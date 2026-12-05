import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { expect, test } from "../fixtures/test.ts";
import { beListener, beVoiceShortcut, enableVoice, listenerDirective, submitDirectHold } from "../fixtures/voice.ts";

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

test("a missing direct hold acknowledgement explains the failed delivery and preserves the words", async ({ daemon, dashboard: page }) => {
  await setupCards(page, daemon, 2);
  await runningAgent(page, daemon, "Steve");
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: {
    listeningMode: "push-to-talk", captureSeconds: 300,
  } })).ok()).toBe(true);
  const listener = await beListener(daemon, { backend: "fluidaudio", version: "4.3", reconcilesDirectOnsets: true });
  const { state } = await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json();
  const shortcut = await beVoiceShortcut(daemon, state);
  try {
    const { localHold } = await listenerDirective(daemon);
    expect(localHold).toBeDefined();
    await submitDirectHold(daemon, localHold!.grant, "Steve, check the build");
    const card = page.getByRole("status").filter({ hasText: "Failed to send to Steve" });
    await expect(card).toContainText("Find your words in Recently heard", { timeout: 12_000 });
    await captureCard(card, "direct-hold-missing-confirmation");
    const { entries } = await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json();
    expect(entries).toContainEqual(expect.objectContaining({ text: "Steve, check the build", outcome: "failed" }));
    expect(withDaemonDb(daemon, db => db.prepare("SELECT count(*) AS n FROM session_spoken_turns").get()?.n)).toBe(0);
  } finally {
    shortcut.stop();
    listener.stop();
  }
});
