import { voiceHostTimeUs } from "../../src/server/voice/host-clock.ts";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import { expect, test } from "../fixtures/test.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { beSpeaker } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

// Always-on listening and a spoken reply that arrives while the operator talks
// (docs/voice.md#always-on-listening-and-spoken-replies).

test.use({ daemonEnv: fixtureSupervisorEnv });

test("a spoken reply waits for an Always-on sentence and its Cancel window, then plays", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 30);
  await runningAgent(page, daemon, "Steve");
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  try {
    await expect.poll(() => speaker.capturing).toBe(true);
    const speak = await speaker.beginAutomatic();
    await speaker.reportSpeech(1);
    expect((await page.request.post(daemon.baseURL + "/api/voice/speech/audition")).ok()).toBe(true);
    await page.waitForTimeout(750);
    expect(speaker.playing, "the reply does not start mid-sentence").toBe(false);
    expect(speaker.capturing, "and the microphone stays open").toBe(true);

    expect(await speak("Steve check the build")).toBe(true);
    await speaker.reportSpeech(0);
    const card = page.getByRole("status").filter({ hasText: "check the build" });
    await expect(card.getByRole("button", { name: "Send now" })).toBeVisible();
    await page.waitForTimeout(750);
    expect(speaker.playing, "nor while the message can still be cancelled by voice").toBe(false);
    const cancel = await speaker.beginAutomatic();
    await speaker.reportSpeech(1);
    expect(await cancel("Cancel.")).toBe(true);
    await speaker.reportSpeech(0);
    await expect(card.getByRole("button", { name: "Send now" })).toHaveCount(0);
    await expect.poll(() => speaker.playing).toBe(true);
    await expect.poll(() => daemon.readLog()).toMatch(/\[voice\] speech handoff waited for dictation purpose=audition waitedMs=[\d.]+ dictationOpen=0 draining=0/u);
    await speaker.end();
    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const row = page.getByRole("region", { name: "Recently heard" }).getByRole("row").filter({ hasText: "check the build" });
    await expect(row).toContainText("Cancelled");
  } finally { await speaker.exit(); }
});

test("when a reply starts anyway, a finished sentence still reaches its agent and the one it cut off is kept, not sent", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 30);
  await runningAgent(page, daemon, "Steve");
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  try {
    await expect.poll(() => speaker.capturing).toBe(true);
    // Neither sentence is reported as open, as when the 30 second wait has run out.
    const finished = await speaker.beginAutomatic();
    await page.waitForTimeout(100);
    const endUs = voiceHostTimeUs();
    const unfinished = await speaker.beginAutomatic();
    await page.waitForTimeout(100);
    expect((await page.request.post(daemon.baseURL + "/api/voice/speech/audition")).ok()).toBe(true);
    await expect.poll(() => speaker.playing).toBe(true);

    expect(await finished("Steve check the build", { endUs })).toBe(true);
    expect(await unfinished("Steve delete the old", { cutOff: true })).toBe(false);
    const card = page.getByRole("status").filter({ hasText: "check the build" });
    await expect(card.getByRole("button", { name: "Send now" })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "delete the old" })).toHaveCount(0);

    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const heard = page.getByRole("region", { name: "Recently heard" });
    const kept = heard.getByRole("row").filter({ hasText: "delete the old" });
    await expect(kept).toHaveCount(1);
    await expect(kept).toContainText("Not routed");
    await expect(kept).toContainText("cut off by a spoken reply");
    await expect(kept).toContainText("Not sent: a spoken reply started before you finished. Say “send that to” and a name to resend it.");
    await expect(heard.getByRole("row").filter({ hasText: "check the build" })).toContainText("Steve");
    await captureCard(heard, "always-on-cut-off-recently-heard");
    expect(daemon.readLog()).not.toMatch(/check the build|delete the old/iu);
    await speaker.end();
  } finally { await speaker.exit(); }
});
