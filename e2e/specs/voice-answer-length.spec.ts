import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import type { Session } from "../../src/shared/types.ts";
import type { SpeakerSummary } from "../../src/shared/voice-announcements.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test as base } from "../fixtures/test.ts";
import { DETAILED_PROBE_ANSWER, EXTENDED_PROBE_ANSWER } from "../fixtures/spoken-reply-probe.mjs";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { beSpeaker, enableVoice, startModelServer, type ModelServer } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

// Spoken answer length (`voice-answer-length`), Phase 3 of
// `docs/plans/spoken-replies-inbox-and-answer-length/`: the Brief, Detailed or Extended setting,
// "in detail" for one message, and the agent's spoken answer played sentence by sentence as one
// multi-part job. Real daemon, routes and SSE, the built dashboard, the fake Claude agent's spoken
// adapter probe and a supervised fixture listener that advertises `audioParts`, whose synthesizer
// tags each part's WAV with the voice and sentence it was asked for. Covers L3.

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

const SYNTH_TAG = "\nMC-SYNTH:";
const QUESTION = "Did the probe pass? This is the spoken adapter probe. Answer aloud.";
const sentencesOf = (answer: string) => answer.split(/(?<=\.) /u);

async function capture(target: Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-answer-length");
  mkdirSync(dir, { recursive: true });
  await target.page().mouse.move(0, 0);
  await target.screenshot({ path: dir + name + ".png" });
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(daemon.baseURL + path, {
    method: method ?? (body === undefined ? "GET" : "POST"), headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

/** The voice and sentence one fetched WAV was synthesized from. */
function heard(audio: Uint8Array | null): { voice: string; text: string } | null {
  if (!audio) return null;
  const raw = Buffer.from(audio).toString("latin1");
  const at = raw.lastIndexOf(SYNTH_TAG);
  return at < 0 ? null : JSON.parse(Buffer.from(audio.subarray(at + SYNTH_TAG.length)).toString("utf8"));
}

async function setFlag(daemon: DaemonHandle, id: string, enabled: boolean) {
  await api(daemon, "/api/feature-flags", { kind: "flag", id, enabled }, "PUT");
}

async function enable(daemon: DaemonHandle, filing = false) {
  await enableVoice(daemon);
  await setFlag(daemon, "voice-spoken-replies", true);
  await setFlag(daemon, "voice-answer-length", true);
  if (filing) await setFlag(daemon, "voice-inbox-replies", true);
}

const settingsRegion = (page: Page) => page.getByRole("region", { name: "Spoken replies" });
const lengthControl = (page: Page) => settingsRegion(page).getByLabel("Spoken answer length");
const storedLength = async (daemon: DaemonHandle) =>
  (await api<{ config: { spokenReplies: { answerLength: string } } }>(daemon, "/api/voice/config")).config.spokenReplies.answerLength;

/** The voices downloaded and a running Claude session called Finch, with the voice it speaks in. */
async function prepare(page: Page, daemon: DaemonHandle) {
  await openVoiceTab(page, "Spoken replies", daemon.baseURL);
  const settings = settingsRegion(page);
  await settings.getByRole("button", { name: /^Download/ }).click();
  await expect(settings).toContainText("Each session and resident speaks in its own Mission Control voice.", { timeout: 30_000 });
  const session = await runningAgent(page, daemon, "Finch");
  const identity = await api<SpeakerSummary>(daemon, "/api/voice/speakers?session=" + encodeURIComponent(session.id));
  return { settings, session, identity };
}

async function send(daemon: DaemonHandle, session: Session, text: string): Promise<string> {
  const { pendingTurn } = await api<{ pendingTurn: { id: string } }>(daemon,
    "/api/sessions/" + encodeURIComponent(session.id) + "/send", { text, submit: true });
  return pendingTurn.id;
}

/** The sentences the fixture listener heard as parts of jobs, from part `from` on, in order. */
function heardParts(speaker: Awaited<ReturnType<typeof beSpeaker>>, from = 0) {
  return speaker.parts.slice(from).map(entry => ({ part: entry.part, ...heard(entry.audio)! }));
}

const answerLevel = (daemon: DaemonHandle, requestId: string) => withDaemonDb(daemon, db =>
  (db.prepare("SELECT answer_level FROM operator_request_deliveries WHERE request_id = ?").get(requestId) as { answer_level: string | null } | undefined)?.answer_level ?? null);
const replyState = (daemon: DaemonHandle, requestId: string) => withDaemonDb(daemon, db =>
  (db.prepare("SELECT state FROM voice_replies WHERE request_id = ?").get(requestId) as { state: string } | undefined)?.state ?? null);

test("the length setting follows in two windows, says why it is disabled while Direct answers is off, and is absent with the preview off", async ({ dashboard: page, daemon }) => {
  await enable(daemon);
  await openVoiceTab(page, "Spoken replies", daemon.baseURL);
  const length = lengthControl(page);
  await expect(length).toHaveValue("brief");
  await expect(length.locator("option")).toHaveText(["Brief", "Detailed", "Extended"]);
  await expect(settingsRegion(page)).toContainText("Brief is two short sentences, Detailed up to five and Extended about eight to ten");
  await expect(settingsRegion(page)).toContainText("Say “in detail” for a Detailed answer to one message.");

  const peer = await page.context().newPage();
  await openVoiceTab(peer, "Spoken replies", daemon.baseURL);
  await length.selectOption("detailed");
  await expect(lengthControl(peer)).toHaveValue("detailed");
  await expect.poll(() => storedLength(daemon)).toBe("detailed");
  await lengthControl(peer).selectOption("extended");
  await expect(length).toHaveValue("extended");
  await capture(settingsRegion(page).getByRole("group", { name: "Direct spoken answers" }), "length-setting");

  // Direct answers off: the length is kept but cannot be changed, and the row says why.
  const direct = settingsRegion(page).getByRole("checkbox", { name: "Direct answers", exact: true });
  await direct.uncheck();
  for (const window of [page, peer]) {
    await expect(lengthControl(window)).toBeDisabled();
    await expect(settingsRegion(window)).toContainText("Turn on Direct answers to choose how long spoken answers are.");
  }
  await expect(lengthControl(peer)).toHaveValue("extended");
  await capture(settingsRegion(page).getByRole("group", { name: "Direct spoken answers" }), "length-disabled");
  await direct.check();
  await expect(lengthControl(peer)).toBeEnabled();

  // The preview off removes the control in every window; the stored choice waits for it.
  await setFlag(daemon, "voice-answer-length", false);
  await expect(lengthControl(peer)).toHaveCount(0);
  await expect(lengthControl(page)).toHaveCount(0);
  expect(await storedLength(daemon)).toBe("extended");
  await peer.close();
});

test("Detailed and Extended answers play sentence by sentence as one job, Brief plays one part, and in detail raises one message", async ({ dashboard: page, daemon }) => {
  test.setTimeout(300_000);
  await enable(daemon);
  const speaker = await beSpeaker(daemon, { audioParts: true });
  try {
    const { session, identity } = await prepare(page, daemon);
    const voice = identity.voiceId;

    // Detailed: the probe's three-sentence spoken answer, one part per sentence, in Finch's voice.
    await lengthControl(page).selectOption("detailed");
    await expect.poll(() => storedLength(daemon)).toBe("detailed");
    const detailed = await send(daemon, session, QUESTION);
    const expectedDetailed = sentencesOf(DETAILED_PROBE_ANSWER).map((text, i) => ({ part: i + 1, voice, text }));
    await expect.poll(() => heardParts(speaker), { timeout: 30_000 }).toEqual(expectedDetailed);
    expect(new Set(speaker.parts.map(entry => entry.id)).size, "one job for the whole answer").toBe(1);
    expect(answerLevel(daemon, detailed)).toBe("detailed");

    // Extended: eight sentences, eight parts of one job.
    await lengthControl(page).selectOption("extended");
    await expect.poll(() => storedLength(daemon)).toBe("extended");
    let from = speaker.parts.length;
    await send(daemon, session, "Did the probe pass? This is the spoken adapter probe a second time. Answer aloud.");
    const expectedExtended = sentencesOf(EXTENDED_PROBE_ANSWER).map((text, i) => ({ part: i + 1, voice, text }));
    await expect.poll(() => heardParts(speaker, from), { timeout: 45_000 }).toEqual(expectedExtended);
    expect(new Set(speaker.parts.slice(from).map(entry => entry.id)).size).toBe(1);

    // Brief: today's takeaway, a single-part job with no part fields.
    await lengthControl(page).selectOption("brief");
    await expect.poll(() => storedLength(daemon)).toBe("brief");
    from = speaker.parts.length;
    const audioBefore = speaker.audioCount;
    const brief = await send(daemon, session, "Did the probe pass? This is the spoken adapter probe a third time. Answer aloud.");
    await expect.poll(() => speaker.audioCount, { timeout: 30_000 }).toBe(audioBefore + 1);
    expect(heard(speaker.lastAudio)).toEqual({ voice, text: "The probe passed." });
    expect(speaker.parts.length, "Brief plays one part, never a multi-part job").toBe(from);
    expect(answerLevel(daemon, brief)).toBe("brief");

    // "In detail" with Brief set: this one message gets the Detailed answer.
    const inDetail = await send(daemon, session, "In detail: Did the probe pass? This is the spoken adapter probe once more. Answer aloud.");
    await expect.poll(() => heardParts(speaker, from), { timeout: 30_000 }).toEqual(expectedDetailed);
    expect(answerLevel(daemon, inDetail)).toBe("detailed");
    await expect(lengthControl(page)).toHaveValue("brief");
  } finally { await speaker.exit(); }
});

test("a Detailed answer stopped mid-answer files its Reply, and Play speaks the stored answer at Detailed in parts", async ({ dashboard: page, daemon }) => {
  test.setTimeout(300_000);
  await enable(daemon, true);
  const speaker = await beSpeaker(daemon, { audioParts: true, holdPlayback: true });
  try {
    const { session, identity } = await prepare(page, daemon);
    await lengthControl(page).selectOption("detailed");
    await expect.poll(() => storedLength(daemon)).toBe("detailed");
    const sentences = sentencesOf(DETAILED_PROBE_ANSWER);

    // Part 1 plays, then Stop ends the rest: not fully spoken, so the written reply files.
    const requestId = await send(daemon, session, QUESTION);
    await expect.poll(() => heardParts(speaker), { timeout: 30_000 }).toEqual([{ part: 1, voice: identity.voiceId, text: sentences[0] }]);
    await expect.poll(() => speaker.playing).toBe(true);
    await api(daemon, "/api/voice/speech/stop", {});
    await expect.poll(() => replyState(daemon, requestId), { timeout: 15_000 }).toBe("filed");
    expect(speaker.parts.length, "nothing after the stop was played").toBe(1);

    // Play from the Reply speaks the stored spoken answer at its level, part by part.
    await page.goto(daemon.baseURL + "/#/fleet");
    const inbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expect(async () => {
      if (!(await inbox.isVisible())) await page.locator("button.pulse-seg", { hasText: "to read" }).click({ timeout: 3000 });
      await expect(inbox).toBeVisible({ timeout: 3000 });
    }).toPass({ timeout: 45_000 });
    await inbox.getByRole("group", { name: "Replies" }).getByRole("option").click();
    const card = inbox.getByRole("article", { name: "Reply: The probe passed." });
    await card.getByRole("button", { name: "Play this reply" }).click();
    for (let part = 1; part <= sentences.length; part++) {
      await expect.poll(() => speaker.parts.length, { timeout: 30_000 }).toBe(1 + part);
      await expect.poll(() => speaker.playing).toBe(true);
      if (part === 1) {
        await expect(card.getByRole("button", { name: "Stop playing this reply" })).toBeVisible();
        await capture(card, "play-at-detailed");
      }
      await speaker.end("finished");
    }
    expect(heardParts(speaker, 1)).toEqual(sentences.map((text, i) => ({ part: i + 1, voice: identity.voiceId, text })));
    await expect(card.getByRole("button", { name: "Play this reply" })).toBeVisible({ timeout: 15_000 });
    expect(replyState(daemon, requestId), "playing never clears a Reply").toBe("filed");
  } finally { await speaker.exit(); }
});
