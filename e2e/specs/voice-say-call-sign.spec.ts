import { mkdirSync, writeFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import type { Session } from "../../src/shared/types.ts";
import type { SpeakerSummary } from "../../src/shared/voice-announcements.ts";
import type { VoiceConfig } from "../../src/shared/voice.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test as base } from "../fixtures/test.ts";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { beSpeaker, enableVoice, startModelServer, voiceToken, type ModelServer } from "../fixtures/voice.ts";
import { downloadSpeakerVoices, openSpokenRepliesSection, openVoiceTab } from "../fixtures/voice-settings.ts";

// "Always say the agent's call sign" (`spokenReplies.sayCallSign`) in Settings > Voice > Spoken
// replies: the switch persists across a reload, and the line the daemon prepares for the fake
// listener starts with the speaker's call sign when it is on, for a direct answer and for inbox
// announcements, while the written answer stays as the agent wrote it. The synthesizer fixture
// tags each WAV with the voice and the exact line it was asked to speak.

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
const LABEL = "Always say the agent's call sign";
const EVIDENCE = artifactsDir("voice-say-call-sign");

/** What the fake listener last played: the voice and the line synthesis was asked for. */
function heard(audio: Uint8Array | null): { voice: string; text: string } | null {
  if (!audio) return null;
  const raw = Buffer.from(audio).toString("latin1");
  const at = raw.lastIndexOf(SYNTH_TAG);
  return at < 0 ? null : JSON.parse(Buffer.from(audio.subarray(at + SYNTH_TAG.length)).toString("utf8"));
}

async function capture(target: Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  const page = target.page();
  const viewport = page.viewportSize();
  // Tall enough that the whole panel is in view below the sticky title bar.
  if (viewport) await page.setViewportSize({ width: viewport.width, height: 2000 });
  await page.mouse.move(0, 0);
  await target.screenshot({ path: EVIDENCE + name + ".png", animations: "disabled" });
  if (viewport) await page.setViewportSize(viewport);
}

async function savedSetting(daemon: DaemonHandle): Promise<boolean> {
  const response = await fetch(daemon.baseURL + "/api/voice/config");
  return ((await response.json()) as { config: VoiceConfig }).config.spokenReplies.sayCallSign;
}

async function postReport(daemon: DaemonHandle, session: Session, title: string) {
  const response = await fetch(daemon.baseURL + "/mcp/reports", { method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
    body: JSON.stringify({ sessionId: session.id, cwd: session.cwd, env: {}, title, body: "Every check passed on the branch." }) });
  expect(response.status, await response.clone().text()).toBe(200);
}

async function fileQuestion(page: Page, daemon: DaemonHandle, session: Session, title: string) {
  const review = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", sessionId: session.id, cwd: session.cwd, env: {}, title, body: title } });
  expect(review.ok(), await review.text()).toBe(true);
}

async function speakerOf(daemon: DaemonHandle, session: Session): Promise<SpeakerSummary> {
  const response = await fetch(daemon.baseURL + "/api/voice/speakers?session=" + encodeURIComponent(session.id));
  expect(response.ok).toBe(true);
  return await response.json() as SpeakerSummary;
}

test("the call sign switch persists, and every spoken line starts with the speaker's call sign only while it is on", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await enableVoice(daemon);
  // Spoken inbox announcements is on by default. With it switched off the switch is absent, like the
  // other spoken-reply switches.
  const announcementsOff = await fetch(daemon.baseURL + "/api/feature-flags", { method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "voice-spoken-replies", enabled: false }) });
  expect(announcementsOff.ok).toBe(true);
  // Replies in the inbox is on by default and would add "More is in your inbox." to the lines below.
  const repliesOff = await fetch(daemon.baseURL + "/api/feature-flags", { method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "voice-inbox-replies", enabled: false }) });
  expect(repliesOff.ok).toBe(true);
  await openVoiceTab(page, "Spoken replies", daemon.baseURL);
  const replies = page.getByRole("region", { name: "Spoken replies" });
  await expect(replies.getByRole("checkbox", { name: "Speak replies aloud", exact: true })).toBeVisible();
  await expect(replies.getByRole("checkbox", { name: LABEL, exact: true })).toHaveCount(0);
  await expect(replies.getByRole("checkbox", { name: "Direct answers", exact: true })).toHaveCount(0);
  // The section strip is drawn and offers only what works without the preview: no Announcements.
  await expect(page.getByRole("tablist", { name: "Spoken replies sections" }).getByRole("tab"))
    .toHaveText(["Playback", "Answers", "Names & captions"]);
  const flag = await fetch(daemon.baseURL + "/api/feature-flags", { method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "voice-spoken-replies", enabled: true }) });
  expect(flag.ok).toBe(true);
  const speaker = await beSpeaker(daemon);
  const lines: Array<{ setting: "off" | "on"; producer: string; speaker: string; spoken: string; written?: string }> = [];
  try {
    await openSpokenRepliesSection(page, "Names & captions", daemon.baseURL);
    const group = replies.getByRole("group", { name: "Who is speaking" });
    const callSign = group.getByRole("checkbox", { name: LABEL, exact: true });
    await expect(callSign).not.toBeChecked();
    await expect(callSign).toBeEnabled();
    await expect(group).toContainText(LABEL);
    await expect(group).toContainText("Start every spoken answer, acknowledgment and inbox announcement with the speaker's call sign, as in “Finch: CI passed.”");
    await expect(group).toContainText("A session without a call sign speaks without one. Off at first.");
    // It sits in Names & captions, after Your name and above Say who you focused and the overlay rows.
    const order = await replies.getByRole("checkbox").evaluateAll(boxes => boxes.map(box => box.getAttribute("aria-label")));
    expect(order).toEqual([LABEL, "Say who you focused", "Speaker overlay", "Live captions"]);
    await expect(replies.locator(".kb-row").first()).toContainText("Your name");
    // In Announcements, the New inbox items label keeps a settings group's space from the row above it.
    await openSpokenRepliesSection(page, "Announcements");
    const completion = replies.locator(".kb-row").filter({ hasText: "Completion acknowledgment" });
    const inboxLabel = replies.getByRole("heading", { name: "New inbox items", level: 4 });
    const above = (await completion.boundingBox())!;
    const label = (await inboxLabel.boundingBox())!;
    expect(label.y - (above.y + above.height)).toBeGreaterThanOrEqual(12);
    await openSpokenRepliesSection(page, "Names & captions");
    const switchTip = group.locator("label.skill-switch");
    await expect(switchTip).toHaveAccessibleDescription("Say the call sign before each spoken line");
    await callSign.check();
    await expect.poll(() => savedSetting(daemon)).toBe(true);
    await expect(switchTip).toHaveAccessibleDescription("Stop saying the call sign before each spoken line");

    // A reload reads the saved choice back from the daemon.
    await page.reload();
    await openSpokenRepliesSection(page, "Names & captions");
    await expect(callSign).toBeChecked();
    await downloadSpeakerVoices(page);
    await openSpokenRepliesSection(page, "Names & captions");
    await capture(replies, "settings-on");
    // With Speak replies aloud off, nothing is spoken; the switch keeps its choice and stays
    // editable, as its neighbours do, and Announcements says why announcements are silent.
    const playback = replies.getByRole("checkbox", { name: "Speak replies aloud", exact: true });
    await openSpokenRepliesSection(page, "Playback");
    await playback.uncheck();
    await openSpokenRepliesSection(page, "Announcements");
    await expect(replies).toContainText("Off while Speak replies aloud is off. Turn it on to hear announcements.");
    await openSpokenRepliesSection(page, "Names & captions");
    await expect(callSign).toBeChecked();
    await expect(callSign).toBeEnabled();
    await capture(replies, "settings-playback-off");
    await openSpokenRepliesSection(page, "Answers");
    await expect(replies.getByRole("checkbox", { name: "Direct answers", exact: true })).toBeEnabled();
    await openSpokenRepliesSection(page, "Playback");
    await playback.check();
    await openSpokenRepliesSection(page, "Announcements");
    await expect(replies).toContainText("Each session and resident speaks in its own Mission Control voice.");

    const finch = await runningAgent(page, daemon, "Finch");
    const finchVoice = (await speakerOf(daemon, finch)).voiceId;
    const expectHeard = async (producer: string, setting: "off" | "on", text: string, voice = finchVoice, who = "Finch") => {
      await expect.poll(() => heard(speaker.lastAudio), { timeout: 30_000 }).toEqual({ voice, text });
      lines.push({ setting, producer, speaker: who, spoken: text });
    };

    // A direct answer: the spoken line carries the name, the written answer does not.
    await fetch(daemon.baseURL + "/api/ui/config", { method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ layout: "console", conversationView: "chat" }) });
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Finch/ }).first().click();
    const box = page.getByPlaceholder(/^Reply to this session/);
    const composer = page.locator(".transcript-compose").filter({ has: box });
    await expect(composer.getByRole("button", { name: "Send", exact: true })).toBeEnabled({ timeout: 30_000 });
    await box.fill("Answer aloud: what is the fixture build status?");
    await box.press("Enter");
    const written = page.getByRole("article").filter({ has: page.getByText("The build passed.", { exact: true }) });
    await expect(written).toBeVisible({ timeout: 30_000 });
    await expect(written).not.toContainText("Finch: The build passed.");
    await expectHeard("direct answer", "on", "Finch: The build passed.");
    lines.at(-1)!.written = "The build passed.";
    // The verified receipt is still hidden: the written final and its verification are unchanged.
    await expect(written).not.toContainText("[mission-control:final receipt=");
    await capture(page.locator(".transcript").filter({ has: box }).first(), "direct-answer-on");

    await postReport(daemon, finch, "Build status");
    await expectHeard("report announcement", "on", "Finch: I published “Build status” in your inbox.");
    await fileQuestion(page, daemon, finch, "Which tests should run?");
    await expectHeard("inbox question announcement", "on", "Finch: I need your answer in the inbox: Which tests should run.");

    // A session whose task has no call sign has no name to say: nothing is invented.
    const unnamed = await runningAgent(page, daemon, "");
    const unnamedVoice = (await speakerOf(daemon, unnamed)).voiceId;
    await postReport(daemon, unnamed, "Lint status");
    await expectHeard("report announcement", "on", "I published “Lint status” in your inbox.", unnamedVoice, "(no call sign)");

    // Off again: the same producers speak exactly what they did before the setting existed.
    await openSpokenRepliesSection(page, "Names & captions", daemon.baseURL);
    await callSign.uncheck();
    await expect.poll(() => savedSetting(daemon)).toBe(false);
    await page.reload();
    await openSpokenRepliesSection(page, "Names & captions");
    await expect(callSign).not.toBeChecked();
    await capture(replies, "settings-off");
    await postReport(daemon, finch, "Deploy status");
    await expectHeard("report announcement", "off", "I published “Deploy status” in your inbox.");
    await fileQuestion(page, daemon, finch, "Which branch should ship?");
    await expectHeard("inbox question announcement", "off", "I need your answer in the inbox: Which branch should ship.");
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: /Finch/ }).first().click();
    await expect(composer.getByRole("button", { name: "Send", exact: true })).toBeEnabled({ timeout: 30_000 });
    await box.fill("Answer aloud: what is the second fixture build status?");
    await box.press("Enter");
    await expect(page.getByRole("article").filter({ has: page.getByText("The second build passed.", { exact: true }) })).toBeVisible({ timeout: 30_000 });
    await expectHeard("direct answer", "off", "The second build passed.");
    lines.at(-1)!.written = "The second build passed.";
  } finally {
    await speaker.exit();
    if (process.env.MC_E2E_EVIDENCE) {
      mkdirSync(EVIDENCE, { recursive: true });
      writeFileSync(EVIDENCE + "spoken-lines.json", JSON.stringify(lines, null, 2) + "\n");
    }
  }
});
