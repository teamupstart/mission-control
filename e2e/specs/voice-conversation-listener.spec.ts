import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fixtureVoiceSupervisor } from "../../test/helpers/voice-supervisor.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect } from "../fixtures/test.ts";
import { beSpeaker, enableVoice, voiceToken } from "../fixtures/voice.ts";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { api, capture, setFlag, test } from "../fixtures/voice-replies.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

for (const layout of ["console", "board"]) {
  test(layout + " keeps ordinary capture for an unknown method, discloses pause checks and admits one interrupted turn", async ({
    dashboard: page, daemon, request,
  }) => {
    test.setTimeout(100_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const api = (path: string) => daemon.baseURL + "/api/" + path;
    const put = async (path: string, data: unknown) => {
      const response = await request.put(api(path), { data });
      expect(response.ok(), await response.text()).toBe(true);
    };
    await enableVoice(daemon);
    for (const id of ["voice-spoken-replies", "voice-conversation"]) await put("feature-flags", { kind: "flag", id, enabled: true });
    await put("voice/config", { listeningMode: "always-on", inputDevice: "built-in", muted: false, endOfSpeechMs: 3000 });
    await put("ui/config", { layout, conversationView: "chat" });
    await runningAgent(page, daemon, "Finch");
    const evidence = async (name: string) => {
      if (!process.env.MC_E2E_EVIDENCE) return;
      const dir = artifactsDir("voice-conversation-listener");
      mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: dir + name + ".png", clip: { x: 0, y: 150, width: 1440, height: 165 } });
    };
    const speaker = await beSpeaker(daemon, { holdPlayback: true });
    try {
      expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
      await page.goto(daemon.baseURL + "/#/fleet");
      await page.reload();
      await page.locator(layout === "console" ? "button.rail-row" : "main.board .tile").filter({ hasText: "Finch on builds" }).first().click();
      const toggle = page.locator("button.conversation-toggle");
      await expect(toggle).toBeDisabled();
      await expect(toggle).toHaveAccessibleDescription(/isolate.*Choose Push-to-talk/);
      await toggle.hover();
      await expect(page.locator(".tooltip").filter({ hasText: "isolate your voice" })).toBeVisible();
      await speaker.qualify("built-in", "future-method");
      const { state } = await (await request.get(api("voice/mute"))).json();
      expect(state.conversation.unavailable).toMatch(/isolate.*Choose Push-to-talk/);
      expect(await speaker.poll()).toMatchObject({ capture: true, endOfSpeechMs: 3000 });
      await expect(toggle).toBeDisabled();
      await expect(toggle).toHaveAccessibleDescription(/isolate.*Choose Push-to-talk/);
      if (layout === "console") await evidence("unknown-method");
      await speaker.qualify();
      await expect(toggle).toBeEnabled({ timeout: 30_000 });
      await expect(toggle).toHaveAccessibleDescription(/Always-on.*partial text.*paid credits.*routing off/);
      await toggle.hover();
      await expect(page.locator(".tooltip").filter({ hasText: "Pause checks may share" })).toBeVisible();
      if (layout === "board") await evidence("disclosure");
      await toggle.click();
      const status = page.locator(".vi-conversation");
      await expect(status).toContainText("Conversation with Finch · Speaking", { timeout: 20_000 });
      await expect.poll(() => speaker.playing).toBe(true);
      const send = await speaker.interrupt();
      await expect(status).toContainText("Conversation with Finch · Listening");
      await expect.poll(() => speaker.capturing).toBe(true);
      expect((await speaker.poll()).endOfSpeechMs).toBe(1000);
      await capture("voice-conversation-listener", status, layout + "-listening");
      // A second onset may already be waiting for recognition when the first decode posts.
      const delayed = await speaker.beginAutomatic();
      const words = "First word intact.";
      expect(await send(words)).toBe(true);
      expect(await send(words)).toBe(false);
      await expect(page.getByRole("article", { name: "you" }).filter({ hasText: words })).toHaveCount(1);
      expect(withDaemonDb(daemon, db => db.prepare("SELECT turn_id FROM spoken_outbox_ids").all())).toHaveLength(1);
      await speaker.qualify(); // New physical route, same listener.
      await expect(status).toHaveCount(0);
      await expect.poll(async () => (await speaker.poll()).endOfSpeechMs).toBe(3000);
      const startByVoice = await speaker.beginAutomatic();
      expect(await startByVoice("Talk to Finch.")).toBe(true);
      const disclosure = status.getByText(/Pause checks may share partial text.*paid credits.*routing off/);
      await expect(disclosure).toBeVisible();
      await expect.poll(() => speaker.playing).toBe(true);
      // A spoken start can leave a voice card over the right end of the call bar.
      expect(await disclosure.evaluate(element => {
        const box = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(box.right - 6, box.top + 3));
      })).toBe(true);
      await capture("voice-conversation-listener", status, layout + "-spoken-start");
      await speaker.end();
      await expect.poll(() => speaker.capturing).toBe(true);
      await expect(disclosure).toBeVisible();
      expect(await delayed("End conversation")).toBe(false);
      await expect(status).toContainText("Conversation with Finch");
      const endCall = await speaker.beginAutomatic();
      await put("voice/config", { muted: true });
      await expect(status).toHaveCount(0);
      expect(await endCall("End conversation")).toBe(false);
      expect(withDaemonDb(daemon, db => db.prepare("SELECT turn_id FROM spoken_outbox_ids").all())).toHaveLength(1);
    } finally { await speaker.exit(); }
  });
}

test("recorded interruption reaches the dashboard once through native capture and decoding", async ({ dashboard: page, daemon }) => {
  const models = process.env.MISSION_LONG_VOICE_MODELS;
  const bundle = process.env.MISSION_LONG_VOICE_TEST_BUNDLE;
  test.skip(process.platform !== "darwin" || !models || !bundle, "Requires the Swift XCTest bundle and local FluidAudio models");
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await enableVoice(daemon);
  for (const id of ["voice-spoken-replies", "voice-conversation"]) await setFlag(daemon, id, true);
  await api(daemon, "/api/voice/config", { listeningMode: "always-on", inputDevice: "system-default", muted: false }, "PUT");
  await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat" }, "PUT");
  await runningAgent(page, daemon, "Finch");
  const supervisor = fixtureVoiceSupervisor("dev");
  const supervise = async (state: "started" | "exited") => {
    const response = await page.request.post(daemon.baseURL + "/voice/listener/supervised", {
      headers: { "x-harness-token": voiceToken(daemon), ...supervisor.headers(state) },
      data: { instance: supervisor.instance, state },
    });
    expect(response.ok(), await response.text()).toBe(true);
  };
  await supervise("started");
  // Leave stdin open for the lifetime of the supervised player.
  const native = spawn("xcrun", ["xctest", "-XCTest", "VoiceListenerTests.ConversationDesktopTests/testRecordedInterruption", bundle!], {
    env: { ...process.env, MISSION_VOICE_MODEL_DIR: models, MISSION_VOICE_DAEMON_URL: daemon.baseURL,
      MISSION_CONVERSATION_WAV: join(process.cwd(), "test/fixtures/voice/steve-check-the-build.wav"),
      MISSION_VOICE_TOKEN_FILE: join(daemon.home, "token"), MISSION_VOICE_LISTENER_INSTANCE: supervisor.instance },
    timeout: 120_000,
  });
  const completed = Promise.all([once(native, "close"), text(native.stdout), text(native.stderr)]);
  try {
    await api(daemon, "/api/voice/speech/model/download", {});
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.locator("button.rail-row").filter({ hasText: "Finch on builds" }).first().click();
    const toggle = page.locator("button.conversation-toggle");
    await expect(toggle).toBeEnabled({ timeout: 80_000 });
    await toggle.click();
    const [[code], stdout, stderr] = await completed;
    expect(code, stdout + stderr).toBe(0);
    const stop = stdout.match(/Recorded interruption over delayed echo: .*segment settled/u);
    expect(stop, stdout).toBeTruthy();
    expect(stderr.match(/event=posted reason=accepted /gu), stderr).toHaveLength(1);
    const turn = page.getByRole("article", { name: "you" }).filter({ hasText: /Steve[.,]? check the build/i });
    await expect(turn).toHaveCount(1);
    await expect(turn).toBeVisible();
    const submitted = withDaemonDb(daemon, db => db.prepare("SELECT turn_id FROM spoken_outbox_ids").all());
    expect(submitted).toHaveLength(1);
    console.log(stop![0], "Native ASR accepted once. One outbox turn. Dashboard rendered", await turn.innerText());
    await capture("voice-conversation-listener", turn, "recorded-interruption");
  } finally {
    native.stdin.end();
    if (native.exitCode === null) native.kill();
    await supervise("exited");
  }
});
