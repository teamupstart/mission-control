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

/** Echo's delivered requests whose written answer the daemon has settled. */
const settledAnswers = (daemon: DaemonHandle) => withDaemonDb(daemon, db => (db.prepare(`SELECT COUNT(*) AS n
  FROM operator_request_deliveries WHERE final_record_id IS NOT NULL AND reply_kind = 'information'`).get() as { n: number }).n);

/** Echo's running session, as the voice roster names it. */
async function echoSession(daemon: DaemonHandle): Promise<string> {
  const { state } = await (await fetch(`${daemon.baseURL}/api/voice/mute`)).json() as { state: { roster: { name: string; sessionId: string | null }[] } };
  const id = state.roster.find(row => row.name === "Echo")?.sessionId;
  expect(id, "Echo is running in a session").toEqual(expect.any(String));
  return id!;
}

/**
 * Wait until Echo's turn has ended, so anything it files for the request has been filed, then return
 * the words it received for the spoken line that contains `words`, as the native transcript holds them.
 */
async function deliveredOnceSettled(daemon: DaemonHandle, words: string): Promise<string> {
  const id = await echoSession(daemon);
  await expect.poll(async () => {
    const sessions = await (await fetch(`${daemon.baseURL}/api/sessions`)).json() as { id: string; state: string; workCycle?: { active: boolean } }[];
    const echo = sessions.find(session => session.id === id);
    return !!echo && echo.state === "idle" && !echo.workCycle?.active;
  }, { timeout: 30_000, message: "Echo's turn has ended" }).toBe(true);
  const transcript = await fetch(`${daemon.baseURL}/api/sessions/${encodeURIComponent(id)}/transcript`);
  const { messages } = await transcript.json() as { messages: { role: string; text: string }[] };
  const asked = messages.filter(message => message.role === "user" && message.text.includes(words));
  expect(asked, "the spoken line reached Echo once").toHaveLength(1);
  return asked[0]!.text;
}

const REQUEST_LINE = /\[mission-control:(request|spoken-reply) /u;

const playback = async (daemon: DaemonHandle) =>
  (await (await fetch(`${daemon.baseURL}/api/voice/config`)).json() as { config: { speech: { playback: boolean } } }).config.speech.playback;

test("Echo's answer on Hear the answer is written only with Speak replies aloud off, and spoken in its voice with it on", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 1);
  await put(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true });
  // Replies in the inbox is on by default and would add "More is in your inbox." to the spoken answer.
  await put(daemon, "/api/feature-flags", { kind: "flag", id: "voice-inbox-replies", enabled: false });
  const speaker = await beSpeaker(daemon);
  /**
   * Say a line through the fixture listener once it holds capture. On a slow runner capture can
   * still be settling after a settings change, and the daemon refuses a line it cannot take
   * (`{ accepted: false }`) without routing it, so a refused line is said again.
   */
  const say = async (text: string) => {
    await expect.poll(async () => {
      if (!(await speaker.poll()).capture) return "the listener does not hold capture";
      const response = await speaker.say(text);
      const body = await response.text();
      const accepted = response.ok && (JSON.parse(body) as { accepted?: unknown }).accepted === true;
      return accepted ? "accepted" : `refused: ${response.status} ${body}`;
    }, { timeout: 30_000, message: `the daemon takes ${JSON.stringify(text)}` }).toBe("accepted");
  };
  try {
    await test.step("Direct answers is on, the Mission Control voices are downloaded, and Speak replies aloud is turned off", async () => {
      await openVoiceTab(page, "Spoken replies", daemon.baseURL);
      const replies = page.getByRole("region", { name: "Spoken replies" });
      await expect(replies.getByRole("checkbox", { name: "Direct answers" })).toBeChecked();
      await replies.getByRole("button", { name: /^Download/ }).click();
      await expect(replies).toContainText("Each session and resident speaks in its own Mission Control voice.", { timeout: 30_000 });
      const aloud = page.getByRole("checkbox", { name: "Speak replies aloud" });
      await expect(aloud).toBeChecked();
      await aloud.uncheck();
      await expect.poll(() => playback(daemon)).toBe(false);
    });

    await test.step("the practice page starts Echo", async () => {
      await page.goto(`${daemon.baseURL}/#/voice/practice`);
      await expect.poll(async () => {
        const { state } = await (await fetch(`${daemon.baseURL}/api/voice/mute`)).json() as { state: { roster: { name: string; state: string }[] } };
        return state.roster.find((row) => row.name === "Echo")?.state;
      }, { timeout: 60_000 }).toBe("running");
    });

    await test.step("with Speak replies aloud off, Echo's answer is written and no spoken answer is asked for", async () => {
      await say("Echo, how far away is the moon? Answer aloud.");
      await expect(page.getByLabel("Echo's reply")).toContainText("how far away is the moon", { timeout: 30_000 });
      // With nothing able to speak, the message carries no spoken-reply request line
      // (`operatorRequestsMarked`), so once Echo's turn has ended no spoken final was asked for or settled.
      expect(await deliveredOnceSettled(daemon, "how far away is the moon")).not.toMatch(REQUEST_LINE);
      expect(settledAnswers(daemon)).toBe(0);
      await speaker.poll();
      expect(speaker.audioCount).toBe(0);
      await evidence(page, "1-answer-written-only");
    });

    await test.step("with Speak replies aloud on, saying the step's line plays Echo's answer aloud", async () => {
      // In a second window, so the practice page (and the Echo it started) stays open.
      const settings = await page.context().newPage();
      await openVoiceTab(settings, "Spoken replies", daemon.baseURL);
      await settings.getByRole("checkbox", { name: "Speak replies aloud" }).check();
      await expect.poll(() => playback(daemon)).toBe(true);
      await settings.close();
      await say("Echo, what time is it on the moon? Answer aloud.");
      await expect(page.getByLabel("Echo's reply")).toContainText("forty-two", { timeout: 30_000 });
      await expect.poll(() => heard(speaker.lastAudio), { timeout: 30_000 })
        .toEqual({ voice: expect.stringMatching(/^supertonic-3\//), text: TAKEAWAY });
      expect(settledAnswers(daemon)).toBe(1);
      // The same check sees the line when a voice can speak, so its absence above is meaningful.
      expect(await deliveredOnceSettled(daemon, "what time is it on the moon")).toMatch(REQUEST_LINE);
      await evidence(page, "2-answer-spoken");
    });
  } finally { await speaker.exit(); }
});
