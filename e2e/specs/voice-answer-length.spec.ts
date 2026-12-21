import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import type { Session } from "../../src/shared/types.ts";
import type { VoiceConfig, VoiceState } from "../../src/shared/voice.ts";
import type { SpeakerSummary } from "../../src/shared/voice-announcements.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test as base } from "../fixtures/test.ts";
import { DETAILED_PROBE_ANSWER, EXTENDED_PROBE_ANSWER } from "../fixtures/spoken-reply-probe.mjs";
import { pausePlaybackClock, runningAgent } from "../fixtures/voice-cards.ts";
import { beSpeaker, enableVoice, startModelServer, type ModelServer } from "../fixtures/voice.ts";
import { downloadSpeakerVoices, openSpokenRepliesSection } from "../fixtures/voice-settings.ts";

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
      NODE_OPTIONS: ["spoken-replies-synth", "daemon-playback-clock"]
        .map(name => "--import=" + new URL(`../fixtures/${name}.mjs`, import.meta.url).href).join(" ") });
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
  if (!filing) return;
  await setFlag(daemon, "voice-inbox-replies", true);
  // `send` types its requests, which file a Reply only under the scope that adds typed requests
  // that got a spoken cue. The default scope is spoken requests only.
  await api(daemon, "/api/voice/config", { spokenReplies: { replyScope: "voice-and-cued" } }, "PUT");
}

const settingsRegion = (page: Page) => page.getByRole("region", { name: "Spoken replies" });
const lengthControl = (page: Page) => settingsRegion(page).getByLabel("Spoken answer length");
const storedReplies = async (daemon: DaemonHandle) =>
  (await api<{ config: VoiceConfig }>(daemon, "/api/voice/config")).config.spokenReplies;
const storedLength = async (daemon: DaemonHandle) => (await storedReplies(daemon)).answerLength;

/** The voices downloaded and a running Claude session called Finch, with the voice it speaks in. */
async function prepare(page: Page, daemon: DaemonHandle) {
  await openSpokenRepliesSection(page, "Playback", daemon.baseURL);
  const settings = settingsRegion(page);
  await downloadSpeakerVoices(page);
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
  await openSpokenRepliesSection(page, "Answers", daemon.baseURL);
  const length = lengthControl(page);
  await expect(length).toHaveValue("brief");
  await expect(length.locator("option")).toHaveText(["Brief", "Detailed", "Extended"]);
  await expect(settingsRegion(page)).toContainText("Brief is two short sentences, Detailed up to five and Extended about eight to ten");
  await expect(settingsRegion(page)).toContainText("Say “in detail” for a Detailed answer to one message.");

  const peer = await page.context().newPage();
  await openSpokenRepliesSection(peer, "Answers", daemon.baseURL);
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
    await openSpokenRepliesSection(page, "Answers");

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
    await openSpokenRepliesSection(page, "Answers");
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

// Publish each step atomically so a concurrent progress read sees one complete value.
function setPlaybackElapsed(daemon: DaemonHandle, ms: number) {
  const marker = join(daemon.home, "playback-elapsed-ms");
  writeFileSync(marker + ".next", String(ms));
  renameSync(marker + ".next", marker);
}

async function interruptRecording(page: Page, daemon: DaemonHandle, dashboardAhead: boolean) {
  await enable(daemon);
  await setFlag(daemon, "voice-speaker-overlay", true);
  const speaker = await beSpeaker(daemon, { audioParts: true, holdPlayback: true });
  try {
    const { session, settings } = await prepare(page, daemon);
    await openSpokenRepliesSection(page, "Names & captions");
    await settings.getByRole("checkbox", { name: "Live captions" }).check();
    await expect.poll(async () => (await storedReplies(daemon)).liveCaptions).toBe(true);
    await page.goto(daemon.baseURL + "/#/fleet");
    await pausePlaybackClock(page);
    setPlaybackElapsed(daemon, 0);
    await send(daemon, session, "Use the recorded command. " + QUESTION);
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    const line = overlay.locator("p");
    await expect(overlay.locator("strong")).toHaveText("Finch");
    await page.clock.runFor(200);
    await expect(line).toHaveText("Steve,");
    const pcm = Buffer.from(speaker.lastAudio!);
    expect(heard(pcm)?.text).toBe("Steve, check the build.");
    const bytesPerMs = pcm.readUInt32LE(28) / 1000;
    const samples = (from: number, to: number) => pcm.subarray(44 + from * bytesPerMs, 44 + to * bytesPerMs);
    expect(samples(500, 600).some(Boolean)).toBe(true);
    expect(samples(650, 1000).some(Boolean)).toBe(false);
    expect(samples(1000, 1100).some(Boolean)).toBe(true);
    const state = async () => (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state.speech.overlay!;
    const part = (await state()).current!.caption!;
    expect(part.durationMs / 4).toBe(450);
    expect(part.wordStartsMs?.[1]).toBeGreaterThanOrEqual(1000);
    await page.clock.runFor(350);
    await expect(line).toHaveText("Steve,", { timeout: 1000 });
    if (dashboardAhead) {
      // Simulate the browser reaching the next onset before learning of
      // the stop. The daemon's cutoff must take precedence during the fade.
      await page.clock.runFor(550);
      await expect(line).toHaveText(/^Steve, check\b/u);
    }
    setPlaybackElapsed(daemon, 550);
    await speaker.end("stopped");
    const stoppedMs = (await state()).stoppedAt! - part.startedAt;
    expect(stoppedMs).toBe(550);
    if (process.env.MC_E2E_EVIDENCE) console.log("Recorded interruption", {
      dashboardAhead, estimatedSecondMs: part.durationMs / 4, measuredSecondMs: part.wordStartsMs?.[1], stoppedMs,
    });
    await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
    await expect(line).toHaveText("Steve,");
    if (!dashboardAhead) {
      await page.clock.runFor(650);
      await expect(line).toHaveText("Steve,");
      await capture(overlay, "recorded-interruption");
    }
    await page.clock.runFor(dashboardAhead ? 1000 : 350);
    await expect(overlay).toHaveCount(0);
  } finally { await speaker.exit(); }
}

test("speaker overlay stops at the recorded opening word even past the equal-duration boundary", async ({ dashboard, daemon }) => {
  await interruptRecording(dashboard, daemon, false);
});

test("speaker overlay trims a late interruption to the recorded opening word when the dashboard is ahead", async ({ dashboard, daemon }) => {
  await interruptRecording(dashboard, daemon, true);
});

for (const [timing, title] of [
  ["missing", "follows recorded speech after a pause without a recognizer"],
  ["partial", "follows recorded speech after a pause with only the first word matched"],
  ["missing-stop", "stays on the opening word when interrupted in the pause without a recognizer"],
  ["partial-stop", "stays on the opening word when interrupted in the pause with a partial match"],
  ["extend", "extends the recorded prefix during playback"],
  ["after-stop", "extends the recorded prefix after interruption without moving the fade"],
  ["fallback-stop", "keeps the spoken fallback word through interruption without another timing report"],
  ["late-partial", "keeps the spoken fallback word when a late report matches only the first word"],
  ["opt-in", "acquires recorded word timings after mid-part opt-in without replaying audio"],
  ["late", "recovers the interrupted word after a late zero-match report without extending the fade"],
] as const) {
  test(`speaker overlay ${title}`, async ({ dashboard: page, daemon }) => {
    await enable(daemon);
    await setFlag(daemon, "voice-speaker-overlay", true);
    const noRecognizer = timing.startsWith("missing");
    const speaker = await beSpeaker(daemon, { audioParts: true, holdPlayback: true, noRecognizer, holdRecordingTimings: timing !== "opt-in" });
    try {
      const { session, settings } = await prepare(page, daemon);
      if (timing !== "opt-in") {
        await openSpokenRepliesSection(page, "Names & captions");
        await settings.getByRole("checkbox", { name: "Live captions" }).check();
        await expect.poll(async () => (await storedReplies(daemon)).liveCaptions).toBe(true);
      }
      await page.goto(daemon.baseURL + "/#/fleet");
      await pausePlaybackClock(page);
      if (timing !== "opt-in") setPlaybackElapsed(daemon, 0);
      await send(daemon, session, "Use the recorded command. " + QUESTION);
      const overlay = page.getByRole("complementary", { name: "Current speaker" });
      const line = overlay.locator("p");
      await expect(overlay.locator("strong")).toHaveText("Finch");
      const state = async () => (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state.speech.overlay!;
      const active = (await state()).current!;
      if (timing === "opt-in") {
        expect(active.caption).toBeUndefined();
        await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: true } }, "PUT");
        await expect.poll(async () => (await state()).current?.caption?.wordStartsMs, { timeout: 2500 })
          .toEqual([200, 1043.5625, 1330.4375, 1565.25]);
        expect((await state()).current!.jobId).toBe(active.jobId);
        await page.clock.runFor(200);
        await expect(line).toHaveText("Steve,");
        // Opt-in happens partway through the WAV. Advance in increments
        // shorter than the gap between "check" and "the" to see both steps.
        for (let ms = 200; ms < 1100 && await line.textContent() === "Steve,"; ms += 100) {
          await page.clock.runFor(100);
        }
        await expect(line).toHaveText("Steve, check");
        expect(speaker.audioCount).toBe(1);
        expect(speaker.acceptedStarts).toBe(1);
        expect(speaker.playing).toBe(true);
        await capture(overlay, "recording-opt-in");
        await speaker.end();
        return;
      }
      const part = active.caption!;
      // A subsequent directive can mark timing as requested even when
      // this listener has no recognizer and never uploads a report.
      expect(part.wordStartsMs ?? []).toEqual([]);
      expect(part.pcmStartsMs?.slice(0, 2)).toEqual([200, 1043.5625]);
      if (timing !== "late") {
        // Advance the browser separately so a timing upload cannot race the cutoff.
        await page.clock.runFor(450);
        await expect(line).toHaveText("Steve,", { timeout: 1000 });
        if (!noRecognizer && timing !== "late-partial") {
          await speaker.sendRecordingTimings(1);
          expect((await state()).current!.caption!.wordStartsMs).toEqual([200]);
        }
        // The recorded pause lasts until "check" at 1043.5625 ms. Both
        // former estimates (600 and 712.5 ms) have already passed.
        await page.clock.runFor(450);
        await expect(line).toHaveText("Steve,", { timeout: 1000 });
        expect(speaker.playing).toBe(true);
        if (timing === "extend" || timing === "after-stop" || timing === "fallback-stop" || timing === "late-partial") {
          if (timing === "extend") {
            await speaker.sendRecordingTimings();
            await page.clock.runFor(200);
            await expect(line).toHaveText(/^Steve, check\b/);
            expect(speaker.playing).toBe(true);
            await capture(overlay, "extended-live");
            await page.clock.runFor(600);
            await expect(line).toHaveText("Steve, check the build.", { timeout: 1000 });
            expect(speaker.playing).toBe(true);
            expect((await state()).current!.caption!.wordStartsMs).toHaveLength(4);
            await capture(overlay, "recorded-last-word");
            setPlaybackElapsed(daemon, part.durationMs);
            await speaker.end();
            return;
          }
          await page.clock.runFor(210);
          await expect(line).toHaveText("Steve, check");
          setPlaybackElapsed(daemon, 1110);
          await speaker.end("stopped");
          await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
          const stop = await state();
          expect(stop.stoppedPart?.spokenWords).toBe(2);
          expect(stop.stoppedPart?.matchedWords).toBe(timing === "late-partial" ? 0 : 1);
          expect(stop.stoppedAt! - part.startedAt).toBe(1110);
          await expect(line).toHaveText("Steve, check");
          await page.clock.runFor(350);
          if (timing === "after-stop") await speaker.sendRecordingTimings();
          if (timing === "late-partial") await speaker.sendRecordingTimings(1);
          const extended = await state();
          expect(extended.stoppedAt).toBe(stop.stoppedAt);
          expect(extended.playbackRevision).toBe(stop.playbackRevision);
          expect(extended.stoppedPart?.spokenWords).toBe(2);
          expect(extended.stoppedPart?.matchedWords).toBe(timing === "after-stop" ? 4 : 1);
          await expect(line).toHaveText("Steve, check");
          await capture(overlay, timing === "after-stop" ? "extended-interruption" : timing);
          await page.clock.runFor(649);
          await expect(line).toHaveText("Steve, check");
          if (process.env.MC_E2E_EVIDENCE) console.log("Frozen at 999 ms", {
            timing, stoppedMs: stop.stoppedAt! - part.startedAt, cutoff: extended.stoppedPart, caption: await line.innerText(),
          });
          await page.clock.runFor(1);
          await expect(overlay).toHaveCount(0);
          return;
        }
        await capture(overlay, timing + "-timings-900ms");
        if (process.env.MC_E2E_EVIDENCE) console.log("Live at 900 ms", { timing, caption: await line.innerText() });
        if (timing === "missing" || timing === "partial") {
          await page.clock.runFor(210);
          await expect(line).toHaveText("Steve, check", { timeout: 1000 });
          if (process.env.MC_E2E_EVIDENCE) console.log("Live at 1110 ms", { timing, caption: await line.innerText(), pcm: part.pcmStartsMs });
          await capture(overlay, timing + "-after-pause");
          await page.clock.runFor(310);
          await expect(line).toHaveText("Steve, check the", { timeout: 1000 });
          await page.clock.runFor(260);
          await expect(line).toHaveText("Steve, check the build.", { timeout: 1000 });
          expect(speaker.playing).toBe(true);
          expect((await state()).current!.caption!.wordStartsMs ?? []).toEqual(noRecognizer ? [] : [200]);
          await capture(overlay, timing + "-live-tail");
          if (process.env.MC_E2E_EVIDENCE) console.log("Live at 1680 ms", { timing, caption: await line.innerText() });
          setPlaybackElapsed(daemon, part.durationMs);
          await speaker.end("finished");
          await expect(line).toHaveText("Steve, check the build.");
          return;
        }
        setPlaybackElapsed(daemon, 900);
        await speaker.end("stopped");
        const paused = await state();
        expect(paused.stoppedPart?.spokenWords).toBe(1);
        const elapsed = paused.stoppedAt! - part.startedAt;
        expect(elapsed).toBe(900);
        if (process.env.MC_E2E_EVIDENCE) console.log("Stopped before the second onset", { elapsed });
        await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
        await page.clock.runFor(750);
        await expect(line).toHaveText("Steve,");
        await capture(overlay, timing + "-frozen");
        return;
      }
      // Keep the browser paused before its fallback while playback reaches
      // Steve. Only the late report can establish the spoken prefix.
      setPlaybackElapsed(daemon, 550);
      await speaker.end("stopped");
      const stop = await state();
      const elapsed = stop.stoppedAt! - part.startedAt;
      expect(elapsed).toBe(550);
      await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
      await page.clock.runFor(300);
      await expect(line).toHaveCount(0);
      await speaker.sendRecordingTimings(0);
      expect(await state()).toEqual(stop);
      await expect(line).toHaveCount(0);
      await speaker.sendRecordingTimings();
      const aligned = await state();
      expect(aligned.stoppedAt).toBe(stop.stoppedAt);
      expect(aligned.playbackRevision).toBe(stop.playbackRevision);
      expect(aligned.current).toBeNull();
      expect(aligned.stoppedPart?.spokenWords).toBe(1);
      await expect(line).toHaveText("Steve,");
      await capture(overlay, "late-timings");
      if (process.env.MC_E2E_EVIDENCE) console.log("Interrupted before alignment", { elapsed, cutoff: aligned.stoppedPart });
      await page.clock.runFor(699);
      await expect(line).toHaveText("Steve,");
      await page.clock.runFor(1);
      await expect(overlay).toHaveCount(0);
    } finally { await speaker.exit(); }
  });
}

test("speaker overlay keeps connected speech through interruption before late bursts", async ({ dashboard: page, daemon }) => {
  await enable(daemon);
  await setFlag(daemon, "voice-speaker-overlay", true);
  const speaker = await beSpeaker(daemon, { audioParts: true, holdPlayback: true, noRecognizer: true });
  try {
    const { session } = await prepare(page, daemon);
    await api(daemon, "/api/voice/config", { spokenReplies: { liveCaptions: true } }, "PUT");
    await page.goto(daemon.baseURL + "/#/fleet");
    await pausePlaybackClock(page);
    setPlaybackElapsed(daemon, 0);
    await send(daemon, session, "Use a standalone dash. " + QUESTION);
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    const line = overlay.locator("p");
    await expect(overlay.locator("strong")).toHaveText("Finch");
    await page.clock.runFor(300);
    await expect(line).toHaveText("Build");
    await page.clock.runFor(700);
    await expect(line).toHaveText("Build passed - deploy", { timeout: 1500 });
    expect(speaker.playing).toBe(true);
    await capture(overlay, "connected-phrase-1000ms");
    setPlaybackElapsed(daemon, 1000);
    await speaker.end("stopped");
    const state = (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state.speech.overlay!;
    expect(state.stoppedPart?.spokenWords).toBe(3);
    await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
    await page.clock.runFor(400);
    await expect(line).toHaveText("Build passed - deploy");
  } finally { await speaker.exit(); }
});

test("speaker overlay preserves standalone punctuation without requiring a spoken dash", async ({ dashboard: page, daemon }) => {
  await enable(daemon);
  await setFlag(daemon, "voice-speaker-overlay", true);
  const speaker = await beSpeaker(daemon, { audioParts: true, holdPlayback: true });
  try {
    const { session, settings } = await prepare(page, daemon);
    await openSpokenRepliesSection(page, "Names & captions");
    await settings.getByRole("checkbox", { name: "Live captions" }).check();
    await expect.poll(async () => (await storedReplies(daemon)).liveCaptions).toBe(true);
    await page.goto(daemon.baseURL + "/#/fleet");
    await pausePlaybackClock(page);
    await send(daemon, session, "Use a standalone dash. " + QUESTION);
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    const line = overlay.locator("p");
    await expect(line).toHaveText("Build");
    expect(heard(speaker.lastAudio)?.text).toBe("Build passed - deploy next.");
    await page.clock.runFor(1200);
    await expect(line).toHaveText("Build passed - deploy", { timeout: 1500 });
    await page.clock.runFor(600);
    await expect(line).toHaveText("Build passed - deploy next.");
    expect(speaker.playing).toBe(true);
    await capture(overlay, "standalone-dash");
    await speaker.end();
  } finally { await speaker.exit(); }
});

test("speaker overlay reveals an unspaced Japanese sentence progressively without inserting spaces", async ({ dashboard: page, daemon }) => {
  await enable(daemon);
  await setFlag(daemon, "voice-speaker-overlay", true);
  const speaker = await beSpeaker(daemon, { audioParts: true, holdPlayback: true });
  try {
    const { session, settings } = await prepare(page, daemon);
    await openSpokenRepliesSection(page, "Names & captions");
    await settings.getByRole("checkbox", { name: "Live captions" }).check();
    await expect.poll(async () => (await storedReplies(daemon)).liveCaptions).toBe(true);
    await page.goto(daemon.baseURL + "/#/fleet");
    await pausePlaybackClock(page);
    await send(daemon, session, "Answer in Japanese. " + QUESTION);
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    const caption = overlay.locator("p");
    await expect(overlay.locator("strong")).toHaveText("Finch");
    const sentence = "テストは成功しました";
    expect(heard(speaker.lastAudio)?.text).toBe(sentence);
    if (process.env.MC_E2E_JAPANESE_WAV) {
      const wav = readFileSync(process.env.MC_E2E_JAPANESE_WAV);
      expect(Buffer.from(speaker.lastAudio!).subarray(0, wav.length).equals(wav)).toBe(true);
    }
    const { state } = await api<{ state: VoiceState }>(daemon, "/api/voice/mute");
    const { durationMs, wordStartsMs } = state.speech.overlay!.current!.caption!;
    expect(wordStartsMs).toHaveLength(5);
    expect(wordStartsMs![4]).toBeLessThan(durationMs);
    if (process.env.MC_E2E_EVIDENCE) console.log("Daemon accepted Japanese onsets", { wordStartsMs, durationMs });
    await page.clock.runFor(170);
    await expect(caption).toHaveText("テスト");
    await capture(overlay, "japanese-start");
    await page.clock.runFor(450);
    await expect(caption).toHaveText("テストは");
    await page.clock.runFor(340);
    await expect(caption).toHaveText("テストは成功");
    await capture(overlay, "japanese-middle");
    await page.clock.runFor(500);
    await expect(caption).toHaveText("テストは成功しま");
    await page.clock.runFor(280);
    await expect(caption).toHaveText(sentence);
    expect(speaker.playing).toBe(true);
    await capture(overlay, "japanese-complete");
    // The listener and its stop timestamp run on the real daemon clock.
    await expect.poll(async () => (await api<{ state: VoiceState }>(daemon, "/api/voice/mute"))
      .state.speech.overlay?.current?.caption?.elapsedMs, { intervals: [100] }).toBeGreaterThanOrEqual(durationMs);
    await speaker.end();
    await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
    await expect(caption).toHaveText(sentence);
  } finally { await speaker.exit(); }
});

test("speaker overlay paces every word of a multi-part reply without listener timings", async ({ dashboard: page, daemon }) => {
  await enable(daemon);
  await setFlag(daemon, "voice-speaker-overlay", true);
  const speaker = await beSpeaker(daemon, { audioParts: true, holdPlayback: true, noRecognizer: true });
  try {
    const { session } = await prepare(page, daemon);
    await api(daemon, "/api/voice/config", { spokenReplies: { answerLength: "detailed", liveCaptions: true } }, "PUT");
    await page.goto(daemon.baseURL + "/#/fleet");
    await pausePlaybackClock(page);
    setPlaybackElapsed(daemon, 0);
    await send(daemon, session, QUESTION);
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    const lines = sentencesOf(DETAILED_PROBE_ANSWER);
    let playbackMs = 0;
    for (const [index, line] of lines.entries()) {
      await expect.poll(() => speaker.acceptedStarts).toBe(index + 1);
      const part = (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state.speech.overlay!.current!.caption!;
      expect(part.text).toBe(line);
      expect(part.wordStartsMs ?? []).toEqual([]);
      const words = line.split(" ");
      const starts = part.pcmStartsMs!;
      if (index === 2) expect(starts).toEqual([200, 325, 1200]);
      expect(starts).toHaveLength(words.length);
      await expect(overlay.locator("strong")).toHaveText("Finch");
      await expect(overlay.locator("p")).toHaveCount(0);
      let elapsed = 0;
      for (const [i, start] of starts.entries()) {
        const beforeSecondWord = index === 0 && i === 0;
        const next = beforeSecondWord ? 450 : Math.ceil((start + (starts[i + 1] ?? part.durationMs)) / 2);
        await page.clock.runFor(next - elapsed);
        elapsed = next;
        await expect(overlay.locator("p")).toHaveText(words.slice(0, i + 1).join(" "));
        if (beforeSecondWord) {
          expect(starts).toEqual([200, 495, 1200]);
          await capture(overlay, "opening-word-450ms");
        }
        if (index === 1 && i === 4) await capture(overlay, "proportional-part-two");
        if (index === 2 && i === 1) await capture(overlay, "mixed-spans-part-three");
      }
      expect(speaker.playing).toBe(true);
      expect(speaker.audioCount).toBe(index + 1);
      if (process.env.MC_E2E_EVIDENCE) console.log("Live before completion", {
        part: part.part, starts, words: await overlay.locator("p").innerText(), acceptedStarts: speaker.acceptedStarts,
      });
      // End each part on the same clock as the browser so the fade starts at the stop.
      playbackMs += elapsed;
      setPlaybackElapsed(daemon, playbackMs);
      await speaker.end("finished");
    }
    await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
    await page.clock.runFor(1000);
    await expect(overlay).toHaveCount(0);
  } finally { await speaker.exit(); }
});

test("speaker overlay follows the spoken sentences of a direct answer without showing its receipt or future parts", async ({ dashboard: page, daemon }) => {
  test.setTimeout(90_000);
  await enable(daemon);
  await setFlag(daemon, "voice-speaker-overlay", true);
  const speaker = await beSpeaker(daemon, { audioParts: true, holdPlayback: true });
  try {
    const { session, settings } = await prepare(page, daemon);
    await openSpokenRepliesSection(page, "Answers");
    await lengthControl(page).selectOption("detailed");
    await expect.poll(() => storedLength(daemon)).toBe("detailed");
    await openSpokenRepliesSection(page, "Names & captions");
    await settings.getByRole("checkbox", { name: "Live captions" }).check();
    await expect.poll(async () => (await storedReplies(daemon)).liveCaptions).toBe(true);
    // Read the same elapsed sample as the dashboard. A later HTTP snapshot
    // already includes the time the test spent waiting for the listener.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    let secondState: VoiceState | undefined;
    cdp.on("Network.eventSourceMessageReceived", ({ data }) => {
      if (!data || secondState) return;
      const event = JSON.parse(data);
      if (event.type === "voice_state" && event.state.speech.overlay?.current?.caption?.part === 2) secondState = event.state;
    });
    await page.reload();
    await page.goto(daemon.baseURL + "/#/fleet");
    await send(daemon, session, QUESTION);
    const overlay = page.getByRole("complementary", { name: "Current speaker" });
    const caption = overlay.locator("p");
    const lines = sentencesOf(DETAILED_PROBE_ANSWER);
    for (const [index, line] of lines.entries()) {
      await expect.poll(() => speaker.parts.length, { timeout: 30_000 }).toBe(index + 1);
      await expect(overlay.locator("strong")).toHaveText("Finch");
      expect(heard(speaker.lastAudio)?.text).toBe(line);
      if (index === 1) {
        // Fetching the WAV precedes the listener's start event.
        await expect.poll(() => speaker.acceptedStarts).toBe(2);
        await expect.poll(() => secondState).toBeDefined();
        await cdp.detach();
        const part = secondState!.speech.overlay!.current!.caption!;
        expect(part.text).toBe(line);
        await expect(caption).toHaveText("Every");
        await capture(overlay, "second-part-start");
        const reveal = Math.ceil(part.durationMs / line.split(" ").length) - part.elapsedMs;
        await page.clock.runFor(reveal - 1);
        await expect(caption).toHaveText("Every");
        await page.clock.runFor(1);
        await expect(caption).toHaveText("Every check");
        await capture(overlay, "second-part-next-word");
        await page.clock.runFor(Math.ceil(part.durationMs) - reveal);
        await expect.poll(async () => (await api<{ state: VoiceState }>(daemon, "/api/voice/mute"))
          .state.speech.overlay?.current?.caption?.elapsedMs, { intervals: [100] }).toBeGreaterThanOrEqual(part.durationMs);
      }
      if (index === lines.length - 1) {
        // The listener finishes before Chromium runs the next word timer.
        await expect(caption).toHaveText("Nothing");
        await capture(overlay, "final-part-pending");
        await speaker.end("finished");
        await expect(overlay).toHaveCSS("animation-name", "speaker-fade");
        await expect(caption).toHaveText(line);
        await capture(overlay, "final-part-finished");
        await page.clock.runFor(1000);
        break;
      }
      await expect(caption).toHaveText(line);
      if (index === 0) {
        // Freeze after the first sentence is complete, before releasing part two.
        await pausePlaybackClock(page);
        await page.clock.setSystemTime(new Date(Date.now() - 3_600_000));
      }
      if (index === 1) await capture(overlay, "speaker-direct-answer");
      await speaker.end();
    }
    await expect(overlay).toHaveCount(0);
  } finally { await speaker.exit(); }
});
