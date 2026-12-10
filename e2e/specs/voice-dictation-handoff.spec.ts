import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fixtureSupervisorEnv, fixtureVoiceSupervisor } from "../../test/helpers/voice-supervisor.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { beListener, postAsListener, voiceToken } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

// A push-to-talk message is never silently lost to a spoken reply (docs/voice.md#push-to-talk-and-spoken-replies).
// The production Swift listener captures and plays, as the installed app's does, and is fed a
// recording while a spoken reply is requested around the hold.

test.use({ daemonEnv: fixtureSupervisorEnv });

const CLIP = join(process.cwd(), "test/fixtures/voice/steve-check-the-build.wav");

async function supervise(daemon: DaemonHandle, supervisor: ReturnType<typeof fixtureVoiceSupervisor>, state: "started" | "exited") {
  const response = await fetch(daemon.baseURL + "/voice/listener/supervised", {
    method: "POST", headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon), ...supervisor.headers(state) },
    body: JSON.stringify({ instance: supervisor.instance, state }), signal: AbortSignal.timeout(5000),
  });
  expect(response.ok, await response.text()).toBe(true);
}

/** The production listener loop, recognizer and playback around one hold. Returns the harness output. */
async function nativeHold(daemon: DaemonHandle, models: string, scenario: "none" | "released" | "held" | "playing") {
  const supervisor = fixtureVoiceSupervisor("dev");
  await supervise(daemon, supervisor, "started");
  // The bundle runs directly, with a stdin that stays open: the hold pipe's end means the desktop went away.
  const native = spawn("xcrun", ["xctest", "-XCTest", "VoiceListenerTests.SpeechHandoffTests/testDictationAroundSpokenReply",
    process.env.MISSION_LONG_VOICE_TEST_BUNDLE!], {
    env: { ...process.env, MISSION_HANDOFF_VOICE_WAV: CLIP, MISSION_HANDOFF_SCENARIO: scenario, MISSION_VOICE_MODEL_DIR: models,
      MISSION_VOICE_LISTENER_INSTANCE: supervisor.instance, MISSION_VOICE_DAEMON_URL: daemon.baseURL,
      MISSION_VOICE_TOKEN_FILE: join(daemon.home, "token"), MISSION_VOICE_HOLD_PIPE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const timer = setTimeout(() => native.kill("SIGKILL"), 240_000);
  try {
    const [[code, signal], stdout, stderr] = await Promise.all([once(native, "close"), text(native.stdout), text(native.stderr)]);
    console.log(stdout, stderr);
    expect(code, `xctest ended with ${signal ?? code}`).toBe(0);
    expect(stdout).toContain(`Handoff scenario ${scenario} finished`);
    return { stdout, stderr };
  } finally {
    clearTimeout(timer);
    native.stdin.end();
    await supervise(daemon, supervisor, "exited");
  }
}

/** What the daemon wrote to its log, which the installed app keeps in daemon.log. */
function daemonLog(daemon: DaemonHandle) {
  return daemon.readLog();
}

const WHEN = {
  none: "with no spoken reply",
  released: "when a spoken reply is requested right after key-up, while the hold is transcribing",
  held: "when a spoken reply is requested while the key is still held",
  playing: "when the talk key is pressed while a spoken reply plays, which stops the reply",
} as const;

for (const scenario of ["none", "released", "held", "playing"] as const) {
  test(`a push-to-talk message reaches its agent ${WHEN[scenario]}`, async ({ dashboard: page, daemon }) => {
    const models = process.env.MISSION_LONG_VOICE_MODELS;
    test.skip(process.platform !== "darwin" || !models, "Requires installed macOS FluidAudio models");
    test.setTimeout(300_000);
    await setupCards(page, daemon, 2);
    await runningAgent(page, daemon, "Steve");
    expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "push-to-talk" } })).ok()).toBe(true);
    const { stdout, stderr } = await nativeHold(daemon, models!, scenario);
    // The daemon accepted the hold: a declined post would also leave a row, marked Failed.
    expect(stderr).toMatch(/Voice listener dictation event=posted reason=accepted /u);
    expect(stderr).not.toMatch(/event=posted reason=declined/u);
    if (scenario !== "none") expect(stdout).toMatch(/Handoff audition status 200/u);

    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const message = page.getByRole("region", { name: "Recently heard" }).getByRole("row").filter({ hasText: /check the build/iu });
    await expect(message).toHaveCount(1);
    await expect(message).toContainText("Steve");
    await expect(message).toContainText(/Routed|Queued/u);
    await expect(message).not.toContainText(/Not routed|Failed/u);
    expect(daemonLog(daemon)).not.toMatch(/check the build/iu);
    if (scenario === "none") return;
    if (scenario === "playing") {
      // The press stopped the reply, and the listener deferred the press rather than dropping it.
      expect(daemonLog(daemon)).toMatch(/\[voice\] talk key interrupted a spoken reply pressUs=\d+/u);
      expect(stdout).toMatch(/reply stopped by the press: true/u);
      return;
    }
    // The reply waited for the dictation, and the daemon log says so without the words.
    await expect.poll(() => daemonLog(daemon)).toMatch(/\[voice\] speech handoff waited for dictation .*waitedMs=\d+/u);
  });
}

// These need no speech models: a fixture listener reports what the native listener would.
test("a hold the listener discarded shows a not-sent notice and stays in Recently heard with its reason", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 2);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "push-to-talk" } })).ok()).toBe(true);
  const listener = await beListener(daemon, { backend: "fluidaudio", version: "4.3" });
  try {
    const response = await postAsListener(daemon, "/voice/listener/dropped?revision=grant:1",
      { reason: "speech-to-play", released: false, holdMs: 1452, phrases: 1 });
    expect(await response.json()).toEqual({ accepted: true });
    const notice = page.getByRole("status").filter({ hasText: "Not sent: a spoken reply started during this hold. Say it again." });
    await expect(notice).toBeVisible();
    await expect(notice.getByRole("button", { name: "Recently heard" })).toBeVisible();
    await captureCard(notice, "dictation-not-sent");
    await expect.poll(() => daemon.readLog()).toMatch(
      /\[voice\] listener dropped dictation reason=speech-to-play released=false holdMs=1452 phrases=1 revision=grant:1/u);

    await notice.getByRole("button", { name: "Recently heard" }).click();
    const row = page.getByRole("region", { name: "Recently heard" }).getByRole("row").filter({ hasText: "not sent" });
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Failed");
    await expect(row).toContainText("Not sent: a spoken reply started during this hold.");
    await captureCard(page.getByRole("region", { name: "Recently heard" }), "dictation-not-sent-recently-heard");
  } finally {
    listener.stop();
  }
});

test("a push-to-talk message the daemon declines keeps its words on the notice and in Recently heard", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 2);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "push-to-talk" } })).ok()).toBe(true);
  const listener = await beListener(daemon, { backend: "fluidaudio", version: "4.3" });
  try {
    const response = await postAsListener(daemon, "/voice/utterances?revision=" + crypto.randomUUID(),
      { id: crypto.randomUUID(), text: "Steve, check the build", backend: "fluidaudio", capturedAt: Date.now() });
    expect(await response.json()).toEqual({ accepted: false });
    const notice = page.getByRole("status").filter({ hasText: "Not sent: voice capture changed before this message could be delivered." });
    await expect(notice).toContainText("Steve, check the build");
    await captureCard(notice, "dictation-declined");
    expect(daemon.readLog()).toMatch(/\[voice\] declined a push-to-talk utterance stage=classify local=false/u);
    expect(daemon.readLog()).not.toMatch(/check the build/iu);

    await openVoiceTab(page, "Recently heard", daemon.baseURL);
    const row = page.getByRole("region", { name: "Recently heard" }).getByRole("row").filter({ hasText: "Steve, check the build" });
    await expect(row).toContainText("not sent");
  } finally {
    listener.stop();
  }
});
