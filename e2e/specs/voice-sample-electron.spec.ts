// Play sample with a real Mission Control voice, with the daemon running under Electron's Node
// as the packaged app does. The neural helper is forked with the daemon's runtime, and inside
// Electron V8's memory cage rejects the external sample buffer sherpa-onnx returns by default.
// On 2026-11-30 every Mission Control voice sample failed there with "The sample did not
// finish", while the plain-Node daemon and the fake helper in voice-picker.spec.ts passed.
//
// The real Supertonic 3 model is about 300 MB, so this spec runs only where the pinned files
// are already cached (MISSION_VOICE_SPEECH_TEST_MODEL_DIR, or the cache
// test/voice-speech-synth.test.ts fills). The daemon downloads them from a loopback server,
// verifies every digest, and synthesizes locally. No network and no model tokens.
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import type { Locator } from "@playwright/test";
import { supportsSherpaHelpers } from "../../src/shared/sherpa-platform.ts";
import { VOICE_SPEECH_MODELS } from "../../src/shared/voice-models.ts";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import { systemTempDir } from "../../test/temp-root.mjs";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test as base } from "../fixtures/test.ts";
import { beSpeaker, enableVoice } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

const model = VOICE_SPEECH_MODELS["supertonic-3"];
const directory = resolve(process.env.MISSION_VOICE_SPEECH_TEST_MODEL_DIR
  || join(systemTempDir(), "mission-voice-test-model", model.revision));
const cached = model.files.every(file => existsSync(join(directory, file.path)) && statSync(join(directory, file.path)).size === file.bytes);

/** Serves the cached pinned files at their pinned paths, as `MISSION_VOICE_MODEL_BASE_URL` expects. */
async function serveModel(): Promise<{ url: string; requests: string[]; server: Server }> {
  const files = new Map(model.files.map(file => [new URL(file.url).pathname, join(directory, file.path)]));
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const path = files.get(new URL(request.url ?? "/", "http://loopback").pathname);
    if (!path) return void response.writeHead(404).end();
    requests.push(path);
    response.writeHead(200, { "content-length": statSync(path).size });
    createReadStream(path).pipe(response);
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, server };
}

const test = base.extend<{ mirror: Awaited<ReturnType<typeof serveModel>> }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture argument.
  mirror: async ({}, provide) => {
    const mirror = await serveModel();
    try { await provide(mirror); } finally { mirror.server.closeAllConnections(); mirror.server.close(); }
  },
  daemonEnv: async ({ mirror }, provide) => {
    await provide({ ...fixtureSupervisorEnv, MISSION_VOICE_MODEL_BASE_URL: mirror.url, MC_E2E_DAEMON_RUNTIME: "electron" });
  },
});

async function capture(group: Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-sample-electron");
  mkdirSync(dir, { recursive: true });
  await group.screenshot({ path: dir + name + ".png" });
}

test.skip(!supportsSherpaHelpers(process.platform, process.arch), "No sherpa speech helper for this platform");
test.skip(!cached, `The pinned Supertonic 3 model is not cached at ${directory}`);

test("Play sample speaks Mission Control voice M3 when the daemon runs under Electron", async ({ dashboard: page, daemon, mirror }) => {
  test.setTimeout(180_000);
  await enableVoice(daemon);
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    const group = page.getByRole("region", { name: "Spoken replies" });
    const select = group.getByLabel("Voice", { exact: true });
    const play = group.getByRole("button", { name: "Play sample" });
    await expect(group.locator('optgroup[label="Mission Control voices"]').locator("option"))
      .toHaveText(["F1", "F2", "F3", "F4", "F5", "M1", "M2", "M3", "M4", "M5"]);

    // Choosing a Mission Control voice downloads the shared model; the daemon verifies it.
    await select.selectOption({ label: "M3" });
    await expect(group.getByRole("status")).toHaveText("Mission Control voice M3 will speak.", { timeout: 120_000 });
    expect(mirror.requests).toHaveLength(model.files.length);
    await expect(play).toBeEnabled();
    await capture(group, "m3-selected");

    const audition = page.waitForResponse(response => response.url().endsWith("/api/voice/speech/audition") && response.request().method() === "POST");
    await play.click();
    const response = await audition;
    expect(response.ok()).toBe(true);
    const { id } = await response.json();

    // The listener receives the synthesized WAV only after the Electron-forked helper succeeds.
    await expect.poll(() => speaker.playing, { timeout: 30_000 }).toBe(true);
    const { speak } = await speaker.poll();
    expect(speak).toMatchObject({ id, kind: "audio" });
    const wav = Buffer.from(speaker.lastAudio!);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 36, 40)).toBe("data");
    const durationMs = wav.readUInt32LE(40) / 2 * 1000 / wav.readUInt32LE(24);
    expect(speak && "durationMs" in speak ? speak.durationMs : null).toBe(durationMs);
    let peak = 0;
    for (let i = 44; i < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
    expect(peak).toBeGreaterThan(32);
    await expect(group.getByRole("button", { name: "Stop" })).toBeVisible();
    await capture(group, "m3-playing");
    if (process.env.MC_E2E_EVIDENCE) writeFileSync(artifactsDir("voice-sample-electron") + "m3-sample.wav", wav);

    await speaker.end();
    await expect(play).toBeEnabled();
    await expect(group.getByRole("alert")).toHaveCount(0);
    await expect(group.getByRole("status")).toHaveText("Mission Control voice M3 will speak.");
    await capture(group, "m3-finished");
  } finally { await speaker.exit(); }
});
