import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import type { Session } from "../../src/shared/types.ts";
import type { VoiceState } from "../../src/shared/voice.ts";
import { announcementKey } from "../../src/shared/voice-announcements.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expect } from "../fixtures/test.ts";
import { beSpeaker, beVoiceShortcut, voiceToken } from "../fixtures/voice.ts";
import { api, enable, heard, prepare, setFlag, test } from "../fixtures/voice-replies.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

async function capturePage(page: Page, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-mic-mute-playback");
  mkdirSync(dir, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: dir + name + ".png" });
}

async function postReport(daemon: DaemonHandle, session: Session, title: string): Promise<{ rootId: string }> {
  const response = await fetch(daemon.baseURL + "/mcp/reports", {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
    body: JSON.stringify({
      sessionId: session.id,
      cwd: session.cwd,
      env: {},
      title,
      body: "Every check passed on the branch.",
    }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { report: { rootId: string } }).report;
}

test("microphone mute stays independent of spoken playback across modes, mid-line mute, talk-key interrupt, and separate output controls", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  await setFlag(daemon, "voice-speaker-overlay", true);
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  const voiceState = async () => (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state;
  const shortcut = await beVoiceShortcut(daemon, await voiceState());
  try {
    const { session, identity } = await prepare(page, daemon);
    const voiceName = identity.voiceId.split("/")[1]!;

    // 1. Reproduce the observed bug: stored muted=true with Push-to-talk and playback=true.
    await api(daemon, "/api/voice/config", {
      listeningMode: "push-to-talk",
      muted: true,
      speech: { playback: true },
    }, "PUT");
    await shortcut.set(false, await voiceState());
    await expect.poll(async () => (await voiceState()).mode).toBe("waiting-for-key");
    expect((await voiceState()).muted).toBe(true);

    await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat" }, "PUT");
    await api(daemon, "/api/voice/indicators", { id: "topbar", enabled: true }, "PUT");
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Finch/ }).first().click();
    const box = page.getByPlaceholder(/^Reply to this session/);
    const composer = page.locator(".transcript-compose").filter({ has: box });
    await expect(composer.getByRole("button", { name: "Send", exact: true })).toBeEnabled({ timeout: 30_000 });

    // Speaker menu shows no mute block even though saved voice.muted=true.
    const speakerBtn = page.getByRole("button", { name: "Spoken announcements: On" });
    await speakerBtn.click();
    const menu = page.getByRole("menu", { name: "Spoken announcements" });
    await expect(menu).toContainText(`Speaker voice: ${voiceName}`);
    await expect(menu).not.toContainText("Silent for now:");
    await page.keyboard.press("Escape");

    // Explicit spoken reply reaches the simulated speaker without switching to Always-on or unmuting.
    await box.fill("Answer aloud: what is the fixture build status?");
    await box.press("Enter");
    await expect.poll(() => heard(speaker.lastAudio), { timeout: 30_000 })
      .toEqual({ voice: identity.voiceId, text: "The build passed." });
    await expect.poll(() => speaker.playing).toBe(true);
    expect(speaker.capturing).toBe(false);
    await speaker.end("finished");

    // 2. Switch to Always-on with saved muted=true -> Voice indicator shows Muted, speaker stays available, and replies still play.
    await api(daemon, "/api/voice/config", { listeningMode: "always-on" }, "PUT");
    const mutedIndicator = page.getByRole("banner").getByRole("button", { name: "Voice: muted. Unmute" });
    await expect(mutedIndicator).toBeVisible({ timeout: 15_000 });
    expect(speaker.capturing).toBe(false);

    await speakerBtn.click();
    await expect(menu).toContainText(`Speaker voice: ${voiceName}`);
    await expect(menu).not.toContainText("Silent for now:");
    await capturePage(page, "muted-mic-speaker-available");
    await page.keyboard.press("Escape");

    const beforeSecond = speaker.audioCount;
    await box.fill("Answer aloud: what is the second fixture build status?");
    await box.press("Enter");
    await expect.poll(() => speaker.audioCount, { timeout: 30_000 }).toBe(beforeSecond + 1);
    expect(heard(speaker.lastAudio)).toEqual({ voice: identity.voiceId, text: "The second build passed." });
    await expect.poll(() => speaker.playing).toBe(true);
    expect(speaker.capturing).toBe(false);

    // Switching back to Push-to-talk mid-line (with saved muted=true) does not stop active playback.
    await api(daemon, "/api/voice/config", { listeningMode: "push-to-talk" }, "PUT");
    const pttState = await voiceState();
    await shortcut.set(false, pttState);
    await expect.poll(async () => (await voiceState()).mode).toBe("waiting-for-key");
    expect(speaker.playing).toBe(true);

    // 3. Pressing the Push-to-talk hotkey still interrupts active playback even when saved muted=true.
    await shortcut.set(true, pttState);
    await expect.poll(() => speaker.playing, { timeout: 15_000 }).toBe(false);
    await shortcut.set(false, pttState);
    await expect.poll(async () => (await voiceState()).mode).toBe("waiting-for-key");

    // 4. Muting the microphone mid-playback via the dashboard Voice indicator in Always-on keeps playback running.
    await api(daemon, "/api/voice/config", { listeningMode: "always-on", muted: false }, "PUT");
    const listeningIndicator = page.getByRole("banner").getByRole("button", { name: "Voice: listening. Mute" });
    await expect(listeningIndicator).toBeVisible({ timeout: 15_000 });

    const beforeThird = speaker.audioCount;
    await postReport(daemon, session, "Mid-line mute report");
    await expect.poll(() => speaker.audioCount, { timeout: 30_000 }).toBe(beforeThird + 1);
    expect(heard(speaker.lastAudio)).toEqual({ voice: identity.voiceId, text: "I published “Mid-line mute report” in your inbox." });
    await expect.poll(() => speaker.playing).toBe(true);

    await listeningIndicator.click();
    await expect(mutedIndicator).toBeVisible({ timeout: 15_000 });
    expect(speaker.playing).toBe(true);
    expect(speaker.capturing).toBe(false);
    await speaker.end("finished");

    // 5. Separate explicit output controls (Speak replies aloud and per-speaker mute) still silence playback.
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    const playbackToggle = page.getByRole("checkbox", { name: "Speak replies aloud", exact: true });
    await expect(playbackToggle).toBeChecked();
    await playbackToggle.uncheck();
    await expect(playbackToggle).not.toBeChecked();

    await page.goto(`${daemon.baseURL}/#/fleet`);
    await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Finch/ }).first().click();
    await speakerBtn.click();
    await expect(menu).toContainText("Silent for now: Spoken replies are off.");
    await capturePage(page, "playback-off-speaker-silent");
    await page.keyboard.press("Escape");

    const beforeSilent = speaker.audioCount;
    const silentOff = await postReport(daemon, session, "Report while playback is off");
    await speaker.poll();
    expect(withDaemonDb(daemon, db =>
      db.prepare("SELECT 1 FROM voice_announcements WHERE event_key = ?").get(announcementKey.report(silentOff.rootId)) ?? null,
    )).toBeNull();
    expect((await voiceState()).speech.job).toBeNull();
    expect(speaker.audioCount).toBe(beforeSilent);

    // Re-enable Speak replies aloud and verify per-speaker mute independently silences this session.
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    await playbackToggle.check();
    await expect(playbackToggle).toBeChecked();
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Finch/ }).first().click();
    await speakerBtn.click();
    await menu.getByRole("menuitemradio", { name: "Mute" }).click();
    await expect(page.getByRole("button", { name: "Spoken announcements: Muted" })).toBeVisible();
    const silentMuted = await postReport(daemon, session, "Report while speaker muted");
    await speaker.poll();
    expect(withDaemonDb(daemon, db =>
      db.prepare("SELECT 1 FROM voice_announcements WHERE event_key = ?").get(announcementKey.report(silentMuted.rootId)) ?? null,
    )).toBeNull();
    expect((await voiceState()).speech.job).toBeNull();
    expect(speaker.audioCount).toBe(beforeSilent);
  } finally {
    shortcut.stop();
    await speaker.exit();
  }
});
