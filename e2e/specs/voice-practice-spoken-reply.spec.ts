import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test as base } from "../fixtures/test.ts";
import { setupCards } from "../fixtures/voice-cards.ts";
import { beSpeaker, startModelServer, type ModelServer } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

// Voice practice's "Hear the answer" step (docs/voice.md, "Voice practice"), heard end to end: the
// operator says "Echo, what time is it on the moon? Answer aloud." through the fixture listener,
// the daemon's router delivers it to Echo (the scripted practice agent the app ships), Echo files
// its takeaway through Mission Control's MCP server and writes its answer, and the daemon speaks
// the takeaway in Echo's voice once it settles that written answer. Echo's answer used to appear
// on screen but never be spoken, while residents' answers were. With Speak replies aloud off, the
// answer is still written and nothing is played.

const test = base.extend<{ models: ModelServer }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture argument.
  models: async ({}, provide) => {
    const models = await startModelServer();
    try { await provide(models); } finally { await models.close(); }
  },
  daemonEnv: async ({ models }, provide) => {
    await provide({ ...fixtureSupervisorEnv, ...models.env,
      MISSION_VOICE_SPEECH_MODEL_MANIFEST: models.env.MISSION_VOICE_MODEL_MANIFEST!,
      NODE_OPTIONS: "--import=" + new URL("../fixtures/spoken-replies-synth.mjs", import.meta.url).href });
  },
});

test.describe.configure({ timeout: 240_000 });

const SYNTH_TAG = "\nMC-SYNTH:";
const TAKEAWAY = "Good question. I'm a practice agent, so my answer is always forty-two.";

/** What the fixture player last played: the voice and line synthesis was asked for. */
function heard(audio: Uint8Array | null): { voice: string; text: string } | null {
  if (!audio) return null;
  const at = Buffer.from(audio).toString("latin1").lastIndexOf(SYNTH_TAG);
  return at < 0 ? null : JSON.parse(Buffer.from(audio.subarray(at + SYNTH_TAG.length)).toString("utf8"));
}

async function evidence(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-practice-spoken-reply");
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

async function put(daemon: DaemonHandle, path: string, body: unknown): Promise<void> {
  const response = await fetch(daemon.baseURL + path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
}

/** The voice mode and the speech job the daemon is playing, if any. */
async function voiceState(daemon: DaemonHandle): Promise<{ mode: string; speech: { job: { state: string } | null } }> {
  return (await (await fetch(`${daemon.baseURL}/api/voice/mute`)).json() as { state: { mode: string; speech: { job: { state: string } | null } } }).state;
}
const SPEECH_DONE = ["finished", "stopped", "failed", "timed-out"];

/** Echo's delivered requests whose written answer the daemon has settled. */
const settledAnswers = (daemon: DaemonHandle) => withDaemonDb(daemon, db => (db.prepare(`SELECT COUNT(*) AS n
  FROM operator_request_deliveries WHERE final_record_id IS NOT NULL AND reply_kind = 'information'`).get() as { n: number }).n);

test("Echo's answer on Hear the answer is spoken in its voice, and with Speak replies aloud off it is only written", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 1);
  await put(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true });
  const speaker = await beSpeaker(daemon);
  try {
    await test.step("Direct answers and Speak replies aloud are on, with the Mission Control voices downloaded", async () => {
      await openVoiceTab(page, "Spoken replies", daemon.baseURL);
      const replies = page.getByRole("region", { name: "Spoken replies" });
      await expect(replies.getByRole("checkbox", { name: "Direct answers" })).toBeChecked();
      await expect(page.getByRole("checkbox", { name: "Speak replies aloud" })).toBeChecked();
      await replies.getByRole("button", { name: /^Download/ }).click();
      await expect(replies).toContainText("Each session and resident speaks in its own Mission Control voice.", { timeout: 30_000 });
    });

    await test.step("the practice page starts Echo", async () => {
      await page.goto(`${daemon.baseURL}/#/voice/practice`);
      await expect.poll(async () => {
        const { state } = await (await fetch(`${daemon.baseURL}/api/voice/mute`)).json() as { state: { roster: { name: string; state: string }[] } };
        return state.roster.find((row) => row.name === "Echo")?.state;
      }, { timeout: 60_000 }).toBe("running");
    });

    await test.step("saying the step's line plays Echo's answer aloud", async () => {
      expect((await speaker.say("Echo, what time is it on the moon? Answer aloud.")).ok).toBe(true);
      await expect(page.getByLabel("Echo's reply")).toContainText("forty-two", { timeout: 30_000 });
      await expect.poll(() => heard(speaker.lastAudio), { timeout: 30_000 })
        .toEqual({ voice: expect.stringMatching(/^supertonic-3\//), text: TAKEAWAY });
      // The player fetches the audio before it reports the job started and ended. Turning playback
      // off before then stops a job still in flight, which is not what this step is about.
      await expect.poll(async () => {
        const { job } = (await voiceState(daemon)).speech;
        return !job || SPEECH_DONE.includes(job.state);
      }, { timeout: 30_000 }).toBe(true);
      await evidence(page, "1-answer-spoken");
    });

    await test.step("with Speak replies aloud off, the next answer is written and settled but not played", async () => {
      // In a second window, so the practice page (and the Echo it started) stays open.
      const settings = await page.context().newPage();
      await openVoiceTab(settings, "Spoken replies", daemon.baseURL);
      await settings.getByRole("checkbox", { name: "Speak replies aloud" }).uncheck();
      await expect.poll(async () => (await (await fetch(`${daemon.baseURL}/api/voice/config`)).json() as { config: { speech: { playback: boolean } } })
        .config.speech.playback).toBe(false);
      await settings.close();
      await expect.poll(async () => (await voiceState(daemon)).mode).toBe("listening");
      const played = speaker.audioCount;
      expect((await speaker.say("Echo, how far away is the moon? Answer aloud.")).ok).toBe(true);
      await expect(page.getByLabel("Echo's reply")).toContainText("how far away is the moon", { timeout: 30_000 });
      await expect.poll(() => settledAnswers(daemon), { timeout: 30_000 }).toBe(2);
      await speaker.poll();
      expect(speaker.audioCount).toBe(played);
      await evidence(page, "2-answer-written-only");
    });
  } finally { await speaker.exit(); }
});
