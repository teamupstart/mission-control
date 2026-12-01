import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import type { ResidentProfile } from "../../src/shared/residents.ts";
import type { Session } from "../../src/shared/types.ts";
import type { SpeakerSummary } from "../../src/shared/voice-announcements.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test as base } from "../fixtures/test.ts";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { beSpeaker, enableVoice, startModelServer, voiceToken, type ModelServer } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";

// Spoken inbox announcements (`voice-spoken-replies`): the switches in Settings > Voice >
// Spoken replies, the session's speaker menu, the resident editor's voice picker, and a question
// and a report heard through the supervised fixture listener in the session's own voice. The
// synthesizer fixture tags each WAV with the voice and line it was asked for.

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

async function capture(target: Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-spoken-announcements");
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

/** What the fake listener last played: the voice and line synthesis was asked for. */
function heard(audio: Uint8Array | null): { voice: string; text: string } | null {
  if (!audio) return null;
  const raw = Buffer.from(audio).toString("latin1");
  const at = raw.lastIndexOf(SYNTH_TAG);
  return at < 0 ? null : JSON.parse(Buffer.from(audio.subarray(at + SYNTH_TAG.length)).toString("utf8"));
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

test("inbox announcements: switches, session voice and mute, private mode, and speech in the session's own voice", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  const speaker = await beSpeaker(daemon);
  try {
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    const replies = page.getByRole("region", { name: "Spoken replies" });
    const inbox = replies.getByRole("group", { name: "Inbox announcements" });
    const questions = inbox.getByRole("checkbox", { name: "Announce inbox questions" });
    const reports = inbox.getByRole("checkbox", { name: "Announce reports" });
    const privately = inbox.getByRole("checkbox", { name: "Private inbox announcements" });
    await expect(questions).toBeChecked();
    await expect(reports).toBeChecked();
    await expect(privately).not.toBeChecked();
    await expect(inbox).toContainText("may be heard by people nearby");
    await expect(inbox).toContainText("stay silent until they are downloaded");

    // A second window follows each switch without a reload.
    const other = await page.context().newPage();
    await openVoiceTab(other, "Spoken replies", daemon.baseURL);
    const otherReports = other.getByRole("group", { name: "Inbox announcements" }).getByRole("checkbox", { name: "Announce reports" });
    await reports.uncheck();
    await expect(otherReports).not.toBeChecked();
    const saved = async () => (await api<{ config: { spokenReplies: unknown } }>(daemon, "/api/voice/config")).config.spokenReplies;
    await expect.poll(saved).toEqual({ inboxQuestions: true, reports: false, privateAnnouncements: false });
    await otherReports.check();
    await expect(reports).toBeChecked();
    await other.close();

    // The speaker voices are the downloaded Mission Control voices; nothing else is substituted.
    await replies.getByRole("button", { name: /^Download/ }).click();
    await expect(inbox).toContainText("Each session and resident speaks in its own Mission Control voice.", { timeout: 30_000 });
    await capture(replies, "settings");

    const steve = await runningAgent(page, daemon, "Steve");
    const identity = await api<SpeakerSummary>(daemon, `/api/voice/speakers?session=${encodeURIComponent(steve.id)}`);
    expect(identity.voiceId).toMatch(/^supertonic-3\/[FM][1-5]$/);

    await postReport(daemon, steve, "Build status");
    await expect.poll(() => heard(speaker.lastAudio), { timeout: 20_000 })
      .toEqual({ voice: identity.voiceId, text: "I published “Build status” in your inbox." });
    await fileQuestion(page, daemon, steve, "Which tests should run?");
    await expect.poll(() => heard(speaker.lastAudio), { timeout: 20_000 })
      .toEqual({ voice: identity.voiceId, text: "I need your answer in the inbox: Which tests should run." });

    // The session toolbar names the voice and mutes this session alone.
    await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat" }, "PUT");
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").filter({ hasText: "Steve" }).first().click();
    const menuButton = page.getByRole("button", { name: "Spoken announcements: On" });
    const releaseRead = Promise.withResolvers<void>();
    const startedRead = Promise.withResolvers<void>();
    await page.route("**/api/voice/speakers?*", async route => {
      startedRead.resolve();
      await releaseRead.promise;
      await route.continue();
    }, { times: 1 });
    await menuButton.click();
    try {
      await startedRead.promise;
      await expect(page.getByRole("menuitemradio", { name: "Mute" })).toBeDisabled();
    } finally {
      releaseRead.resolve();
    }
    await expect(page.getByRole("menuitemradio", { name: "Mute" })).toBeEnabled();
    const voiceName = identity.voiceId.split("/")[1]!;
    await expect(page.getByText(`Speaker voice: ${voiceName}`)).toBeVisible();
    await capture(page.getByRole("menu", { name: "Spoken announcements" }), "session-menu");
    await page.route("**/api/voice/speakers/mute", route => route.fulfill({
      status: 503, json: { error: "Speaker unavailable" },
    }), { times: 1 });
    await page.getByRole("menuitemradio", { name: "Announce" }).click();
    await expect(page.getByRole("menu").getByRole("alert")).toContainText("Speaker unavailable");
    await expect(page.getByRole("menuitemradio", { name: "Announce" })).toBeChecked();
    await capture(page.getByRole("menu", { name: "Spoken announcements" }), "mute-error");
    await page.getByRole("menuitemradio", { name: "Mute" }).click();
    // A choice closes the menu and the trigger names the new state.
    await expect(page.getByRole("menu", { name: "Spoken announcements" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Spoken announcements: Muted" })).toBeVisible();
    await expect.poll(async () => (await api<SpeakerSummary>(daemon, `/api/voice/speakers?session=${encodeURIComponent(steve.id)}`)).muted).toBe(true);
    const before = heard(speaker.lastAudio);
    await postReport(daemon, steve, "Muted report");
    await expect(page.getByRole("button", { name: "Spoken announcements: Muted" })).toBeVisible();
    await page.waitForTimeout(1500);
    expect(heard(speaker.lastAudio)).toEqual(before);

    await page.route("**/api/voice/speakers?*", route => route.fulfill({
      status: 503, json: { error: "Could not read speaker" },
    }), { times: 1 });
    await page.getByRole("button", { name: "Spoken announcements: Muted" }).click();
    await expect(page.getByRole("button", { name: "Spoken announcements: Unknown" })).toBeVisible();
    await expect(page.getByRole("menu").getByRole("alert")).toHaveText("Could not read speaker");
    await expect(page.getByRole("menuitemradio", { name: "Mute" })).toBeDisabled();
    await page.keyboard.press("Escape");

    // Reopening retries the read. Unmuted, private mode keeps the title out of the spoken line.
    await page.getByRole("button", { name: "Spoken announcements: Unknown" }).click();
    await expect(page.getByRole("menuitemradio", { name: "Mute" })).toBeChecked();
    await page.getByRole("menuitemradio", { name: "Announce" }).click();
    await expect(page.getByRole("button", { name: "Spoken announcements: On" })).toBeVisible();
    await openVoiceTab(page, "Spoken replies", daemon.baseURL);
    await privately.check();
    await expect.poll(saved).toEqual({ inboxQuestions: true, reports: true, privateAnnouncements: true });
    await postReport(daemon, steve, "Secret launch plan");
    await expect.poll(() => heard(speaker.lastAudio), { timeout: 20_000 })
      .toEqual({ voice: identity.voiceId, text: "I published a report in your inbox." });
  } finally { await speaker.exit(); }
});

test("the resident editor offers the ten built-in voices, saves a choice into the profile, and mutes the resident live", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1500, height: 1100 });
  await enableVoice(daemon);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "voice-spoken-replies", enabled: true }, "PUT");
  const profile = await api<ResidentProfile>(daemon, "/api/residents/profiles", { settings: {
    identity: { name: "Release Captain", description: "Cuts the weekly release" },
    persona: { personaId: "builtin:code-risk-reviewer" },
  } });
  const assigned = await api<SpeakerSummary>(daemon, `/api/voice/speakers?resident=${encodeURIComponent(profile.id)}`);

  await page.goto(`${daemon.baseURL}/#/residents`);
  await page.getByRole("complementary", { name: "Resident profiles" }).getByRole("button", { name: /Release Captain/ }).first().click();
  const editor = page.getByRole("region", { name: "Resident profile Release Captain" });
  const identity = editor.getByRole("region", { name: "Identity", exact: true });
  const picker = identity.getByRole("combobox", { name: "Speaker voice" });
  await expect(picker.locator("option:checked")).toHaveText(`Assigned: ${assigned.voiceId.split("/")[1]}`);
  await expect(picker.locator("option")).toHaveText([`Assigned: ${assigned.voiceId.split("/")[1]}`,
    "F1", "F2", "F3", "F4", "F5", "M1", "M2", "M3", "M4", "M5"]);
  const choice = assigned.voiceId === "supertonic-3/M2" ? "M3" : "M2";
  await picker.selectOption({ label: choice });
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor).toContainText("Revision 2. Edits apply");
  await expect.poll(async () => (await api<ResidentProfile[]>(daemon, "/api/residents/profiles"))
    .find(candidate => candidate.id === profile.id)?.settings.identity.voice).toBe(`supertonic-3/${choice}`);
  await page.reload();
  await expect(picker.locator("option:checked")).toHaveText(choice);

  const mute = identity.getByRole("checkbox", { name: "Mute this resident's announcements" });
  await expect(mute).not.toBeChecked();
  await mute.check();
  await expect.poll(async () => (await api<SpeakerSummary>(daemon, `/api/voice/speakers?resident=${encodeURIComponent(profile.id)}`)).muted).toBe(true);
  // The mute applies at once and is not a profile edit: the draft stays clean.
  await expect(editor).toContainText(/Revision 2\. Edits apply/);
  await expect(editor).not.toContainText("unsaved changes");
  await capture(identity, "resident-identity");
});
